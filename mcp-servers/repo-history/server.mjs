import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

// Constants
const ROOT_PREFIX = '/opt/agent-docs/';
const MAX_FILE_SIZE = 5_000_000;
const MAX_RESULT_SIZE = 60000;
const MAX_RESULTS_DEFAULT = 20;
const MAX_RESULTS_LIMIT = 50;

const PROTOCOLS = [
  {
    role: 'server',
    protocol: 'jsonrpc',
    version: '2.0'
  }
];

const ERROR_CODES = {
  INVALID_PARAMS: -32602,
  SERVER_ERROR: -32000
};

function checkRoot(root) {
  if (typeof root !== 'string') {
    throw new Error('root must be a string');
  }
  if (!root.startsWith(ROOT_PREFIX)) {
    throw new Error("root must start with '" + ROOT_PREFIX + "'");
  }
  if (!root.endsWith(path.sep)) {
    root += path.sep;
  }
  return root;
}

// Parse the history.txt file content into structured commits
// Return Array of {sha, date, subject, files: [{status,path}]}
function parseHistoryTxt(data) {
  const lines = data.split('\n');
  const commits = [];
  let currentCommit = null;

  // commit line regex: commit <40hex> <YYYY-MM-DD> <subject>
  const commitLineRe = /^commit ([0-9a-f]{40}) (\d{4}-\d{2}-\d{2}) (.*)$/;
  // file line regex: <status><TAB><path>
  // status is one letter
  const fileLineRe = /^(.)(\t)(.*)$/;

  for (const line of lines) {
    if (line.length === 0) continue;
    const mCommit = commitLineRe.exec(line);
    if (mCommit) {
      if (currentCommit) commits.push(currentCommit);
      currentCommit = {
        sha: mCommit[1],
        date: mCommit[2],
        subject: mCommit[3],
        files: []
      };
    } else if (currentCommit) {
      const mFile = fileLineRe.exec(line);
      if (mFile) {
        currentCommit.files.push({ status: mFile[1], path: mFile[3] });
      }
    }
  }
  if (currentCommit) commits.push(currentCommit);
  return commits;
}

// Filter commits by path_prefix and words in subject (case insensitive)
function filterCommits(commits, path_prefix, words) {
  const wordsLower = words ? words.map(w => w.toLowerCase()) : [];

  return commits.filter(c => {
    // path_prefix filter
    if (path_prefix) {
      const hasFileUnderPrefix = c.files.some(f => f.path.startsWith(path_prefix));
      if (!hasFileUnderPrefix) return false;
    }
    // subject words filter
    if (wordsLower.length > 0) {
      const subjectLower = c.subject.toLowerCase();
      for (const w of wordsLower) {
        if (!subjectLower.includes(w)) return false;
      }
    }
    return true;
  });
}

// Truncate result if too large
function truncateCommits(commits, maxBytes) {
  // Build JSON and check size
  const attempts = [];

  // We try to take as many as possible up to the maxBytes
  // We start from all commits, then drop one by one
  for (let n = commits.length; n >= 0; n--) {
    const toUse = commits.slice(0, n);
    const json = JSON.stringify({ commits: toUse });
    if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
      return toUse;
    }
  }
  return [];
}

function filterMaxResults(n) {
  if (typeof n !== 'number' || !Number.isInteger(n)) {
    n = MAX_RESULTS_DEFAULT;
  } else {
    n = Math.max(1, Math.min(MAX_RESULTS_LIMIT, n));
  }
  return n;
}

function findCommitByShaPrefix(commits, prefix) {
  const lowerPrefix = prefix.toLowerCase();
  const matches = commits.filter(c => c.sha.startsWith(lowerPrefix));
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) return null;
  // More than one match
  return 'multiple';
}

function createServer(root) {
  root = checkRoot(root);

  function readHistory() {
    const historyFile = path.join(root, 'history.txt');
    // Check existence and size
    const stat = fs.statSync(historyFile);
    if (!stat.isFile()) {
      throw new Error('history.txt is not a file');
    }
    if (stat.size > MAX_FILE_SIZE) {
      throw new Error('history.txt file too large');
    }
    const data = fs.readFileSync(historyFile, { encoding: 'utf8' });
    return parseHistoryTxt(data);
  }

  async function tools_list() {
    return ['recent_commits', 'commit_files'];
  }

  async function tools_call(name, params) {
    if (name === 'recent_commits') {
      // optional path_prefix
      // optional words array
      // optional max_results
      const path_prefix = params?.path_prefix;
      const words = params?.words ?? [];
      const max_results = filterMaxResults(params?.max_results);

      let commits = readHistory();
      // Newest first: original is from git log newest first anyway, so keep order

      if (words && !Array.isArray(words)) {
        throw { code: ERROR_CODES.INVALID_PARAMS, message: 'words must be an array of strings' };
      }

      // filter commits
      commits = filterCommits(commits, path_prefix, words);

      const total_matches = commits.length;

      // slice max_results
      let truncated = false;
      let toReturn = commits.slice(0, max_results).map(c => ({ sha: c.sha, date: c.date, subject: c.subject }));

      // Enforce result byte limit
      // The simplest way: if too large, truncate to fewer commits
      const jsonStr = JSON.stringify({ commits: toReturn });
      if (Buffer.byteLength(jsonStr, 'utf8') > MAX_RESULT_SIZE) {
        truncated = true;
        // truncate commits count down
        let n = max_results;
        while (n > 0) {
          toReturn = commits.slice(0, n).map(c => ({ sha: c.sha, date: c.date, subject: c.subject }));
          const jsonTry = JSON.stringify({ commits: toReturn });
          if (Buffer.byteLength(jsonTry, 'utf8') <= MAX_RESULT_SIZE) {
            break;
          }
          n--;
        }
        if (n === 0) {
          toReturn = [];
        }
      }

      return { commits: toReturn, total_matches, truncated };
    } else if (name === 'commit_files') {
      // sha prefix required 7 to 40 lowercase hex
      const sha = params?.sha;
      if (typeof sha !== 'string' || sha.length < 7 || sha.length > 40 || !/^[0-9a-f]+$/.test(sha)) {
        throw { code: ERROR_CODES.INVALID_PARAMS, message: 'sha parameter invalid' };
      }

      const commits = readHistory();
      const found = findCommitByShaPrefix(commits, sha);

      if (found === null) {
        throw { code: ERROR_CODES.SERVER_ERROR, message: 'commit not found' };
      } else if (found === 'multiple') {
        throw { code: ERROR_CODES.SERVER_ERROR, message: 'commit sha prefix matches multiple commits' };
      }

      // Return the commit fields
      // Restrict to max result size
      // First prepare result object
      const result = {
        sha: found.sha,
        date: found.date,
        subject: found.subject,
        files: found.files
      };

      // Check serialized size
      const jsonStr = JSON.stringify(result);
      if (Buffer.byteLength(jsonStr, 'utf8') > MAX_RESULT_SIZE) {
        // Try to truncate files array
        let files = found.files.slice();
        let truncatedFiles = false;
        while (files.length > 0) {
          const partialResult = {
            sha: found.sha,
            date: found.date,
            subject: found.subject,
            files
          };
          const s = JSON.stringify(partialResult);
          if (Buffer.byteLength(s, 'utf8') <= MAX_RESULT_SIZE) {
            return partialResult;
          }
          files = files.slice(0, -1);
          truncatedFiles = true;
        }
        // If still too large, remove files entirely
        const minimalResult = {
          sha: found.sha,
          date: found.date,
          subject: found.subject,
          files: []
        };
        if (Buffer.byteLength(JSON.stringify(minimalResult), 'utf8') <= MAX_RESULT_SIZE) {
          return minimalResult;
        }
        // else error
        throw { code: ERROR_CODES.SERVER_ERROR, message: 'result too large' };
      }

      return result;
    } else {
      throw { code: ERROR_CODES.INVALID_PARAMS, message: 'Unknown tool ' + name };
    }
  }

  // JSON-RPC over stdio
  async function runStdio(read, write) {
    // Simple minimal JSON-RPC 2.0 server loop
    const buffers = [];
    let readingStr = '';
    for await (const chunk of read) {
      readingStr += chunk.toString('utf8');
      // Try to parse JSON objects from the stream
      while (true) {
        const idx = readingStr.indexOf('\n');
        if (idx === -1) break;
        const line = readingStr.substring(0, idx).trim();
        readingStr = readingStr.substring(idx + 1);
        if (!line) continue;

        let req = null;
        try {
          req = JSON.parse(line);
        } catch (e) {
          // invalid JSON
          const errResp = {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
          };
          await write(JSON.stringify(errResp) + '\n');
          continue;
        }

        if (!req || req.jsonrpc !== '2.0' || !('method' in req) || !('id' in req)) {
          const errResp = {
            jsonrpc: '2.0',
            id: req?.id || null,
            error: { code: -32600, message: 'Invalid Request' }
          };
          await write(JSON.stringify(errResp) + '\n');
          continue;
        }

        // Handle methods
        try {
          let result = null;
          if (req.method === 'tools/list') {
            result = await tools_list();
          } else if (req.method === 'tools/call') {
            const { name, params } = req.params || {};
            if (!name) {
              throw { code: ERROR_CODES.INVALID_PARAMS, message: 'Missing tool name' };
            }
            result = await tools_call(name, params);
          } else {
            throw { code: ERROR_CODES.INVALID_PARAMS, message: 'Unknown method ' + req.method };
          }
          const resp = { jsonrpc: '2.0', id: req.id, result };
          await write(JSON.stringify(resp) + '\n');
        } catch (err) {
          const errResp = {
            jsonrpc: '2.0',
            id: req.id,
            error: {
              code: (err && typeof err.code === 'number') ? err.code : ERROR_CODES.SERVER_ERROR,
              message: err && err.message ? err.message : 'Server error'
            }
          };
          await write(JSON.stringify(errResp) + '\n');
        }
      }
    }
  }

  return {
    runStdio,
    PROTOCOLS,
    ROOT_PREFIX,
    checkRoot
  };
}

export { createServer, PROTOCOLS, ROOT_PREFIX, checkRoot };

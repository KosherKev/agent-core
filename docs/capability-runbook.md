# Capabilities: switch off, look, roll back (N6)

These are the steps to undo an MCP capability. All of them are gateway-user or root commands on the gateway host; the agent can't do any of them. The decisions behind them are in specs/registry-rollback-spec.md (K1 to K4).

## What has to line up for a call to work
1. **The grant** lists the capability with its definition hash (from the run config's `capabilities` lines).
2. **The manifest store** in the install tree (`config/capabilities/<server>/<tool>.json`) names one version per tool: `pinned_commit` and `definition_hash`.
3. **The trust registry** (`config/trust-registry.json`) has an entry for that server, commit and hash.
4. **The server code:** the unit `agent-mcp-<id>.service` runs `/opt/agent-mcp/<id>/<commit>/`.
5. **The live check:** on every call the host lists the server's tools and compares the hash to the pin. A changed definition is `capability_drift`: nothing is called.
6. **No hold** on the server or the tool (below).

## Switch it off now
- **Off:** `agent capability:disable <server_id | server_id.tool> --reason "<why>"`. Every call to it is refused with `capability_disabled` from the next call on. The refusal comes before the registry check, the ledger reservation and any connection, so it costs nothing and the server sees nothing. A run that needed it fails or stops at that call. No restart or reinstall is needed.
- **The file:** the holds are in `<AGENT_HOME>/capability-holds.json` (0600, gateway user). If that file exists but can't be read or has the wrong shape, **every** capability call is refused until you fix or remove it. `agent status` shows `capability holds:`.
- **Back on:** `agent capability:enable <same target>`. It removes only that exact hold. A tool stays off while its server has a hold, and the command says so.

## Look
`agent capability:list` prints:
- the holds;
- for each server in the manifest store: the commit its unit runs (`active`) and the commit folders on disk, with `*` on the active one;
- for each tool: the pinned commit, the definition hash, whether the registry has the matching entry, and the calls used on grants that haven't expired.

It warns `ACTIVE COMMIT DIFFERS FROM THE PIN` when the unit runs another commit than the manifest names. Read that warning carefully. A tool whose definition changed between the two commits ends in `capability_drift`, which fails safe. A tool whose definition is the same runs the other commit's code, and the hash check can't see that. Only this list shows it.

## Roll back to an earlier version
You need the earlier commit folder still on disk. `install-server.sh install` never removes one, so it is there unless someone removed it by hand. Then do two steps, in either order. Until both are done, calls to a tool whose definition changed are refused as `capability_drift`.
1. **Main and the install tree:** revert the newer pin PR by hand (docs/merge-runbook.md, "Reverting a merge by hand"), then install the tree from main as usual. The manifests now name the earlier version again. Change the run config's `capabilities` lines back as well (guarded edit, with a backup).
2. **The server unit:** `install-server.sh activate --id <id> --uid <uid> --entry <entry> --manifest <the manifest from the installed tree> [--arg ...]`, as root. It checks the commit folder against the manifest (it must exist, be root-owned with nothing group or world writable, and have the pinned lockfile sha256), then re-renders the units to that folder, stops the running server and restarts the socket. It copies nothing.

Finish with `agent capability:list`: active = the earlier commit, no warning, registry yes. Then make one call through a run.

## Remove a capability entirely
Revert its pin PR (manifests, registry entries, run-config lines), install the tree from main, and take its lines out of the run config. Its units and code folder can stay; with no manifest and no grant line, nothing calls it. To stop the socket as well, run `systemctl disable --now agent-mcp-<id>.socket` as root.

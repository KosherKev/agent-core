# ADR-0002: Extension request contract

Status: accepted (2026-11-23)

## Context
The system extends itself, but only through the same gates as any other change.

## Decision
When the agent lacks a capability it files an extension request (`schemas/v1/extension-request.schema.json`): missing capability, why, proposed approach, scopes wanted, and an undo plan. The undo plan has the same button-or-steps rule as a manifest (R1).

## Consequences
A request is only a proposal, never approved by the requester.

## Update (2026-12-24, N5, specs/extension-requests-spec.md)
The builder files a request with its `request_capability` tool; the run stops with nothing pushed and the request goes to the gateway ledger and the run report. Kevin, not the overseer, approves: in v1 a new capability is a new trusted program on his machine, so the registry entry names him. His yes starts a hand-merge build task; the overseer reviews that pull request like any other change, CI checks the host rules (`test/mcp-servers-rules.test.js`), and Kevin reads, merges, installs and pins it by hand. Requests for network access or credentials are out of scope until level 1 exists.

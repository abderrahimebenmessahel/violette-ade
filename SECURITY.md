# Security Policy

Violette ADE is pre-1.0 software and is not production-hardened. We still want
to hear about security defects.

## Reporting a vulnerability

Please **do not open a public issue** for a suspected vulnerability. Use GitHub's
private vulnerability reporting / Security Advisories for this repository and
include:

- affected version/commit and component (`runtime-core`, `canon`, `execution`,
  `runtime-host`, `automation-api`, `mcp-adapter`, `apps/ade`, ...);
- a minimal reproduction or proof of concept;
- impact and any preconditions;
- whether credentials or user data may have been exposed.

Never include real API keys, capability tokens, keychain contents, private
keys, or personal data in a report.

## Security model notes

- The runtime sidecar and desktop app have **no default network provider**.
  Provider configuration is explicit and credentials are stored through the OS
  keychain (service `violette.ade.provider`); test-only credential sources are
  gated by `VIOLETTE_TEST_HOOKS=1` + `VIOLETTE_TEST_KEYCHAIN_FILE`.
- The Automation API uses a local named pipe/Unix socket and a per-state-dir
  capability token; there is no TCP listener. The MCP adapter is read-only by
  default and exposes control tools only with the explicitly gated E2E profile.
- Browser preview is loopback-only by default with a sandboxed
  `WebContentsView`, per-task in-memory session partition and explicit
  session-only HTTPS opt-in.
- Tool mutations are confined to the project root, gated by approval and
  recorded in Canon; `<project>/.violette` is refused.
- These are engineering boundaries, not a security certification. No signing,
  installer branding or auto-update exists yet.

Please give us a reasonable opportunity to fix the issue before public
disclosure. We do not currently offer a bug bounty.

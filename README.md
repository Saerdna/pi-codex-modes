# pi-codex-modes

Codex-style sandbox modes for [pi](https://pi.dev/): **readonly / workspace-write / allow-all**,
aligned with Codex's `read-only` / `workspace-write` / `danger-full-access` semantics.

Under the hood it drives the OS-level sandbox engine
[`@carderne/sandbox-runtime`](https://www.npmjs.com/package/@carderne/sandbox-runtime)
(fork of Anthropic's sandbox-runtime):

- **macOS**: `sandbox-exec` with dynamically generated Seatbelt profiles
- **Linux**: `bubblewrap` bind mounts + network namespace isolation

## Install

```bash
pi install git:github.com/Saerdna/pi-codex-modes
# or, if you prefer the extensions auto-discovery directory:
#   git clone https://github.com/Saerdna/pi-codex-modes ~/.pi/agent/extensions/pi-codex-modes
#   cd ~/.pi/agent/extensions/pi-codex-modes && npm ci
```

> Not published to npm yet — `pi install npm:pi-codex-modes` is not available.

Prerequisites:

- **ripgrep** (`rg`) on PATH — checked at sandbox init. `brew install ripgrep` on macOS.
- Linux additionally needs `bubblewrap` (`apt install bubblewrap`).
- Windows is not supported (sandboxed bash is refused; switch to allow-all).

## Modes

| Mode | File writes | Network | OS enforcement |
| --- | --- | --- | --- |
| `readonly` | blocked everywhere | per-config (default **on**) | bash sandbox + tool-layer blocks |
| `workspace-write` | cwd + `/tmp` + configured dirs | per-config (default **on**) | bash sandbox + tool-layer blocks |
| `allow-all` | unrestricted | on | none (zero restrictions) |

Protected paths split into two classes, enforced **in every sandboxed mode**:

- **Write-protected, readable**: `.git` control plane, `.pi`, `.codex`, `.agent` —
  writes blocked everywhere, but reading is allowed.
- **Fully protected (unreadable and unwritable)**: `~/.ssh`, `~/.aws`,
  `.env` / `.env.*`, `*.pem`, `*.key`.

## Switching modes

- `/mode` — show current mode
- `/mode readonly|workspace-write|allow-all` — switch (tab completion)
- `Ctrl+Shift+M` — cycle modes
- Status bar always shows `mode: <current> (net:on|off)`
- `pi --codex-mode <mode>` — initial mode for a session
- `pi --no-codex-modes` — disable entirely for a session

The current mode is also injected into the system prompt every turn, so the agent knows its limits.

## Single-command escalation (Codex-style)

When the agent needs more access than the mode allows (a network fetch, a write
outside the workspace), it sets `request_full_access: true` on a **bash** tool
call. You approve that one command in a dialog; it runs unsandboxed **once**,
and the mode itself is unchanged. In headless sessions escalation is refused
(fail-closed). Blocked `write`/`edit` calls tell the agent to switch mode or ask you.

### Model-based auto-review (optional)

Instead of confirming every `request_full_access` escalation yourself, you can
let a configured review model assess the command against a risk-based policy
(Codex guardian-style):

- **allow** → the command runs unsandboxed; you see a
  `auto-approved (risk …)` notification with the rationale.
- **deny** → a dialog shows the risk and rationale; you decide to run it
  anyway or keep it blocked. The agent is told not to work around the denial.
- **unavailable / timeout / bad output** → falls back to the normal
  confirmation dialog (never silently allows).

The reviewer sees a compact transcript of the current session (first user
message anchored, recent entries newest-first, truncated to
`maxTranscriptChars`) plus the command, cwd, and mode.

## Configuration

Global: `~/.pi/agent/pi-codex-modes.json` · Project: `.pi/pi-codex-modes.json`
(project scalar values override global; `extraProtectedPaths` and
`workspaceWrite.extraWritableDirs` merge).

```jsonc
{
  "enabled": true,                 // false = extension fully inert
  "defaultMode": "workspace-write", // used in trusted projects
  "modes": {
    "readonly":        { "network": true },
    "workspace-write": { "network": true }
  },
  "workspaceWrite": {
    // Extra writable directories in workspace-write mode. Default is only
    // the workspace + /tmp — add machine-specific needs here instead of
    // hardcoding. Only absolute paths or ~/… accepted; symlinks are
    // canonicalized (macOS: /tmp → /private/tmp). Relative paths are ignored.
    "extraWritableDirs": [
      "~/Library/Caches/go-build" // macOS default Go build cache
    ]
  },
  "extraProtectedPaths": [],
  "autoReview": {                   // optional; off by default
    "enabled": true,
    "provider": "local",            // any pi provider you are logged into
    "model": "deepseek-v4-flash",   // review model id
    "timeoutSeconds": 30,
    "maxTranscriptChars": 24000,
    "policy": ""                    // optional extra policy instructions
  }
}
```

- `autoReview` defaults to **disabled**; set `enabled: true` to opt in.
- The review model reuses your existing pi provider credentials (`/login`);
  no separate API key or base URL is needed.

- Untrusted projects are forced into `readonly` (Codex trust linkage, via `ctx.isProjectTrusted()`).
- `modes.*.network: true` = full network in that mode; `false` = OS-level network isolation.

## Architecture

```
pi-codex-modes (extension)
 ├─ src/config.ts     — config layers, protected paths, mode definitions
 ├─ src/modes.ts      — mode → SandboxRuntimeConfig mapping
 ├─ src/sandbox.ts    — SandboxManager lifecycle + BashOperations wrapper
 ├─ src/reviewer.ts   — model-based auto-review (transcript, risk policy, JSON parsing)
 └─ src/extension.ts  — commands, shortcuts, tool interception, status, escalation
```

- `bash` tool is replaced (same name, extended schema) and routed to sandboxed or native ops.
- `write`/`edit`/`read` tool calls are gated in `tool_call` events (file tools run in the
  Node process, outside the OS sandbox).
- Sandbox config is rebuilt and re-applied on mode switch or config change.

## Known limitations

- Read-content tools other than `read` (`ffgrep`, `read_symbol`, `module_report`, ...)
  are not individually gated by the tool layer; unlike `read` and bash they can
  still read the fully protected paths (`~/.ssh`, `.env`, ...). Bash-level access
  is fully sandboxed.
- `sandbox-exec` is deprecated by Apple but still functional on current macOS
  (same mechanism Codex itself uses).
- Escalation approvals are per tool-call, not remembered across sessions.

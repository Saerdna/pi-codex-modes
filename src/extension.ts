import { resolve } from "node:path";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";

import { SandboxManager } from "@carderne/sandbox-runtime";
import {
  createBashToolDefinition,
  createLocalBashOperations,
  isToolCallEventType,
  SettingsManager,
  type BashToolInput,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Key, type AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import {
  MODE_NAMES,
  loadConfig,
  networkAllowed,
  protectedPaths,
  readProtectedPaths,
  type ModeName,
  type PluginConfig,
} from "./config.ts";
import { buildRuntimeConfig, canonicalWritableDirs } from "./modes.ts";
import { applySandboxConfig, createSandboxedBashOps } from "./sandbox.ts";
import { reviewEscalation, type ReviewAssessment } from "./reviewer.ts";

type ActiveMode = ModeName | "disabled";

const STATUS_KEY = "codex-mode";
const CYCLED_MODES: readonly ModeName[] = [
  "readonly",
  "workspace-write",
  "allow-all",
];

/** bash tool schema: built-in fields + single-command full-access escalation. */
const bashSchemaWithEscalation = Type.Object({
  command: Type.String({ description: "The bash command to execute" }),
  timeout: Type.Optional(Type.Number({ description: "Timeout in seconds" })),
  request_full_access: Type.Optional(
    Type.Boolean({
      description:
        "Set true to request this ONE command run without sandbox restrictions " +
        "(user approval required; sandbox mode itself does not change).",
    }),
  ),
});

const MODE_DESCRIPTIONS: Record<ModeName, string> = {
  readonly: "read-only, no writes, network controlled per config",
  "workspace-write":
    "writes in workspace + /tmp, network controlled per config",
  "allow-all": "no restrictions",
};

/** Human-readable workspace-write policy for the system prompt. */
function workspaceWriteRules(config: PluginConfig): string {
  const extras = config.workspaceWrite.extraWritableDirs;
  return extras.length > 0
    ? `File writes are allowed inside the workspace, /tmp, and these configured directories: ${extras.join(", ")}. Writes outside are blocked.`
    : "File writes are allowed inside the workspace and /tmp. Writes outside are blocked.";
}

/** Mode description shown by /mode, including configured writable dirs. */
function describeMode(config: PluginConfig, mode: ActiveMode): string {
  if (mode === "workspace-write") {
    const extras = config.workspaceWrite.extraWritableDirs;
    return extras.length > 0
      ? `writes in workspace + /tmp + ${extras.join(", ")}`
      : "writes in workspace + /tmp";
  }
  return MODE_DESCRIPTIONS[mode as ModeName] ?? "sandboxing disabled";
}

// ---------------------------------------------------------------------------
// Protected-path matching
// ---------------------------------------------------------------------------

function escapeRegex(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(glob: string): RegExp {
  let source = "";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        source += ".*";
        i += 2;
        // swallow following slash: "**/" behaves like "(?:.*/)?"
        if (glob[i] === "/") i += 1;
        continue;
      }
      source += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      source += "[^/]";
      i += 1;
      continue;
    }
    source += escapeRegex(ch);
    i += 1;
  }
  return new RegExp(source);
}

/** Expand a config path entry to a canonical absolute path. */
export function canonicalize(entry: string, cwd: string): string {
  let p = entry;
  if (p === "~") p = homedir();
  else if (p.startsWith("~/")) p = homedir() + p.slice(1);
  if (!p.startsWith("/")) p = resolve(cwd, p);
  return p;
}

/** Whether an absolute path matches any protected pattern (read/write block). */
export function isProtectedPath(
  absPath: string,
  patterns: readonly string[],
): boolean {
  const components = absPath.split("/").filter(Boolean);
  for (const rawPattern of patterns) {
    let pattern = rawPattern;
    if (pattern.startsWith("~/")) pattern = homedir() + pattern.slice(1);
    else if (pattern === "~") pattern = homedir();

    if (pattern.includes("/")) {
      // Path-like pattern: match the absolute path or anything under it.
      const re = globToRegex(pattern);
      const underRe = new RegExp(`^${re.source}(/.*)?$`);
      if (underRe.test(absPath)) return true;
    } else {
      // Bare name/glob pattern: match against every path component.
      const re = globToRegex(pattern);
      if (components.some((component) => re.test(component))) return true;
    }
  }
  return false;
}

function isWithin(absPath: string, root: string): boolean {
  return (
    absPath === root ||
    absPath.startsWith(root.endsWith("/") ? root : root + "/")
  );
}

/**
 * Whether `absPath` is inside any writable root. Roots are canonicalized
 * (real paths), so compare both the raw path and its realpath — macOS
 * aliases like /tmp → /private/tmp must land on the same root.
 */
function isWithinAnyWritableRoot(
  absPath: string,
  roots: readonly string[],
): boolean {
  if (roots.some((root) => isWithin(absPath, root))) return true;
  let real: string;
  try {
    real = realpathSync(absPath);
  } catch {
    return false;
  }
  return roots.some((root) => isWithin(real, root));
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function codexModesExtension(pi: ExtensionAPI): void {
  let activeMode: ActiveMode = "disabled";
  let sandboxReady = false;
  let sandboxBroken = false;
  let lastRuntimeConfigKey = "";

  const localCwd = process.cwd();
  const userShellPath = SettingsManager.create(localCwd).getShellPath();
  const localBash = createBashToolDefinition(localCwd, {
    shellPath: userShellPath,
  });
  const nativeOps = createLocalBashOperations({ shellPath: userShellPath });

  function currentConfig(): PluginConfig {
    return loadConfig(process.cwd());
  }

  function setStatus(ctx: Pick<ExtensionContext, "ui">): void {
    if (activeMode === "disabled") {
      ctx.ui.setStatus(STATUS_KEY, "sandbox: off");
      return;
    }
    const net =
      activeMode === "allow-all"
        ? "net:on"
        : `net:${networkAllowed(currentConfig(), activeMode) ? "on" : "off"}`;
    ctx.ui.setStatus(STATUS_KEY, `mode: ${activeMode} (${net})`);
  }

  async function applyMode(
    mode: ActiveMode,
    ctx: ExtensionContext,
  ): Promise<void> {
    activeMode = mode;
    sandboxBroken = false;

    if (mode === "disabled" || mode === "allow-all") {
      sandboxReady = false;
      lastRuntimeConfigKey = "";
      try {
        await SandboxManager.reset();
      } catch {
        // best-effort teardown; nothing to do if never initialized
      }
      setStatus(ctx);
      ctx.ui.notify(
        mode === "disabled"
          ? "Codex modes disabled"
          : "Mode: allow-all (no restrictions)",
        "info",
      );
      return;
    }

    const runtimeConfig = buildRuntimeConfig(currentConfig(), mode, ctx.cwd);
    try {
      await applySandboxConfig(
        { initialized: sandboxReady, lastConfigKey: lastRuntimeConfigKey },
        runtimeConfig,
      );
      sandboxReady = true;
      lastRuntimeConfigKey = JSON.stringify(runtimeConfig);
      setStatus(ctx);
      ctx.ui.notify(`Mode: ${mode} (sandboxed)`, "info");
    } catch (error) {
      sandboxReady = false;
      sandboxBroken = true;
      setStatus(ctx);
      ctx.ui.notify(
        `Sandbox initialization failed (mode ${mode}): ` +
          `${error instanceof Error ? error.message : String(error)}. ` +
          `Sandboxed bash is refused until the sandbox can start. ` +
          `Install ripgrep and restart, or switch to allow-all.`,
        "error",
      );
    }
  }

  async function switchMode(
    mode: ModeName,
    ctx: ExtensionContext,
  ): Promise<void> {
    const config = currentConfig();
    if (!config.enabled) {
      await applyMode("disabled", ctx);
      return;
    }
    await applyMode(mode, ctx);
  }

  // -- CLI flags -------------------------------------------------------------

  pi.registerFlag("no-codex-modes", {
    description: "Disable pi-codex-modes for this session",
    type: "boolean",
    default: false,
  });
  pi.registerFlag("codex-mode", {
    description: "Initial sandbox mode: readonly | workspace-write | allow-all",
    type: "string",
  });

  // -- Session start: pick initial mode --------------------------------------

  pi.on("session_start", async (event, ctx) => {
    if (
      event.reason !== "startup" &&
      event.reason !== "new" &&
      event.reason !== "resume"
    )
      return;
    const config = currentConfig();
    if (!config.enabled || pi.getFlag("no-codex-modes") === true) {
      await applyMode("disabled", ctx);
      return;
    }

    // Untrusted project: force read-only (Codex-style trust linkage).
    if (!ctx.isProjectTrusted()) {
      await applyMode("readonly", ctx);
      ctx.ui.notify("Project not trusted: forced readonly mode", "warning");
      return;
    }

    const flagMode = pi.getFlag("codex-mode");
    const initial: ModeName =
      typeof flagMode === "string" &&
      (MODE_NAMES as readonly string[]).includes(flagMode)
        ? (flagMode as ModeName)
        : config.defaultMode;
    await applyMode(initial, ctx);
  });

  // -- Tool-call interception: file tools -------------------------------------

  pi.on("tool_call", async (event, ctx) => {
    if (activeMode === "disabled" || activeMode === "allow-all") return;

    const config = currentConfig();
    const writePatterns = protectedPaths(config);
    const readPatterns = readProtectedPaths(config);

    // Writes: write / edit tools run inside the Node process, so the OS
    // sandbox cannot see them. Enforce the mode's write policy here.
    if (
      isToolCallEventType("write", event) ||
      isToolCallEventType("edit", event)
    ) {
      if (activeMode === "readonly") {
        return {
          block: true,
          reason:
            `Sandbox mode "readonly" blocks file writes. ` +
            `Switch with /mode workspace-write, or ask the user.`,
        };
      }
      const rawPath = (event.input as { path?: unknown }).path;
      if (typeof rawPath !== "string") return;
      const absPath = resolve(ctx.cwd, rawPath);
      if (isProtectedPath(absPath, writePatterns)) {
        return {
          block: true,
          reason: `Sandbox blocks writing protected path "${rawPath}".`,
        };
      }
      if (!isWithinAnyWritableRoot(absPath, [
        resolve(ctx.cwd),
        "/tmp",
        ...canonicalWritableDirs(config.workspaceWrite.extraWritableDirs),
      ])) {
        return {
          block: true,
          reason:
            `Sandbox mode "workspace-write" blocks writing outside the workspace: "${rawPath}". ` +
            `Switch mode or ask the user.`,
        };
      }
      return;
    }

    // Reads of fully protected paths (secrets: ~/.ssh, .env, *.pem, ...) are
    // blocked at the tool layer too, mirroring the OS-level denyRead for bash.
    // Metadata dirs (.git/.pi/.codex/.agent) stay readable.
    if (isToolCallEventType("read", event)) {
      const rawPath = (event.input as { path?: unknown }).path;
      if (typeof rawPath !== "string") return;
      const absPath = resolve(ctx.cwd, rawPath);
      if (isProtectedPath(absPath, readPatterns)) {
        return {
          block: true,
          reason: `Sandbox blocks reading protected path "${rawPath}".`,
        };
      }
    }
  });

  // -- Custom bash tool with single-command escalation ------------------------

  const escalatedOnce = new Set<string>(); // toolCallId -> approved once

  pi.registerTool({
    ...localBash,
    name: "bash",
    label: "bash",
    description:
      "Execute a bash command in the current working directory. Returns stdout and stderr. " +
      "Output is truncated to the last 500 lines or 50KB (whichever is hit first). " +
      "If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.\n\n" +
      "Sandbox: commands run under the current sandbox mode (see system prompt). " +
      "When a command needs more access than the mode allows (network, writes outside " +
      "the workspace), set request_full_access to true to ask the user for a ONE-TIME " +
      "unsandboxed execution. The sandbox mode itself does not change.",
    parameters: bashSchemaWithEscalation,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const wantsEscalation = params.request_full_access === true;
      const baseParams: BashToolInput = {
        command: params.command,
        timeout: params.timeout,
      };

      // Escalation path: approve once, run natively, mode unchanged.
      if (
        wantsEscalation &&
        activeMode !== "disabled" &&
        activeMode !== "allow-all"
      ) {
        if (!ctx.hasUI) {
          return {
            content: [
              {
                type: "text",
                text: "Error: request_full_access requires an interactive session (no UI to approve).",
              },
            ],
            details: undefined,
          };
        }
        if (!escalatedOnce.has(toolCallId)) {
          const preview =
            params.command.length > 300
              ? params.command.slice(0, 300) + "…"
              : params.command;
          const autoReview = currentConfig().autoReview;

          // Model-based auto-review: allow runs silently, deny asks the
          // user with the rationale, unavailable/failed falls back to the
          // normal confirmation dialog.
          let approved = false;
          let denial: ReviewAssessment | undefined;
          if (autoReview.enabled) {
            let assessment: ReviewAssessment | undefined;
            try {
              ctx.ui.setStatus(
                STATUS_KEY,
                `mode: ${activeMode} (auto-reviewing…)`,
              );
              assessment = await reviewEscalation(ctx, autoReview, {
                command: params.command,
                cwd: ctx.cwd,
                mode: activeMode,
              });
            } finally {
              setStatus(ctx);
            }
            if (assessment?.outcome === "allow") {
              ctx.ui.notify(
                `auto-approved (risk ${assessment.risk}): ${assessment.rationale}`,
                "info",
              );
              approved = true;
            } else if (assessment?.outcome === "deny") {
              denial = assessment;
            } else {
              ctx.ui.notify(
                "auto-review unavailable; asking user instead",
                "warning",
              );
            }
          }

          if (!approved) {
            const ok = await ctx.ui.confirm(
              denial
                ? `Auto-review rejected (risk ${denial.risk})`
                : "Full-access command (one time)",
              denial
                ? `Auto-review denied this command:\n\n${denial.rationale}\n\n  ${preview}\n\nRun it WITHOUT sandbox anyway?`
                : `Run WITHOUT sandbox (mode stays ${activeMode}):\n\n  ${preview}`,
            );
            if (!ok) {
              if (denial) {
                return {
                  content: [
                    {
                      type: "text",
                      text:
                        `Auto-review rejected this command (risk ${denial.risk}): ${denial.rationale} ` +
                        "Do not attempt to achieve the same outcome via workaround, indirect execution, " +
                        "or policy circumvention. Proceed only with a materially safer alternative, " +
                        "or ask the user for explicit approval.",
                    },
                  ],
                  details: undefined,
                };
              }
              return {
                content: [
                  {
                    type: "text",
                    text:
                      "Escalation denied by user. The command did not run. " +
                      "Retry without request_full_access, or ask the user to switch mode (/mode).",
                  },
                ],
                details: undefined,
              };
            }
          }
          escalatedOnce.add(toolCallId);
        }
        return createBashToolDefinition(ctx.cwd, {
          operations: nativeOps,
          shellPath: userShellPath,
        }).execute(toolCallId, baseParams, signal, onUpdate, ctx);
      }

      // allow-all / disabled: native execution, no sandbox.
      if (activeMode === "allow-all" || activeMode === "disabled") {
        return createBashToolDefinition(ctx.cwd, {
          operations: nativeOps,
          shellPath: userShellPath,
        }).execute(toolCallId, baseParams, signal, onUpdate, ctx);
      }

      // Sandboxed execution.
      if (!sandboxReady || sandboxBroken) {
        return {
          content: [
            {
              type: "text",
              text:
                "Error: sandbox is not available (initialization failed, e.g. ripgrep missing). " +
                "Sandboxed bash is refused. Switch to allow-all or fix the sandbox.",
            },
          ],
          details: undefined,
        };
      }
      const runtimeConfig = buildRuntimeConfig(
        currentConfig(),
        activeMode,
        ctx.cwd,
      );
      if (JSON.stringify(runtimeConfig) !== lastRuntimeConfigKey) {
        try {
          await applySandboxConfig(
            { initialized: sandboxReady, lastConfigKey: lastRuntimeConfigKey },
            runtimeConfig,
          );
          lastRuntimeConfigKey = JSON.stringify(runtimeConfig);
          sandboxBroken = false;
        } catch (error) {
          sandboxBroken = true;
          return {
            content: [
              {
                type: "text",
                text:
                  `Error: sandbox re-initialization failed: ` +
                  `${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            details: undefined,
          };
        }
      }
      return createBashToolDefinition(ctx.cwd, {
        operations: createSandboxedBashOps(userShellPath),
        shellPath: userShellPath,
      }).execute(toolCallId, baseParams, signal, onUpdate, ctx);
    },
  });

  // -- /mode command -----------------------------------------------------------

  pi.registerCommand("mode", {
    description:
      "Show or switch the sandbox mode (readonly | workspace-write | allow-all)",
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      const filtered = MODE_NAMES.filter((m) => m.startsWith(prefix));
      return filtered.length > 0
        ? filtered.map((m) => ({ value: m, label: m }))
        : null;
    },
    async handler(args, ctx) {
      const config = currentConfig();
      const target = args?.trim();
      if (!target) {
        const net =
          activeMode === "allow-all"
            ? "network: on"
            : activeMode === "disabled"
              ? ""
              : `network: ${networkAllowed(config, activeMode) ? "on" : "off"}`;
        ctx.ui.notify(
          `Current mode: ${activeMode} ${net} — ${describeMode(config, activeMode)}`,
          "info",
        );
        return;
      }
      if (!(MODE_NAMES as readonly string[]).includes(target)) {
        ctx.ui.notify(
          `Unknown mode "${target}". Use: ${MODE_NAMES.join(" | ")}`,
          "error",
        );
        return;
      }
      await switchMode(target as ModeName, ctx);
    },
  });

  // -- Shortcut: cycle modes ----------------------------------------------------

  pi.registerShortcut(Key.ctrlShift("m"), {
    description: "Cycle sandbox mode (readonly → workspace-write → allow-all)",
    async handler(ctx) {
      if (activeMode === "disabled") {
        ctx.ui.notify(
          "pi-codex-modes is disabled (config.enabled=false or --no-codex-modes)",
          "warning",
        );
        return;
      }
      const currentIndex = CYCLED_MODES.indexOf(activeMode as ModeName);
      const next = CYCLED_MODES[(currentIndex + 1) % CYCLED_MODES.length]!;
      await switchMode(next, ctx);
    },
  });

  // -- System prompt: tell the agent the mode -----------------------------------

  pi.on("before_agent_start", async (event, _ctx) => {
    if (activeMode === "disabled") return {};
    const config = currentConfig();
    const net =
      activeMode === "allow-all"
        ? "on"
        : networkAllowed(config, activeMode)
          ? "on"
          : "off";
    const rules =
      activeMode === "readonly"
        ? "File writes are blocked. Reads are allowed except protected paths."
        : activeMode === "workspace-write"
          ? workspaceWriteRules(config)
          : "No restrictions.";
    const systemPrompt =
      event.systemPrompt +
      `\n\n## Sandbox Mode\n` +
      `Current mode: ${activeMode} (network: ${net}). ${rules}\n` +
      `Write-protected paths (readable, never writable): .git control plane, .pi, .codex, .agent.\n` +
      `Fully protected paths (unreadable and unwritable): ~/.ssh, ~/.aws, .env files, *.pem, *.key.\n` +
      `Bash commands run in an OS-level sandbox enforcing this mode. ` +
      `If a single command legitimately needs more access (e.g. network fetch, write outside workspace), ` +
      `set request_full_access: true in the bash tool call; the user approves it once and the mode stays unchanged.\n` +
      `The user switches modes with /mode; do not call /mode yourself.`;
    return { systemPrompt };
  });
}

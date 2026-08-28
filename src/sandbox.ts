import { existsSync } from "node:fs";
import { spawn } from "node:child_process";

import {
  SandboxManager,
  type SandboxRuntimeConfig,
} from "@carderne/sandbox-runtime";
import { canonicalTmp } from "./modes.ts";
import {
  getShellConfig,
  type BashOperations,
} from "@earendil-works/pi-coding-agent";

/** Working state of the OS-level bash sandbox. */
export interface SandboxState {
  initialized: boolean;
  lastConfigKey: string;
}

export function sandboxState(): SandboxState {
  return { initialized: false, lastConfigKey: "" };
}

/**
 * Re-initialize the sandbox for a new runtime config.
 * Resets first so proxy servers and seatbelt state don't leak across modes.
 */
export async function applySandboxConfig(
  state: SandboxState,
  config: SandboxRuntimeConfig,
): Promise<void> {
  try {
    await SandboxManager.reset();
  } catch {
    // ignore: reset best-effort before fresh init
  }
  await SandboxManager.initialize(config);
  state.initialized = true;
  state.lastConfigKey = JSON.stringify(config);
}

/**
 * BashOperations for sandboxed execution. Mirrors pi-sandbox's wiring:
 * wrapWithSandbox() produces the seatbelt/bwrap-wrapped command string, which
 * is then run through the user's shell.
 */
export function createSandboxedBashOps(
  shellPath?: string,
  sshProxy = true,
): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (!existsSync(cwd))
        throw new Error(`Working directory does not exist: ${cwd}`);

      const { shell, args } = getShellConfig(shellPath);

      // Sanitize the child environment: a dangling TMPDIR (e.g. /tmp/claude
      // surviving a reboot or an outer harness) makes tools like go fail with
      // "creating work dir: stat ... no such file or directory". Reset it to
      // the canonical sandbox temp dir when missing or invalid. When `env` is
      // undefined, spawn would inherit process.env (same disease) — always
      // build an explicit child env.
      const childEnv: NodeJS.ProcessEnv = { ...(env ?? process.env) };
      if (!childEnv.TMPDIR || !existsSync(childEnv.TMPDIR)) {
        childEnv.TMPDIR = canonicalTmp();
      }

      // OpenSSH does not honor ALL_PROXY. Install a shell function so ordinary
      // `ssh host` commands use the runtime's local SOCKS proxy (macOS builtin nc).
      const socksProxyPort = sshProxy
        ? SandboxManager.getSocksProxyPort()
        : undefined;
      const sshProxyCommand =
        process.platform === "darwin" && socksProxyPort !== undefined
          ? `ssh() { /usr/bin/ssh -o 'ProxyCommand=/usr/bin/nc -X 5 -x localhost:${socksProxyPort} %h %p' "$@"; }; `
          : "";
      const wrappedCommand = await SandboxManager.wrapWithSandbox(
        `${sshProxyCommand}${command}`,
        shell,
      );

      return new Promise((resolve, reject) => {
        const child = spawn(shell, [...args, wrappedCommand], {
          cwd,
          env: childEnv,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });

        let timedOut = false;
        let timeoutHandle: NodeJS.Timeout | undefined;

        const killProcessGroup = () => {
          if (!child.pid) return;
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        };

        if (timeout !== undefined && timeout > 0) {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            killProcessGroup();
          }, timeout * 1000);
        }

        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        child.on("error", (error) => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          reject(error);
        });

        signal?.addEventListener("abort", killProcessGroup, { once: true });
        child.on("close", (code) => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          signal?.removeEventListener("abort", killProcessGroup);
          SandboxManager.cleanupAfterCommand();

          if (signal?.aborted) reject(new Error("aborted"));
          else if (timedOut) reject(new Error(`timeout:${timeout}`));
          else resolve({ exitCode: code });
        });
      });
    },
  };
}

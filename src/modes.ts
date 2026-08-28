import type { SandboxRuntimeConfig } from "@carderne/sandbox-runtime";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  protectedPaths,
  readProtectedPaths,
  type PluginConfig,
} from "./config.ts";

/**
 * Canonical sandbox temp dir. On macOS /tmp is a symlink to /private/tmp and
 * Seatbelt matches real paths; sandbox-runtime's symlink-boundary check rejects
 * the bare "/tmp" resolution (its macOS special case only matches "/tmp/..."),
 * so the profile would carry a literal /tmp rule that never matches. We
 * canonicalize here instead. Falls back to the literal path on failure.
 */
export function canonicalTmp(): string {
  try {
    return realpathSync("/tmp");
  } catch {
    return "/tmp";
  }
}

/** Workspace root with symlinks resolved (falls back to the raw cwd). */
export function canonicalWorkspace(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

/**
 * Canonicalize configured extra writable dirs: expand `~`, resolve symlinks
 * so Seatbelt matches real paths, drop entries that fail to resolve.
 */
export function canonicalWritableDirs(
  entries: readonly string[],
): string[] {
  const result = new Set<string>();
  for (const raw of entries) {
    let p = raw;
    if (p === "~") p = homedir();
    else if (p.startsWith("~/")) p = join(homedir(), p.slice(2));
    try {
      result.add(realpathSync(p));
    } catch {
      // unresolvable entry: skip silently
    }
  }
  return [...result];
}

/**
 * Map a pi-codex-modes mode to a SandboxRuntimeConfig.
 *
 * sandbox-runtime semantics:
 * - Read:  deny-then-allow. `denyRead: []` = full read access.
 * - Write: allow-only. `allowWrite: []` = no writes.
 * - Network: allow-only. `allowedDomains: []` = offline, ["*"] = full network.
 */
export function buildRuntimeConfig(
        config: PluginConfig,
        mode: "readonly" | "workspace-write",
        cwd: string,
): SandboxRuntimeConfig {
        // Control-plane dirs (.git/.pi/.codex/.agent) are write-protected but
        // readable; secrets (~/.ssh, .env, *.pem, ...) are fully protected.
        const writeProtected = protectedPaths(config);
        const readProtected = readProtectedPaths(config);
        const networkOn = config.modes[mode].network;

        // Read semantics in sandbox-runtime are deny-then-allow (allowRead wins over
        // denyRead), so allowRead must stay empty. denyRead holds only the fully
        // protected paths (secrets); the metadata dirs stay readable everywhere.
        const filesystem: SandboxRuntimeConfig["filesystem"] =
                mode === "readonly"
                        ? {
                                  denyRead: readProtected,
                                  allowRead: [],
                                  allowWrite: [],
                                  denyWrite: [],
                          }
                        : {
                                  // workspace-write: writes in cwd + /tmp plus any
                                  // dirs listed in the config file (workspaceWrite.
                                  // extraWritableDirs), all canonicalized; denyWrite
                                  // wins over allowWrite, so protected paths stay
                                  // unwritable inside writable roots.
                                  denyRead: readProtected,
                                  allowRead: [],
                                  allowWrite: [
                                    canonicalWorkspace(cwd),
                                    canonicalTmp(),
                                    ...canonicalWritableDirs(
                                      config.workspaceWrite.extraWritableDirs,
                                    ),
                                  ],
                                  denyWrite: writeProtected,
                          };

        return {
                network: {
                        allowedDomains: networkOn ? ["*"] : [],
                        deniedDomains: [],
                        allowUnauthenticatedSocksProxy: false,
                },
                filesystem,
        };
}

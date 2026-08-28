import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type ModeName = "readonly" | "workspace-write" | "allow-all";

export const MODE_NAMES: readonly ModeName[] = [
  "readonly",
  "workspace-write",
  "allow-all",
];

/**
 * Per-mode settings.
 *
 * network: whether outbound network access is allowed in this mode.
 *   true  -> allowedDomains ["*"] (full network)
 *   false -> allowedDomains []    (OS-level network isolation)
 * `allow-all` ignores network (full access by definition).
 */
export interface ModeSettings {
  network: boolean;
}

export interface AutoReviewConfigFile {
  enabled?: boolean;
  provider?: string;
  model?: string;
  timeoutSeconds?: number;
  maxTranscriptChars?: number;
  policy?: string;
}

export interface AutoReviewConfig {
  enabled: boolean;
  provider: string;
  model: string;
  timeoutSeconds: number;
  maxTranscriptChars: number;
  policy: string;
}

/** Defaults applied when the config file does not specify an `autoReview` section. */
export const DEFAULT_AUTO_REVIEW: AutoReviewConfig = {
  enabled: false,
  provider: "local",
  model: "deepseek-v4-flash",
  timeoutSeconds: 30,
  maxTranscriptChars: 24_000,
  policy: "",
};

export interface PluginConfigFile {
  enabled?: boolean;
  defaultMode?: ModeName;
  /** Extra paths to append to the protected (force read-only / unreadable) list. */
  extraProtectedPaths?: string[];
  /** Extra writable directories for workspace-write mode (absolute or ~/ paths). */
  workspaceWrite?: {
    extraWritableDirs?: string[];
  };
  /** Model-based auto-review for `request_full_access` escalations. Defaults to disabled. */
  autoReview?: AutoReviewConfigFile;
  modes?: {
    readonly?: { network?: boolean };
    "workspace-write"?: { network?: boolean };
  };
}

export interface PluginConfig {
  enabled: boolean;
  defaultMode: ModeName;
  extraProtectedPaths: string[];
  workspaceWrite: { extraWritableDirs: string[] };
  autoReview: AutoReviewConfig;
  modes: Record<"readonly" | "workspace-write", ModeSettings>;
}

/**
 * Write-protected but readable paths: metadata & control-plane dirs.
 * Writes are blocked everywhere in sandboxed modes, but reading is
 * allowed (both at the OS layer and the tool layer).
 */
export const WRITE_PROTECTED_PATHS: readonly string[] = [
  ".git",
  "**/.git/**",
  ".pi",
  "**/.pi/**",
  ".codex",
  "**/.codex/**",
  ".agent",
  "**/.agent/**",
];

/**
 * Fully protected paths: unreadable AND unwritable (secrets, credentials,
 * private keys). Read access is blocked at both the OS and tool layers.
 */
export const READ_PROTECTED_PATHS: readonly string[] = [
  "~/.ssh",
  "~/.aws",
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
];

export function configFilePaths(cwd: string): {
  global: string;
  project: string;
} {
  return {
    global: join(getAgentDir(), "pi-codex-modes.json"),
    project: join(cwd, ".pi", "pi-codex-modes.json"),
  };
}

function readJsonFile(path: string): Partial<PluginConfigFile> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return undefined;
    return parsed as Partial<PluginConfigFile>;
  } catch {
    return undefined;
  }
}

function isModeName(value: unknown): value is ModeName {
  return (
    typeof value === "string" &&
    (MODE_NAMES as readonly string[]).includes(value)
  );
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

/**
 * Writable-dir entries from config files. Only absolute paths or `~`/`~/…`
 * are accepted: relative paths are ambiguous for global configs (they would
 * silently resolve against whichever project cwd is current) and are dropped.
 */
function writableDirs(value: unknown): string[] {
  const entries = stringArray(value) ?? [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (trimmed === "" || trimmed === "~" || trimmed.startsWith("~/")) {
      if (trimmed !== "" && !seen.has(trimmed)) {
        seen.add(trimmed);
        result.push(trimmed);
      }
      continue;
    }
    if (!trimmed.startsWith("/")) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value
    : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

/**
 * Merge global + project `autoReview` config, with project scalars winning
 * and validated defaults for anything unset or invalid.
 */
export function mergeAutoReview(
  global?: AutoReviewConfigFile,
  project?: AutoReviewConfigFile,
): AutoReviewConfig {
  return {
    enabled:
      project?.enabled ?? global?.enabled ?? DEFAULT_AUTO_REVIEW.enabled,
    provider:
      optionalString(project?.provider) ??
      optionalString(global?.provider) ??
      DEFAULT_AUTO_REVIEW.provider,
    model:
      optionalString(project?.model) ??
      optionalString(global?.model) ??
      DEFAULT_AUTO_REVIEW.model,
    timeoutSeconds:
      positiveNumber(project?.timeoutSeconds) ??
      positiveNumber(global?.timeoutSeconds) ??
      DEFAULT_AUTO_REVIEW.timeoutSeconds,
    maxTranscriptChars:
      positiveNumber(project?.maxTranscriptChars) ??
      positiveNumber(global?.maxTranscriptChars) ??
      DEFAULT_AUTO_REVIEW.maxTranscriptChars,
    policy:
      optionalString(project?.policy) ??
      optionalString(global?.policy) ??
      DEFAULT_AUTO_REVIEW.policy,
  };
}

export function loadConfig(cwd: string): PluginConfig {
  const paths = configFilePaths(cwd);
  const global = readJsonFile(paths.global);
  const project = readJsonFile(paths.project);

  const merged: PluginConfigFile = {
    enabled: project?.enabled ?? global?.enabled ?? true,
    defaultMode:
      project?.defaultMode ?? global?.defaultMode ?? "workspace-write",
    extraProtectedPaths: [
      ...(stringArray(global?.extraProtectedPaths) ?? []),
      ...(stringArray(project?.extraProtectedPaths) ?? []),
    ],
    workspaceWrite: {
      extraWritableDirs: [
        ...writableDirs(global?.workspaceWrite?.extraWritableDirs),
        ...writableDirs(project?.workspaceWrite?.extraWritableDirs),
      ],
    },
    modes: {
      readonly: {
        network:
          project?.modes?.readonly?.network ??
          global?.modes?.readonly?.network ??
          true,
      },
      "workspace-write": {
        network:
          project?.modes?.["workspace-write"]?.network ??
          global?.modes?.["workspace-write"]?.network ??
          true,
      },
    },
  };

  if (!isModeName(merged.defaultMode)) {
    merged.defaultMode = "workspace-write";
  }

  return {
    enabled: merged.enabled ?? true,
    defaultMode: merged.defaultMode,
    extraProtectedPaths: merged.extraProtectedPaths ?? [],
    workspaceWrite: {
      extraWritableDirs: merged.workspaceWrite?.extraWritableDirs ?? [],
    },
    autoReview: mergeAutoReview(global?.autoReview, project?.autoReview),
    modes: merged.modes as PluginConfig["modes"],
  };
}

export function networkAllowed(
  config: PluginConfig,
  mode: Exclude<ModeName, "allow-all">,
): boolean {
  return config.modes[mode].network;
}

/** All write-protected paths: readable metadata dirs + fully protected + user extras. */
export function protectedPaths(config: PluginConfig): string[] {
  return [
    ...new Set([
      ...WRITE_PROTECTED_PATHS,
      ...READ_PROTECTED_PATHS,
      ...config.extraProtectedPaths,
    ]),
  ];
}

/** Fully protected paths only: unreadable AND unwritable (secrets + user extras). */
export function readProtectedPaths(config: PluginConfig): string[] {
  return [
    ...new Set([...READ_PROTECTED_PATHS, ...config.extraProtectedPaths]),
  ];
}

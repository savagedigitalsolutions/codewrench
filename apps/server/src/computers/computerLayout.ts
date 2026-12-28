import { SHARED_BROWSER_AGENT_ID } from "@t3tools/contracts";
// @effect-diagnostics nodeBuiltinImport:off - pure path joins, used before any Effect runs.
import * as NodePath from "node:path";

/**
 * Names, folders and podman arguments for one agent's computer. Pure, so the security-relevant
 * flags are pinned by tests rather than assembled inline.
 */

export interface ComputerLayoutConfig {
  /** Holds one folder (ideally one ZFS dataset) per computer, each with a `home` inside. */
  readonly storageRoot: string;
  /** Holds one `<id>/run` socket folder per computer. Must be private to the server user. */
  readonly runRoot: string;
  readonly image: string;
  readonly cpus: number;
  readonly memory: string;
  /** Total RAM + swap limit (`--memory-swap`), capping swap bleed instead of Podman's 2x default. */
  readonly memorySwap?: string;
  /** The shared browser holds every thread's tabs and needs more RAM headroom than a single agent. */
  readonly sharedBrowserMemory?: string;
  readonly sharedBrowserMemorySwap?: string;
  readonly pidsLimit: number;
  /**
   * The shared browser's own limit. Every thread's tabs live in that one Chromium, and each tab
   * costs a renderer process with some 40 threads, so it needs more room than a one-agent computer.
   */
  readonly sharedBrowserPidsLimit: number;
}

export const CONTAINER_LABEL = "codewrench.computer";
export const AGENT_LABEL = "codewrench.computer.agent";
/** The pids limit a container was created with, so a stopped one on an older limit is replaced. */
export const PIDS_LABEL = "codewrench.computer.pids-limit";
/** The memory limit a container was created with, so a stopped one on an older limit is replaced. */
export const MEMORY_LABEL = "codewrench.computer.memory";
/** The memory+swap limit a container was created with, so a stopped one on an older limit is replaced. */
export const MEMORY_SWAP_LABEL = "codewrench.computer.memory-swap";
/** What every container got before the label existed. */
const UNLABELLED_PIDS_LIMIT = 1024;
const UNLABELLED_MEMORY = "4g";
const SOCKET_FILE = "computerd.sock";

/**
 * A computer's id: the agent id with anything podman or ZFS would reject turned into "-",
 * for example "grok-bot:1985cf03-…" becomes "grok-bot-1985cf03-…". It names the container,
 * the folders and the ZFS dataset the owner creates.
 */
export const computerIdFor = (agentId: string): string => {
  const slug = agentId.replace(/[^A-Za-z0-9_.-]/gu, "-").replace(/^[^A-Za-z0-9]+/u, "");
  if (slug.length === 0 || slug.length > 120) {
    throw new Error(`Agent id ${JSON.stringify(agentId)} cannot name a computer.`);
  }
  return slug;
};

/**
 * The agent id of the one computer whose browser every thread shares. It is not a secret scope:
 * `agentForThread` never returns it, so no thread's secrets are pooled by it.
 */
export { SHARED_BROWSER_AGENT_ID };
/** Where the shared computer's extra browser policy is mounted, read-only, over the image's own. */
const SHARED_POLICY_TARGET = "/etc/chromium/policies/managed/shared-browser.json";

/**
 * Gmail and local files are out of reach of the shared browser; the image's own policy still applies.
 * Missive is allowed since 2026-11-13: the owner unblocked it so agents can clean up and work the
 * shared inboxes.
 * Chromium draws its own toolbar pieces as `chrome://*.top-chrome` pages (the address bar's
 * suggestion list is `chrome://omnibox-popup.top-chrome`), so those stay allowed: blocking them
 * leaves Enter in the address bar doing nothing. Settings and every other `chrome://` page stay blocked.
 */
export const SHARED_BROWSER_POLICY = `${JSON.stringify(
  {
    URLBlocklist: [
      "mail.google.com",
      "inbox.google.com",
      "file://*",
      "chrome://*",
      "chrome-untrusted://*",
      "chrome-extension://*",
      "devtools://*",
      "view-source:*",
    ],
    URLAllowlist: ["chrome://omnibox-popup.top-chrome", "chrome://top-chrome"],
    RestoreOnStartup: 1,
  },
  null,
  2,
)}\n`;

/** The process and thread limit a computer should run with. */
export const pidsLimitFor = (config: ComputerLayoutConfig, agentId: string): number =>
  agentId === SHARED_BROWSER_AGENT_ID ? config.sharedBrowserPidsLimit : config.pidsLimit;

/** The limit a container was created with, read from its labels. */
export const createdPidsLimit = (
  labels: Readonly<Record<string, string>> | null | undefined,
): number => {
  const value = Number(labels?.[PIDS_LABEL]);
  return Number.isInteger(value) && value > 0 ? value : UNLABELLED_PIDS_LIMIT;
};

/** The memory limit a computer should run with. */
export const memoryFor = (config: ComputerLayoutConfig, agentId: string): string =>
  agentId === SHARED_BROWSER_AGENT_ID
    ? (config.sharedBrowserMemory ?? config.memory)
    : config.memory;

/** The memory+swap limit (`--memory-swap`) a computer should run with, if configured. */
export const memorySwapFor = (config: ComputerLayoutConfig, agentId: string): string | undefined =>
  agentId === SHARED_BROWSER_AGENT_ID
    ? (config.sharedBrowserMemorySwap ?? config.memorySwap)
    : config.memorySwap;

/** The memory limit a container was created with, read from its labels. */
export const createdMemory = (
  labels: Readonly<Record<string, string>> | null | undefined,
): string => labels?.[MEMORY_LABEL] || UNLABELLED_MEMORY;

/** The memory+swap limit a container was created with, read from its labels. */
export const createdMemorySwap = (
  labels: Readonly<Record<string, string>> | null | undefined,
): string | undefined => labels?.[MEMORY_SWAP_LABEL] || undefined;

export const containerNameFor = (computerId: string) => `codewrench-computer-${computerId}`;

export const computerPaths = (config: ComputerLayoutConfig, computerId: string) => {
  const root = NodePath.join(config.storageRoot, computerId);
  const runDir = NodePath.join(config.runRoot, computerId, "run");
  return {
    root,
    home: NodePath.join(root, "home"),
    runDir,
    socket: NodePath.join(runDir, SOCKET_FILE),
  };
};

/** `podman run` arguments. Every isolation flag here is a requirement, not a tuning knob. */
export const podmanRunArgs = (
  config: ComputerLayoutConfig,
  input: {
    readonly agentId: string;
    readonly computerId: string;
    /** A host file mounted as extra browser policy, for the shared computer. */
    readonly policyFile?: string;
  },
): ReadonlyArray<string> => {
  const paths = computerPaths(config, input.computerId);
  const pidsLimit = pidsLimitFor(config, input.agentId);
  const memory = memoryFor(config, input.agentId);
  const memorySwap = memorySwapFor(config, input.agentId);
  return [
    "run",
    "--detach",
    "--name",
    containerNameFor(input.computerId),
    "--label",
    `${CONTAINER_LABEL}=1`,
    "--label",
    `${AGENT_LABEL}=${input.agentId}`,
    "--label",
    `${PIDS_LABEL}=${pidsLimit}`,
    "--label",
    `${MEMORY_LABEL}=${memory}`,
    ...(memorySwap === undefined ? [] : ["--label", `${MEMORY_SWAP_LABEL}=${memorySwap}`]),
    // The shared computer keeps a fixed hostname: Chromium's profile lock names the host that
    // holds it, so a new container id would leave the signed-in profile looking busy.
    ...(input.agentId === SHARED_BROWSER_AGENT_ID
      ? ["--hostname", input.computerId.slice(0, 63)]
      : []),
    "--init",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,size=1g,mode=1777",
    "--shm-size=1g",
    "--cap-drop=all",
    "--security-opt=no-new-privileges",
    `--cpus=${config.cpus}`,
    `--memory=${memory}`,
    ...(memorySwap === undefined ? [] : [`--memory-swap=${memorySwap}`]),
    `--pids-limit=${pidsLimit}`,
    // Outbound only. No --publish: nothing on the host listens for this container.
    "--network=pasta",
    // The container's uid 1000 is the server user on the host, so home stays private to it.
    "--userns=keep-id:uid=1000,gid=1000",
    "--tz=local",
    "--volume",
    `${paths.home}:/home/agent:rw`,
    "--volume",
    `${paths.runDir}:/run/computer:rw`,
    ...(input.policyFile === undefined
      ? []
      : ["--volume", `${input.policyFile}:${SHARED_POLICY_TARGET}:ro`]),
    config.image,
  ];
};

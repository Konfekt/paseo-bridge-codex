import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
// FALLBACK: Paseo's daemon-control export pulls createRequire(import.meta.url)
// into its CommonJS plugin bundle. Import the pinned owning modules until that export is bundle-safe.
import { resolvePaseoHome } from "../node_modules/@getpaseo/server/dist/server/server/paseo-home.js";
import {
  getPidLockInfo,
  isPidLockOwnerRunning,
} from "../node_modules/@getpaseo/server/dist/server/server/pid-lock.js";
import type { AttachedAgent, DiscoveryClient } from "./discovery.js";
import { PLUGIN_ID, PROVIDER_ID } from "./ids.js";
import { warnTentativePaseo } from "./protocol.js";

const DIRECTORY_PAGE_SIZE = 200;
const MAX_DISCOVERED_SESSIONS = 200;
const CONNECTION_TIMEOUT_MS = 10_000;

/**
 * Pick how to reach the local Paseo host. Paseo 0.22 and newer admit the owner through a private
 * IPC endpoint; older hosts take the listen address plus the local credential file.
 */
export function paseoHostTarget(
  instance: { listen: string | null; ownerEndpoint?: string },
  paseoHome: string,
): { connection: string; legacyLocalCredential?: string } | null {
  const owner = instance.ownerEndpoint;
  if (owner) return { connection: owner.startsWith("\\\\.\\pipe\\") ? owner : `unix://${owner}` };
  if (!instance.listen) return null;
  const credential = readLegacyLocalCredential(paseoHome);
  return credential
    ? { connection: instance.listen, legacyLocalCredential: credential }
    : { connection: instance.listen };
}

function readLegacyLocalCredential(paseoHome: string): string | undefined {
  try {
    const token = readFileSync(join(paseoHome, "local-credential"), "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Connect to the local Paseo host. Paseo keeps a disconnected client's session for a reconnect
 * grace period, so a caller that reconnects repeatedly passes one stable `clientId`: the host then
 * resumes that session instead of retaining another one per connection.
 */
export async function connectPaseoHost(
  home?: string,
  signal?: AbortSignal,
  clientId: string = randomUUID(),
): Promise<{
  client: ReturnType<typeof createHostClient>;
  discovery: DiscoveryClient;
  close(): Promise<void>;
}> {
  const paseoHome = resolvePaseoHome(home ? { PASEO_HOME: home } : process.env);
  signal?.throwIfAborted();
  const instance = await getPidLockInfo(paseoHome);
  signal?.throwIfAborted();
  if (!instance || !isPidLockOwnerRunning(instance))
    throw new Error(`Paseo is not running for ${paseoHome}`);
  const target = paseoHostTarget(instance, paseoHome);
  if (!target) throw new Error(`Paseo is not ready for ${paseoHome}`);
  const client = createHostClient(target.connection, {
    clientId,
    clientType: "cli",
    ...(target.legacyLocalCredential
      ? { legacyLocalCredential: target.legacyLocalCredential }
      : {}),
    connectTimeoutMs: CONNECTION_TIMEOUT_MS,
    reconnect: { enabled: false },
  });
  const abort = () => {
    void client.close();
  };
  signal?.addEventListener("abort", abort, { once: true });
  const close = async () => {
    signal?.removeEventListener("abort", abort);
    await client.close();
  };
  try {
    await client.connect();
    signal?.throwIfAborted();
    warnTentativePaseo(client.getLastServerInfoMessage()?.version);
    return {
      client,
      close,
      discovery: {
        async warmProvider() {
          // Requesting the snapshot makes Paseo load stale provider entries, which
          // connects this provider's runtime and enables its session listing.
          const provider = (await client.getProvidersSnapshot()).entries.find(
            (entry) => entry.provider === PROVIDER_ID,
          );
          if (provider?.status === "error" || provider?.status === "unavailable")
            throw new Error(
              `Codex Terminal provider is ${provider.status}${provider.error ? `: ${provider.error}` : ""}`,
            );
        },
        async sessions() {
          const response = await client.fetchRecentProviderSessions({
            providers: [PROVIDER_ID],
            limit: MAX_DISCOVERED_SESSIONS,
          });
          const providerError = response.providerErrors?.find(
            (error) => error.provider === PROVIDER_ID,
          );
          if (providerError) throw new Error(providerError.message);
          if (response.entries.length >= MAX_DISCOVERED_SESSIONS)
            throw new Error(
              "Discovery session limit reached; refusing a potentially incomplete scan",
            );
          return response.entries;
        },
        async agents() {
          const agents: AttachedAgent[] = [];
          let cursor: string | undefined;
          while (true) {
            const response = await client.fetchAgents({
              filter: { includeArchived: true, includeBackground: true },
              page: { limit: DIRECTORY_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
            });
            agents.push(...response.entries.map((entry) => entry.agent));
            if (!response.pageInfo.hasMore) return agents;
            const nextCursor = response.pageInfo.nextCursor;
            if (!nextCursor || nextCursor === cursor)
              throw new Error("Paseo directory pagination did not advance");
            cursor = nextCursor;
          }
        },
        importSession: (session) =>
          client.importAgent({
            providerId: session.providerId,
            providerHandleId: session.providerHandleId,
            cwd: session.cwd,
            labels: { "bridge.owner": PLUGIN_ID },
          }),
        async load(agentId) {
          // Listing commands starts a stored agent's session on every supported host; since
          // Paseo 0.19 a timeline read is served from host-stored history without loading it.
          const { error } = await client.listCommands(agentId);
          if (error) throw new Error(error);
        },
        async activate(agentId) {
          await client.invokePluginRpc(PLUGIN_ID, "activate", { agentId });
        },
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

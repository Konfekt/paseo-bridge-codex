import { access } from "node:fs/promises";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  type ProviderCatalog,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderRegistration,
  requireProviderCapabilities,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { BRIDGE_COMMANDS } from "./commands.js";
import { errorMessage } from "./errors.js";
import { PROVIDER_ID } from "./ids.js";
import { readModelCatalog } from "./models.js";
import {
  CODEX_MIN_VERSION,
  cliVersion,
  codexHome,
  codexVersionRequirement,
  isSupportedCodexVersion,
  type pointerSchema,
  readPages,
  readPointer,
  threadSchema,
  userAgentVersion,
  warnTentativeCodex,
} from "./protocol.js";
import type { QuestionVisibility } from "./questions.js";
import { connectRpc, type RpcClient, RpcResponseError } from "./rpc.js";
import { AttachedThread } from "./thread.js";

export { PROVIDER_ID };
export const AGENT_ID_ENV = "PASEO_BRIDGE_CODEX_AGENT_ID";
export const CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.steer",
  "session.list",
  "session.persistence",
  "session.configure",
  "permission",
] as const;

const RECONNECT_DELAY_MS = 2_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const MAX_ATTACHMENTS = 128;
const ACTIVATION_ATTEMPTS = 10;
const ACTIVATION_RETRY_MS = 300;

export function createBridgeProvider(
  readHostTurn: (agentId: string) => Promise<string | null>,
  questionVisibility: QuestionVisibility,
  factory: typeof connectRpc = connectRpc,
): {
  registration: ProviderRegistration;
  activate(agentId: string): Promise<boolean>;
} {
  const attachments = new Map<string, AttachedThread>();
  return {
    registration: {
      id: PROVIDER_ID,
      label: "Codex Terminal",
      description: "Codex threads on the shared daemon, shared with the Codex terminal",
      command: ["codex"],
      async status({ launch }) {
        if (!launch)
          return {
            available: false,
            diagnostic: "Resolved Codex launch configuration is required",
          };
        try {
          const { stdout } = await execCommand(launch.command, [...launch.args, "--version"], {
            env: launch.env,
            timeout: 5000,
          });
          const version = cliVersion(stdout);
          if (!version || !isSupportedCodexVersion(version))
            return { available: false, diagnostic: codexVersionRequirement(stdout.trim()) };
          const warning = warnTentativeCodex("Codex CLI", version);
          return warning ? { available: true, diagnostic: warning } : { available: true };
        } catch (error) {
          return { available: false, diagnostic: errorMessage(error) };
        }
      },
      async connect(request) {
        if (!request.versions.includes(1)) throw new Error("Paseo provider protocol 1 is required");
        if (!request.launch) throw new Error("Resolved Codex launch configuration is required");
        const capabilities = negotiateProviderCapabilities(request.capabilities, CAPABILITIES);
        return connection(
          request.launch,
          capabilities,
          factory,
          attachments,
          readHostTurn,
          questionVisibility,
        );
      },
    },
    async activate(agentId) {
      const thread = attachments.get(agentId);
      if (!thread)
        throw new Error(
          "Codex attachment is not loaded; open the agent in Paseo before activation",
        );
      return thread.activate();
    },
  };
}

/** Start a thread for a new Paseo agent on the shared daemon, with the agent's choices. */
async function startThread(
  client: RpcClient,
  config: Extract<ProviderInput, { type: "session.open" }>["config"],
  home: string,
): Promise<{
  pointer: z.infer<typeof pointerSchema>;
  settings: { cwd: string; name: string | null; model: string | null; effort: string | null };
}> {
  const response = z
    .object({
      thread: threadSchema,
      model: z.string().nullish(),
      reasoningEffort: z.string().nullish(),
    })
    .parse(
      await client.request("thread/start", {
        cwd: config.cwd,
        ephemeral: !config.persist,
        ...(config.model ? { model: config.model } : {}),
        ...(config.systemPrompt ? { developerInstructions: config.systemPrompt } : {}),
      }),
    );
  const { thread } = response;
  if (config.thinkingOption)
    await client.request("thread/settings/update", {
      threadId: thread.id,
      effort: config.thinkingOption,
    });
  return {
    pointer: { version: 1, data: { threadId: thread.id, codexHome: home } },
    settings: {
      cwd: thread.cwd,
      name: thread.name ?? null,
      model: response.model || thread.model || null,
      effort: config.thinkingOption ?? response.reasoningEffort ?? thread.reasoningEffort ?? null,
    },
  };
}

async function activateWhenRegistered(thread: AttachedThread): Promise<void> {
  for (let attempt = 0; attempt < ACTIVATION_ATTEMPTS; attempt++) {
    try {
      await thread.activate();
      return;
    } catch {
      // Paseo may not have registered the agent yet; discovery activates it otherwise.
      await new Promise((resolve) => setTimeout(resolve, ACTIVATION_RETRY_MS));
    }
  }
}

function connection(
  launch: ProviderLaunch,
  capabilities: readonly string[],
  factory: typeof connectRpc,
  attachments: Map<string, AttachedThread>,
  readHostTurn: (agentId: string) => Promise<string | null>,
  questionVisibility: QuestionVisibility,
): ProviderConnection {
  const home = codexHome(launch);
  const sessions = new Map<string, AttachedThread>();
  const unreadableThreadWarnings = new Map<string, string>();
  const listeners = new Set<(event: ProviderEvent) => void>();
  let rpc: RpcClient | undefined;
  let connecting: Promise<RpcClient> | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelayMs = RECONNECT_DELAY_MS;
  let closed = false;
  const emit = (event: ProviderEvent) => {
    if (!closed) for (const listener of listeners) listener(event);
  };

  function scheduleReconnect(): void {
    if (closed || reconnectTimer || sessions.size === 0) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void (async () => {
        let client: RpcClient;
        try {
          client = await getRpc();
        } catch (error) {
          for (const thread of sessions.values()) thread.disconnect(new Error(errorMessage(error)));
          retryLater();
          return;
        }
        // One unresumable thread must not tear down the shared proxy for healthy attachments.
        let failed = false;
        for (const thread of [...sessions.values()]) {
          if (thread.connected || !sessions.has(thread.sessionId)) continue;
          try {
            await thread.reattach(client);
          } catch (error) {
            failed = true;
            thread.disconnect(new Error(errorMessage(error)));
          }
        }
        if (failed) retryLater();
        else retryDelayMs = RECONNECT_DELAY_MS;
      })();
    }, retryDelayMs);
  }

  function retryLater(): void {
    retryDelayMs = Math.min(retryDelayMs * 2, MAX_RECONNECT_DELAY_MS);
    scheduleReconnect();
  }

  async function getRpc(): Promise<RpcClient> {
    if (closed) throw new Error("Provider connection is closed");
    if (rpc) return rpc;
    if (connecting) return connecting;
    const pending = (async () => {
      const socket = join(home, "app-server-control", "app-server-control.sock");
      const client = await factory({
        ...launch,
        args: [...launch.args, "app-server", "proxy", "--sock", socket],
      }).catch(async (error: unknown) => {
        // `codex app-server proxy` never starts the daemon and reports only a missing file.
        if (await exists(socket)) throw error;
        throw new Error(
          `Codex's shared daemon is not running for CODEX_HOME ${home} (no socket at ${socket}). Start it with \`codex app-server daemon start\`, or by opening \`codex\` in a terminal, with the same CODEX_HOME, then retry.`,
          { cause: error },
        );
      });
      client.onMessage((event) => {
        try {
          for (const thread of sessions.values()) thread.accept(event);
        } catch (error) {
          for (const thread of sessions.values())
            thread.disconnect(new Error(`Invalid Codex event: ${errorMessage(error)}`));
          void client.close();
        }
      });
      client.onClose((error) => {
        if (rpc !== client) return;
        rpc = undefined;
        for (const thread of sessions.values()) thread.disconnect(error);
        scheduleReconnect();
      });
      try {
        const response = z.object({ userAgent: z.string() }).parse(
          await client.request("initialize", {
            clientInfo: { name: "paseo_bridge_codex", version: "0.1.0" },
            capabilities: { experimentalApi: true },
          }),
        );
        const daemonVersion = userAgentVersion(response.userAgent);
        if (!daemonVersion || !isSupportedCodexVersion(daemonVersion))
          throw new Error(
            `Shared Codex daemon must be ${CODEX_MIN_VERSION} or newer; received ${response.userAgent}`,
          );
        warnTentativeCodex("Shared Codex daemon", daemonVersion);
        await client.notify("initialized", {});
        if (closed) throw new Error("Provider closed during connection");
        rpc = client;
        return client;
      } catch (error) {
        await client.close();
        throw error;
      }
    })();
    connecting = pending;
    try {
      return await pending;
    } finally {
      if (connecting === pending) connecting = undefined;
    }
  }

  async function dispatch(input: ProviderInput): Promise<void> {
    requireProviderCapabilities(capabilities, input);
    if (input.type === "catalog") {
      let catalog: ProviderCatalog = { models: [], modes: [] };
      try {
        catalog = await readModelCatalog(await getRpc());
      } catch (error) {
        // A failed catalog marks the provider as failed in Paseo, which would stop discovery.
        console.warn(
          `Codex model list unavailable; offering no model choices: ${errorMessage(error)}`,
        );
      }
      emit({ type: "catalog", requestId: input.requestId, catalog });
    } else if (input.type === "sessions") {
      const client = await getRpc();
      const ids = new Set(await readPages(client, "thread/loaded/list", {}, z.string()));
      const stored = await readPages(
        client,
        "thread/list",
        {
          archived: false,
          sourceKinds: ["cli", "vscode"],
          sortKey: "updated_at",
          sortDirection: "desc",
          modelProviders: [],
          useStateDbOnly: true,
        },
        threadSchema,
      );
      const found = [];
      const candidates = stored.filter((saved) => ids.has(saved.id));
      const candidateIds = new Set(candidates.map((saved) => saved.id));
      for (const id of unreadableThreadWarnings.keys())
        if (!candidateIds.has(id)) unreadableThreadWarnings.delete(id);
      const readFailures: Error[] = [];
      let readableThreads = 0;
      for (const saved of candidates) {
        let snapshot: unknown;
        try {
          snapshot = await client.request("thread/read", {
            threadId: saved.id,
            includeTurns: false,
          });
        } catch (error) {
          // A loaded thread can disappear between the two listings and this read.
          // Codex rejects that read with -32600. Transport and protocol failures
          // must still fail the scan so a disconnected daemon is never an empty list.
          if (!(error instanceof RpcResponseError) || error.code !== -32600) throw error;
          const message = `Thread ${saved.id}: ${error.message}`;
          readFailures.push(new Error(message, { cause: error }));
          if (unreadableThreadWarnings.get(saved.id) !== message) {
            console.warn(`Codex discovery skipped an unreadable thread; will retry: ${message}`);
            unreadableThreadWarnings.set(saved.id, message);
          }
          continue;
        }
        const { thread } = z.object({ thread: threadSchema }).parse(snapshot);
        unreadableThreadWarnings.delete(saved.id);
        readableThreads++;
        const terminal =
          thread.source === "cli" ||
          (thread.source === "vscode" && thread.originator === "codex-tui");
        if (
          !terminal ||
          thread.parentThreadId !== null ||
          thread.ephemeral ||
          thread.canAcceptDirectInput !== true
        )
          continue;
        if (input.cwd && input.cwd !== thread.cwd) continue;
        // Unnamed threads carry an empty name or preview; fall back to the ID instead of a blank title.
        const title = thread.name || thread.preview || thread.id;
        if (
          input.query &&
          !`${title} ${thread.cwd}`.toLowerCase().includes(input.query.toLowerCase())
        )
          continue;
        found.push({
          persistence: { version: 1, data: { threadId: thread.id, codexHome: home } },
          cwd: thread.cwd,
          title,
          description: thread.preview,
          updatedAt: new Date(thread.updatedAt * 1000).toISOString(),
        });
      }
      if (readFailures.length && readableThreads === 0)
        throw new AggregateError(
          readFailures,
          `Codex discovery could not read any loaded thread: ${readFailures.map((error) => error.message).join("; ")}`,
        );
      found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      emit({
        type: "sessions",
        requestId: input.requestId,
        sessions: input.limit === undefined ? found : found.slice(0, input.limit),
      });
    } else if (input.type === "session.open") {
      if (sessions.size >= MAX_ATTACHMENTS)
        throw new Error(`Codex attachment limit exceeded (${MAX_ATTACHMENTS})`);
      if (sessions.has(input.sessionId)) throw new Error("Paseo session is already attached");
      const agentId = input.config.env[AGENT_ID_ENV];
      if (!agentId)
        throw new Error("Codex Terminal session-open hook did not supply the Paseo agent identity");
      const client = await getRpc();
      // A new agent created in Paseo starts its thread on the shared daemon, so the Codex
      // terminal can resume the same thread with `codex resume <id>` and both stay attached.
      const started = input.persistence ? undefined : await startThread(client, input.config, home);
      const created = started !== undefined;
      const pointer = started?.pointer ?? readPointer(input.persistence, home);
      if ([...sessions.values()].some((thread) => thread.threadId === pointer.data.threadId))
        throw new Error("Codex thread is already attached in this provider connection");
      const thread = new AttachedThread(
        input.sessionId,
        agentId,
        pointer.data.threadId,
        pointer,
        emit,
        readHostTurn,
        questionVisibility,
      );
      sessions.set(input.sessionId, thread);
      attachments.set(agentId, thread);
      emit({
        type: "session.opened",
        requestId: input.requestId,
        sessionId: input.sessionId,
        capabilities,
        restoration: "core",
        persistence: pointer,
        cwd: input.config.cwd,
      });
      emit({
        type: "session.commands",
        sessionId: input.sessionId,
        commands: [...BRIDGE_COMMANDS],
      });
      try {
        if (started) thread.attachStarted(client, started.settings);
        else await thread.hydrate(client);
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        // Imports are activated by discovery once Paseo registers them. A created agent is
        // already registered when its first prompt arrives; activate it without waiting a pass.
        if (created) void activateWhenRegistered(thread);
      } catch (error) {
        sessions.delete(input.sessionId);
        if (attachments.get(agentId) === thread) attachments.delete(agentId);
        await thread.close();
        throw error;
      }
    } else if ("sessionId" in input) {
      const thread = sessions.get(input.sessionId);
      if (!thread) throw new Error("Unknown Codex attachment");
      if (input.type === "session.close") {
        sessions.delete(input.sessionId);
        if (attachments.get(thread.agentId) === thread) attachments.delete(thread.agentId);
        await thread.close();
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
      } else if (input.type === "session.configure") {
        await thread.configure(input.changes);
        emit({ type: "request.completed", requestId: input.requestId });
      } else if (
        input.type === "session.prompt" ||
        input.type === "session.permission" ||
        input.type === "session.interrupt"
      ) {
        await thread.send(input);
        if (input.type === "session.interrupt")
          emit({ type: "request.completed", requestId: input.requestId });
      } else throw new Error(`Unsupported Codex Terminal operation: ${input.type}`);
    } else throw new Error(`Unsupported Codex Terminal operation: ${input.type}`);
  }

  return {
    version: 1,
    capabilities,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(input) {
      if (closed) throw new Error("Provider connection is closed");
      try {
        await dispatch(input);
      } catch (error) {
        if ("requestId" in input)
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: { message: errorMessage(error) },
          });
        else if (input.type === "session.prompt")
          emit({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: { type: "failed", error: { message: errorMessage(error) } },
          });
        else throw error;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      for (const thread of sessions.values()) {
        if (attachments.get(thread.agentId) === thread) attachments.delete(thread.agentId);
        thread.disconnect(new Error("Provider closed"));
        await thread.close();
      }
      sessions.clear();
      if (rpc) await rpc.close();
      if (connecting) await connecting.catch(() => undefined);
      listeners.clear();
    },
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

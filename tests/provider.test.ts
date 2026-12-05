import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ProviderEvent,
  ProviderInput,
  ProviderLaunch,
} from "@getpaseo/plugin/server/provider";
import { describe, expect, it, vi } from "vitest";
import { AGENT_ID_ENV, CAPABILITIES, createBridgeProvider } from "../src/provider.js";
import { hiddenQuestionLabel, type QuestionVisibility } from "../src/questions.js";
import { type RpcClient, type RpcMessage, RpcResponseError } from "../src/rpc.js";

const threadId = "019a0000-0000-7000-8000-000000000001";
const codexHome = "/tmp/bridge-test-home";
const visibleQuestions: QuestionVisibility = {
  read: async () => new Set<string>(),
  hide: async () => {
    throw new Error("Unexpected question Hide");
  },
};
const launch: ProviderLaunch = {
  command: "codex",
  args: [],
  env: { CODEX_HOME: codexHome },
};
const nativeThread = {
  id: threadId,
  cwd: "/tmp",
  source: "vscode",
  originator: "codex-tui",
  parentThreadId: null,
  ephemeral: false,
  canAcceptDirectInput: true,
  name: "Terminal task",
  preview: "hello",
  updatedAt: 1234,
  model: "terminal-model",
  reasoningEffort: "high",
  status: { type: "active" },
};

// Codex `model/list` entries: the picker uses the model slug, not the preset ID.
const codexModels = [
  {
    id: "preset-a",
    model: "gpt-a",
    displayName: "GPT A",
    description: "Default model",
    hidden: false,
    isDefault: true,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast" },
      { reasoningEffort: "medium", description: "Balanced" },
      { reasoningEffort: "xhigh", description: "Deepest" },
    ],
    futureField: { ignored: true },
  },
  {
    id: "preset-b",
    model: "gpt-b",
    displayName: "GPT B",
    description: "Alternative",
    hidden: false,
    isDefault: false,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: [{ reasoningEffort: "high", description: "Thorough" }],
  },
];

class NativeDaemon implements RpcClient {
  calls: Array<{ method: string; params: unknown }> = [];
  listeners = new Set<(message: RpcMessage) => void>();
  closedListeners = new Set<(error: Error) => void>();
  activeTurn: string | null = "native-turn";
  item = { id: "answer", type: "agentMessage", text: "Hello" };
  responses: unknown[] = [];
  onMessage(listener: (message: RpcMessage) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onClose(listener: (error: Error) => void) {
    this.closedListeners.add(listener);
    return () => this.closedListeners.delete(listener);
  }
  private closed = false;
  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closedListeners) listener(new Error("Proxy closed"));
  }
  async notify() {}
  async respond(id: string | number, result: unknown) {
    this.responses.push({ id, result });
  }
  emit(method: string, params: unknown, id?: string | number) {
    for (const listener of this.listeners)
      listener({ method, params, ...(id === undefined ? {} : { id }) });
  }
  async request(method: string, params: unknown): Promise<unknown> {
    this.calls.push({ method, params });
    switch (method) {
      case "initialize":
        return { userAgent: "codex/0.164.0" };
      case "thread/loaded/list":
        return { data: [threadId], nextCursor: null };
      case "thread/list":
        return { data: [nativeThread], nextCursor: null };
      case "thread/read":
        return { thread: nativeThread };
      case "thread/resume":
        return { thread: nativeThread };
      case "thread/turns/list":
        return {
          data: this.activeTurn
            ? [{ id: this.activeTurn, status: "inProgress", items: [], error: null }]
            : [],
          nextCursor: null,
        };
      case "thread/items/list":
        return {
          data: [
            { turnId: "native-turn", item: this.item, startedAtMs: 1234, completedAtMs: null },
          ],
          nextCursor: null,
        };
      case "turn/steer":
        return { turnId: this.activeTurn };
      case "turn/start":
        return { turn: { id: "remote-turn", status: "inProgress", items: [], error: null } };
      case "turn/interrupt":
        return {};
      case "thread/unsubscribe":
        return {};
      case "thread/settings/update":
        return {};
      case "thread/start":
        return { thread: { ...nativeThread, originator: "paseo_bridge_codex" } };
      case "model/list": {
        const page = (params as { cursor?: string | null }).cursor === "page-2" ? 1 : 0;
        return { data: [codexModels[page]], nextCursor: page === 0 ? "page-2" : null };
      }
      default:
        throw new Error(`Unexpected native method: ${method}`);
    }
  }
}

const open: Extract<ProviderInput, { type: "session.open" }> = {
  type: "session.open",
  requestId: "open",
  sessionId: "paseo-session",
  persistence: { version: 1, data: { threadId, codexHome } },
  history: "replay",
  config: {
    cwd: "/tmp",
    env: { [AGENT_ID_ENV]: "agent-1" },
    persist: true,
    settings: {},
    mcpServers: {},
    model: "paseo-default-must-not-override",
    systemPrompt: "not native",
  },
};

describe("shared-thread provider", () => {
  it("offers Codex's model list and applies a choice to the native thread", async () => {
    const daemon = new NativeDaemon();
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const configs = () =>
      events.flatMap((event) => (event.type === "session.config" ? [event.config] : []));
    try {
      expect(connection.capabilities).toContain("session.configure");
      await connection.send({ type: "catalog", requestId: "catalog", cwd: "/tmp" });
      const catalog = events.find((event) => event.type === "catalog");
      expect(catalog).toMatchObject({
        requestId: "catalog",
        catalog: {
          defaultModel: "gpt-a",
          models: [
            {
              id: "gpt-a",
              label: "GPT A",
              isDefault: true,
              defaultThinkingOptionId: "medium",
              thinkingOptions: [
                { id: "low", label: "Low", description: "Fast" },
                { id: "medium", label: "Medium", isDefault: true },
                { id: "xhigh", label: "Xhigh" },
              ],
            },
            { id: "gpt-b", label: "GPT B", defaultThinkingOptionId: "high" },
          ],
        },
      });
      expect(daemon.calls.find((call) => call.method === "model/list")?.params).toMatchObject({
        includeHidden: false,
      });

      await connection.send(open);
      await bridge.activate("agent-1");
      expect(configs().at(-1)).toMatchObject({ model: "terminal-model", thinkingOption: "high" });
      await connection.send({
        type: "session.configure",
        requestId: "configure",
        sessionId: open.sessionId,
        changes: { model: "gpt-b", thinkingOption: "high" },
      });
      expect(events.at(-1)).toEqual({ type: "request.completed", requestId: "configure" });
      expect(daemon.calls.at(-1)).toEqual({
        method: "thread/settings/update",
        params: { threadId, model: "gpt-b", effort: "high" },
      });
      expect(configs().at(-1)).toMatchObject({ model: "gpt-b", thinkingOption: "high" });

      // A choice made in the Codex terminal reaches Paseo too.
      daemon.emit("thread/settings/updated", {
        threadId,
        threadSettings: { model: "gpt-a", effort: "low", cwd: "/tmp" },
      });
      expect(configs().at(-1)).toMatchObject({ model: "gpt-a", thinkingOption: "low" });

      await connection.send({
        type: "session.configure",
        requestId: "mode",
        sessionId: open.sessionId,
        changes: { mode: "plan" },
      });
      expect(events.at(-1)).toMatchObject({ type: "request.failed", requestId: "mode" });
    } finally {
      await connection.close();
    }
  });

  it("starts a shared-daemon thread for an agent created in Paseo", async () => {
    const daemon = new NativeDaemon();
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      const { persistence: _none, ...created } = open;
      await connection.send({
        ...created,
        config: {
          ...open.config,
          model: "gpt-b",
          thinkingOption: "high",
          systemPrompt: "Be brief",
        },
      });
      expect(daemon.calls.find((call) => call.method === "thread/start")?.params).toEqual({
        cwd: "/tmp",
        ephemeral: false,
        model: "gpt-b",
        developerInstructions: "Be brief",
      });
      expect(daemon.calls).toContainEqual({
        method: "thread/settings/update",
        params: { threadId, effort: "high" },
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          persistence: { version: 1, data: { threadId, codexHome } },
        }),
      );
      expect(events).toContainEqual({
        type: "session.ready",
        requestId: "open",
        sessionId: open.sessionId,
      });
      // A fresh thread has no rollout to resume, so the start response is the snapshot.
      expect(daemon.calls.map((call) => call.method)).not.toContain("thread/resume");
      // Activated without a discovery pass.
      await vi.waitFor(async () => expect(await bridge.activate("agent-1")).toBe(false));
    } finally {
      await connection.close();
    }
  });

  it("settles the first turn of a created agent that finishes before activation", async () => {
    const daemon = new NativeDaemon();
    daemon.activeTurn = null;
    const originalRequest = daemon.request.bind(daemon);
    let finished = false;
    daemon.request = async (method, params) => {
      if (method === "thread/turns/list" && finished) {
        daemon.calls.push({ method, params });
        return {
          data: [{ id: "remote-turn", status: "completed", items: [], error: null }],
          nextCursor: null,
        };
      }
      const result = await originalRequest(method, params);
      if (method === "turn/start") {
        daemon.emit("turn/started", {
          threadId,
          turn: { id: "remote-turn", status: "inProgress", error: null },
        });
        finished = true;
        daemon.emit("turn/completed", {
          threadId,
          turn: { id: "remote-turn", status: "completed", error: null },
        });
      }
      return result;
    };
    // Paseo registers the agent only after its first prompt has already finished.
    let register!: () => void;
    const registered = new Promise<void>((resolve) => {
      register = resolve;
    });
    const bridge = createBridgeProvider(
      async () => null,
      { ...visibleQuestions, read: () => registered.then(() => new Set<string>()) },
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      const { persistence: _none, ...created } = open;
      await connection.send(created);
      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: {
          clientMessageId: "first",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Hello" }] },
        },
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          result: { type: "turn", turnId: "remote-turn" },
        }),
      );
      register();
      await vi.waitFor(() =>
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "session.turn",
            turnId: "remote-turn",
            state: "completed",
          }),
        ),
      );
    } finally {
      await connection.close();
    }
  });

  it("says when Codex's shared daemon is not running instead of a bare proxy error", async () => {
    const bridge = createBridgeProvider(
      async () => null,
      visibleQuestions,
      async () => {
        throw new Error("No such file or directory (os error 2)");
      },
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      const failed = JSON.stringify(events.find((event) => event.type === "request.failed"));
      expect(failed).toContain(`Codex's shared daemon is not running for CODEX_HOME ${codexHome}`);
      expect(failed).toContain("codex app-server daemon start");
    } finally {
      await connection.close();
    }
  });

  it("explains a thread another Codex process holds instead of Codex's bare writer error", async () => {
    const daemon = new NativeDaemon();
    const original = daemon.request.bind(daemon);
    daemon.request = async (method, params) => {
      if (method === "thread/resume")
        throw new RpcResponseError(-32600, `thread ${threadId} already has an active writer`);
      return original(method, params);
    };
    const bridge = createBridgeProvider(
      async () => null,
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      const failed = JSON.stringify(events.find((event) => event.type === "request.failed"));
      expect(failed).toContain(
        `Codex thread ${threadId} is open in another Codex process, not in the shared Codex daemon`,
      );
      expect(failed).toContain(`codex --remote unix:// resume ${threadId}`);
    } finally {
      await connection.close();
    }
  });

  it("attaches an imported thread without starting one or applying Paseo's defaults", async () => {
    const daemon = new NativeDaemon();
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    try {
      await connection.send(open);
      expect(daemon.calls.map((call) => call.method)).not.toContain("thread/start");
      expect(daemon.calls.map((call) => call.method)).not.toContain("thread/settings/update");
    } finally {
      await connection.close();
    }
  });

  it("keeps the provider usable with no model choices when Codex cannot list models", async () => {
    const daemon = new NativeDaemon();
    const original = daemon.request.bind(daemon);
    daemon.request = async (method, params) => {
      if (method === "model/list") throw new RpcResponseError(-32601, "Method not found");
      return original(method, params);
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({ type: "catalog", requestId: "catalog" });
      expect(events).toEqual([
        { type: "catalog", requestId: "catalog", catalog: { models: [], modes: [] } },
      ]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Codex model list unavailable"));
    } finally {
      warn.mockRestore();
      await connection.close();
    }
  });

  it("streams full historical payloads larger than its former snapshot budget and keeps live updates", async () => {
    const daemon = new NativeDaemon();
    const itemCount = 110;
    const payloadSizeBytes = 650 * 1024;
    const textFor = (index: number, changed = false) =>
      `${index}:${"x".repeat(payloadSizeBytes)}:${changed ? "changed" : "original"}`;
    const original = daemon.request.bind(daemon);
    let lastChanged = false;
    daemon.request = async (method, params) => {
      if (method !== "thread/items/list") return original(method, params);
      const { cursor, limit, turnId } = params as {
        cursor?: string;
        limit?: number;
        turnId?: string;
      };
      const indexes =
        turnId === "native-turn"
          ? [itemCount - 1]
          : Array.from({ length: itemCount }, (_, index) => index);
      const offset = Number(cursor ?? 0);
      const page = indexes.slice(offset, offset + Math.min(limit ?? 100, 10));
      return {
        data: page.map((index) => ({
          turnId: index === itemCount - 1 ? "native-turn" : "older-turn",
          item: {
            id: `large-message-${index}`,
            type: "agentMessage",
            text: textFor(index, lastChanged && index === itemCount - 1),
          },
          startedAtMs: 1234,
          completedAtMs: null,
        })),
        nextCursor: offset + page.length < indexes.length ? String(offset + page.length) : null,
      };
    };
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    let firstSeen = false;
    let lastSeen = false;
    let liveSeen = false;
    let openFailure: string | undefined;
    connection.onEvent((event) => {
      if (event.type === "request.failed") openFailure = event.error.message;
      if (event.type !== "timeline.item" || event.item.type !== "assistant_message") return;
      if (event.item.id === "large-message-0") {
        expect(event.item.text).toBe(textFor(0));
        firstSeen = true;
      }
      if (event.item.id === `large-message-${itemCount - 1}`) {
        expect(event.item.text).toBe(textFor(itemCount - 1, lastChanged));
        if (lastChanged) liveSeen = true;
        else lastSeen = true;
      }
    });
    try {
      await connection.send(open);
      expect(openFailure).toBeUndefined();
      await bridge.activate("agent-1");
      expect(firstSeen).toBe(true);
      expect(lastSeen).toBe(true);
      lastChanged = true;
      daemon.emit("item/completed", {
        threadId,
        turnId: "native-turn",
        itemId: `large-message-${itemCount - 1}`,
      });
      await vi.waitFor(() => expect(liveSeen).toBe(true));
    } finally {
      await connection.close();
    }
  });

  it("does not answer an async question in a newer turn admitted during the host lookup", async () => {
    const daemon = new NativeDaemon();
    daemon.item = {
      ...daemon.item,
      id: "async-question",
      text: "Choose",
      delivery: "async",
      questions: [{ title: "Choose", options: ["One", "Two"] }],
    } as typeof daemon.item;
    const readHostTurn = async () => {
      daemon.activeTurn = "newer-turn";
      daemon.emit("turn/completed", {
        threadId,
        turn: { id: "native-turn", status: "completed", error: null },
      });
      daemon.emit("turn/started", {
        threadId,
        turn: { id: "newer-turn", status: "inProgress", error: null },
      });
      return "newer-turn";
    };
    const bridge = createBridgeProvider(readHostTurn, visibleQuestions, async () => daemon);
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      await expect(
        connection.send({
          type: "session.permission",
          sessionId: open.sessionId,
          permissionId: "async-question",
          response: { behavior: "allow", updatedInput: { answers: { "Question 1": "One" } } },
        }),
      ).rejects.toThrow(/turn.*(differ|changed)|question.*no longer pending/i);
      expect(
        daemon.calls.some((call) => call.method === "turn/steer" || call.method === "turn/start"),
      ).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("retains unanswered fields and rejects a stale answer after another native client replies without a notification", async () => {
    const daemon = new NativeDaemon();
    const question = {
      id: "async-question",
      type: "agentMessage",
      delivery: "async",
      text: "Choose and explain",
      questions: [{ title: "Choose", options: ["One", "Two"] }, { title: "Explain" }],
    };
    const reply = (index: number, answer: string, target = question) => ({
      id: `${target.id}-reply-${index}`,
      type: "userMessage",
      content: [
        {
          type: "text",
          text: `<send_user_message_question_reply>\n${JSON.stringify([
            {
              answer,
              question: target.questions[index]?.title,
              questionItemId: JSON.stringify(["request_user_input_async", target.id, index]),
            },
          ])}\n</send_user_message_question_reply>`,
        },
      ],
    });
    const items = [question, reply(0, "One")];
    const original = daemon.request.bind(daemon);
    let holdNextRead = false;
    let releaseStaleRead: (() => void) | undefined;
    daemon.request = async (method, params) => {
      if (method !== "thread/items/list") return original(method, params);
      const result = {
        data: items.map((item) => ({
          turnId: "native-turn",
          item,
          startedAtMs: 1234,
          completedAtMs: null,
        })),
        nextCursor: null,
      };
      if (!holdNextRead) return result;
      holdNextRead = false;
      return new Promise((resolve) => {
        releaseStaleRead = () => resolve(result);
      });
    };
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      const pending = events.find((event) => event.type === "session.permission");
      expect(pending).toMatchObject({
        request: {
          id: "async-question",
          input: { questions: [{ header: "Question 2", question: "Explain" }] },
        },
      });
      if (pending?.type !== "session.permission") throw new Error("No pending question");
      expect(pending.request.input?.["questions"]).toHaveLength(1);
      const additionalQuestion = {
        ...question,
        id: "additional-question",
        text: "Another native question",
        questions: [{ title: "Continue?", options: ["Yes", "No"] }],
      };
      items.push(additionalQuestion);
      holdNextRead = true;
      daemon.emit("item/agentMessage/delta", {
        threadId,
        turnId: "native-turn",
        itemId: additionalQuestion.id,
        delta: " more context",
      });
      await vi.waitFor(() => expect(releaseStaleRead).toBeDefined());
      items.push(reply(0, "Yes", additionalQuestion));
      // This fresh read leaves the cached pending question unchanged, but must still
      // invalidate the older read containing an already answered additional question.
      await expect(
        connection.send({
          type: "session.permission",
          sessionId: open.sessionId,
          permissionId: "async-question",
          response: { behavior: "allow", updatedInput: { answers: {} } },
        }),
      ).rejects.toThrow("Answer Question 2 before submitting");
      const eventCountAfterFreshRead = events.length;
      // Activation is the public refresh barrier: it cannot finish before the older read.
      const refreshed = bridge.activate("agent-1");
      releaseStaleRead?.();
      await refreshed;
      expect(
        events
          .slice(eventCountAfterFreshRead)
          .filter((event) => event.type === "session.permission"),
      ).toEqual([]);
      items.push(reply(1, "Already answered in the terminal"));
      await expect(
        connection.send({
          type: "session.permission",
          sessionId: open.sessionId,
          permissionId: "async-question",
          response: {
            behavior: "allow",
            updatedInput: { answers: { "Question 2": "Stale Android answer" } },
          },
        }),
      ).rejects.toThrow("Question already answered in Codex");
      expect(
        daemon.calls.some((call) => call.method === "turn/steer" || call.method === "turn/start"),
      ).toBe(false);
      expect(events).toContainEqual({
        type: "session.permission_resolved",
        sessionId: open.sessionId,
        permissionId: "async-question",
      });
    } finally {
      releaseStaleRead?.();
      await connection.close();
    }
  });

  it("keeps a question on failed Hide and excludes it from an older scan after a saved Hide", async () => {
    const daemon = new NativeDaemon();
    const question = {
      id: "stale-question",
      type: "agentMessage",
      delivery: "async",
      text: "Handled elsewhere",
      questions: [{ title: "Continue?", options: ["Yes"] }],
    };
    const original = daemon.request.bind(daemon);
    let holdQuestionScan = false;
    let releaseScan: (() => void) | undefined;
    daemon.request = async (method, params) => {
      if (method !== "thread/items/list") return original(method, params);
      const result = {
        data: [
          { turnId: "native-turn", item: { ...question }, startedAtMs: 1234, completedAtMs: null },
        ],
        nextCursor: null,
      };
      if (holdQuestionScan && !(params as { turnId?: string }).turnId) {
        holdQuestionScan = false;
        return new Promise((resolve) => {
          releaseScan = () => resolve(result);
        });
      }
      return result;
    };
    const hide = vi
      .fn<QuestionVisibility["hide"]>()
      .mockRejectedValueOnce(new Error("Preference save failed"))
      .mockResolvedValue(undefined);
    const bridge = createBridgeProvider(
      async () => "native-turn",
      { ...visibleQuestions, hide },
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const hideInput = {
      type: "session.permission",
      sessionId: open.sessionId,
      permissionId: question.id,
      response: { behavior: "deny", message: "Dismissed by user" },
    } as const;
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.permission",
          request: expect.objectContaining({ id: question.id }),
        }),
      );
      await expect(connection.send(hideInput)).rejects.toThrow("Preference save failed");
      expect(events.some((event) => event.type === "session.permission_resolved")).toBe(false);

      holdQuestionScan = true;
      question.text += " updated context";
      daemon.emit("item/completed", { threadId, turnId: "native-turn", item: question });
      await vi.waitFor(() => expect(releaseScan).toBeDefined());
      await connection.send(hideInput);
      expect(events).toContainEqual({
        type: "session.permission_resolved",
        sessionId: open.sessionId,
        permissionId: question.id,
      });
      const afterHide = events.length;
      releaseScan?.();
      await bridge.activate("agent-1");
      expect(events.slice(afterHide).some((event) => event.type === "session.permission")).toBe(
        false,
      );
      expect(daemon.responses).toEqual([]);
    } finally {
      releaseScan?.();
      await connection.close();
    }
  });

  it("retains a saved Hide when reconnect finishes an older preference read", async () => {
    const first = new NativeDaemon();
    const recovered = new NativeDaemon();
    const question = {
      id: "async-question",
      type: "agentMessage",
      text: "Choose",
      delivery: "async",
      questions: [{ title: "Choose", options: ["One", "Two"] }],
    };
    first.item = { ...question } as typeof first.item;
    recovered.item = { ...question } as typeof recovered.item;
    let releaseHide: (() => void) | undefined;
    let releaseRead: ((hidden: ReadonlySet<string>) => void) | undefined;
    let readCount = 0;
    let connectionCount = 0;
    const bridge = createBridgeProvider(
      async () => "native-turn",
      {
        read: async () => {
          if (readCount++ === 0) return new Set<string>();
          return new Promise<ReadonlySet<string>>((resolve) => {
            releaseRead = resolve;
          });
        },
        hide: async () =>
          new Promise<void>((resolve) => {
            releaseHide = resolve;
          }),
      },
      async () => (connectionCount++ === 0 ? first : recovered),
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      const hiding = connection.send({
        type: "session.permission",
        sessionId: open.sessionId,
        permissionId: question.id,
        response: { behavior: "deny", message: "Dismissed by user" },
      });
      await vi.waitFor(() => expect(releaseHide).toBeDefined());
      await first.close();
      await vi.waitFor(() => expect(releaseRead).toBeDefined(), { timeout: 5000 });
      // Saving completes after the reconnect read captured the older preference set.
      releaseHide?.();
      await hiding;
      const afterHide = events.length;
      releaseRead?.(new Set());
      await vi.waitFor(
        () =>
          expect(events).toContainEqual(
            expect.objectContaining({
              type: "session.notice",
              notice: expect.objectContaining({ description: "Codex connection restored." }),
            }),
          ),
        { timeout: 5000 },
      );
      recovered.item.text = "The native question changed after reconnect";
      recovered.emit("item/completed", { threadId, turnId: "native-turn", itemId: question.id });
      await bridge.activate("agent-1");
      expect(
        events.slice(afterHide).filter((event) => event.type === "session.permission"),
      ).toEqual([]);
    } finally {
      releaseHide?.();
      releaseRead?.(new Set());
      await connection.close();
    }
  });

  it("opens hidden question history without consuming visible permission capacity", async () => {
    const daemon = new NativeDaemon();
    const questions = Array.from({ length: 130 }, (_, index) => ({
      id: index === 129 ? "visible-question" : `hidden-question-${index}`,
      type: "agentMessage",
      delivery: "async",
      text: `Question ${index}`,
      questions: [{ title: `Question ${index}`, options: ["Continue"] }],
    }));
    const hidden = new Set(
      questions.slice(0, 129).map((question) => hiddenQuestionLabel(question.id)),
    );
    const original = daemon.request.bind(daemon);
    daemon.request = async (method, params) => {
      if (method !== "thread/items/list") return original(method, params);
      const { cursor, limit } = params as { cursor?: string; limit: number };
      const offset = Number(cursor ?? 0);
      const page = questions.slice(offset, offset + limit);
      return {
        data: page.map((item) => ({
          turnId: "native-turn",
          item,
          startedAtMs: 1234,
          completedAtMs: null,
        })),
        nextCursor: offset + page.length < questions.length ? String(offset + page.length) : null,
      };
    };
    const bridge = createBridgeProvider(
      async () => "native-turn",
      { ...visibleQuestions, read: async () => hidden },
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      expect(events.find((event) => event.type === "request.failed")).toBeUndefined();
      await bridge.activate("agent-1");
      expect(events.filter((event) => event.type === "session.permission")).toEqual([
        expect.objectContaining({ request: expect.objectContaining({ id: "visible-question" }) }),
      ]);
    } finally {
      await connection.close();
    }
  });

  it("reconciles idle and closed thread notices using the native terminal outcome", async () => {
    const daemon = new NativeDaemon();
    let status = "inProgress";
    let currentTurn = "native-turn";
    const original = daemon.request.bind(daemon);
    daemon.request = async (method, params) => {
      if (method === "thread/read")
        return {
          thread: {
            ...nativeThread,
            status: {
              type:
                status === "inProgress"
                  ? "active"
                  : status === "interrupted"
                    ? "notLoaded"
                    : "idle",
            },
          },
        };
      if (method === "thread/turns/list")
        return { data: [{ id: currentTurn, status, error: null }], nextCursor: null };
      return original(method, params);
    };
    const bridge = createBridgeProvider(
      async () => currentTurn,
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      events.length = 0;
      status = "completed";
      daemon.emit("thread/status/changed", { threadId, status: { type: "idle" } });
      await vi.waitFor(() =>
        expect(events).toContainEqual({
          type: "session.turn",
          sessionId: open.sessionId,
          turnId: currentTurn,
          state: "completed",
        }),
      );

      currentTurn = "later-turn";
      status = "inProgress";
      daemon.emit("turn/started", {
        threadId,
        turn: { id: currentTurn, status, error: null },
      });
      status = "interrupted";
      daemon.emit("thread/closed", { threadId });
      await vi.waitFor(() =>
        expect(events).toContainEqual({
          type: "session.turn",
          sessionId: open.sessionId,
          turnId: currentTurn,
          state: "canceled",
        }),
      );
      expect(events.some((event) => event.type === "session.closed")).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("settles a previous turn without loading unrelated older turn history", async () => {
    const daemon = new NativeDaemon();
    const original = daemon.request.bind(daemon);
    let advanced = false;
    daemon.request = async (method, params) => {
      if (method !== "thread/turns/list" || !advanced) return original(method, params);
      const { cursor, limit } = params as { cursor?: string; limit: number };
      const offset = Number(cursor ?? 0);
      const turnCount = 10_002;
      const pageEnd = Math.min(offset + limit, turnCount);
      return {
        data: Array.from({ length: pageEnd - offset }, (_, index) => {
          const position = offset + index;
          return {
            id: position === 0 ? "later-turn" : position === 1 ? "native-turn" : `old-${position}`,
            status: position === 0 ? "inProgress" : "completed",
            error: null,
          };
        }),
        nextCursor: pageEnd < turnCount ? String(pageEnd) : null,
      };
    };
    const bridge = createBridgeProvider(
      async () => daemon.activeTurn,
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      events.length = 0;
      advanced = true;
      daemon.activeTurn = "later-turn";
      await expect(bridge.activate("agent-1")).resolves.toBe(false);
      expect(events.filter((event) => event.type === "session.turn")).toEqual([
        {
          type: "session.turn",
          sessionId: open.sessionId,
          turnId: "native-turn",
          state: "completed",
        },
        {
          type: "session.turn",
          sessionId: open.sessionId,
          turnId: "later-turn",
          state: "started",
        },
      ]);
    } finally {
      await connection.close();
    }
  });

  it("recovers every queued update after activation buffer exhaustion", async () => {
    const first = new NativeDaemon();
    const recovered = new NativeDaemon();
    const payloadSizeBytes = 5 * 1024 * 1024;
    const installHistory = (daemon: NativeDaemon, afterRecovery: boolean) => {
      const original = daemon.request.bind(daemon);
      daemon.request = async (method, params) => {
        if (method !== "thread/items/list") return original(method, params);
        const index = Number((params as { cursor?: string }).cursor ?? 0);
        return {
          data: [
            {
              turnId: "native-turn",
              item: {
                id: index === 0 ? "pending-a" : "pending-b",
                type: "agentMessage",
                text:
                  index === 0 && afterRecovery
                    ? "Latest A after recovery"
                    : (index === 0 ? "A" : "B").repeat(payloadSizeBytes),
              },
              startedAtMs: 1234,
              completedAtMs: null,
            },
          ],
          nextCursor: index === 0 ? "1" : null,
        };
      };
    };
    installHistory(recovered, true);
    let connectionCount = 0;
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => (connectionCount++ === 0 ? first : recovered),
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    let bufferExhausted = false;
    let restored = false;
    let latestASeen = false;
    let fullBSeen = false;
    connection.onEvent((event) => {
      if (event.type === "session.notice") {
        bufferExhausted ||=
          event.notice.description?.includes("activation update buffer exceeded") === true;
        restored ||= event.notice.description === "Codex connection restored.";
      }
      if (event.type !== "timeline.item" || event.item.type !== "assistant_message") return;
      if (event.item.id === "pending-a" && event.item.text === "Latest A after recovery")
        latestASeen = true;
      if (event.item.id === "pending-b") {
        expect(event.item.text).toBe("B".repeat(payloadSizeBytes));
        fullBSeen = true;
      }
    });
    try {
      await connection.send(open);
      // Updates arrive after opening but before the manager's activation handoff.
      installHistory(first, false);
      first.emit("item/completed", { threadId, turnId: "native-turn", itemId: "pending-a" });
      await vi.waitFor(() => expect(bufferExhausted).toBe(true));
      await vi.waitFor(() => expect(restored).toBe(true), { timeout: 5000 });
      await bridge.activate("agent-1");
      expect(latestASeen).toBe(true);
      expect(fullBSeen).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("reports missing native history without inventing a terminal turn", async () => {
    const daemon = new NativeDaemon();
    let reconnecting = false;
    let historyAvailable = false;
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => {
        if (!reconnecting) return daemon;
        const recovered = new NativeDaemon();
        const original = recovered.request.bind(recovered);
        recovered.request = async (method, params) => {
          if (method === "thread/turns/list")
            return {
              data: historyAvailable
                ? [{ id: "native-turn", status: "completed", error: null }]
                : [],
              nextCursor: null,
            };
          return original(method, params);
        };
        return recovered;
      },
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      events.length = 0;
      const original = daemon.request.bind(daemon);
      daemon.request = async (method, params) =>
        method === "thread/turns/list" ? { data: [], nextCursor: null } : original(method, params);
      await expect(bridge.activate("agent-1")).rejects.toThrow("outcome is unknown");
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.notice",
          notice: expect.objectContaining({
            severity: "warning",
            description: expect.stringContaining("outcome is unknown"),
          }),
        }),
      );
      expect(events.some((event) => event.type === "session.turn")).toBe(false);
      reconnecting = true;
      await daemon.close();
      await vi.waitFor(
        () =>
          expect(events).toContainEqual(
            expect.objectContaining({
              type: "session.notice",
              notice: expect.objectContaining({
                description: expect.stringContaining(
                  "Codex disconnected: Codex turn native-turn is missing",
                ),
              }),
            }),
          ),
        { timeout: 5000 },
      );
      historyAvailable = true;
      await vi.waitFor(
        () =>
          expect(events).toContainEqual({
            type: "session.turn",
            sessionId: open.sessionId,
            turnId: "native-turn",
            state: "completed",
          }),
        { timeout: 6000 },
      );
    } finally {
      await connection.close();
    }
  });

  it("keeps a newer turn steerable when an older reconciliation response arrives", async () => {
    const daemon = new NativeDaemon();
    const bridge = createBridgeProvider(
      async () => daemon.activeTurn,
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      events.length = 0;
      const original = daemon.request.bind(daemon);
      daemon.request = async (method, params) => {
        if (method === "thread/turns/list") {
          daemon.activeTurn = "newer-turn";
          daemon.emit("turn/completed", {
            threadId,
            turn: { id: "native-turn", status: "completed", error: null },
          });
          daemon.emit("turn/started", {
            threadId,
            turn: { id: "newer-turn", status: "inProgress", error: null },
          });
          return {
            data: [{ id: "native-turn", status: "completed", error: null }],
            nextCursor: null,
          };
        }
        return original(method, params);
      };
      await bridge.activate("agent-1");
      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: {
          clientMessageId: "newer-steer",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "Continue the new turn" }] },
        },
      });
      expect(
        events
          .filter((event) => event.type === "session.turn")
          .map((event) => [event.turnId, event.state]),
      ).toEqual([
        ["native-turn", "completed"],
        ["newer-turn", "started"],
      ]);
      expect(daemon.calls).toContainEqual({
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: "newer-turn",
          clientUserMessageId: "newer-steer",
          input: [{ type: "text", text: "Continue the new turn", text_elements: [] }],
        },
      });
    } finally {
      await connection.close();
    }
  });

  it("blocks activation and prompts until reconnect reconciliation finishes", async () => {
    const first = new NativeDaemon();
    const recovered = new NativeDaemon();
    const original = recovered.request.bind(recovered);
    let turnReads = 0;
    let release: (() => void) | undefined;
    recovered.request = async (method, params) => {
      if (method === "thread/turns/list") {
        turnReads++;
        if (turnReads === 2)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return {
          data: [{ id: "native-turn", status: "completed", error: null }],
          nextCursor: null,
        };
      }
      return original(method, params);
    };
    let reconnecting = false;
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => (reconnecting ? recovered : first),
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      events.length = 0;
      reconnecting = true;
      await first.close();
      await vi.waitFor(() => expect(release).toBeDefined(), { timeout: 5000 });
      await expect(bridge.activate("agent-1")).rejects.toThrow("synchronizing");
      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: {
          clientMessageId: "during-reconnect",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Continue" }] },
        },
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          result: {
            type: "failed",
            error: {
              message: "Codex attachment is disconnected or synchronizing; operation was not sent",
            },
          },
        }),
      );
      release?.();
      await vi.waitFor(() =>
        expect(events.filter((event) => event.type === "session.turn")).toEqual([
          {
            type: "session.turn",
            sessionId: open.sessionId,
            turnId: "native-turn",
            state: "completed",
          },
        ]),
      );
    } finally {
      release?.();
      await connection.close();
    }
  });

  it("keeps a healthy attachment steerable when another thread has missing history", async () => {
    const daemon = new NativeDaemon();
    let missingHistory = false;
    const original = daemon.request.bind(daemon);
    daemon.request = async (method, params) => {
      const requestedId = (params as { threadId?: string }).threadId;
      if (method === "thread/resume" || method === "thread/read")
        return { thread: { ...nativeThread, id: requestedId } };
      if (method === "thread/turns/list" && requestedId === threadId && missingHistory)
        return { data: [], nextCursor: null };
      return original(method, params);
    };
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      await connection.send({
        ...open,
        requestId: "open-healthy",
        sessionId: "healthy-session",
        persistence: {
          version: 1,
          data: { threadId: "healthy-thread", codexHome },
        },
        config: { ...open.config, env: { [AGENT_ID_ENV]: "healthy-agent" } },
      });
      await bridge.activate("healthy-agent");
      missingHistory = true;
      await expect(bridge.activate("agent-1")).rejects.toThrow("outcome is unknown");
      await connection.send({
        type: "session.prompt",
        sessionId: "healthy-session",
        prompt: {
          clientMessageId: "healthy-steer",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "Continue" }] },
        },
      });
      expect(events).toContainEqual({
        type: "session.prompt_result",
        sessionId: "healthy-session",
        clientMessageId: "healthy-steer",
        result: { type: "steer", turnId: "native-turn" },
      });
    } finally {
      await connection.close();
    }
  });

  it("does not revive a disconnected turn when a later native turn completes during reattachment", async () => {
    const first = new NativeDaemon();
    const recovered = new NativeDaemon();
    const original = recovered.request.bind(recovered);
    recovered.request = async (method, params) => {
      if (method === "thread/turns/list") {
        if ((params as { limit: number }).limit === 1) {
          recovered.emit("turn/completed", {
            threadId,
            turn: { id: "later-turn", status: "completed", error: null },
          });
          return {
            data: [{ id: "later-turn", status: "inProgress", error: null }],
            nextCursor: null,
          };
        }
        return {
          data: [
            { id: "later-turn", status: "completed", error: null },
            { id: "native-turn", status: "completed", error: null },
          ],
          nextCursor: null,
        };
      }
      return original(method, params);
    };
    const factory = vi.fn(async () => (factory.mock.calls.length === 1 ? first : recovered));
    const bridge = createBridgeProvider(async () => null, visibleQuestions, factory);
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      events.length = 0;
      await first.close();
      await vi.waitFor(
        () =>
          expect(events).toContainEqual(
            expect.objectContaining({
              type: "session.notice",
              notice: expect.objectContaining({ description: "Codex connection restored." }),
            }),
          ),
        { timeout: 5000 },
      );
      expect(events.filter((event) => event.type === "session.turn")).toEqual([
        {
          type: "session.turn",
          sessionId: open.sessionId,
          turnId: "native-turn",
          state: "completed",
        },
      ]);
      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: {
          clientMessageId: "after-recovery",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Next" }] },
        },
      });
      expect(recovered.calls.some((call) => call.method === "turn/start")).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("rejects a stale Paseo steering admission before mutating a newer native turn", async () => {
    const daemon = new NativeDaemon();
    const readHostTurn = vi.fn(async () => "native-turn");
    const bridge = createBridgeProvider(readHostTurn, visibleQuestions, async () => daemon);
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      // The host holds its admission for T1 while newer native events reach the plugin.
      daemon.activeTurn = "newer-turn";
      daemon.emit("turn/completed", {
        threadId,
        turn: { id: "native-turn", status: "completed", error: null },
      });
      daemon.emit("turn/started", {
        threadId,
        turn: { id: "newer-turn", status: "inProgress", error: null },
      });
      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: {
          clientMessageId: "stale-steer",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "For the old turn only" }] },
        },
      });
      expect(
        daemon.calls.some((call) => call.method === "turn/steer" || call.method === "turn/start"),
      ).toBe(false);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          result: {
            type: "failed",
            error: { message: "Paseo and Codex active turns differ; steering was not sent" },
          },
        }),
      );
      expect(readHostTurn).toHaveBeenCalledWith("agent-1");
    } finally {
      await connection.close();
    }
  });

  it("reconnects healthy attachments when another thread cannot be resumed", async () => {
    const healthyOpen = {
      ...open,
      requestId: "open-healthy",
      sessionId: "healthy-session",
      persistence: { version: 1, data: { threadId: "healthy-thread", codexHome } },
      config: { ...open.config, env: { [AGENT_ID_ENV]: "healthy-agent" } },
    } satisfies typeof open;
    const daemonFor = (resumeFails: boolean) => {
      const daemon = new NativeDaemon();
      const original = daemon.request.bind(daemon);
      daemon.request = async (method, params) => {
        const requestedId = (params as { threadId?: string }).threadId;
        if (method === "thread/resume" && resumeFails && requestedId === threadId)
          throw new Error("RPC error -32600: no rollout found");
        if (method === "thread/resume" || method === "thread/read")
          return { thread: { ...nativeThread, id: requestedId } };
        return original(method, params);
      };
      return daemon;
    };
    const first = daemonFor(false);
    const recovered = daemonFor(true);
    const factory = vi.fn(async () => (factory.mock.calls.length === 1 ? first : recovered));
    const bridge = createBridgeProvider(async () => "native-turn", visibleQuestions, factory);
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const recoveredClose = vi.spyOn(recovered, "close");
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      await connection.send(healthyOpen);
      await bridge.activate("healthy-agent");
      await first.close();
      await vi.waitFor(
        () =>
          expect(events).toContainEqual({
            type: "session.notice",
            sessionId: "healthy-session",
            notice: expect.objectContaining({ description: "Codex connection restored." }),
          }),
        { timeout: 5000 },
      );
      expect(recoveredClose).not.toHaveBeenCalled();
      await connection.send({
        type: "session.prompt",
        sessionId: "healthy-session",
        prompt: {
          clientMessageId: "after-reconnect",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "Continue" }] },
        },
      });
      expect(events).toContainEqual({
        type: "session.prompt_result",
        sessionId: "healthy-session",
        clientMessageId: "after-reconnect",
        result: { type: "steer", turnId: "native-turn" },
      });
      expect(events).toContainEqual({
        type: "session.notice",
        sessionId: open.sessionId,
        notice: expect.objectContaining({
          description: expect.stringContaining("no rollout found"),
        }),
      });
    } finally {
      await connection.close();
    }
  });

  it("tolerates unaddressed, unknown and malformed native messages without dropping the proxy", async () => {
    const daemon = new NativeDaemon();
    const close = vi.spyOn(daemon, "close");
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      // A global notification without params, a status type from a newer Codex, and an
      // approval whose shape this bridge does not understand.
      daemon.emit("account/updated", undefined);
      daemon.emit("thread/status/changed", { threadId, status: { type: "suspended" } });
      daemon.emit(
        "item/commandExecution/requestApproval",
        { threadId, turnId: "native-turn", availableDecisions: "accept" },
        "odd-approval",
      );
      expect(close).not.toHaveBeenCalled();
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.notice",
          notice: expect.objectContaining({ id: "terminal-request" }),
        }),
      );
      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: {
          clientMessageId: "still-attached",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "Continue" }] },
        },
      });
      expect(events).toContainEqual({
        type: "session.prompt_result",
        sessionId: open.sessionId,
        clientMessageId: "still-attached",
        result: { type: "steer", turnId: "native-turn" },
      });
    } finally {
      await connection.close();
    }
  });

  it("closes a session even when Codex rejects the unsubscribe", async () => {
    const daemon = new NativeDaemon();
    const original = daemon.request.bind(daemon);
    daemon.request = async (method, params) => {
      if (method === "thread/unsubscribe") throw new Error("RPC error -32600: thread not loaded");
      return original(method, params);
    };
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await connection.send(open);
      await connection.send({
        type: "session.close",
        requestId: "close",
        sessionId: open.sessionId,
      });
      expect(events).toContainEqual({ type: "session.closed", sessionId: open.sessionId });
      expect(events).toContainEqual({ type: "request.completed", requestId: "close" });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("unsubscribe failed"),
        "RPC error -32600: thread not loaded",
      );
    } finally {
      warn.mockRestore();
      await connection.close();
    }
  });

  it("recovers snapshot failures through a new proxy without replaying mutations", async () => {
    const first = new NativeDaemon();
    const recovered = new NativeDaemon();
    recovered.item.text = "Recovered output";
    const factory = vi.fn(async () => (factory.mock.calls.length === 1 ? first : recovered));
    const bridge = createBridgeProvider(async () => "native-turn", visibleQuestions, factory);
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      const original = first.request.bind(first);
      first.request = async (method, params) => {
        if (method === "thread/items/list") throw new Error("Snapshot response lost");
        if (method === "turn/steer") throw new Error("Mutation outcome unknown");
        return original(method, params);
      };
      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: {
          clientMessageId: "uncertain",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "Do this once" }] },
        },
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          result: expect.objectContaining({ type: "failed" }),
        }),
      );
      first.emit("item/agentMessage/delta", {
        threadId,
        turnId: "native-turn",
        itemId: "answer",
        delta: " changed",
      });
      await vi.waitFor(
        () =>
          expect(events).toContainEqual(
            expect.objectContaining({
              type: "timeline.item",
              item: expect.objectContaining({ text: "Recovered output" }),
            }),
          ),
        { timeout: 5000 },
      );
      expect(factory).toHaveBeenCalledTimes(2);
      expect(
        recovered.calls.some(
          (call) => call.method === "turn/steer" || call.method === "turn/start",
        ),
      ).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("does not overwrite a newer native completion with a stale bootstrap response", async () => {
    const daemon = new NativeDaemon();
    const original = daemon.request.bind(daemon);
    daemon.request = async (method, params) => {
      const result = await original(method, params);
      if (method === "thread/turns/list")
        daemon.emit("turn/completed", {
          threadId,
          turn: { id: "native-turn", status: "completed", error: null },
        });
      return result;
    };
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      expect(
        events.some((event) => event.type === "session.turn" && event.state === "started"),
      ).toBe(false);
      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: {
          clientMessageId: "after-bootstrap",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Next" }] },
        },
      });
      expect(daemon.calls.some((call) => call.method === "turn/start")).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("publishes the latest native snapshot when output arrives during an earlier read", async () => {
    const daemon = new NativeDaemon();
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      const original = daemon.request.bind(daemon);
      let release: ((value: unknown) => void) | undefined;
      let held = false;
      daemon.request = async (method, params) => {
        if (method === "thread/items/list" && !held) {
          held = true;
          return new Promise((resolve) => {
            release = resolve;
          });
        }
        return original(method, params);
      };
      daemon.emit("item/agentMessage/delta", {
        threadId,
        turnId: "native-turn",
        itemId: "answer",
        delta: " A",
      });
      await vi.waitFor(() => expect(release).toBeDefined());
      daemon.item.text = "Hello B";
      daemon.emit("item/agentMessage/delta", {
        threadId,
        turnId: "native-turn",
        itemId: "answer",
        delta: " B",
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      release?.({
        data: [
          {
            turnId: "native-turn",
            item: { ...daemon.item, text: "Hello A" },
            startedAtMs: 1234,
            completedAtMs: null,
          },
        ],
        nextCursor: null,
      });
      await vi.waitFor(() =>
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "timeline.item",
            item: expect.objectContaining({ text: "Hello B" }),
          }),
        ),
      );
    } finally {
      await connection.close();
    }
  });

  it("offers only persisted, loaded terminal roots without importing empty start screens or editor threads", async () => {
    const daemon = new NativeDaemon();
    const original = daemon.request.bind(daemon);
    daemon.request = async (method, params) => {
      if (method === "thread/loaded/list")
        return { data: [threadId, "unsaved", "editor", "child", "ephemeral"], nextCursor: null };
      if (method === "thread/list")
        return {
          data: [
            nativeThread,
            { ...nativeThread, id: "editor", originator: "vscode-extension" },
            { ...nativeThread, id: "child", parentThreadId: threadId },
            { ...nativeThread, id: "ephemeral", ephemeral: true },
          ],
          nextCursor: null,
        };
      if (method === "thread/read") {
        const id = (params as { threadId: string }).threadId;
        return {
          thread: {
            ...nativeThread,
            id,
            originator: id === "editor" ? "vscode-extension" : "codex-tui",
            parentThreadId: id === "child" ? threadId : null,
            ephemeral: id === "ephemeral",
          },
        };
      }
      return original(method, params);
    };
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({ type: "sessions", requestId: "list" });
      const result = events.find((event) => event.type === "sessions");
      expect(result?.sessions.map((session) => session.persistence)).toEqual([open.persistence]);
      expect(daemon.calls.some((call) => call.method === "thread/resume")).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("lists healthy terminal threads when another thread disappears during discovery and retries it later", async () => {
    const daemon = new NativeDaemon();
    const original = daemon.request.bind(daemon);
    const unavailable = { ...nativeThread, id: "disappearing-thread" };
    let readable = false;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    daemon.request = async (method, params) => {
      if (method === "thread/loaded/list")
        return { data: [unavailable.id, threadId], nextCursor: null };
      if (method === "thread/list") return { data: [unavailable, nativeThread], nextCursor: null };
      if (
        method === "thread/read" &&
        (params as { threadId: string }).threadId === unavailable.id
      ) {
        if (!readable) throw new RpcResponseError(-32600, `thread not loaded: ${unavailable.id}`);
        return { thread: unavailable };
      }
      return original(method, params);
    };
    const bridge = createBridgeProvider(
      async () => null,
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      for (const requestId of ["first", "retry"]) {
        await connection.send({ type: "sessions", requestId });
        const result = events.find(
          (event) => event.type === "sessions" && event.requestId === requestId,
        );
        expect(
          result?.type === "sessions" && result.sessions.map((session) => session.persistence),
        ).toEqual([open.persistence]);
      }
      expect(events.some((event) => event.type === "request.failed")).toBe(false);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("thread not loaded: disappearing-thread"),
      );
      readable = true;
      await connection.send({ type: "sessions", requestId: "recovered" });
      const recovered = events.find(
        (event) => event.type === "sessions" && event.requestId === "recovered",
      );
      expect(
        recovered?.type === "sessions" && recovered.sessions.map((session) => session.persistence),
      ).toEqual([
        { ...open.persistence, data: { threadId: unavailable.id, codexHome } },
        open.persistence,
      ]);
      expect(daemon.calls.some((call) => call.method === "thread/resume")).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it.each([
    new Error("RPC WebSocket closed (code 1006)"),
    new RpcResponseError(-32601, "Method not found"),
    new RpcResponseError(-32602, "Invalid params"),
  ])("fails discovery visibly for transport or protocol failure: %s", async (failure) => {
    const daemon = new NativeDaemon();
    const original = daemon.request.bind(daemon);
    daemon.request = async (method, params) => {
      if (method === "thread/read") throw failure;
      return original(method, params);
    };
    const bridge = createBridgeProvider(
      async () => null,
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({ type: "sessions", requestId: "failed" });
      expect(events).toEqual([
        { type: "request.failed", requestId: "failed", error: { message: failure.message } },
      ]);
    } finally {
      await connection.close();
    }
  });

  it("reports an all-rejected native thread listing instead of claiming no sessions exist", async () => {
    const daemon = new NativeDaemon();
    const original = daemon.request.bind(daemon);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    daemon.request = async (method, params) => {
      if (method === "thread/read") throw new RpcResponseError(-32600, "native read unavailable");
      return original(method, params);
    };
    const bridge = createBridgeProvider(
      async () => null,
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({ type: "sessions", requestId: "failed" });
      expect(events).toEqual([
        {
          type: "request.failed",
          requestId: "failed",
          error: {
            message: expect.stringContaining(
              `Thread ${threadId}: RPC error -32600: native read unavailable`,
            ),
          },
        },
      ]);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      await connection.close();
    }
  });

  it("titles unnamed threads with their preview, or their ID when the preview is empty", async () => {
    const titles = async (thread: Record<string, unknown>) => {
      const daemon = new NativeDaemon();
      const original = daemon.request.bind(daemon);
      daemon.request = async (method, params) => {
        if (method === "thread/list") return { data: [thread], nextCursor: null };
        if (method === "thread/read") return { thread };
        return original(method, params);
      };
      const bridge = createBridgeProvider(
        async () => null,
        visibleQuestions,
        async () => daemon,
      );
      const connection = await bridge.registration.connect({
        versions: [1],
        capabilities: [...CAPABILITIES],
        launch,
      });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        await connection.send({ type: "sessions", requestId: "list" });
        const result = events.find((event) => event.type === "sessions");
        return result?.sessions.map((session) => session.title);
      } finally {
        await connection.close();
      }
    };
    expect(await titles({ ...nativeThread, name: null })).toEqual(["hello"]);
    expect(await titles({ ...nativeThread, name: "", preview: "" })).toEqual([threadId]);
  });

  it("lists terminal threads from verified and newer Codex daemons and rejects older releases", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const listWith = async (userAgent: string) => {
      const daemon = new NativeDaemon();
      const original = daemon.request.bind(daemon);
      // Codex 0.169 adds attachedToThreadId; unknown additive fields must be tolerated.
      const newerThread = { ...nativeThread, attachedToThreadId: null };
      daemon.request = async (method, params) => {
        if (method === "initialize") return { userAgent };
        if (method === "thread/list") return { data: [newerThread], nextCursor: null };
        if (method === "thread/read") return { thread: newerThread };
        return original(method, params);
      };
      const bridge = createBridgeProvider(
        async () => "native-turn",
        visibleQuestions,
        async () => daemon,
      );
      const connection = await bridge.registration.connect({
        versions: [1],
        capabilities: [...CAPABILITIES],
        launch,
      });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        await connection.send({ type: "sessions", requestId: "list" });
        return events;
      } finally {
        await connection.close();
      }
    };
    for (const userAgent of [
      "codex_cli_rs/0.164.0 (Ubuntu 24.4.0; x86_64) xterm-256color (paseo_bridge_codex; 0.1.0)",
      "codex_cli_rs/0.169.0 (Ubuntu 24.4.0; x86_64) xterm-256color (paseo_bridge_codex; 0.1.0)",
      "codex_cli_rs/0.170.0 (Linux)",
      "codex_cli_rs/0.171.0 (Linux)",
      "codex_cli_rs/0.172.0 (Linux)",
      "codex_cli_rs/0.173.0 (Linux)",
      "codex_cli_rs/0.174.0 (Linux)",
      "codex_cli_rs/0.175.0 (Linux)",
      "codex_cli_rs/0.175.0-alpha.1 (Linux)",
    ]) {
      const result = (await listWith(userAgent)).find((event) => event.type === "sessions");
      expect(result?.sessions.map((session) => session.persistence)).toEqual([open.persistence]);
    }
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Shared Codex daemon 0.175.0 is newer than the tested range"),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Shared Codex daemon 0.175.0-alpha.1 is a pre-release"),
    );
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("0.169.0"));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("0.170.0"));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("0.171.0"));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("0.172.0"));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("0.173.0 "));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("0.174.0 "));
    for (const userAgent of [
      "codex_cli_rs/0.163.0 (Linux)",
      "codex_cli_rs/0.164.0-alpha.11.1 (Linux)",
    ]) {
      const failure = (await listWith(userAgent)).find((event) => event.type === "request.failed");
      expect(failure?.error.message).toContain("Shared Codex daemon must be 0.164.0 or newer");
    }
    warn.mockRestore();
  });

  it("reports a newer Codex CLI as available with a warning and rejects an older one", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pbc-status-"));
    const statusFor = async (version: string) => {
      const command = join(directory, `codex-${version}`);
      await writeFile(command, `#!/bin/sh\necho "codex-cli ${version}"\n`);
      await chmod(command, 0o755);
      const bridge = createBridgeProvider(async () => null, visibleQuestions);
      return bridge.registration.status?.({ launch: { command, args: [], env: {} } });
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await statusFor("0.170.0")).toEqual({ available: true });
      const tentative = await statusFor("0.175.0");
      expect(tentative).toMatchObject({ available: true });
      expect(tentative?.diagnostic).toContain("Codex CLI 0.175.0 is newer than the tested");
      expect(warn).toHaveBeenCalledTimes(1);
      const noisy = join(directory, "codex-noisy");
      await writeFile(
        noisy,
        '#!/bin/sh\necho "Update available: 0.175.0"\necho "codex-cli 0.169.2"\n',
      );
      await chmod(noisy, 0o755);
      const bridge = createBridgeProvider(async () => null, visibleQuestions);
      expect(
        await bridge.registration.status?.({ launch: { command: noisy, args: [], env: {} } }),
      ).toEqual({ available: true });
      expect(await statusFor("0.163.0")).toEqual({
        available: false,
        diagnostic: "Codex 0.164.0 or newer is required; found codex-cli 0.163.0",
      });
    } finally {
      warn.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not resurrect a turn that completes before the prompt acknowledgement", async () => {
    const daemon = new NativeDaemon();
    daemon.activeTurn = null;
    const originalRequest = daemon.request.bind(daemon);
    daemon.request = async (method, params) => {
      const result = await originalRequest(method, params);
      if (method === "turn/start") {
        daemon.emit("turn/started", {
          threadId,
          turn: { id: "remote-turn", status: "inProgress", error: null },
        });
        daemon.emit("turn/completed", {
          threadId,
          turn: { id: "remote-turn", status: "completed", error: null },
        });
      }
      return result;
    };
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      await bridge.activate("agent-1");
      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: {
          clientMessageId: "fast",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Hello" }] },
        },
      });
      expect(events.filter((event) => event.type === "session.turn").at(-1)).toMatchObject({
        state: "completed",
      });
      expect(events.findIndex((event) => event.type === "session.prompt_result")).toBeLessThan(
        events.findIndex((event) => event.type === "session.turn" && event.state === "completed"),
      );
    } finally {
      await connection.close();
    }
  });

  it("imports native history, activates busy steering, resolves approvals, and continues after terminal departure", async () => {
    const daemon = new NativeDaemon();
    const bridge = createBridgeProvider(
      async () => "native-turn",
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send(open);
      expect(events).toContainEqual(expect.objectContaining({ type: "session.ready" }));
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ text: "Hello" }),
        }),
      );
      expect(events.filter((event) => event.type === "session.turn")).toEqual([]);
      expect(await bridge.activate("agent-1")).toBe(true);
      expect(await bridge.activate("agent-1")).toBe(false);
      expect(events).toContainEqual({
        type: "session.turn",
        sessionId: open.sessionId,
        turnId: "native-turn",
        state: "started",
      });

      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: {
          clientMessageId: "remote-steer",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "Change direction" }] },
        },
      });
      expect(daemon.calls).toContainEqual({
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: "native-turn",
          input: [{ type: "text", text: "Change direction", text_elements: [] }],
          clientUserMessageId: "remote-steer",
        },
      });

      daemon.item.text = "Hello terminal";
      daemon.emit("item/agentMessage/delta", {
        threadId,
        turnId: "native-turn",
        itemId: "answer",
        delta: " terminal",
      });
      await vi.waitFor(() =>
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "timeline.item",
            item: expect.objectContaining({ text: "Hello terminal" }),
          }),
        ),
      );
      daemon.emit(
        "item/fileChange/requestApproval",
        { threadId, turnId: "native-turn", itemId: "edit", reason: "write file" },
        9,
      );
      expect(events).toContainEqual(expect.objectContaining({ type: "session.permission" }));
      daemon.emit("serverRequest/resolved", { threadId, requestId: 9 });
      expect(events).toContainEqual(
        expect.objectContaining({ type: "session.permission_resolved" }),
      );

      daemon.activeTurn = null;
      daemon.emit("turn/completed", {
        threadId,
        turn: { id: "native-turn", status: "completed", error: null, items: [] },
      });
      // A terminal departure sends no bridge close; the same native thread remains attached.
      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: {
          clientMessageId: "later",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Continue" }] },
        },
      });
      expect(daemon.calls).toContainEqual({
        method: "thread/resume",
        params: { threadId, excludeTurns: true },
      });
      expect(daemon.calls).toContainEqual({
        method: "turn/start",
        params: {
          threadId,
          clientUserMessageId: "later",
          input: [{ type: "text", text: "Continue", text_elements: [] }],
        },
      });
      expect(daemon.calls.some((call) => call.method === "thread/start")).toBe(false);
    } finally {
      await connection.close();
    }
  });
});

describe("slash commands", () => {
  type Handler = (params: Record<string, unknown>) => unknown;
  const setup = async (handlers: Record<string, Handler>, activeTurn: string | null) => {
    const daemon = new NativeDaemon();
    daemon.activeTurn = activeTurn;
    const original = daemon.request.bind(daemon);
    daemon.request = async (method, params) => {
      const handler = handlers[method];
      if (!handler) return original(method, params);
      daemon.calls.push({ method, params });
      return handler(params as Record<string, unknown>);
    };
    const bridge = createBridgeProvider(
      async () => activeTurn,
      visibleQuestions,
      async () => daemon,
    );
    const connection = await bridge.registration.connect({
      versions: [1],
      capabilities: [...CAPABILITIES],
      launch,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send(open);
    await bridge.activate("agent-1");
    let counter = 0;
    const send = async (
      input:
        | { type: "command"; name: string; arguments: string }
        | { type: "message"; content: Array<{ type: "text"; text: string }> },
      delivery: "auto" | "steer" = "auto",
    ) => {
      const clientMessageId = `prompt-${++counter}`;
      const from = events.length;
      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: { clientMessageId, delivery, input },
      });
      return { clientMessageId, events: () => events.slice(from) };
    };
    const command = (name: string, args = "") => send({ type: "command", name, arguments: args });
    const text = (value: string, delivery: "auto" | "steer" = "auto") =>
      send({ type: "message", content: [{ type: "text", text: value }] }, delivery);
    const called = (method: string) => daemon.calls.filter((call) => call.method === method);
    return { daemon, connection, events, command, text, called };
  };

  it("announces its commands and answers them in a turn of their own without the model", async () => {
    const { connection, events, command, text, called } = await setup(
      {
        "thread/name/set": () => ({}),
        "thread/goal/get": () => ({
          goal: { objective: "Ship it", status: "active", tokenBudget: null, tokensUsed: 0 },
        }),
        "account/rateLimits/read": () => {
          throw new RpcResponseError(-32600, "codex account authentication required");
        },
      },
      null,
    );
    try {
      expect(CAPABILITIES).toContain("prompt.command");
      const announced = events.find((event) => event.type === "session.commands");
      expect(announced).toMatchObject({ sessionId: open.sessionId });
      if (announced?.type !== "session.commands") throw new Error("No commands announced");
      expect(announced.commands.map((entry) => entry.name)).toEqual(
        expect.arrayContaining(["btw", "compact", "review", "status", "goal", "rename"]),
      );

      const renamed = await command("rename", "Release work");
      expect(called("thread/name/set").at(-1)?.params).toEqual({
        threadId,
        name: "Release work",
      });
      const turnId = `paseo-command-${renamed.clientMessageId}`;
      expect(renamed.events()).toEqual([
        {
          type: "session.prompt_result",
          sessionId: open.sessionId,
          clientMessageId: renamed.clientMessageId,
          result: { type: "turn", turnId },
        },
        { type: "session.turn", sessionId: open.sessionId, turnId, state: "started" },
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({
            type: "assistant_message",
            text: 'Renamed the thread to "Release work".',
          }),
        }),
        { type: "session.turn", sessionId: open.sessionId, turnId, state: "completed" },
      ]);

      const status = await command("status");
      expect(status.events()).toContainEqual(
        expect.objectContaining({
          item: expect.objectContaining({
            text: expect.stringContaining("Thread: Release work"),
          }),
        }),
      );
      expect(status.events()).toContainEqual(
        expect.objectContaining({
          item: expect.objectContaining({
            text: expect.stringContaining("Goal (active): Ship it"),
          }),
        }),
      );

      const listed = await command("model");
      expect(listed.events()).toContainEqual(
        expect.objectContaining({
          item: expect.objectContaining({ text: expect.stringContaining("- gpt-b (GPT B): high") }),
        }),
      );
      await command("model", "gpt-b high");
      expect(called("thread/settings/update").at(-1)?.params).toEqual({
        threadId,
        model: "gpt-b",
        effort: "high",
      });
      const unsupported = await command("model", "gpt-b low");
      expect(unsupported.events()).toEqual([
        expect.objectContaining({
          result: { type: "failed", error: { message: 'gpt-b supports high, not "low".' } },
        }),
      ]);

      // Typed commands arrive as text when Paseo has not listed them; aliases work too.
      const goal = await text("/goal");
      expect(goal.events()).toContainEqual(
        expect.objectContaining({ result: expect.objectContaining({ type: "turn" }) }),
      );

      const usage = await command("usage");
      expect(usage.events()).toEqual([
        expect.objectContaining({
          type: "session.prompt_result",
          result: {
            type: "failed",
            error: { message: "RPC error -32600: codex account authentication required" },
          },
        }),
      ]);

      const rejected = await text("/diff");
      expect(rejected.events()).toEqual([
        expect.objectContaining({
          type: "session.prompt_result",
          result: {
            type: "failed",
            error: {
              message:
                "/diff is a Codex terminal command and is not available from Paseo. Use Paseo's diff view.",
            },
          },
        }),
      ]);
      const missing = await command("rename");
      expect(missing.events()).toEqual([
        expect.objectContaining({
          result: { type: "failed", error: { message: "Name the thread: /rename <name>." } },
        }),
      ]);
      expect(called("turn/start")).toEqual([]);
      expect(called("turn/steer")).toEqual([]);

      // Ordinary text that merely starts with a path still reaches the model.
      await text("/tmp/build.log shows an error");
      expect(called("turn/start")).toHaveLength(1);
    } finally {
      await connection.close();
    }
  });

  it("starts native turns for compact, review, init and plan prompts", async () => {
    const { daemon, connection, command, called } = await setup(
      {
        "thread/compact/start": () => {
          daemon.emit("turn/started", {
            threadId,
            turn: { id: "compact-turn", status: "inProgress", error: null },
          });
          return {};
        },
        "review/start": () => ({
          turn: { id: "review-turn", status: "inProgress", items: [], error: null },
          reviewThreadId: threadId,
        }),
        "collaborationMode/list": () => ({
          data: [
            { name: "Plan", mode: "plan", model: null, reasoning_effort: "medium" },
            { name: "Default", mode: "default", model: null, reasoning_effort: null },
          ],
        }),
      },
      null,
    );
    try {
      const compact = await command("compact");
      expect(called("thread/compact/start")).toEqual([
        { method: "thread/compact/start", params: { threadId } },
      ]);
      expect(compact.events()).toEqual([
        expect.objectContaining({ result: { type: "turn", turnId: "compact-turn" } }),
        expect.objectContaining({ type: "session.turn", turnId: "compact-turn", state: "started" }),
      ]);
      daemon.emit("turn/completed", {
        threadId,
        turn: { id: "compact-turn", status: "completed", error: null },
      });

      const review = await command("review", "base main");
      expect(called("review/start").at(-1)?.params).toEqual({
        threadId,
        target: { type: "baseBranch", branch: "main" },
        delivery: "inline",
      });
      expect(review.events()[0]).toMatchObject({
        result: { type: "turn", turnId: "review-turn" },
      });
      daemon.emit("turn/completed", {
        threadId,
        turn: { id: "review-turn", status: "completed", error: null },
      });

      const plan = await command("plan", "Sketch the migration");
      expect(called("thread/settings/update").at(-1)?.params).toEqual({
        threadId,
        collaborationMode: {
          mode: "plan",
          settings: {
            model: "terminal-model",
            reasoning_effort: "medium",
            developer_instructions: null,
          },
        },
      });
      expect(called("turn/start").at(-1)?.params).toMatchObject({
        input: [{ type: "text", text: "Sketch the migration" }],
        clientUserMessageId: plan.clientMessageId,
      });
      expect(plan.events()[0]).toMatchObject({ result: { type: "turn", turnId: "remote-turn" } });
      daemon.emit("turn/completed", {
        threadId,
        turn: { id: "remote-turn", status: "completed", error: null },
      });

      const init = await command("init");
      expect(called("turn/start").at(-1)?.params).toMatchObject({
        input: [{ type: "text", text: expect.stringContaining("Generate a file named AGENTS.md") }],
      });
      expect(init.events()[0]).toMatchObject({ result: { type: "turn" } });
    } finally {
      await connection.close();
    }
  });

  it("answers commands during a native turn as accepted steering, never interrupting it", async () => {
    let answer: (value: unknown) => void = () => undefined;
    const { connection, text, command, called } = await setup(
      {
        "thread/goal/get": () => ({ goal: null }),
        "thread/sample": () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      },
      "native-turn",
    );
    try {
      const status = await text("/status", "steer");
      expect(status.events()).toEqual([
        expect.objectContaining({ result: { type: "steer", turnId: "native-turn" } }),
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "assistant_message" }),
        }),
      ]);
      const rejected = await text("/diff", "steer");
      expect(rejected.events()).toEqual([
        expect.objectContaining({ result: { type: "steer", turnId: "native-turn" } }),
        expect.objectContaining({
          item: expect.objectContaining({
            type: "error",
            message: expect.stringContaining("/diff is a Codex terminal command"),
          }),
        }),
      ]);
      const review = await command("review");
      expect(review.events()[1]).toMatchObject({
        item: {
          type: "error",
          message: expect.stringContaining("Wait for the current Codex turn"),
        },
      });
      expect(called("review/start")).toEqual([]);

      const side = await text("/btw what changed?", "steer");
      expect(called("thread/sample").at(-1)?.params).toMatchObject({
        threadId,
        expectedTurnId: "native-turn",
        allowInProgressTurn: true,
        prompt: expect.stringContaining("what changed?"),
      });
      expect(side.events()).toEqual([
        expect.objectContaining({ result: { type: "steer", turnId: "native-turn" } }),
      ]);
      answer({ sourceTurnId: "native-turn", responseId: "r", text: "Only the parser." });
      await vi.waitFor(() =>
        expect(side.events()).toContainEqual(
          expect.objectContaining({
            item: expect.objectContaining({ type: "assistant_message", text: "Only the parser." }),
          }),
        ),
      );
      expect(called("turn/steer")).toEqual([]);
      expect(called("turn/interrupt")).toEqual([]);
    } finally {
      await connection.close();
    }
  });

  // Paseo refuses to stop or replace the agent unless its interrupt is answered within two
  // seconds, so Stop must not wait behind, or be refused by, another pending operation.
  it("interrupts the native turn while a steer is still pending", async () => {
    let releaseSteer: (value: unknown) => void = () => {};
    const { connection, events, text, called } = await setup(
      {
        "turn/steer": () =>
          new Promise((resolve) => {
            releaseSteer = resolve;
          }),
      },
      "native-turn",
    );
    try {
      const steering = text("also check the tests", "steer");
      await vi.waitFor(() => expect(called("turn/steer")).toHaveLength(1));
      await connection.send({
        type: "session.interrupt",
        requestId: "stop",
        sessionId: open.sessionId,
      });
      expect(events).toContainEqual({ type: "request.completed", requestId: "stop" });
      expect(called("turn/interrupt").at(-1)?.params).toEqual({ threadId, turnId: "native-turn" });
      releaseSteer({ turnId: "native-turn" });
      await steering;
    } finally {
      await connection.close();
    }
  });

  it("answers an idle side question in its own turn, and a Paseo stop cancels it", async () => {
    const answers: Array<(value: unknown) => void> = [];
    const { daemon, connection, command, called } = await setup(
      {
        "thread/turns/list": () => ({
          data: [{ id: "done-turn", status: "completed", items: [], error: null }],
          nextCursor: null,
        }),
        "thread/sample": () =>
          new Promise((resolve) => {
            answers.push(resolve);
          }),
      },
      null,
    );
    try {
      const empty = await command("btw");
      expect(empty.events()[0]).toMatchObject({
        result: { type: "failed", error: { message: expect.stringContaining("Ask a question") } },
      });

      const side = await command("btw", "why?");
      const turnId = `paseo-command-${side.clientMessageId}`;
      expect(called("thread/sample").at(-1)?.params).toEqual({
        threadId,
        expectedTurnId: "done-turn",
        prompt: expect.stringContaining("why?"),
      });
      expect(side.events()).toEqual([
        expect.objectContaining({ result: { type: "turn", turnId } }),
        expect.objectContaining({ type: "session.turn", turnId, state: "started" }),
      ]);
      answers[0]?.({ sourceTurnId: "done-turn", responseId: "r", text: null });
      await vi.waitFor(() =>
        expect(side.events().at(-1)).toMatchObject({ turnId, state: "completed" }),
      );
      expect(side.events()).toContainEqual(
        expect.objectContaining({
          item: expect.objectContaining({
            type: "error",
            message: expect.stringContaining("tried to use a tool"),
          }),
        }),
      );

      const stopped = await command("side", "and now?");
      const stoppedTurn = `paseo-command-${stopped.clientMessageId}`;
      await connection.send({
        type: "session.interrupt",
        requestId: "stop",
        sessionId: open.sessionId,
      });
      expect(stopped.events()).toContainEqual(
        expect.objectContaining({ turnId: stoppedTurn, state: "canceled" }),
      );
      answers[1]?.({ sourceTurnId: "done-turn", responseId: "r", text: "Too late" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(stopped.events()).not.toContainEqual(
        expect.objectContaining({ item: expect.objectContaining({ text: "Too late" }) }),
      );
      expect(daemon.calls.filter((call) => call.method === "turn/start")).toEqual([]);
    } finally {
      await connection.close();
    }
  });
});

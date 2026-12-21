import { describe, expect, it } from "vitest";
import {
  BRIDGE_COMMANDS,
  collaborationModeSettings,
  formatGoal,
  formatModels,
  formatStatus,
  parseReviewTarget,
  parseSlash,
  parseTokenUsage,
  pickModel,
  routeCommand,
  routeText,
  sideQuestionPrompt,
  TERMINAL_ONLY_COMMANDS,
} from "../src/commands.js";

describe("Codex slash commands", () => {
  it("parses commands and leaves paths and plain text alone", () => {
    expect(parseSlash("/review base main")).toEqual({ name: "review", args: "base main" });
    expect(parseSlash("  /STATUS  ")).toEqual({ name: "status", args: "" });
    expect(parseSlash("/btw what is\nthis?")).toEqual({ name: "btw", args: "what is\nthis?" });
    expect(parseSlash("/usr/bin/env is missing")).toBeUndefined();
    expect(parseSlash("please /review")).toBeUndefined();
    expect(parseSlash("/")).toBeUndefined();
  });

  it("runs bridge commands, rejects terminal-only ones and passes unknown names to the model", () => {
    expect(routeCommand("compact", "")).toEqual({ kind: "run", name: "compact", args: "" });
    for (const name of [
      "init",
      "goal",
      "usage",
      "permissions",
      "memories",
      "mcp",
      "skills",
      "hooks",
      "plugins",
      "ps",
      "stop",
      "clean",
    ])
      expect(routeCommand(name, "")).toEqual({
        kind: "reject",
        message: `/${name} is a Codex terminal command and is not available from Paseo. Use it in the Codex terminal.`,
      });
    expect(routeText("/diff")).toEqual({
      kind: "reject",
      message:
        "/diff is a Codex terminal command and is not available from Paseo. Use Paseo's diff view.",
    });
    expect(routeText("/model gpt-5")).toEqual({ kind: "run", name: "model", args: "gpt-5" });
    expect(routeText("/prompts:deploy now")).toBeUndefined();
    expect(routeText("/toString")).toBeUndefined();
    expect(routeText("/constructor")).toBeUndefined();
    expect(routeText("hello")).toBeUndefined();
  });

  it("rejects /persistent instead of sending it to the model", () => {
    expect(routeText("/persistent")).toEqual({
      kind: "reject",
      message:
        "/persistent is a Codex terminal command and is not available from Paseo. Use it in the Codex terminal.",
    });
  });

  it("keeps announced and rejected names apart and gives every rejection a hint", () => {
    const announced = BRIDGE_COMMANDS.map((command) => command.name);
    expect(new Set(announced).size).toBe(announced.length);
    for (const name of announced) expect(Object.hasOwn(TERMINAL_ONLY_COMMANDS, name)).toBe(false);
    for (const hint of Object.values(TERMINAL_ONLY_COMMANDS)) expect(hint).toMatch(/\.$/);
    for (const command of BRIDGE_COMMANDS) expect(command.description).not.toBe("");
  });

  it("parses review targets", () => {
    expect(parseReviewTarget("")).toEqual({ type: "uncommittedChanges" });
    expect(parseReviewTarget("base main")).toEqual({ type: "baseBranch", branch: "main" });
    expect(parseReviewTarget("commit abc123")).toEqual({ type: "commit", sha: "abc123" });
    expect(parseReviewTarget("focus on the commit message parser")).toEqual({
      type: "custom",
      instructions: "focus on the commit message parser",
    });
  });

  it("frames side questions so the model does not continue the thread's task", () => {
    const prompt = sideQuestionPrompt("What does foo return?");
    expect(prompt).toContain("What does foo return?");
    expect(prompt).toContain("do not call tools");
    expect(prompt.startsWith("<side_question>")).toBe(true);
  });

  it("formats app-server answers and tolerates new fields", () => {
    expect(formatGoal(null)).toContain("No goal is set");
    expect(
      formatGoal({
        objective: "Ship",
        status: "active",
        tokenBudget: 100,
        tokensUsed: 5,
        extra: 1,
      }),
    ).toBe("Goal (active, 5/100 tokens): Ship");
    const usage = parseTokenUsage({
      total: { totalTokens: 900 },
      last: { totalTokens: 250 },
      modelContextWindow: 1000,
    });
    expect(parseTokenUsage({ total: {} })).toBeUndefined();
    expect(
      formatStatus({
        threadId: "t1",
        name: "Work",
        cwd: "/repo",
        model: "gpt-x",
        effort: "high",
        goal: null,
        tokenUsage: usage,
      }),
    ).toBe(
      [
        "Thread: Work (t1)",
        "Directory: /repo",
        "Continue in a terminal: codex --remote unix:// resume t1",
        "Model: gpt-x (reasoning high)",
        "No goal is set.",
        "Tokens: 250 in the last request of 1000 (25% of the context window); 900 in total",
      ].join("\n"),
    );
  });

  it("applies Codex's collaboration-mode presets", () => {
    const modes = {
      data: [
        { name: "Plan", mode: "plan", model: null, reasoning_effort: "medium" },
        { name: "Default", mode: "default", model: null, reasoning_effort: null },
      ],
    };
    expect(collaborationModeSettings(modes, "plan", { model: "gpt-x", effort: "high" })).toEqual({
      mode: "plan",
      settings: { model: "gpt-x", reasoning_effort: "medium", developer_instructions: null },
    });
    expect(collaborationModeSettings(modes, "default", { model: "gpt-x", effort: "high" })).toEqual(
      {
        mode: "default",
        settings: { model: "gpt-x", reasoning_effort: "high", developer_instructions: null },
      },
    );
    expect(() =>
      collaborationModeSettings({ data: [] }, "plan", { model: "m", effort: null }),
    ).toThrow("no plan collaboration mode");
    expect(() => collaborationModeSettings(modes, "plan", { model: null, effort: null })).toThrow(
      "model is unknown",
    );
  });
});

describe("/model", () => {
  const models = [
    { id: "gpt-a", label: "GPT A", thinkingOptions: [{ id: "low" }, { id: "medium" }] },
    { id: "gpt-b", label: "GPT B", thinkingOptions: [{ id: "high" }] },
    { id: "gpt-b-mini", label: "GPT B mini" },
  ];
  it("lists models with their efforts and marks the current one", () => {
    expect(formatModels(models, { model: "gpt-a", effort: "low" })).toBe(
      [
        "Model: gpt-a (low). Choose one with /model <model> [<effort>]:",
        "- gpt-a (GPT A) [current]: low, medium",
        "- gpt-b (GPT B): high",
        "- gpt-b-mini (GPT B mini)",
      ].join("\n"),
    );
  });
  it("resolves exact names, labels and unique fragments, and checks the effort", () => {
    expect(pickModel(models, "gpt-b")).toEqual({ model: "gpt-b" });
    expect(pickModel(models, "gpt-a medium")).toEqual({ model: "gpt-a", effort: "medium" });
    expect(pickModel(models, "mini")).toEqual({ model: "gpt-b-mini" });
    expect(pickModel(models, "gpt")).toMatchObject({
      error: expect.stringContaining("no single model"),
    });
    expect(pickModel(models, "gpt-b low")).toEqual({ error: 'gpt-b supports high, not "low".' });
    expect(pickModel(models, "gpt-a low extra")).toEqual({
      error: "Use /model <model> [<effort>].",
    });
  });
});

import type { ProviderCommand } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

/**
 * Slash commands the bridge runs for Paseo through the Codex app-server. Paseo lists them in
 * its command menu and sends them as commands instead of model prompts.
 */
export const BRIDGE_COMMANDS = [
  {
    name: "btw",
    description: "Ask a quick side question; it is not added to the thread",
    argumentHint: "<question>",
  },
  {
    name: "side",
    description: "Ask a quick side question; it is not added to the thread",
    argumentHint: "<question>",
  },
  {
    name: "compact",
    description: "Summarize the conversation to prevent hitting the context limit",
  },
  {
    name: "review",
    description: "Review current changes and find issues",
    argumentHint: "[base <branch> | commit <sha> | <instructions>]",
  },
  { name: "rename", description: "Rename the current thread", argumentHint: "<name>" },
  {
    name: "model",
    description: "List models or choose one, with an optional reasoning effort",
    argumentHint: "[<model> [<effort>]]",
  },
  {
    name: "plan",
    description: "Switch to Plan mode, optionally with a first prompt",
    argumentHint: "[off | <prompt>]",
  },
  { name: "status", description: "Show the thread's model, settings, goal and token usage" },
] as const satisfies readonly ProviderCommand[];

export type BridgeCommandName = (typeof BRIDGE_COMMANDS)[number]["name"];

const BRIDGE_COMMAND_NAMES: ReadonlySet<string> = new Set(BRIDGE_COMMANDS.map(({ name }) => name));

const IN_TERMINAL = "Use it in the Codex terminal.";
const NEW_AGENT =
  "Start a new Codex Terminal agent in Paseo, or a new Codex session in the terminal, which Paseo imports.";

/**
 * The Codex terminal's slash commands (codex-rs/tui/src/slash_command.rs, including aliases)
 * that the app-server cannot run for Paseo, with the nearest alternative. Names Codex adds
 * later reach the model as text, as before, until they are listed here or run by the bridge.
 */
export const TERMINAL_ONLY_COMMANDS: Readonly<Record<string, string>> = {
  init: IN_TERMINAL,
  goal: IN_TERMINAL,
  usage: IN_TERMINAL,
  permissions: IN_TERMINAL,
  memories: IN_TERMINAL,
  mcp: IN_TERMINAL,
  skills: IN_TERMINAL,
  hooks: IN_TERMINAL,
  plugins: IN_TERMINAL,
  ps: IN_TERMINAL,
  stop: IN_TERMINAL,
  clean: IN_TERMINAL,
  presets: IN_TERMINAL,
  daybreak: IN_TERMINAL,
  ide: IN_TERMINAL,
  keymap: IN_TERMINAL,
  vim: IN_TERMINAL,
  "setup-default-sandbox": IN_TERMINAL,
  experimental: IN_TERMINAL,
  approve: IN_TERMINAL,
  import: IN_TERMINAL,
  new: NEW_AGENT,
  clear: NEW_AGENT,
  resume: "Import the thread from Paseo's session list.",
  fork: "Fork in the Codex terminal; Paseo imports the new thread.",
  archive: "Archive the agent in Paseo, or the thread in the Codex terminal.",
  delete: IN_TERMINAL,
  worktree: IN_TERMINAL,
  app: IN_TERMINAL,
  config: IN_TERMINAL,
  recap: "Ask Codex for a summary in a normal message.",
  voice: IN_TERMINAL,
  agents: IN_TERMINAL,
  subagents: IN_TERMINAL,
  copy: "Copy the message from Paseo.",
  export: IN_TERMINAL,
  raw: IN_TERMINAL,
  tui: IN_TERMINAL,
  diff: "Use Paseo's diff view.",
  mention: "Write the file path in your message.",
  daemon: IN_TERMINAL,
  rc: IN_TERMINAL,
  remote: IN_TERMINAL,
  warnings: IN_TERMINAL,
  cd: IN_TERMINAL,
  pwd: "Paseo shows the working directory; /status prints it too.",
  cwd: "Paseo shows the working directory; /status prints it too.",
  "debug-config": IN_TERMINAL,
  title: IN_TERMINAL,
  statusline: IN_TERMINAL,
  theme: IN_TERMINAL,
  pets: IN_TERMINAL,
  pet: IN_TERMINAL,
  apps: IN_TERMINAL,
  logout: IN_TERMINAL,
  quit: "Close the agent in Paseo.",
  exit: "Close the agent in Paseo.",
  feedback: IN_TERMINAL,
  rollout: IN_TERMINAL,
  "test-approval": IN_TERMINAL,
  "debug-m-drop": IN_TERMINAL,
  "debug-m-update": IN_TERMINAL,
};

export type SlashRoute =
  | { kind: "run"; name: BridgeCommandName; args: string }
  | { kind: "reject"; message: string };

/** Split `/name args`. A name containing `/` is a path such as `/usr/bin`, not a command. */
export function parseSlash(text: string): { name: string; args: string } | undefined {
  const match = /^\/([A-Za-z][\w:-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match?.[1]) return undefined;
  return { name: match[1].toLowerCase(), args: (match[2] ?? "").trim() };
}

/** Route a Codex command name; anything else is ordinary text for the model. */
export function routeCommand(name: string, args: string): SlashRoute | undefined {
  if (BRIDGE_COMMAND_NAMES.has(name)) return { kind: "run", name: name as BridgeCommandName, args };
  const hint = Object.hasOwn(TERMINAL_ONLY_COMMANDS, name)
    ? TERMINAL_ONLY_COMMANDS[name]
    : undefined;
  if (hint === undefined) return undefined;
  return {
    kind: "reject",
    message: `/${name} is a Codex terminal command and is not available from Paseo. ${hint}`,
  };
}

/** Route a typed message that starts with a slash, e.g. one Paseo sent as steering. */
export function routeText(text: string): SlashRoute | undefined {
  const parsed = parseSlash(text);
  return parsed && routeCommand(parsed.name, parsed.args);
}

/** Frames a side question so the model answers it without continuing the thread's task. */
export function sideQuestionPrompt(question: string): string {
  return [
    "<side_question>",
    "This is a side question about the conversation above. Answer it directly and briefly from the conversation and what you already know.",
    "Do not continue, execute, or complete any earlier task, plan, or request, and do not call tools.",
    "",
    question,
    "</side_question>",
  ].join("\n");
}

type ReviewTarget =
  | { type: "uncommittedChanges" }
  | { type: "baseBranch"; branch: string }
  | { type: "commit"; sha: string }
  | { type: "custom"; instructions: string };

/** `/review`, `/review base main`, `/review commit abc123`, or free-form review instructions. */
export function parseReviewTarget(args: string): ReviewTarget {
  if (!args) return { type: "uncommittedChanges" };
  const [keyword = "", value = "", ...rest] = args.split(/\s+/);
  if (!rest.length && value) {
    if (/^(base|branch)$/i.test(keyword)) return { type: "baseBranch", branch: value };
    if (/^commit$/i.test(keyword)) return { type: "commit", sha: value };
  }
  return { type: "custom", instructions: args };
}

const goalSchema = z
  .object({
    objective: z.string(),
    status: z.string(),
    tokenBudget: z.number().nullish(),
    tokensUsed: z.number().nullish(),
  })
  .nullish();

export function formatGoal(value: unknown): string {
  const goal = goalSchema.parse(value);
  if (!goal) return "No goal is set.";
  const budget =
    goal.tokenBudget == null ? "" : `, ${goal.tokensUsed ?? 0}/${goal.tokenBudget} tokens`;
  return `Goal (${goal.status}${budget}): ${goal.objective}`;
}

const tokenUsageSchema = z.object({
  total: z.object({ totalTokens: z.number() }),
  last: z.object({ totalTokens: z.number() }),
  modelContextWindow: z.number().nullish(),
});
export type TokenUsage = z.infer<typeof tokenUsageSchema>;

/** The token usage from a `thread/tokenUsage/updated` notification, if it has the known shape. */
export function parseTokenUsage(value: unknown): TokenUsage | undefined {
  const parsed = tokenUsageSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function formatStatus(status: {
  threadId: string;
  name: string | null;
  cwd: string;
  model: string | null;
  effort: string | null;
  goal: unknown;
  tokenUsage: TokenUsage | undefined;
}): string {
  const lines = [
    `Thread: ${status.name ? `${status.name} (${status.threadId})` : status.threadId}`,
    `Directory: ${status.cwd}`,
    // Codex runs `codex resume` without the shared daemon when given -c, --profile and similar
    // flags, and then finds this thread locked by the daemon; `--remote unix://` always joins it.
    `Continue in a terminal: codex --remote unix:// resume ${status.threadId}`,
    `Model: ${status.model ?? "default"}${status.effort ? ` (reasoning ${status.effort})` : ""}`,
    formatGoal(status.goal),
  ];
  const usage = status.tokenUsage;
  if (usage) {
    const window = usage.modelContextWindow
      ? ` of ${usage.modelContextWindow} (${Math.round((usage.last.totalTokens / usage.modelContextWindow) * 100)}% of the context window)`
      : "";
    lines.push(
      `Tokens: ${usage.last.totalTokens} in the last request${window}; ${usage.total.totalTokens} in total`,
    );
  }
  return lines.join("\n");
}

/** Item lists with a heading, or a fallback line when there is nothing to show. */
function listing(heading: string, empty: string, items: string[]): string {
  return items.length ? [heading, ...items.map((item) => `- ${item}`)].join("\n") : empty;
}

const collaborationModesSchema = z.object({
  data: z.array(
    z.object({
      mode: z.string().nullish(),
      model: z.string().nullish(),
      reasoning_effort: z.string().nullish(),
    }),
  ),
});

/** Codex's preset for a collaboration mode, as its TUI applies it. */
export function collaborationModeSettings(
  modes: unknown,
  mode: "plan" | "default",
  current: { model: string | null; effort: string | null },
): { mode: "plan" | "default"; settings: Record<string, string | null> } {
  const preset = collaborationModesSchema.parse(modes).data.find((entry) => entry.mode === mode);
  if (!preset) throw new Error(`This Codex release has no ${mode} collaboration mode`);
  const model = preset.model ?? current.model;
  if (!model) throw new Error("The thread's model is unknown; choose one in Paseo first");
  return {
    mode,
    settings: {
      model,
      reasoning_effort: preset.reasoning_effort ?? current.effort,
      developer_instructions: null,
    },
  };
}

interface ModelChoice {
  id: string;
  label?: string;
  thinkingOptions?: readonly { id: string }[];
  defaultThinkingOptionId?: string;
}

/** Codex's models as `/model` lists them, marking the thread's current choice. */
export function formatModels(
  models: readonly ModelChoice[],
  current: { model: string | null; effort: string | null },
): string {
  return listing(
    `Model: ${current.model ?? "unknown"}${current.effort ? ` (${current.effort})` : ""}. Choose one with /model <model> [<effort>]:`,
    "Codex reported no models.",
    models.map((model) => {
      const efforts = model.thinkingOptions?.map((option) => option.id) ?? [];
      const label = model.label && model.label !== model.id ? ` (${model.label})` : "";
      const mark = model.id === current.model ? " [current]" : "";
      return `${model.id}${label}${mark}${efforts.length ? `: ${efforts.join(", ")}` : ""}`;
    }),
  );
}

/** Resolve `/model <model> [<effort>]` against Codex's catalog. */
export function pickModel(
  models: readonly ModelChoice[],
  args: string,
): { model: string; effort?: string } | { error: string } {
  const [wanted = "", effort, ...rest] = args.split(/\s+/).filter(Boolean);
  if (rest.length) return { error: "Use /model <model> [<effort>]." };
  const lower = wanted.toLowerCase();
  const matches = models.filter(
    (model) => model.id.toLowerCase() === lower || model.label?.toLowerCase() === lower,
  );
  const found =
    matches.length === 1
      ? matches[0]
      : matches.length === 0
        ? (() => {
            const partial = models.filter((model) => model.id.toLowerCase().includes(lower));
            return partial.length === 1 ? partial[0] : undefined;
          })()
        : undefined;
  if (!found)
    return { error: `Codex has no single model matching "${wanted}". Send /model to list them.` };
  if (effort === undefined) return { model: found.id };
  const efforts = found.thinkingOptions?.map((option) => option.id) ?? [];
  if (!efforts.includes(effort))
    return {
      error: `${found.id} supports ${efforts.length ? efforts.join(", ") : "no reasoning effort choice"}, not "${effort}".`,
    };
  return { model: found.id, effort };
}

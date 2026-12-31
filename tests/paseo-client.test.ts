import { expect, test, vi } from "vitest";
import { activateAgent, paseoHostConnection } from "../src/paseo-client.js";

test("connects through the owner endpoint only", () => {
  expect(paseoHostConnection({ ownerEndpoint: "/run/p.sock" })).toBe("unix:///run/p.sock");
  expect(paseoHostConnection({})).toBeNull();
});

test("restores an unloaded agent once without refreshing agents loaded or archived meanwhile", async () => {
  const states = new Map<string, "unloaded" | "loaded" | "archived">([
    ["restored", "unloaded"],
    ["opened", "unloaded"],
    ["archived", "unloaded"],
    ["failing", "unloaded"],
  ]);
  const calls = new Map<string, number>();
  const refreshed: string[] = [];
  const client = {
    async invokePluginRpc(_plugin: string, _method: string, input: unknown) {
      const { agentId } = input as { agentId: string };
      const count = (calls.get(agentId) ?? 0) + 1;
      calls.set(agentId, count);
      // The user acts after the first activation found the agent unloaded.
      if (count === 2 && agentId === "opened") states.set(agentId, "loaded");
      if (count === 2 && agentId === "archived") states.set(agentId, "archived");
      if (agentId === "failing") throw new Error("Codex attachment is synchronizing");
      const state = states.get(agentId);
      if (state === "archived") throw new Error("Codex Terminal attachment is archived");
      if (state === "unloaded")
        throw new Error(
          "Codex attachment is not loaded; open the agent in Paseo before activation",
        );
      return { activated: true };
    },
    refreshAgent: vi.fn(async (agentId: string) => {
      const state = states.get(agentId);
      if (state !== "unloaded") throw new Error(`Unexpected refresh of ${state} agent ${agentId}`);
      refreshed.push(agentId);
      states.set(agentId, "loaded");
      return { status: "agent_refreshed" } as never;
    }),
  };
  await Promise.all([
    activateAgent(client, "/paseo", "restored"),
    activateAgent(client, "/paseo", "restored"),
    activateAgent(client, "/paseo", "opened"),
    expect(activateAgent(client, "/paseo", "archived")).rejects.toThrow("archived"),
    expect(activateAgent(client, "/paseo", "failing")).rejects.toThrow("synchronizing"),
  ]);
  await activateAgent(client, "/paseo", "restored");
  expect(refreshed).toEqual(["restored"]);
  expect(states.get("opened")).toBe("loaded");
  expect(states.get("archived")).toBe("archived");
});

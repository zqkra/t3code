import { describe, expect, it } from "vite-plus/test";
import type { MessagesTimelineRow } from "../components/chat/MessagesTimeline.logic";
import type { WorkLogEntry } from "../session-logic";
import { captainStatusLabel } from "./captainStatusLabel";

const status = { kind: "working", id: "status", createdAt: null } as const;
const thinking = { ...status, kind: "thinking" } as const;
function live(label: string, fields: Partial<WorkLogEntry> = {}) {
  return {
    kind: "work-live",
    id: "live",
    groupId: "group",
    createdAt: "",
    expanded: false,
    groupedEntries: [],
    active: true,
    entry: { id: "entry", createdAt: "", tone: "tool", label, ...fields },
  } satisfies MessagesTimelineRow;
}
const shell = live("Shell", { itemType: "command_execution", toolLifecycleStatus: "inProgress" });

describe("Captain status", () => {
  it("uses the latest live activity on either side of the native status", () => {
    for (const rows of [
      [thinking, shell, status],
      [status, shell],
    ]) {
      expect(captainStatusLabel(rows)).toEqual({ phase: "shell", waitingLabel: "Running command" });
    }
    for (const row of [thinking, live("Private thought", { itemType: "reasoning" })]) {
      expect(captainStatusLabel([shell, row, status])).toEqual({
        phase: "thinking",
        waitingLabel: "Thinking",
      });
    }
  });
  it.each([
    ["python3 script.py --token private", "Running python3"],
    ["docker push registry/private", "Running docker push"],
    ["/usr/local/bin/instabox --secret value", "Running instabox"],
    ["bash -lc 'python3 script.py'", "Running python3"],
  ])("previews only the program or known action for %s", (command, expected) => {
    expect(
      captainStatusLabel([live("Shell", { itemType: "command_execution", command })]).waitingLabel,
    ).toBe(expected);
  });
  it("ignores inactive tools and does not claim completed work is running", () => {
    const inactive = { ...shell, active: false };
    expect(captainStatusLabel([thinking, inactive, status]).phase).toBe("thinking");
    for (const row of [
      inactive,
      live("Shell", { itemType: "command_execution", toolLifecycleStatus: "completed" }),
    ]) {
      expect(captainStatusLabel([row, status]).waitingLabel).toBe("Working");
    }
  });
  it.each([
    ["schedule", "Waiting on timer"],
    ["Run schedule", "Waiting on timer"],
    ["mcp__t3_code__schedule_task", "Waiting on timer"],
    ["delegate_task", "Delegating task"],
    ["mcp__t3-code__t3_thread_read", "Checking thread"],
    ["read_file", "Reading file"],
    ["Read /Users/example/private.txt", "Reading file"],
    ["Tool: checking\n  project\u00b7\u2022\u2014settings...", "Checking project settings"],
    ['{"input":"private"}', "Working"],
    ["/Users/example/private.txt", "Working"],
  ])("simplifies %s", (label, expected) => {
    expect(captainStatusLabel([live(label), status]).waitingLabel).toBe(expected);
  });
  it("shortens long tool descriptions at a word boundary", () => {
    const label = captainStatusLabel([
      live("Checking project settings for the current workspace configuration"),
    ]).waitingLabel;
    expect(label).toBe("Checking project settings for the current…");
  });
});

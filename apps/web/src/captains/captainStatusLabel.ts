import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import {
  commandDisplayText,
  commandProgramName,
} from "@t3tools/client-runtime/work-log/command-label";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import type { MessagesTimelineRow } from "../components/chat/MessagesTimeline.logic";

function cleanLabel(label: string) {
  const words = label
    .replace(/^\s*(?:run |call |tool: ?|mcp tool: ?)?mcp__.+?__/i, "")
    .replace(/^\s*(?:tool(?: call)?|mcp tool)\s*:\s*/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (/^read(?:ing)? (?:file )?(?:[a-z]:)?[.~/\\]/i.test(words)) return "Read file";
  if (/[\\/{}[\]"=`]/.test(words)) return "";
  const text = words
    .replace(/^[^\p{L}]+|[^\p{L}\p{N}]+$/gu, "")
    .replace(/[\u00b7\u2022\u2014]+/g, " ")
    .replace(/ +/g, " ");
  const short =
    text.length > 48
      ? text
          .slice(0, 48)
          .replace(/\s+\S*$/, "")
          .slice(0, 47) + "…"
      : text;
  return short.charAt(0).toUpperCase() + short.slice(1);
}

export function captainCommandLabel(
  command: string | undefined,
  resolve: MessageResolver = mSource,
) {
  const name = command && commandProgramName(command);
  if (!name || !/^[\w.+-]{1,40}$/.test(name)) return resolve(msg("Running command"));
  const action =
    name === "docker" && command
      ? commandDisplayText(command)
          .trim()
          .match(/^(?:\S*\/)?docker\s+(push|pull|build|run|compose|login|inspect|exec)\b/)?.[1]
      : undefined;
  const program = action ? name + " " + action : name;
  return resolve(msg`Running ${{ program }}`);
}

export function captainStatusLabel(
  rows: readonly MessagesTimelineRow[],
  resolve: MessageResolver = mSource,
) {
  // The native working row can appear on either side of the live activity.
  const row = rows.findLast(
    (row) => row.kind === "thinking" || (row.kind === "work-live" && row.active),
  );
  const entry = row?.kind === "work-live" ? row.entry : undefined;
  const working = { phase: "working", waitingLabel: resolve(msg("Working")) } as const;
  // The timeline keeps the last successful tool visible between calls.
  if (entry?.toolLifecycleStatus && entry.toolLifecycleStatus !== "inProgress") return working;
  if (row?.kind === "thinking" || entry?.itemType === "reasoning") {
    return { phase: "thinking", waitingLabel: resolve(msg("Thinking")) } as const;
  }
  if (!entry) return working;
  if (entry.itemType === "command_execution") {
    const item = entry.structuredPayload ?? entry.projectedItem?.item;
    const command = entry.command || (item?.type === "command_execution" ? item.input : undefined);
    return { phase: "shell", waitingLabel: captainCommandLabel(command, resolve) } as const;
  }
  const item = entry.structuredPayload;
  const name = item?.type === "dynamic_tool" ? item.toolName : undefined;
  for (const label of [name, entry.toolTitle, entry.label]) {
    if (!label) continue;
    switch (cleanLabel(label).toLowerCase()) {
      case "schedule":
      case "run schedule":
      case "schedule task":
        return { ...working, waitingLabel: resolve(msg("Waiting on timer")) };
      case "delegate":
      case "delegate task":
        return { ...working, waitingLabel: resolve(msg("Delegating task")) };
      case "t3 thread read":
      case "t3 thread wait":
        return { ...working, waitingLabel: resolve(msg("Checking thread")) };
      case "read":
      case "read file":
        return { ...working, waitingLabel: resolve(msg("Reading file")) };
    }
  }
  return { ...working, waitingLabel: cleanLabel(entry.label) || working.waitingLabel };
}

export function getCoordinatorWork(
  turnItems: ThreadStructure["turnItems"],
  runId: string | undefined,
  tasks: readonly OrchestrationV2PendingBackgroundTask[],
) {
  if (!runId) return null;
  const item = turnItems.findLast(
    (item) =>
      item.runId === runId &&
      item.status === "running" &&
      (item.type === "command_execution" || item.type === "dynamic_tool") &&
      !tasks.some((task) => {
        if (task.sourceThreadId && task.sourceThreadId !== item.threadId) return false;
        const key = task.nativeItemId ?? task.taskId;
        return task.itemId === item.id || key === item.id || key === item.nativeItemRef?.nativeId;
      }),
  );
  if (!item || (item.type !== "command_execution" && item.type !== "dynamic_tool")) return null;
  const shell = item.type === "command_execution";
  return {
    label: shell
      ? captainCommandLabel(item.input)
      : cleanLabel(item.toolName ?? "") || "Using tool",
    toolName: shell ? undefined : item.toolName,
    command: shell ? commandDisplayText(item.input) : undefined,
    startedAt: item.startedAt ? DateTime.formatIso(item.startedAt) : null,
    itemId: item.id,
    sourceThreadId: item.threadId,
    status: item.status,
  };
}

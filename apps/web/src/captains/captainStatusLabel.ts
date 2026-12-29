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
    return { phase: "shell", waitingLabel: resolve(msg("Running command")) } as const;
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

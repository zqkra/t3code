import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { useGT } from "gt-react";
import {
  resolveThreadStatusPresentation,
  TopStatusIcon,
} from "../components/sidebar/SidebarThreadRow";
import { resolveWorkerHumanRequest } from "./captainCrewData";
import type { CaptainInternalThreadRow } from "./captainTypes";

export function CaptainIndicator({
  status,
  label,
}: {
  readonly status: ThreadListStatus;
  readonly label?: string | undefined;
}) {
  const presentation = resolveThreadStatusPresentation(useGT(), {
    status,
    goal: false,
    woke: false,
    unread: status === "ready",
  });
  if (!presentation) return null;
  const title = label || presentation.label;
  return (
    <span
      className={
        "t3-captains-status " +
        (status === "failed" ? "text-muted-foreground" : presentation.className)
      }
      data-compact-status={presentation.icon}
      title={title}
      role="img"
      aria-label={title}
    >
      <TopStatusIcon icon={presentation.icon} className="size-4" />
    </span>
  );
}

export function CaptainThreadStatus({ row }: { readonly row: CaptainInternalThreadRow }) {
  const request = resolveWorkerHumanRequest(row);
  if (request) return <CaptainIndicator status={request} label={row.attentionLabel ?? undefined} />;
  const waitingOnWorker = row.needsAttention && row.attentionLabel === "Waiting on worker";
  if (row.active && (row.status === "waiting" || waitingOnWorker))
    return (
      <CaptainIndicator
        status="waiting"
        label={waitingOnWorker ? "Waiting on worker" : undefined}
      />
    );
  if (row.active)
    return (
      <CaptainIndicator
        status="working"
        label={row.status === "running" ? "Working" : row.status}
      />
    );
  if (row.status === "completed") return <CaptainIndicator status="ready" label="Completed" />;
  if (row.status === "failed") return <CaptainIndicator status="failed" />;
  return null;
}

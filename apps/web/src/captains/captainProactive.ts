import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { createElement, Fragment, useEffect, useMemo } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { threadEnvironment } from "../state/threads";
import type { CaptainStallWorkerInput } from "./captainApi";
import { formatCaptainWorkerReportMessage } from "./captainSendHook";
import { useCaptainInternalThreads } from "./captainCrewData";
import {
  resolveCaptainCoordinatorRef,
  startCaptainLiveSync,
  useCaptainStore,
  useCaptains,
} from "./captainStore";
import type {
  CaptainInternalThreadRow,
  CaptainInternalThreadStatus,
  CaptainProfile,
  CaptainProactiveDecision,
  CaptainReportResponse,
  CaptainWakeBatch,
  CaptainWorkerReport,
  CaptainWorkerTransitionKind,
} from "./captainTypes";

function activeStatus(status: CaptainInternalThreadStatus): boolean {
  return (
    status === "running" ||
    status === "starting" ||
    status === "preparing" ||
    status === "queued" ||
    status === "waiting"
  );
}

function makeUuid(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    // Fall back to a local id below.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Compares two snapshots of a Captain's worker rows and returns only live
 * transitions worth reporting: worker completion, failure, or a new need for
 * attention/waiting. New rows are ignored so reloads never report old work.
 */
export function diffCaptainThreadTransitions(
  previous: ReadonlyMap<string, CaptainInternalThreadRow> | ReadonlyArray<CaptainInternalThreadRow> | null | undefined,
  current: ReadonlyArray<CaptainInternalThreadRow>,
): CaptainWorkerReport[] {
  if (!previous) return [];
  const previousMap =
    previous instanceof Map
      ? previous
      : new Map((previous as ReadonlyArray<CaptainInternalThreadRow>).map((row) => [row.key, row]));
  const reports: CaptainWorkerReport[] = [];
  const now = Date.now();
  for (const row of current) {
    const prior = previousMap.get(row.key);
    if (!prior) continue;
    if (
      prior.status === row.status &&
      prior.needsAttention === row.needsAttention &&
      prior.attentionLabel === row.attentionLabel
    ) {
      continue;
    }
    const becameAttention = row.needsAttention && !prior.needsAttention;
    const becameWaiting = row.status === "waiting" && prior.status !== "waiting";
    let kind: CaptainWorkerTransitionKind | null = null;
    if (becameAttention || becameWaiting) {
      kind = row.status === "waiting" ? "waiting" : "attention";
    } else if (row.status === "failed" && prior.status !== "failed") {
      kind = "failed";
    } else if (
      row.status === "completed" &&
      prior.status !== "completed" &&
      activeStatus(prior.status)
    ) {
      kind = "completed";
    }
    if (kind === null) continue;
    reports.push({
      threadId: row.threadId,
      environmentId: row.environmentId,
      key: row.key,
      title: row.title,
      from: prior.status,
      to: row.status,
      kind,
      attentionLabel: row.attentionLabel,
      needsAttention: row.needsAttention,
      preview: row.preview,
      modelLabel: row.modelLabel,
      occurredAt: now,
    });
  }
  return reports;
}

export interface CaptainWakeCoalescerOptions {
  readonly captainId?: string;
  readonly captainName?: string;
  readonly batchWindowMs?: number;
  readonly now?: () => number;
}

export interface CaptainWakeCoalescer {
  record: (report: CaptainWorkerReport, at?: number) => void;
  flush: (
    captain?: Pick<CaptainProfile, "id" | "name">,
    at?: number,
  ) => CaptainProactiveDecision;
  pending: () => number;
  reset: () => void;
}

function coerceReport(raw: unknown, fallback: CaptainWorkerReport): CaptainWorkerReport {
  if (!raw || typeof raw !== "object") return fallback;
  const value = raw as Record<string, unknown>;
  const from = typeof value.from === "string" ? (value.from as CaptainInternalThreadStatus) : fallback.from;
  const to = typeof value.to === "string" ? (value.to as CaptainInternalThreadStatus) : fallback.to;
  const kindRaw = value.kind;
  const kind: CaptainWorkerTransitionKind =
    kindRaw === "completed" || kindRaw === "failed" || kindRaw === "waiting" || kindRaw === "attention"
      ? kindRaw
      : fallback.kind;
  return {
    ...(typeof value.captainId === "string" ? { captainId: value.captainId } : {}),
    threadId:
      typeof value.threadId === "string"
        ? value.threadId
        : typeof value.workerThreadId === "string"
          ? value.workerThreadId
          : fallback.threadId,
    environmentId:
      typeof value.environmentId === "string" ? value.environmentId : fallback.environmentId,
    key: typeof value.key === "string" ? value.key : fallback.key,
    title: typeof value.title === "string" ? value.title : fallback.title,
    from,
    to,
    kind,
    attentionLabel:
      typeof value.attentionLabel === "string" || value.attentionLabel === null
        ? (value.attentionLabel as string | null)
        : fallback.attentionLabel,
    needsAttention:
      typeof value.needsAttention === "boolean" ? value.needsAttention : fallback.needsAttention,
    preview:
      typeof value.preview === "string"
        ? value.preview
        : value.preview === null
          ? null
          : typeof value.summary === "string"
            ? value.summary
            : typeof value.error === "string"
              ? value.error
              : typeof value.message === "string"
                ? value.message
                : fallback.preview,
    modelLabel:
      typeof value.modelLabel === "string" || value.modelLabel === null
        ? (value.modelLabel as string | null)
        : fallback.modelLabel,
    occurredAt:
      typeof value.occurredAt === "number" && Number.isFinite(value.occurredAt)
        ? value.occurredAt
        : fallback.occurredAt,
  };
}

export function buildCaptainWakeBatch(
  captain: Pick<CaptainProfile, "id" | "name">,
  reports: ReadonlyArray<CaptainWorkerReport>,
  now = Date.now(),
): CaptainWakeBatch {
  const items =
    reports.length > 0
      ? reports
      : [
          {
            threadId: "unknown",
            title: "Worker",
            from: "running" as const,
            to: "completed" as const,
            kind: "completed" as const,
          },
        ];
  const summary = items
    .map((report) => `${report.title} ${report.kind}`)
    .join("; ");
  return {
    captainId: captain.id,
    captainName: captain.name,
    reports: items,
    summary,
    message: formatCaptainWorkerReportMessage(captain, items),
    createdAt: now,
  };
}

export function createCaptainWakeCoalescer(
  options: CaptainWakeCoalescerOptions = {},
): CaptainWakeCoalescer {
  const nowFn = options.now ?? (() => Date.now());
  const batchWindowMs = options.batchWindowMs ?? 0;
  let pending: CaptainWorkerReport[] = [];
  let firstAt = 0;

  return {
    record: (report, at = nowFn()) => {
      if (pending.length === 0) firstAt = at;
      pending.push({
        ...report,
        ...(options.captainId && !report.captainId ? { captainId: options.captainId } : {}),
        occurredAt: report.occurredAt ?? at,
      });
    },
    flush: (captain, at = nowFn()) => {
      if (pending.length === 0) return { action: "sleep" };
      if (batchWindowMs > 0 && at - firstAt < batchWindowMs) {
        return { action: "sleep", retryAt: firstAt + batchWindowMs };
      }
      const simCaptain = captain ?? {
        id: options.captainId ?? pending[0]?.captainId ?? "captain",
        name: options.captainName ?? "Captain",
      };
      const reports = pending;
      pending = [];
      firstAt = 0;
      return {
        action: "wake",
        batch: buildCaptainWakeBatch(simCaptain, reports, at),
      };
    },
    pending: () => pending.length,
    reset: () => {
      pending = [];
      firstAt = 0;
    },
  };
}

function extractRawReports(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== "object") return [];
  const value = raw as Record<string, unknown>;
  if (Array.isArray(value.reports)) return value.reports;
  if (Array.isArray(value.transitions)) return value.transitions;
  if (Array.isArray(value.items)) return value.items;
  return [];
}

export function normalizeCaptainReportDecision(
  response: CaptainReportResponse,
  captain: Pick<CaptainProfile, "id" | "name">,
  fallbackReport: CaptainWorkerReport,
): CaptainProactiveDecision {
  const action = response.action;
  const shouldWake =
    action === "wake" ||
    response.wake === true ||
    (action === undefined && (response.batch !== undefined || response.reports !== undefined));
  if (!shouldWake) {
    const retryAt = response.retryAt ?? response.dueAt;
    return retryAt !== undefined ? { action: "sleep", retryAt } : { action: "sleep" };
  }
  const rawBatch = response.batch ?? response.payload ?? response;
  const rawReports = extractRawReports(rawBatch);
  const reports =
    rawReports.length > 0
      ? rawReports.map((entry) => coerceReport(entry, fallbackReport))
      : [fallbackReport];
  return {
    action: "wake",
    batch: buildCaptainWakeBatch(captain, reports),
  };
}

type CaptainTurnCommand = typeof threadEnvironment.startTurn;
type CaptainTurnTarget = Parameters<CaptainTurnCommand["run"]>[1];

function sendTurnCommand(): CaptainTurnCommand {
  const alias = threadEnvironment as typeof threadEnvironment & {
    readonly sendTurn?: CaptainTurnCommand;
  };
  return alias.sendTurn ?? threadEnvironment.startTurn;
}

/**
 * Dispatches an internal wake message to the Captain's coordinator thread. It
 * uses the same T3 turn command as the composer and queues quietly.
 */
export async function sendCaptainWakeMessage(input: {
  readonly captain: Pick<CaptainProfile, "id" | "name">;
  readonly coordinatorRef: ScopedThreadRef;
  readonly message: string;
  readonly shell?: {
    readonly modelSelection?: unknown;
    readonly runtimeMode?: unknown;
    readonly interactionMode?: unknown;
  } | null;
}): Promise<boolean> {
  const command = sendTurnCommand();
  const inputPayload = {
    threadId: input.coordinatorRef.threadId,
    message: {
      messageId: MessageId.make(makeUuid()),
      role: "user" as const,
      text: input.message,
      attachments: [],
    },
    ...(input.shell?.modelSelection ? { modelSelection: input.shell.modelSelection } : {}),
    runtimeMode: input.shell?.runtimeMode ?? "approval-required",
    interactionMode: input.shell?.interactionMode ?? "default",
    dispatchMode: "queue" as const,
    waitForSession: true,
  };
  const target = {
    environmentId: input.coordinatorRef.environmentId,
    input: inputPayload,
  } as unknown as CaptainTurnTarget;
  try {
    const result = await runAtomCommand(appAtomRegistry, command, target, {
      reportFailure: false,
      reportDefect: false,
    });
    return result._tag === "Success";
  } catch {
    return false;
  }
}

export const CAPTAIN_STALL_WATCHDOG_INTERVAL_MS = 30_000;
const CAPTAIN_RECENT_FAILED_WINDOW_MS = 15 * 60_000;

/**
 * Active, attention-needing and recently failed workers for the server stall
 * watchdog. Old failures drop out so finished Captain histories stay quiet.
 */
export function buildCaptainStallWorkerInputs(
  rows: ReadonlyArray<CaptainInternalThreadRow>,
  now = Date.now(),
): CaptainStallWorkerInput[] {
  const workers: CaptainStallWorkerInput[] = [];
  for (const row of rows) {
    const failedAtMs = row.completedAtMs ?? row.startedAtMs;
    const recentlyFailed =
      row.status === "failed" &&
      failedAtMs !== null &&
      now - failedAtMs <= CAPTAIN_RECENT_FAILED_WINDOW_MS;
    if (!row.active && !row.needsAttention && !recentlyFailed) continue;
    const activityAtMs = row.completedAtMs ?? row.startedAtMs;
    workers.push({
      threadId: row.threadId,
      title: row.title,
      status: row.status,
      ...(activityAtMs !== null ? { updatedAtMs: activityAtMs } : {}),
      needsAttention: row.needsAttention,
      attentionLabel: row.attentionLabel,
      preview: row.preview,
      hasPendingChildren: false,
    });
  }
  return workers;
}

export interface UseCaptainProactiveBridgeInput {
  readonly captain: CaptainProfile;
  readonly coordinatorRef: ScopedThreadRef | null;
  readonly rows: ReadonlyArray<CaptainInternalThreadRow>;
}

/**
 * Keeps the shared live Captain sync running and auto-adopts newly discovered
 * worker threads. The server reactor is the single proactive wake authority,
 * so this browser hook never reports transitions or sends wake turns.
 */
export function useCaptainProactiveBridge(input: UseCaptainProactiveBridgeInput): void {
  const { captain, rows } = input;
  const internalIdsSignature = captain.internalThreadIds.join("\n");
  const detachedIdsSignature = (captain.detachedThreadIds ?? []).join("\n");
  const archivedIdsSignature = (captain.archivedCoordinatorIds ?? []).join("\n");
  const rowIdentitySignature = useMemo(
    () => rows.map((row) => `${row.key}|${row.threadId}`).join("\n"),
    [rows],
  );

  useEffect(() => {
    startCaptainLiveSync();
  }, []);

  useEffect(() => {
    const known = new Set(captain.internalThreadIds);
    const excluded = new Set<string>();
    const addExcluded = (value: string) => {
      excluded.add(value);
      if (captain.environmentId) excluded.add(`${captain.environmentId}:${value}`);
      const separator = value.indexOf(":");
      if (separator > 0 && separator < value.length - 1) {
        excluded.add(value.slice(separator + 1));
      }
    };
    for (const raw of captain.detachedThreadIds ?? []) {
      const value = typeof raw === "string" ? raw.trim() : "";
      if (value) addExcluded(value);
    }
    for (const raw of captain.archivedCoordinatorIds ?? []) {
      const value = typeof raw === "string" ? raw.trim() : "";
      if (value) addExcluded(value);
    }
    if (captain.coordinatorThreadId) addExcluded(captain.coordinatorThreadId);
    if (captain.draftId) addExcluded(captain.draftId);
    const additions: string[] = [];
    for (const row of rows) {
      if (!row.threadId) continue;
      if (known.has(row.threadId) || excluded.has(row.threadId) || excluded.has(row.key)) {
        continue;
      }
      known.add(row.threadId);
      additions.push(row.threadId);
    }
    if (additions.length > 0) {
      useCaptainStore.getState().adoptInternalThreads(captain.id, additions);
    }
  }, [
    captain.id,
    captain.environmentId,
    captain.coordinatorThreadId,
    captain.draftId,
    internalIdsSignature,
    detachedIdsSignature,
    archivedIdsSignature,
    rowIdentitySignature,
  ]);
}

// The server-side CaptainOrchestrationReactor owns the authoritative stall
// watchdog from SQLite state, so the browser never polls /stall-check.

function CaptainGlobalProactiveWatcher({ captain }: { readonly captain: CaptainProfile }) {
  const coordinatorRef = useMemo(
    () => resolveCaptainCoordinatorRef(captain),
    [captain.environmentId, captain.coordinatorThreadId],
  );
  const rows = useCaptainInternalThreads(captain, coordinatorRef, {
    includeRightPanel: false,
  });
  useCaptainProactiveBridge({ captain, coordinatorRef, rows });
  return null;
}

/**
 * Headless bridge that keeps live Captain sync running and adopts remote child
 * threads for every Captain, including ones whose chat is not currently open.
 */
export function CaptainGlobalProactiveBridge(): ReturnType<typeof createElement> {
  const captains = useCaptains();
  useEffect(() => {
    startCaptainLiveSync();
  }, []);
  return createElement(
    Fragment,
    null,
    captains.map((captain) =>
      createElement(CaptainGlobalProactiveWatcher, { key: captain.id, captain }),
    ),
  );
}

import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import {
  COALESCE_HARD_CAP_MS,
  COALESCE_QUIET_WINDOW_MS,
  MAX_AUTONOMOUS_HOPS,
  type CaptainPriority,
  type CaptainReport,
  type CaptainReportBatch,
  type CaptainReportIngestResult,
  type CaptainReportInput,
} from "./captainTypes.ts";

const P0_KINDS = new Set(["failed", "attention", "question", "approval"]);
const SILENT_MARKERS = new Set(["[no_reply_needed]", "no_reply_needed"]);

export const STALL_MS = 600_000;
export const NUDGE_RETRY_MS = 600_000;
export const MAX_NUDGE_MARKS = 400;
export const MAX_AUTONOMOUS_EXCHANGES = 5;
export const PAIR_RATE_LIMIT = 20;
export const PAIR_RATE_WINDOW_MS = 5 * 60_000;
export const MAX_REPORT_FIELD_CHARS = 2_000;
export const MAX_STALL_PREVIEW_CHARS = 1_500;
export const MAX_SEEN_KEYS = 1_000;
export const MAX_SEEN_HASHES = 500;
export const MAX_PENDING_REPORTS = 500;
export const MAX_WAKE_RETRIES = 5;
export const WAKE_RETRY_BASE_MS = 10_000;
export const WAKE_RETRY_MAX_MS = 160_000;

const ACTIVE_STATUSES = new Set([
  "running",
  "waiting",
  "starting",
  "queued",
  "working",
  "active",
  "in_progress",
]);
const FAILED_STATUSES = new Set(["failed", "failure", "error", "errored", "crashed"]);

export interface CaptainStallWorkerInput {
  readonly threadId?: string;
  readonly workerThreadId?: string;
  readonly id?: string;
  readonly status?: string;
  readonly state?: string;
  readonly kind?: string;
  readonly reason?: string;
  readonly preview?: string;
  readonly summary?: string;
  readonly message?: string;
  readonly body?: string;
  readonly title?: string;
  readonly tests?: ReadonlyArray<string> | string;
  readonly updatedAtMs?: number;
  readonly updatedAt?: number | string;
  readonly lastActivityAtMs?: number;
  readonly lastActiveAtMs?: number;
  readonly runId?: string;
  readonly hasPendingChildren?: boolean;
  readonly needsAttention?: boolean;
  readonly pendingApproval?: boolean;
  readonly approvalPending?: boolean;
  readonly pendingQuestion?: boolean;
  readonly [key: string]: unknown;
}

export interface CaptainStallEvaluationResult {
  readonly action: "wake" | "none";
  readonly batch?: CaptainReportBatch;
  readonly userAttentionIds: ReadonlyArray<string>;
  readonly nudgedIds: ReadonlyArray<string>;
}

type RichCaptainReport = CaptainReport & { readonly preview?: string };

export type CaptainReactorSchedule = (fn: () => void, ms: number) => () => void;

export interface CaptainReactorOptions {
  readonly quietWindowMs?: number;
  readonly hardCapMs?: number;
  readonly maxHops?: number;
  readonly stallMs?: number;
  readonly nudgeRetryMs?: number;
  readonly now?: () => number;
  readonly schedule?: CaptainReactorSchedule;
  readonly onWake?: (captainId: string, batch: CaptainReportBatch) => void | Promise<void>;
  readonly statePath?: string;
  readonly wakeRetryBaseMs?: number;
  readonly wakeRetryMaxMs?: number;
}

const defaultSchedule: CaptainReactorSchedule = (fn, ms) => {
  const timer = setTimeout(fn, Math.max(0, ms));
  timer.unref?.();
  return () => clearTimeout(timer);
};

interface PendingBatch {
  readonly reports: Array<RichCaptainReport>;
  readonly firstAt: number;
  lastAt: number;
  quietCancel: (() => void) | undefined;
  hardCancel: (() => void) | undefined;
  quietGeneration: number;
  hardGeneration: number;
}

interface PersistedPendingBatch {
  readonly reports: ReadonlyArray<RichCaptainReport>;
  readonly firstAt: number;
  readonly lastAt: number;
  readonly failures?: number;
  readonly nextRetryAt?: number;
}

interface PersistedCaptainState {
  readonly seenKeys: ReadonlyArray<string>;
  readonly seenHashes: ReadonlyArray<string>;
  readonly hops: number;
  readonly autonomousStreak?: number;
  readonly workersStreak?: number;
  readonly reportStreak?: number;
  readonly lastReportContentHash?: string | null;
  readonly lastWorkersStateHash?: string | null;
  readonly lastStateHash?: string | null;
  readonly pending?: PersistedPendingBatch;
}

interface PersistedReactorState {
  readonly version: 1;
  readonly captains: Readonly<Record<string, PersistedCaptainState>>;
  readonly nudgeMarks?: Readonly<Record<string, number>>;
}

interface CaptainState {
  readonly seenKeys: Set<string>;
  readonly seenHashes: Set<string>;
  hops: number;
  autonomousStreak: number;
  reportStreak: number;
  lastReportContentHash: string | null;
  lastWorkersStateHash: string | null;
  pending: PendingBatch | undefined;
  wakeFailures: number;
  nextRetryAt: number | null;
  inFlight: ReadonlyArray<RichCaptainReport>;
  readonly pairWakeTimes: Map<string, Array<number>>;
}

const addBoundedSeen = (set: Set<string>, value: string, max: number): void => {
  if (set.has(value)) return;
  set.add(value);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
};

const trimText = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const capText = (value: string, max: number): string => {
  if (value.length <= max) return value;
  if (max <= 1) return value.slice(0, max);
  let end = max - 1;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}…`;
};

const capRichText = (value: unknown): string =>
  capText(trimText(value), MAX_REPORT_FIELD_CHARS);

const readTests = (value: CaptainReportInput["tests"]): ReadonlyArray<string> => {
  if (Array.isArray(value)) {
    return value.map((entry) => trimText(entry)).filter((entry) => entry.length > 0);
  }
  const single = trimText(value);
  return single.length > 0 ? [single] : [];
};

const hashText = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const DEFERRED_WAKE_ERROR = "captain_wake_deferred_queued_run";
export const DEFERRED_WAKE_HANDLER_ERROR = "captain_wake_deferred_handler_unavailable";

const errorText = (error: unknown): string => {
  if (error instanceof Error) {
    const causeText = error.cause === undefined ? "" : ` ${errorText(error.cause)}`;
    return `${error.message}${causeText}`;
  }
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const record = error as { readonly message?: unknown; readonly cause?: unknown };
    if (typeof record.message === "string") {
      const causeText = record.cause === undefined ? "" : ` ${errorText(record.cause)}`;
      return `${record.message}${causeText}`;
    }
    if (record.cause !== undefined) return errorText(record.cause);
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  if (typeof error === "number" || typeof error === "boolean" || typeof error === "bigint") {
    return String(error);
  }
  if (typeof error === "symbol") return error.description ?? "unknown error";
  return "unknown error";
};

const isDeferredWakeError = (error: unknown): boolean => {
  const text = errorText(error);
  return text.includes(DEFERRED_WAKE_ERROR) || text.includes(DEFERRED_WAKE_HANDLER_ERROR);
};

const isPersistedReport = (value: unknown): value is RichCaptainReport => {
  if (typeof value !== "object" || value === null) return false;
  const report = value as Record<string, unknown>;
  return (
    typeof report.workerThreadId === "string" &&
    typeof report.runId === "string" &&
    typeof report.kind === "string" &&
    typeof report.content === "string" &&
    typeof report.contentHash === "string" &&
    typeof report.idempotencyKey === "string" &&
    (report.priority === "P0" || report.priority === "P1" || report.priority === "P2") &&
    Array.isArray(report.tests) &&
    typeof report.receivedAt === "string"
  );
};

const normalizeKind = (raw: string): string => {
  const kind = raw.trim().toLowerCase();
  if (kind === "success" || kind === "done" || kind === "complete") return "completed";
  if (kind === "failure" || kind === "error" || kind === "errored" || kind === "crashed") return "failed";
  if (kind === "needs_attention" || kind === "needs-attention") return "attention";
  return kind || "completed";
};

const normalizeWorkerStatus = (raw: string): string => {
  const status = raw.trim().toLowerCase();
  if (FAILED_STATUSES.has(status)) return "failed";
  if (status === "needs_attention" || status === "needs-attention") return "attention";
  return status;
};

const LEAKED_SYNTHETIC_TURN_RE =
  /^(?:user\s*\n\s*)?<\/?(?:USER_REQUEST|ADDITIONAL_METADATA|SYSTEM_MESSAGE|t3_context)\b/i;

const isSilentContent = (content: string): boolean => {
  const normalized = content.trim().toLowerCase();
  if (normalized.length === 0) return true;
  if (SILENT_MARKERS.has(normalized)) return true;
  const newline = normalized.indexOf("\n");
  if (newline >= 0) {
    const firstLine = normalized.slice(0, newline).trim().replace(/[.!]+$/, "");
    const rest = normalized.slice(newline + 1).trim();
    if (
      SILENT_MARKERS.has(firstLine) &&
      (rest.length === 0 ||
        LEAKED_SYNTHETIC_TURN_RE.test(rest) ||
        /<\/?(?:user_request|additional_metadata)\b/i.test(rest))
    ) {
      return true;
    }
  }
  return normalized.replaceAll(/[.!\s]/g, "") === "";
};

const normalizeReport = (
  input: CaptainReportInput,
  nowMs: number,
): RichCaptainReport => {
  const workerThreadId =
    trimText(input.workerThreadId) || trimText(input.workerId) || trimText(input.threadId) || "unknown-worker";
  const runId = trimText(input.runId) || "unknown-run";
  const kind = normalizeKind(trimText(input.kind) || trimText(input.status) || "completed");
  const title = capRichText(input.title);
  const summary = capRichText(input.summary);
  const message = capRichText(input.message);
  const body = capRichText(input.body);
  const preview = capRichText(input.preview);
  const text = capRichText(input.text);
  const explicitContent = capRichText(input.content);
  const contentParts = [summary, message, body, preview, text, explicitContent].filter(
    (part, index, all) => part.length > 0 && all.indexOf(part) === index,
  );
  const content = contentParts.length > 0 ? contentParts.join("\n\n") : title;
  const normalizedContent = content.replaceAll(/\s+/g, " ").trim();
  const contentHash = hashText(normalizedContent);
  const idempotencyKey = `${workerThreadId}:${runId}:${kind}`;
  const status = trimText(input.status);

  let priority: CaptainPriority;
  if (P0_KINDS.has(kind)) {
    priority = "P0";
  } else if (isSilentContent(normalizedContent)) {
    priority = "P2";
  } else {
    priority = "P1";
  }

  const report: RichCaptainReport = {
    workerThreadId,
    runId,
    kind,
    ...(status.length > 0 ? { status } : {}),
    ...(title.length > 0 ? { title } : {}),
    ...(summary.length > 0 ? { summary } : {}),
    ...(message.length > 0 ? { message } : {}),
    ...(body.length > 0 ? { body } : {}),
    ...(preview.length > 0 ? { preview } : {}),
    ...(trimText(input.proof).length > 0 ? { proof: trimText(input.proof) } : {}),
    tests: readTests(input.tests),
    content,
    priority,
    idempotencyKey,
    contentHash,
    receivedAt: new Date(nowMs).toISOString(),
  };
  return report;
};

const resolveWorkerId = (worker: CaptainStallWorkerInput): string =>
  trimText(worker.threadId) ||
  trimText(worker.workerThreadId) ||
  trimText(worker.id) ||
  "unknown-worker";

const readWorkerUpdatedAtMs = (worker: CaptainStallWorkerInput): number | undefined => {
  const raw =
    worker.updatedAtMs ?? worker.updatedAt ?? worker.lastActivityAtMs ?? worker.lastActiveAtMs;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

const workerPreviewText = (worker: CaptainStallWorkerInput): string =>
  trimText(worker.preview) ||
  trimText(worker.lastMessage) ||
  trimText(worker.summary) ||
  trimText(worker.message) ||
  trimText(worker.body) ||
  trimText(worker.title);

const workerNeedsAttention = (worker: CaptainStallWorkerInput, status: string): boolean =>
  worker.needsAttention === true ||
  worker.pendingApproval === true ||
  worker.approvalPending === true ||
  worker.pendingQuestion === true ||
  status === "attention" ||
  status === "needs_attention" ||
  status === "question" ||
  status === "approval";

const attentionKindFor = (worker: CaptainStallWorkerInput, status: string): string => {
  if (
    worker.pendingApproval === true ||
    worker.approvalPending === true ||
    status === "approval" ||
    status.includes("approval")
  ) {
    return "approval";
  }
  if (worker.pendingQuestion === true || status === "question" || status.includes("question")) {
    return "question";
  }
  return "attention";
};

const computeWorkersStateHash = (workers: ReadonlyArray<CaptainStallWorkerInput>): string => {
  const entries = workers
    .map((worker) => {
      const status = normalizeWorkerStatus(
        trimText(worker.status) || trimText(worker.state) || trimText(worker.kind),
      );
      return {
        id: resolveWorkerId(worker),
        status,
        preview: capText(workerPreviewText(worker), MAX_STALL_PREVIEW_CHARS),
        attention: workerNeedsAttention(worker, status),
        pendingChildren: worker.hasPendingChildren === true,
        reason: trimText(worker.reason),
      };
    })
    .sort((left, right) => left.id.localeCompare(right.id));
  return hashText(JSON.stringify(entries));
};

const formatSingleReport = (report: RichCaptainReport, index: number, total: number): string => {
  const lines: Array<string> = [];
  lines.push(total > 1 ? `Report ${index + 1}/${total}` : "Report");
  lines.push(`Worker: ${report.workerThreadId} | Run: ${report.runId} | Kind: ${report.kind}`);
  if (report.status !== undefined) lines.push(`Status: ${report.status}`);
  if (report.title !== undefined) lines.push(`Title: ${report.title}`);
  if (report.content.length > 0) {
    lines.push("Summary:");
    lines.push(report.content);
  }
  if (report.proof !== undefined) {
    lines.push("Proof:");
    lines.push(report.proof);
  }
  if (report.tests.length > 0) {
    lines.push(`Tests: ${report.tests.join(", ")}`);
  }
  return lines.join("\n");
};

export function formatReportBatchPayload(
  captainId: string,
  reports: ReadonlyArray<CaptainReport>,
  createdAt: string,
): string {
  const body = reports
    .map((report, index) => formatSingleReport(report as RichCaptainReport, index, reports.length))
    .join("\n\n");
  return `[Captain internal report]\nCaptain: ${captainId}\nReceived: ${createdAt}\n\n${body}`;
}

const makeBatch = (
  captainId: string,
  reports: ReadonlyArray<RichCaptainReport>,
  nowMs: number,
): CaptainReportBatch => {
  const createdAt = new Date(nowMs).toISOString();
  const reportKeys = reports.map((report) => report.idempotencyKey).join("|");
  const deliveryId = hashText(`${captainId}:${createdAt}:${reportKeys}`).slice(0, 24);
  return {
    captainId,
    deliveryId,
    reports,
    payload: formatReportBatchPayload(captainId, reports, createdAt),
    createdAt,
  };
};

export class CaptainReactor {
  private readonly quietWindowMs: number;
  private readonly hardCapMs: number;
  private readonly maxHops: number;
  private readonly stallMs: number;
  private readonly nudgeRetryMs: number;
  private readonly now: () => number;
  private readonly schedule: CaptainReactorSchedule;
  private readonly onWake: CaptainReactorOptions["onWake"];
  private readonly statePath: string | undefined;
  private readonly wakeRetryBaseMs: number;
  private readonly wakeRetryMaxMs: number;
  private readonly states = new Map<string, CaptainState>();
  private readonly nudgeMarks = new Map<string, number>();

  constructor(options: CaptainReactorOptions = {}) {
    this.quietWindowMs = options.quietWindowMs ?? COALESCE_QUIET_WINDOW_MS;
    this.hardCapMs = options.hardCapMs ?? COALESCE_HARD_CAP_MS;
    this.maxHops = options.maxHops ?? MAX_AUTONOMOUS_HOPS;
    this.stallMs = options.stallMs ?? STALL_MS;
    this.nudgeRetryMs = options.nudgeRetryMs ?? NUDGE_RETRY_MS;
    this.now = options.now ?? (() => Date.now());
    this.schedule = options.schedule ?? defaultSchedule;
    this.onWake = options.onWake;
    this.statePath = options.statePath;
    this.wakeRetryBaseMs = Math.max(0, options.wakeRetryBaseMs ?? WAKE_RETRY_BASE_MS);
    this.wakeRetryMaxMs = Math.max(0, options.wakeRetryMaxMs ?? WAKE_RETRY_MAX_MS);
    this.loadPersistedState();
  }

  private getState(captainId: string): CaptainState {
    let state = this.states.get(captainId);
    if (state === undefined) {
      state = {
        seenKeys: new Set(),
        seenHashes: new Set(),
        hops: 0,
        autonomousStreak: 0,
        reportStreak: 0,
        lastReportContentHash: null,
        lastWorkersStateHash: null,
        pending: undefined,
        wakeFailures: 0,
        nextRetryAt: null,
        inFlight: [],
        pairWakeTimes: new Map(),
      };
      this.states.set(captainId, state);
    }
    return state;
  }

  private loadPersistedState(): void {
    if (this.statePath === undefined) return;
    let parsed: PersistedReactorState;
    try {
      parsed = JSON.parse(NodeFs.readFileSync(this.statePath, "utf8")) as PersistedReactorState;
    } catch {
      return;
    }
    if (parsed?.version !== 1 || typeof parsed.captains !== "object" || parsed.captains === null) {
      return;
    }
    for (const [captainId, persisted] of Object.entries(parsed.captains)) {
      if (persisted === undefined || persisted === null) continue;
      const state = this.getState(captainId);
      for (const key of persisted.seenKeys ?? []) {
        addBoundedSeen(state.seenKeys, key, MAX_SEEN_KEYS);
      }
      for (const hash of persisted.seenHashes ?? []) {
        addBoundedSeen(state.seenHashes, hash, MAX_SEEN_HASHES);
      }
      state.hops = Number.isFinite(persisted.hops) ? Math.max(0, Math.floor(persisted.hops)) : 0;
      const persistedWorkersStreak =
        typeof persisted.workersStreak === "number" && Number.isFinite(persisted.workersStreak)
          ? persisted.workersStreak
          : persisted.autonomousStreak;
      state.autonomousStreak =
        typeof persistedWorkersStreak === "number" && Number.isFinite(persistedWorkersStreak)
          ? Math.max(0, Math.floor(persistedWorkersStreak))
          : 0;
      state.reportStreak =
        typeof persisted.reportStreak === "number" && Number.isFinite(persisted.reportStreak)
          ? Math.max(0, Math.floor(persisted.reportStreak))
          : 0;
      const legacyHash =
        typeof persisted.lastStateHash === "string" ? persisted.lastStateHash : null;
      state.lastReportContentHash =
        typeof persisted.lastReportContentHash === "string"
          ? persisted.lastReportContentHash
          : legacyHash;
      state.lastWorkersStateHash =
        typeof persisted.lastWorkersStateHash === "string"
          ? persisted.lastWorkersStateHash
          : legacyHash;
      const persistedPending = persisted.pending;
      if (
        typeof persistedPending === "object" &&
        persistedPending !== null &&
        Array.isArray(persistedPending.reports) &&
        typeof persistedPending.firstAt === "number" &&
        Number.isFinite(persistedPending.firstAt) &&
        typeof persistedPending.lastAt === "number" &&
        Number.isFinite(persistedPending.lastAt)
      ) {
        const filteredReports = persistedPending.reports.filter(isPersistedReport);
        const reports =
          filteredReports.length > MAX_PENDING_REPORTS
            ? filteredReports.slice(filteredReports.length - MAX_PENDING_REPORTS)
            : filteredReports;
        if (reports.length > 0) {
          state.pending = {
            reports,
            firstAt: persistedPending.firstAt,
            lastAt: persistedPending.lastAt,
            quietCancel: undefined,
            hardCancel: undefined,
            quietGeneration: 0,
            hardGeneration: 0,
          };
          state.wakeFailures =
            typeof persistedPending.failures === "number" &&
            Number.isFinite(persistedPending.failures)
              ? Math.max(0, Math.floor(persistedPending.failures))
              : 0;
          state.nextRetryAt =
            typeof persistedPending.nextRetryAt === "number" &&
            Number.isFinite(persistedPending.nextRetryAt)
              ? persistedPending.nextRetryAt
              : null;
          const nowMs = this.now();
          if (state.wakeFailures <= MAX_WAKE_RETRIES) {
            if (state.nextRetryAt !== null) {
              this.scheduleQuietFlush(captainId, state, state.nextRetryAt - nowMs);
            } else {
              this.scheduleQuietFlush(
                captainId,
                state,
                state.pending.lastAt + this.quietWindowMs - nowMs,
              );
              this.scheduleHardCapFlush(
                captainId,
                state,
                state.pending.firstAt + this.hardCapMs - nowMs,
              );
            }
          }
        }
      }
    }
    const marks = parsed.nudgeMarks;
    if (typeof marks === "object" && marks !== null) {
      for (const [key, value] of Object.entries(marks)) {
        if (typeof value === "number" && Number.isFinite(value)) this.nudgeMarks.set(key, value);
      }
      this.pruneNudgeMarks();
    }
  }

  private persistState(): void {
    if (this.statePath === undefined) return;
    const captains: Record<string, PersistedCaptainState> = {};
    for (const [captainId, state] of this.states) {
      const pendingReports = state.pending?.reports ?? [];
      const seenPendingKeys = new Set<string>();
      const combinedReports: Array<RichCaptainReport> = [];
      for (const report of [...state.inFlight, ...pendingReports]) {
        if (seenPendingKeys.has(report.idempotencyKey)) continue;
        seenPendingKeys.add(report.idempotencyKey);
        combinedReports.push(report);
      }
      const serializedReports =
        combinedReports.length > MAX_PENDING_REPORTS
          ? combinedReports.slice(combinedReports.length - MAX_PENDING_REPORTS)
          : combinedReports;
      const inFlightTimes = state.inFlight
        .map((report) => Date.parse(report.receivedAt))
        .filter((time) => Number.isFinite(time));
      const pendingFirstAt =
        state.pending?.firstAt ??
        (inFlightTimes.length > 0 ? Math.min(...inFlightTimes) : undefined);
      const pendingLastAt =
        state.pending?.lastAt ??
        (inFlightTimes.length > 0 ? Math.max(...inFlightTimes) : undefined);
      captains[captainId] = {
        seenKeys: [...state.seenKeys],
        seenHashes: [...state.seenHashes],
        hops: state.hops,
        autonomousStreak: state.autonomousStreak,
        workersStreak: state.autonomousStreak,
        reportStreak: state.reportStreak,
        lastReportContentHash: state.lastReportContentHash,
        lastWorkersStateHash: state.lastWorkersStateHash,
        ...(serializedReports.length === 0
          ? {}
          : {
              pending: {
                reports: serializedReports,
                firstAt: pendingFirstAt ?? this.now(),
                lastAt: pendingLastAt ?? pendingFirstAt ?? this.now(),
                ...(state.wakeFailures === 0 ? {} : { failures: state.wakeFailures }),
                ...(state.nextRetryAt === null ? {} : { nextRetryAt: state.nextRetryAt }),
              },
            }),
      };
    }
    const nudgeMarks: Record<string, number> = {};
    for (const [key, claimedAt] of this.nudgeMarks) nudgeMarks[key] = claimedAt;
    const payload: PersistedReactorState = { version: 1, captains, nudgeMarks };
    try {
      NodeFs.mkdirSync(NodePath.dirname(this.statePath), { recursive: true });
      const tempPath = `${this.statePath}.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}.tmp`;
      NodeFs.writeFileSync(tempPath, `${JSON.stringify(payload)}\n`, "utf8");
      NodeFs.renameSync(tempPath, this.statePath);
    } catch {
      // Reactor memory remains the source of truth if the optional state file cannot be written.
    }
  }

  private pruneNudgeMarks(): void {
    if (this.nudgeMarks.size <= MAX_NUDGE_MARKS) return;
    const entries = [...this.nudgeMarks.entries()].sort((left, right) => left[1] - right[1]);
    const excess = this.nudgeMarks.size - MAX_NUDGE_MARKS;
    for (let index = 0; index < excess; index += 1) {
      const entry = entries[index];
      if (entry !== undefined) this.nudgeMarks.delete(entry[0]);
    }
  }

  private isNudgeMarked(key: string, nowMs: number): boolean {
    const claimedAt = this.nudgeMarks.get(key);
    if (claimedAt === undefined) return false;
    return nowMs - claimedAt < this.nudgeRetryMs;
  }

  private claimNudgeMark(key: string, nowMs: number): boolean {
    if (this.isNudgeMarked(key, nowMs)) return false;
    this.nudgeMarks.set(key, nowMs);
    this.pruneNudgeMarks();
    return true;
  }

  private pairWithinLimit(state: CaptainState, workerId: string, nowMs: number): boolean {
    const cutoff = nowMs - PAIR_RATE_WINDOW_MS;
    const recent = (state.pairWakeTimes.get(workerId) ?? []).filter((at) => at > cutoff);
    state.pairWakeTimes.set(workerId, recent);
    return recent.length < PAIR_RATE_LIMIT;
  }

  private recordPairWake(state: CaptainState, workerId: string, nowMs: number): void {
    const times = state.pairWakeTimes.get(workerId) ?? [];
    times.push(nowMs);
    state.pairWakeTimes.set(workerId, times);
  }

  private recordReportStreak(state: CaptainState, reports: ReadonlyArray<RichCaptainReport>): void {
    const stateHash = hashText(
      reports
        .map((report) => report.contentHash)
        .sort()
        .join("|"),
    );
    if (state.lastReportContentHash !== stateHash) {
      state.lastReportContentHash = stateHash;
      state.reportStreak = 0;
    }
    state.reportStreak += 1;
  }

  private clearPendingTimers(pending: PendingBatch | undefined): void {
    if (pending === undefined) return;
    pending.quietCancel?.();
    pending.hardCancel?.();
    pending.quietCancel = undefined;
    pending.hardCancel = undefined;
  }

  private scheduleQuietFlush(
    captainId: string,
    state: CaptainState,
    delayMs: number = this.quietWindowMs,
  ): void {
    const pending = state.pending;
    if (pending === undefined) return;
    pending.quietCancel?.();
    pending.quietCancel = undefined;
    const generation = ++pending.quietGeneration;
    pending.quietCancel = this.schedule(() => {
      if (state.pending !== pending || pending.quietGeneration !== generation) return;
      this.flushScheduled(captainId);
    }, Math.max(0, delayMs));
  }

  private scheduleHardCapFlush(
    captainId: string,
    state: CaptainState,
    delayMs?: number,
  ): void {
    const pending = state.pending;
    if (pending === undefined) return;
    pending.hardCancel?.();
    pending.hardCancel = undefined;
    const remaining = Math.max(
      0,
      delayMs ?? pending.firstAt + this.hardCapMs - this.now(),
    );
    const generation = ++pending.hardGeneration;
    pending.hardCancel = this.schedule(() => {
      if (state.pending !== pending || pending.hardGeneration !== generation) return;
      this.flushScheduled(captainId);
    }, remaining);
  }

  private flushScheduled(captainId: string): void {
    const state = this.getState(captainId);
    const result = this.flushPending(captainId, true);
    if (result === undefined) return;
    this.invokeWake(captainId, state, result, result.reports, () =>
      this.rollbackProgress(state),
    );
  }

  private rollbackProgress(state: CaptainState): void {
    state.hops = Math.max(0, state.hops - 1);
    state.autonomousStreak = Math.max(0, state.autonomousStreak - 1);
    state.reportStreak = Math.max(0, state.reportStreak - 1);
  }

  private restorePendingReports(
    captainId: string,
    state: CaptainState,
    reports: ReadonlyArray<RichCaptainReport>,
  ): void {
    if (reports.length === 0 || this.states.get(captainId) !== state) return;
    const existing = state.pending;
    const combined = [...reports, ...(existing?.reports ?? [])];
    const capped =
      combined.length > MAX_PENDING_REPORTS
        ? combined.slice(combined.length - MAX_PENDING_REPORTS)
        : combined;
    const nowMs = this.now();
    this.clearPendingTimers(existing);
    state.pending = {
      reports: capped,
      firstAt: existing?.firstAt ?? nowMs,
      lastAt: existing?.lastAt ?? nowMs,
      quietCancel: undefined,
      hardCancel: undefined,
      quietGeneration: 0,
      hardGeneration: 0,
    };
    this.persistState();
  }

  private invokeWake(
    captainId: string,
    state: CaptainState,
    batch: CaptainReportBatch,
    reports: ReadonlyArray<RichCaptainReport>,
    rollback: () => void,
  ): void {
    const onWake = this.onWake;
    if (onWake === undefined) {
      this.restorePendingReports(captainId, state, reports);
      return;
    }
    const removeInFlight = () => {
      const delivered = new Set<RichCaptainReport>(reports);
      state.inFlight = state.inFlight.filter((report) => !delivered.has(report));
    };
    state.inFlight = [...state.inFlight, ...reports];
    this.persistState();
    let failed = false;
    let settled = false;
    const succeed = () => {
      if (settled) return;
      settled = true;
      if (this.states.get(captainId) !== state) return;
      removeInFlight();
      state.wakeFailures = 0;
      state.nextRetryAt = null;
      this.persistState();
    };
    const fail = (error?: unknown) => {
      if (failed || settled) return;
      failed = true;
      settled = true;
      if (this.states.get(captainId) !== state) return;
      removeInFlight();
      rollback();
      if (isDeferredWakeError(error)) {
        this.requeueDeferredBatch(captainId, state, reports);
      } else {
        this.requeueFailedBatch(captainId, state, reports);
      }
    };
    try {
      const outcome = onWake(captainId, batch);
      if (
        outcome !== undefined &&
        outcome !== null &&
        typeof (outcome as { readonly then?: unknown }).then === "function"
      ) {
        void Promise.resolve(outcome).then(succeed, fail);
      } else {
        succeed();
      }
    } catch (error) {
      fail(error);
    }
  }

  private requeueBatch(
    captainId: string,
    state: CaptainState,
    reports: ReadonlyArray<RichCaptainReport>,
    options: { readonly countFailure: boolean },
  ): void {
    if (reports.length === 0 || this.states.get(captainId) !== state) return;
    const nowMs = this.now();
    const existing = state.pending;
    const combined = [...reports, ...(existing?.reports ?? [])];
    const capped =
      combined.length > MAX_PENDING_REPORTS
        ? combined.slice(combined.length - MAX_PENDING_REPORTS)
        : combined;
    const reportTimes = reports
      .map((report) => Date.parse(report.receivedAt))
      .filter((time) => Number.isFinite(time));
    const fallbackFirstAt = reportTimes.length > 0 ? Math.min(...reportTimes) : nowMs;
    const fallbackLastAt = reportTimes.length > 0 ? Math.max(...reportTimes) : nowMs;
    const firstAt = existing?.firstAt ?? fallbackFirstAt;
    const lastAt = existing?.lastAt ?? fallbackLastAt;
    this.clearPendingTimers(existing);
    if (options.countFailure) {
      state.wakeFailures += 1;
      const delayMs = Math.min(
        this.wakeRetryBaseMs * 2 ** Math.max(0, state.wakeFailures - 1),
        this.wakeRetryMaxMs,
      );
      state.nextRetryAt = nowMs + delayMs;
      state.pending = {
        reports: capped,
        firstAt,
        lastAt,
        quietCancel: undefined,
        hardCancel: undefined,
        quietGeneration: 0,
        hardGeneration: 0,
      };
      const shouldRetry =
        state.wakeFailures <= MAX_WAKE_RETRIES && state.hops < this.maxHops;
      if (shouldRetry) {
        this.scheduleQuietFlush(captainId, state, delayMs);
      }
    } else {
      state.nextRetryAt = null;
      state.pending = {
        reports: capped,
        firstAt,
        lastAt,
        quietCancel: undefined,
        hardCancel: undefined,
        quietGeneration: 0,
        hardGeneration: 0,
      };
      if (state.hops < this.maxHops) {
        this.scheduleQuietFlush(captainId, state, this.quietWindowMs);
        this.scheduleHardCapFlush(captainId, state);
      }
    }
    this.persistState();
  }

  private requeueFailedBatch(
    captainId: string,
    state: CaptainState,
    reports: ReadonlyArray<RichCaptainReport>,
  ): void {
    this.requeueBatch(captainId, state, reports, { countFailure: true });
  }

  private requeueDeferredBatch(
    captainId: string,
    state: CaptainState,
    reports: ReadonlyArray<RichCaptainReport>,
  ): void {
    this.requeueBatch(captainId, state, reports, { countFailure: false });
  }

  private _takePending(captainId: string, state: CaptainState): Array<RichCaptainReport> {
    const pending = state.pending;
    if (pending === undefined) return [];
    this.clearPendingTimers(pending);
    state.pending = undefined;
    return [...pending.reports];
  }

  private _flushWithReports(
    captainId: string,
    state: CaptainState,
    reports: ReadonlyArray<RichCaptainReport>,
  ): CaptainReportIngestResult {
    if (state.hops >= this.maxHops) {
      this.persistState();
      return { action: "ignored", reason: "hop_limit" };
    }
    const nowMs = this.now();
    const batch = makeBatch(captainId, reports, nowMs);
    state.hops += 1;
    this.recordReportStreak(state, reports);
    this.persistState();
    return { action: "wake", batch };
  }

  private flushPending(captainId: string, _invokeWake: boolean): CaptainReportBatch | undefined {
    const state = this.getState(captainId);
    const pending = state.pending;
    if (pending === undefined) return undefined;
    if (this.onWake === undefined) return undefined;
    if (state.hops >= this.maxHops) {
      this.persistState();
      return undefined;
    }
    const reports = this._takePending(captainId, state);
    if (reports.length === 0) return undefined;
    const batch = makeBatch(captainId, reports, this.now());
    state.hops += 1;
    this.recordReportStreak(state, reports);
    this.persistState();
    return batch;
  }

  ingestReport(captainId: string, input: CaptainReportInput): CaptainReportIngestResult {
    const state = this.getState(captainId);
    const nowMs = this.now();
    const report = normalizeReport(input, nowMs);

    if (state.seenKeys.has(report.idempotencyKey)) {
      return { action: "ignored", reason: "duplicate_report" };
    }

    const hasContent = report.content.trim().length > 0;
    const scopedContentHash = `${report.workerThreadId}:${report.runId ?? report.kind}:${report.contentHash}`;
    if (hasContent && state.seenHashes.has(scopedContentHash)) {
      this.persistState();
      return { action: "ignored", reason: "duplicate_content" };
    }

    if (report.priority === "P2") {
      this.persistState();
      return { action: "ignored", reason: "empty_or_silent" };
    }

    if (report.priority === "P0") {
      if (state.hops >= this.maxHops) {
        this.persistState();
        return { action: "ignored", reason: "hop_limit" };
      }
      const pendingReports = this._takePending(captainId, state);
      const reports = [...pendingReports, report];
      addBoundedSeen(state.seenKeys, report.idempotencyKey, MAX_SEEN_KEYS);
      if (hasContent) addBoundedSeen(state.seenHashes, scopedContentHash, MAX_SEEN_HASHES);
      state.wakeFailures = 0;
      state.nextRetryAt = null;
      const result = this._flushWithReports(captainId, state, reports);
      if (result.action === "wake" && result.batch !== undefined) {
        this.invokeWake(captainId, state, result.batch, reports, () =>
          this.rollbackProgress(state),
        );
      }
      return result;
    }

    if (state.hops >= this.maxHops) {
      this.persistState();
      return { action: "ignored", reason: "hop_limit" };
    }

    addBoundedSeen(state.seenKeys, report.idempotencyKey, MAX_SEEN_KEYS);
    if (hasContent) addBoundedSeen(state.seenHashes, scopedContentHash, MAX_SEEN_HASHES);

    if (state.pending === undefined) {
      state.wakeFailures = 0;
      state.nextRetryAt = null;
      state.pending = {
        reports: [report],
        firstAt: nowMs,
        lastAt: nowMs,
        quietCancel: undefined,
        hardCancel: undefined,
        quietGeneration: 0,
        hardGeneration: 0,
      };
      this.scheduleQuietFlush(captainId, state);
      this.scheduleHardCapFlush(captainId, state);
    } else {
      state.wakeFailures = 0;
      state.nextRetryAt = null;
      state.pending.reports.push(report);
      if (state.pending.reports.length > MAX_PENDING_REPORTS) {
        state.pending.reports.splice(
          0,
          state.pending.reports.length - MAX_PENDING_REPORTS,
        );
      }
      state.pending.lastAt = nowMs;
      this.scheduleQuietFlush(captainId, state);
      const hardRemaining = state.pending.firstAt + this.hardCapMs - nowMs;
      if (hardRemaining <= 0) {
        const batch = this.flushPending(captainId, true);
        if (batch !== undefined) {
          this.invokeWake(captainId, state, batch, batch.reports, () =>
            this.rollbackProgress(state),
          );
          return { action: "wake", batch };
        }
        return { action: "ignored", reason: "hop_limit" };
      }
    }
    this.persistState();
    const pending = state.pending;
    if (pending !== undefined && this.hardCapMs <= 0) {
      const batch = this.flushPending(captainId, true);
      if (batch !== undefined) {
        this.invokeWake(captainId, state, batch, batch.reports, () =>
          this.rollbackProgress(state),
        );
        return { action: "wake", batch };
      }
      return { action: "ignored", reason: "hop_limit" };
    }
    return { action: "coalescing" };
  }

  evaluateStalls(
    captainId: string,
    workers: ReadonlyArray<CaptainStallWorkerInput>,
    nowOverride?: number,
  ): CaptainStallEvaluationResult {
    const state = this.getState(captainId);
    const nowMs =
      nowOverride !== undefined && Number.isFinite(nowOverride) ? nowOverride : this.now();
    const stateHash = computeWorkersStateHash(workers);
    if (state.lastWorkersStateHash !== stateHash) {
      state.lastWorkersStateHash = stateHash;
      state.autonomousStreak = 0;
    }

    const userAttentionIds: Array<string> = [];
    const nudgedIds: Array<string> = [];
    const reports: Array<RichCaptainReport> = [];
    const addAttention = (id: string): void => {
      if (!userAttentionIds.includes(id)) userAttentionIds.push(id);
    };
    const circuitOpen = state.autonomousStreak >= MAX_AUTONOMOUS_EXCHANGES;
    const wakeBlocked = circuitOpen || state.hops >= this.maxHops;

    for (const worker of workers) {
      const id = resolveWorkerId(worker);
      if (id.length === 0) continue;
      if (worker.hasPendingChildren === true) continue;

      const rawStatus =
        trimText(worker.status) || trimText(worker.state) || trimText(worker.kind) || "";
      const status = normalizeWorkerStatus(rawStatus);
      const kind = normalizeKind(trimText(worker.kind) || trimText(worker.status) || rawStatus);
      const rawUpdatedAtMs = readWorkerUpdatedAtMs(worker);
      const updatedAtMs = rawUpdatedAtMs ?? 0;
      const preview = capText(workerPreviewText(worker), MAX_STALL_PREVIEW_CHARS);
      const workerRunId = trimText(worker.runId);
      const stableRunId =
        workerRunId.length > 0 ? `stall:${workerRunId}` : `stall:${id}:${updatedAtMs}`;
      const stableMarkSuffix = workerRunId.length > 0 ? workerRunId : "active";

      if (workerNeedsAttention(worker, status)) {
        addAttention(id);
        const attentionKind = attentionKindFor(worker, status);
        const reason = trimText(worker.reason) || attentionKind;
        const markKey = `${id}:${workerRunId.length > 0 ? workerRunId : "attention"}:${reason}`;
        if (wakeBlocked) continue;
        if (this.isNudgeMarked(markKey, nowMs)) continue;
        if (!this.pairWithinLimit(state, id, nowMs)) continue;
        if (!this.claimNudgeMark(markKey, nowMs)) continue;
        this.recordPairWake(state, id, nowMs);
        nudgedIds.push(id);
        const description =
          attentionKind === "approval"
            ? `Worker ${id} needs approval to continue.`
            : attentionKind === "question"
              ? `Worker ${id} is waiting for an answer to a question.`
              : `Worker ${id} needs attention.`;
        reports.push(
          normalizeReport(
            {
              workerThreadId: id,
              runId: stableRunId,
              kind: attentionKind,
              status: status || attentionKind,
              title: `Worker ${id} needs ${attentionKind === "attention" ? "attention" : attentionKind}`,
              summary: description,
              ...(preview.length > 0 ? { preview } : {}),
              ...(worker.tests !== undefined ? { tests: worker.tests } : {}),
            },
            nowMs,
          ),
        );
        continue;
      }

      const failed = FAILED_STATUSES.has(status) || kind === "failed";
      const active = ACTIVE_STATUSES.has(status);
      const idleMs = nowMs - updatedAtMs;
      const stalled = active && rawUpdatedAtMs !== undefined && idleMs >= this.stallMs;
      if (!failed && !stalled) continue;

      if (wakeBlocked) {
        addAttention(id);
        continue;
      }

      if (failed) {
        const failedKey = `${id}:${workerRunId || "failed"}:failed`;
        const alreadyReported =
          state.seenKeys.has(failedKey) ||
          state.seenKeys.has(`${id}:unknown-run:failed`) ||
          (workerRunId.length > 0 && state.seenKeys.has(`${id}:${workerRunId}:failed`));
        if (alreadyReported) continue;
        const reason = trimText(worker.reason) || "failed";
        const markKey = `${id}:${workerRunId || "failed"}:${reason}`;
        if (this.isNudgeMarked(markKey, nowMs)) continue;
        if (!this.pairWithinLimit(state, id, nowMs)) continue;
        if (!this.claimNudgeMark(markKey, nowMs)) continue;
        addBoundedSeen(state.seenKeys, failedKey, MAX_SEEN_KEYS);
        this.recordPairWake(state, id, nowMs);
        nudgedIds.push(id);

        const summary = `Worker ${id} failed${status !== "" && status !== "failed" ? ` (status: ${status})` : ""}.`;
        reports.push(
          normalizeReport(
            {
              workerThreadId: id,
              runId: workerRunId.length > 0 ? `stall:${workerRunId}` : `stall:${id}:failed`,
              kind: "failed",
              status: status || "failed",
              title: `Worker ${id} failed`,
              summary,
              ...(preview.length > 0 ? { preview } : {}),
              ...(worker.tests !== undefined ? { tests: worker.tests } : {}),
            },
            nowMs,
          ),
        );
        continue;
      }

      const reason = trimText(worker.reason) || "stalled";
      const markKey = `${id}:${stableMarkSuffix}:${reason}`;
      if (this.isNudgeMarked(markKey, nowMs)) continue;
      if (!this.pairWithinLimit(state, id, nowMs)) continue;
      if (!this.claimNudgeMark(markKey, nowMs)) continue;
      this.recordPairWake(state, id, nowMs);
      nudgedIds.push(id);

      const idleSeconds = Math.max(0, Math.round(idleMs / 1000));
      const summary = `Worker ${id} is stalled with no progress for ${idleSeconds}s (status: ${status || "active"}).`;
      reports.push(
        normalizeReport(
          {
            workerThreadId: id,
            runId: stableRunId,
            kind: "stalled",
            status: status || "running",
            title: `Worker ${id} stalled`,
            summary,
            ...(preview.length > 0 ? { preview } : {}),
            ...(worker.tests !== undefined ? { tests: worker.tests } : {}),
          },
          nowMs,
        ),
      );
    }

    if (reports.length === 0) {
      this.persistState();
      return { action: "none", userAttentionIds, nudgedIds };
    }

    const batch = makeBatch(captainId, reports, nowMs);
    state.autonomousStreak += 1;
    state.hops += 1;
    state.wakeFailures = 0;
    state.nextRetryAt = null;
    this.persistState();
    this.invokeWake(captainId, state, batch, batch.reports, () =>
      this.rollbackProgress(state),
    );
    return { action: "wake", batch, userAttentionIds, nudgedIds };
  }

  flush(captainId: string): CaptainReportBatch | undefined {
    return this.flushPending(captainId, false);
  }

  resetHopsOnly(captainId: string): void {
    const state = this.getState(captainId);
    state.hops = 0;
    state.autonomousStreak = 0;
    state.reportStreak = 0;
    state.lastReportContentHash = null;
    state.lastWorkersStateHash = null;
    state.wakeFailures = 0;
    state.nextRetryAt = null;
    this.persistState();
  }

  resumePendingWake(captainId: string): void {
    const state = this.states.get(captainId);
    if (state === undefined || state.pending === undefined) return;
    if (this.onWake === undefined || state.hops >= this.maxHops) return;
    if (state.inFlight.length > 0) return;
    if (
      state.nextRetryAt !== null &&
      state.wakeFailures > 0 &&
      this.now() < state.nextRetryAt
    ) {
      return;
    }
    state.nextRetryAt = null;
    this.flushScheduled(captainId);
  }

  rearmPendingWakes(): number {
    if (this.onWake === undefined) return 0;
    const nowMs = this.now();
    let count = 0;
    for (const [captainId, state] of this.states) {
      const pending = state.pending;
      if (
        pending === undefined ||
        pending.reports.length === 0 ||
        state.inFlight.length > 0 ||
        state.hops >= this.maxHops ||
        state.wakeFailures > MAX_WAKE_RETRIES
      ) {
        continue;
      }
      if (state.nextRetryAt !== null && state.nextRetryAt > nowMs) {
        this.clearPendingTimers(pending);
        this.scheduleQuietFlush(captainId, state, state.nextRetryAt - nowMs);
        count += 1;
        continue;
      }
      if (
        nowMs >= pending.firstAt + this.hardCapMs ||
        nowMs >= pending.lastAt + this.quietWindowMs ||
        state.nextRetryAt !== null
      ) {
        state.nextRetryAt = null;
        this.flushScheduled(captainId);
        count += 1;
        continue;
      }
      this.scheduleQuietFlush(
        captainId,
        state,
        pending.lastAt + this.quietWindowMs - nowMs,
      );
      this.scheduleHardCapFlush(
        captainId,
        state,
        pending.firstAt + this.hardCapMs - nowMs,
      );
      count += 1;
    }
    return count;
  }

  sweepPendingWakes(nowOverride?: number): number {
    if (this.onWake === undefined) return 0;
    const nowMs =
      nowOverride !== undefined && Number.isFinite(nowOverride) ? nowOverride : this.now();
    let count = 0;
    for (const [captainId, state] of this.states) {
      const pending = state.pending;
      if (
        pending === undefined ||
        pending.reports.length === 0 ||
        state.inFlight.length > 0 ||
        state.hops >= this.maxHops ||
        state.wakeFailures > MAX_WAKE_RETRIES
      ) {
        continue;
      }
      if (state.nextRetryAt !== null) {
        if (nowMs < state.nextRetryAt) continue;
        state.nextRetryAt = null;
        this.flushScheduled(captainId);
        count += 1;
        continue;
      }
      if (
        nowMs >= pending.lastAt + this.quietWindowMs ||
        nowMs >= pending.firstAt + this.hardCapMs
      ) {
        this.flushScheduled(captainId);
        count += 1;
      }
    }
    return count;
  }

  claimAttentionNudge(
    _captainId: string,
    workerThreadId: string,
    runId: string | null | undefined,
    reason: string,
    nowMs?: number,
  ): void {
    const id = trimText(workerThreadId);
    const trimmedReason = trimText(reason);
    if (id.length === 0 || trimmedReason.length === 0) return;
    const workerRunId = typeof runId === "string" ? runId.trim() : "";
    const markKey = `${id}:${workerRunId.length > 0 ? workerRunId : "attention"}:${trimmedReason}`;
    const claimedAt =
      nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : this.now();
    if (!this.claimNudgeMark(markKey, claimedAt)) return;
    this.persistState();
  }

  pendingPayload(captainId: string): string | null {
    const state = this.states.get(captainId);
    const pending = state?.pending;
    if (pending === undefined || pending.reports.length === 0) return null;
    return makeBatch(captainId, pending.reports, this.now()).payload;
  }

  peekUserTurnPiggyback(
    captainId: string,
  ): { readonly payload: string; readonly keys: ReadonlyArray<string> } | null {
    const state = this.states.get(captainId);
    const pending = state?.pending;
    if (pending === undefined || pending.reports.length === 0) return null;
    return {
      payload: makeBatch(captainId, pending.reports, this.now()).payload,
      keys: pending.reports.map((report) => report.idempotencyKey),
    };
  }

  peekUserTurnPiggybackBatch(
    captainId: string,
  ): { readonly payload: string; readonly keys: ReadonlyArray<string> } | null {
    return this.peekUserTurnPiggyback(captainId);
  }

  commitUserTurnPiggyback(
    captainId: string,
    deliveredKeys?: ReadonlyArray<string>,
    options?: { readonly resetHops?: boolean },
  ): void {
    const state = this.getState(captainId);
    if (options?.resetHops !== false) {
      state.hops = 0;
      state.autonomousStreak = 0;
      state.reportStreak = 0;
      state.lastReportContentHash = null;
      state.lastWorkersStateHash = null;
      state.wakeFailures = 0;
      state.nextRetryAt = null;
    }
    const pending = state.pending;
    if (deliveredKeys === undefined) {
      if (pending !== undefined) {
        this.clearPendingTimers(pending);
        state.pending = undefined;
      }
      this.persistState();
      return;
    }
    if (pending !== undefined) {
      const delivered = new Set(deliveredKeys);
      const remaining = pending.reports.filter(
        (report) => !delivered.has(report.idempotencyKey),
      );
      if (remaining.length === 0) {
        this.clearPendingTimers(pending);
        state.pending = undefined;
      } else if (remaining.length !== pending.reports.length) {
        pending.reports.splice(0, pending.reports.length, ...remaining);
      }
    }
    this.persistState();
  }

  resetUserTurn(captainId: string): string | null {
    const state = this.getState(captainId);
    state.hops = 0;
    state.autonomousStreak = 0;
    state.reportStreak = 0;
    state.lastReportContentHash = null;
    state.lastWorkersStateHash = null;
    state.wakeFailures = 0;
    state.nextRetryAt = null;
    const pending = state.pending;
    if (pending === undefined) {
      this.persistState();
      return null;
    }
    const reports = this._takePending(captainId, state);
    this.persistState();
    if (reports.length === 0) return null;
    return makeBatch(captainId, reports, this.now()).payload;
  }

  hopCount(captainId: string): number {
    return this.states.get(captainId)?.hops ?? 0;
  }

  pendingCount(captainId: string): number {
    return this.states.get(captainId)?.pending?.reports.length ?? 0;
  }

  hasSeenReport(captainId: string, workerThreadId: string, runId: string, kind: string): boolean {
    const key = `${workerThreadId}:${runId}:${normalizeKind(kind)}`;
    return this.states.get(captainId)?.seenKeys.has(key) ?? false;
  }

  clearCaptain(captainId: string): void {
    const state = this.states.get(captainId);
    if (state === undefined) return;
    this.clearPendingTimers(state.pending);
    this.states.delete(captainId);
    this.persistState();
  }

  dispose(): void {
    for (const state of this.states.values()) {
      this.clearPendingTimers(state.pending);
      state.pending = undefined;
    }
  }
}

import { CommandId, MessageId, ThreadId, type RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as CaptainService from "./captainService.ts";
import type { CaptainRegistry } from "./captainService.ts";
import type { CaptainStallWorkerInput } from "./captainReactor.ts";
import type { Captain, CaptainReportBatch, CaptainReportInput } from "./captainTypes.ts";

const WORKER_RUN_REPORT_STATUSES = new Set(["completed", "failed", "interrupted", "waiting"]);
const DIRECT_SUBAGENT_TERMINAL_STATUSES = new Set(["completed", "failed", "interrupted"]);
const SUBAGENT_TERMINAL_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled"]);
const COORDINATOR_TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);
const LIFECYCLE_RETRY_BASE_MS = 1_000;
const LIFECYCLE_RETRY_MAX_MS = 15_000;
const MAX_REPORT_SUMMARY_CHARS = 1_500;
export const COORDINATOR_AUTO_RESUME_DELAY_MS = 15_000;
export const MAX_COORDINATOR_AUTO_RESUMES = 2;
export const ORPHANED_WORKER_MAX_AGE_MS = 24 * 60 * 60_000;
export const COORDINATOR_POLLING_INTERRUPT_MS = 90_000;
export const COORDINATOR_POLLING_INTERRUPT_REASON =
  "Stopped blocking polling loop in coordinator foreground (delegate long waits to a worker instead).";
const MAX_INTERRUPTED_POLLING_RUNS = 200;
const MAX_AUTO_RESUMED_RUN_IDS = 200;
const ACTIVE_COORDINATOR_RUN_STATUSES = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
  "queued",
]);
const NON_RECOVERABLE_COORDINATOR_ERROR_FRAGMENTS: ReadonlyArray<string> = [
  "usage limit",
  "rate limit",
  "quota",
  "resets at",
  "429",
  "too many requests",
  "unauthorized",
  "authentication",
  "not signed in",
  "sign in",
  "login",
  "refresh token",
  "revoked",
  "billing",
  "insufficient credits",
  "payment required",
];

export function isNonRecoverableCoordinatorError(message: string): boolean {
  const normalized = message.trim().toLowerCase();
  if (normalized.length === 0) return false;
  return NON_RECOVERABLE_COORDINATOR_ERROR_FRAGMENTS.some((fragment) =>
    normalized.includes(fragment),
  );
}
const PENDING_REQUEST_KINDS = new Set([
  "user_input",
  "approval",
  "permission",
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "dynamic_tool_call",
]);

const readTimeMs = (value: unknown): number | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  try {
    const millis = DateTime.toEpochMillis(value as Parameters<typeof DateTime.toEpochMillis>[0]);
    return Number.isFinite(millis) ? millis : undefined;
  } catch {
    return undefined;
  }
};

const capSummary = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed.length <= MAX_REPORT_SUMMARY_CHARS) return trimmed;
  let end = MAX_REPORT_SUMMARY_CHARS - 1;
  const lastCode = trimmed.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return `${trimmed.slice(0, Math.max(0, end))}…`;
};

const COORDINATOR_POLLING_PATTERNS: ReadonlyArray<RegExp> = [
  /\btime\.sleep\s*\(/i,
  /\bsleep\s+\d+(?:\.\d+)?\b/i,
  /\bwhile\s+(?:true\b|:|\[)/i,
  /(?:^|[^A-Za-z0-9_-])watch\s+/i,
  /\btail\s+-f\b/i,
  /\bfor\s+[^\n]*\bin\s+[^\n]*\bsleep\b/i,
];

export function detectCoordinatorPollingCommand(input: string): string | null {
  const command = input.trim();
  if (command.length === 0) return null;
  for (const pattern of COORDINATOR_POLLING_PATTERNS) {
    const match = pattern.exec(command);
    if (match !== null) return match[0].trim();
  }
  return null;
}

export function formatServerWakeMessage(
  captain: Pick<Captain, "id">,
  batch: CaptainReportBatch,
): string {
  const header = "[Captain internal report]";
  return batch.payload.startsWith(header)
    ? batch.payload
    : `${header}\nCaptain: ${captain.id}\nReceived: ${batch.createdAt}\n\n${batch.payload}`;
}

const pendingRequestInstruction = (threadId: string, requestId: string): string =>
  `Pending request on thread ${threadId} (requestId ${requestId}). Read it with t3_pending_request action read, threadId ${threadId}, requestId ${requestId}. Answer it with action respond when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it. If it is no longer pending, it was answered or dismissed.`;

const summarizeRequestTurnItem = (
  item: OrchestrationV2TurnItem | undefined,
  request: OrchestrationV2RuntimeRequest,
): { readonly title: string; readonly summary: string } => {
  if (item?.type === "user_input_request") {
    const questions = item.questions
      .map((question) => {
        const header = question.header.trim();
        const questionText = question.question.trim();
        return header.length > 0 && header !== questionText
          ? `${header}: ${questionText}`
          : questionText;
      })
      .filter((entry) => entry.length > 0);
    return {
      title: item.title?.trim() || "Worker asked a question",
      summary: questions.length > 0 ? questions.join("\n") : "Worker asked a question.",
    };
  }
  if (item?.type === "approval_request") {
    const detail =
      item.prompt?.trim() ||
      item.reason?.trim() ||
      item.title?.trim() ||
      `${item.requestKind} approval requested.`;
    return {
      title: item.title?.trim() || `Worker needs approval: ${item.requestKind}`,
      summary: detail,
    };
  }
  if (request.kind === "user_input") {
    return {
      title: "Worker asked a question",
      summary: "Worker is waiting for an answer to a question.",
    };
  }
  return {
    title: "Worker needs approval",
    summary: `Worker needs approval for ${request.kind}.`,
  };
};

const readPendingRequestSummary = (
  projections: ProjectionStore.ProjectionStoreV2Shape,
  threadId: ThreadId,
  request: OrchestrationV2RuntimeRequest,
) =>
  Effect.gen(function* () {
    const records = yield* projections
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemRequestIds: [request.id],
        turnItemTypes: ["approval_request", "user_input_request"],
      })
      .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
    const item =
      records?.turnItems.find(
        (candidate) =>
          (candidate.type === "approval_request" || candidate.type === "user_input_request") &&
          candidate.requestId === request.id,
      ) ?? records?.turnItems.at(-1);
    const { title, summary } = summarizeRequestTurnItem(item, request);
    return {
      title,
      summary: capSummary(`${summary}\n\n${pendingRequestInstruction(threadId, request.id)}`),
    };
  });

const summarizeSubagent = (task: OrchestrationV2Subagent): string => {
  const result = task.result?.trim() ?? "";
  if (result.length > 0) return result;
  if (task.status === "failed") {
    return `Delegated task ${task.title?.trim() || task.id} failed.`;
  }
  return task.progress?.trim() ?? "";
};

export interface CaptainOrchestrationReactorOptions {
  /** How long a coordinator foreground polling command may run before it is interrupted. */
  readonly coordinatorPollingInterruptMs?: number;
  /** Grace delay before resuming a failed or interrupted coordinator run. */
  readonly coordinatorAutoResumeDelayMs?: number;
  /** Consecutive automatic resumes allowed before waiting for the user or a worker wake. */
  readonly maxCoordinatorAutoResumes?: number;
  /** Clock override for deterministic tests. */
  readonly now?: () => number;
}

export class CaptainOrchestrationReactor extends Context.Service<
  CaptainOrchestrationReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly sweepStalls: () => Effect.Effect<void>;
    readonly reconcileOrphanedWorkers: () => Effect.Effect<void>;
  }
>()("t3/captains/CaptainOrchestrationReactor") {}

const make = (options: CaptainOrchestrationReactorOptions = {}) =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const config = yield* ServerConfig.ServerConfig;
    const registry = () => CaptainService.getCaptainRegistry(config.stateDir);
    const now = options.now ?? (() => Date.now());
    const configuredPollingThreshold = options.coordinatorPollingInterruptMs;
    const coordinatorPollingInterruptMs =
      configuredPollingThreshold !== undefined && Number.isFinite(configuredPollingThreshold)
        ? Math.max(0, configuredPollingThreshold)
        : COORDINATOR_POLLING_INTERRUPT_MS;
    const configuredResumeDelay = options.coordinatorAutoResumeDelayMs;
    const coordinatorAutoResumeDelayMs =
      configuredResumeDelay !== undefined && Number.isFinite(configuredResumeDelay)
        ? Math.max(0, configuredResumeDelay)
        : COORDINATOR_AUTO_RESUME_DELAY_MS;
    const configuredMaxResumes = options.maxCoordinatorAutoResumes;
    const maxCoordinatorAutoResumes =
      configuredMaxResumes !== undefined && Number.isFinite(configuredMaxResumes)
        ? Math.max(0, Math.floor(configuredMaxResumes))
        : MAX_COORDINATOR_AUTO_RESUMES;
    const interruptedPollingRuns = new Set<string>();
    const consecutiveAutoResumes = new Map<string, number>();
    const autoResumedRunIds = new Set<string>();
    const rememberAutoResumedRunId = (key: string) => {
      autoResumedRunIds.add(key);
      while (autoResumedRunIds.size > MAX_AUTO_RESUMED_RUN_IDS) {
        const oldest = autoResumedRunIds.values().next().value;
        if (oldest === undefined) break;
        autoResumedRunIds.delete(oldest);
      }
    };
    const rearmRegistryPendingWakes = (current: CaptainRegistry): number => {
      const candidate = current as CaptainRegistry & {
        readonly rearmPendingWakes?: () => number;
      };
      return typeof candidate.rearmPendingWakes === "function" ? candidate.rearmPendingWakes() : 0;
    };
    const sweepRegistryPendingWakes = (current: CaptainRegistry, nowMs: number): number => {
      const candidate = current as CaptainRegistry & {
        readonly sweepPendingWakes?: (nowOverride?: number) => number;
      };
      return typeof candidate.sweepPendingWakes === "function"
        ? candidate.sweepPendingWakes(nowMs)
        : 0;
    };
    const registryHasSeenReport = (
      current: CaptainRegistry,
      captainId: string,
      workerThreadId: string,
      runId: string,
      kind: string,
    ): boolean => {
      const candidate = current as CaptainRegistry & {
        readonly hasSeenReport?: (
          captainId: string,
          workerThreadId: string,
          runId: string,
          kind: string,
        ) => boolean;
      };
      return typeof candidate.hasSeenReport === "function"
        ? candidate.hasSeenReport(captainId, workerThreadId, runId, kind)
        : false;
    };
    const rememberInterruptedPollingRun = (key: string) => {
      interruptedPollingRuns.add(key);
      while (interruptedPollingRuns.size > MAX_INTERRUPTED_POLLING_RUNS) {
        const oldest = interruptedPollingRuns.values().next().value;
        if (oldest === undefined) break;
        interruptedPollingRuns.delete(oldest);
      }
    };

    const readThreadSafe = (threadId: ThreadId): Effect.Effect<OrchestrationV2AppThread | null> =>
      projections.findThread(threadId).pipe(Effect.catchCause(() => Effect.succeed(null)));

    const readCoordinatorRuns = (
      coordinatorThreadId: string,
    ): Effect.Effect<ReadonlyArray<OrchestrationV2Run>> =>
      projections.getThreadRecords(ThreadId.make(coordinatorThreadId), ["runs"]).pipe(
        Effect.map((records) => records.runs),
        Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<OrchestrationV2Run>)),
      );

    const hasBlockingCoordinatorRun = (
      runs: ReadonlyArray<OrchestrationV2Run>,
      currentRun: Pick<OrchestrationV2Run, "ordinal">,
    ): boolean =>
      runs.some(
        (run) =>
          ACTIVE_COORDINATOR_RUN_STATUSES.has(run.status) || run.ordinal > currentRun.ordinal,
      );

    const hasAnyQueuedCoordinatorRun = (coordinatorThreadId: string) =>
      Effect.gen(function* () {
        const records = yield* projections
          .getThreadRecords(ThreadId.make(coordinatorThreadId), ["runs"], {
            runStatuses: ["queued"],
          })
          .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
        return (records?.runs ?? []).some((run) => run.status === "queued");
      });

    const readLatestWorkerRunId = (threadId: ThreadId) =>
      Effect.gen(function* () {
        const records = yield* projections
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
        let latestRun = records?.runs[0];
        for (const run of records?.runs ?? []) {
          if (latestRun === undefined || run.ordinal > latestRun.ordinal) latestRun = run;
        }
        return latestRun?.id;
      });

    const collectAncestorIds = (
      parentThreadId: ThreadId | null,
      rootThreadId: ThreadId | null,
    ): Effect.Effect<ReadonlyArray<string>> =>
      Effect.gen(function* () {
        const ids = new Set<string>();
        const add = (id: string | null | undefined) => {
          const trimmed = id?.trim();
          if (trimmed !== undefined && trimmed.length > 0) ids.add(trimmed);
        };
        add(parentThreadId);
        add(rootThreadId);
        let current: string | null = parentThreadId;
        const seen = new Set<string>();
        for (let depth = 0; current !== null && depth < 8; depth += 1) {
          const trimmed = current.trim();
          if (trimmed.length === 0 || seen.has(trimmed)) break;
          seen.add(trimmed);
          const thread = yield* readThreadSafe(ThreadId.make(trimmed));
          if (thread === null) break;
          add(thread.lineage.parentThreadId);
          add(thread.lineage.rootThreadId);
          current = thread.lineage.parentThreadId;
        }
        return [...ids];
      });

    const lookupOwner = (threadId: ThreadId, knownThread?: OrchestrationV2AppThread | null) =>
      Effect.gen(function* () {
        const current = registry();
        const direct = current.findOwnerOfWorkerThread(threadId);
        const thread = knownThread === undefined ? yield* readThreadSafe(threadId) : knownThread;
        if (direct !== null) return { owner: direct, thread };
        if (thread === null) return { owner: null, thread };
        const ancestors = yield* collectAncestorIds(
          thread.lineage.parentThreadId,
          thread.lineage.rootThreadId,
        );
        return {
          owner: current.findOwnerOfWorkerThread(threadId, ancestors),
          thread,
        };
      });

    const readWorkerSummary = (threadId: ThreadId, runId: RunId, status: string) =>
      Effect.gen(function* () {
        const items = yield* projections
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: ["assistant_message", "error"],
            turnItemRunIds: [runId],
          })
          .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
        let assistantText = "";
        let errorText = "";
        for (const item of items?.turnItems ?? []) {
          if (item.type === "assistant_message") {
            const text = item.text.trim();
            if (text.length > 0) assistantText = item.text;
          } else if (item.type === "error") {
            const message = item.failure.message.trim();
            if (message.length > 0) errorText = message;
          }
        }
        if (status === "failed" && errorText.length > 0) return capSummary(errorText);
        if (assistantText.length > 0) return capSummary(assistantText);
        const messageRecords = yield* projections
          .getThreadRecords(threadId, ["messages"], {
            messageRoles: ["assistant"],
            recentMessageLimit: 5,
          })
          .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
        for (let index = (messageRecords?.messages.length ?? 0) - 1; index >= 0; index -= 1) {
          const text = messageRecords?.messages[index]?.text.trim() ?? "";
          if (text.length > 0) return capSummary(text);
        }
        if (status === "failed" && errorText.length > 0) return capSummary(errorText);
        return "";
      });

    const dispatchCoordinatorAutoResume = (
      captainId: string,
      coordinatorThreadId: string,
      run: OrchestrationV2Run,
    ) =>
      Effect.gen(function* () {
        const latestCaptain = registry().get(captainId);
        if (latestCaptain === undefined) return;
        if (latestCaptain.coordinatorThreadId?.trim() !== coordinatorThreadId) return;
        const runs = yield* readCoordinatorRuns(coordinatorThreadId);
        if (hasBlockingCoordinatorRun(runs, run)) return;
        yield* engine
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:captain-auto-resume:${captainId}:${run.id}`),
            threadId: ThreadId.make(coordinatorThreadId),
            messageId: MessageId.make(`message:captain-auto-resume:${captainId}:${run.id}`),
            text: `[Captain internal report]\nCaptain: ${captainId}\nKind: coordinator_auto_resume\nPrevious run ${run.id} ended unexpectedly (${run.status}) without a user stop.\n\nResume where you left off. First verify which delegated workers, scheduled watchers, or external jobs are still running or already finished so you do not duplicate state-changing actions. If everything is already settled or genuinely blocked on the user, report briefly; otherwise continue autonomously to completion.`,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(Effect.asVoid);
      });

    const maybeScheduleCoordinatorAutoResume = (
      captainId: string,
      coordinatorThreadId: string,
      run: OrchestrationV2Run,
    ) =>
      Effect.gen(function* () {
        const dedupeKey = `${coordinatorThreadId}:${run.id}`;
        if (autoResumedRunIds.has(dedupeKey)) return;
        if (run.startedAt === null || run.startedAt === undefined) return;
        const consecutive = consecutiveAutoResumes.get(captainId) ?? 0;
        if (consecutive >= maxCoordinatorAutoResumes) {
          yield* Effect.logWarning(
            "Captain auto-resume cap reached; waiting for user or next worker wake",
            {
              captainId,
              coordinatorThreadId,
              runId: run.id,
              consecutiveAutoResumes: consecutive,
            },
          );
          return;
        }
        const threadId = ThreadId.make(coordinatorThreadId);
        const itemRecords = yield* projections
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemRunIds: [run.id],
            turnItemTypes: ["run_interrupt_request", "error"],
          })
          .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
        const turnItems = itemRecords?.turnItems ?? [];
        if (turnItems.some((item) => item.type === "run_interrupt_request")) return;
        for (const item of turnItems) {
          if (item.type !== "error") continue;
          const message = typeof item.failure?.message === "string" ? item.failure.message : "";
          const code = typeof item.failure?.code === "string" ? item.failure.code : "";
          const combined = code.length > 0 ? `${message}\n${code}` : message;
          if (isNonRecoverableCoordinatorError(combined)) {
            yield* Effect.logInfo(
              "Captain coordinator auto-resume skipped for non-recoverable error",
              { captainId, coordinatorThreadId, runId: run.id, message, code },
            );
            return;
          }
        }
        const runs = yield* readCoordinatorRuns(coordinatorThreadId);
        if (hasBlockingCoordinatorRun(runs, run)) return;
        rememberAutoResumedRunId(dedupeKey);
        consecutiveAutoResumes.set(captainId, consecutive + 1);
        const dispatch = dispatchCoordinatorAutoResume(captainId, coordinatorThreadId, run).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Captain coordinator auto-resume dispatch failed", {
              captainId,
              coordinatorThreadId,
              runId: run.id,
              cause,
            }),
          ),
        );
        if (coordinatorAutoResumeDelayMs === 0) {
          yield* dispatch;
          return;
        }
        yield* Effect.sleep(coordinatorAutoResumeDelayMs).pipe(
          Effect.andThen(dispatch),
          Effect.forkDetach,
          Effect.asVoid,
        );
      });

    const handleEvent = Effect.fn("CaptainOrchestrationReactor.handle")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      const current = registry();
      if (event.type === "run.updated") {
        const coordinator = current.findByCoordinatorThreadId(event.threadId);
        if (coordinator !== null) {
          if (COORDINATOR_TERMINAL_RUN_STATUSES.has(event.payload.status)) {
            if (event.payload.status === "completed") {
              consecutiveAutoResumes.delete(coordinator.id);
            }
            yield* Effect.tryPromise({
              try: () => current.commitTurn(coordinator.id),
              catch: (cause) => cause,
            }).pipe(
              Effect.asVoid,
              Effect.catchCause((cause) =>
                Effect.logWarning("Captain coordinator turn commit failed", {
                  captainId: coordinator.id,
                  threadId: event.threadId,
                  cause,
                }),
              ),
            );
            current.resumePendingWake(coordinator.id);
            if (event.payload.status === "failed" || event.payload.status === "interrupted") {
              yield* maybeScheduleCoordinatorAutoResume(
                coordinator.id,
                event.threadId,
                event.payload,
              ).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Captain coordinator auto-resume scheduling failed", {
                    captainId: coordinator.id,
                    coordinatorThreadId: event.threadId,
                    runId: event.payload.id,
                    cause,
                  }),
                ),
              );
            }
          }
          return;
        }
        if (!WORKER_RUN_REPORT_STATUSES.has(event.payload.status)) return;
        const { owner, thread } = yield* lookupOwner(event.threadId);
        if (owner === null) return;
        current.recordAutoAdoptedWorker(owner.id, event.threadId);
        const isDirectSubagentChild =
          thread?.lineage.parentThreadId === owner.coordinatorThreadId &&
          thread?.lineage.relationshipToParent === "subagent";
        if (isDirectSubagentChild && DIRECT_SUBAGENT_TERMINAL_STATUSES.has(event.payload.status)) {
          return;
        }
        const summary = yield* readWorkerSummary(
          event.threadId,
          event.payload.id,
          event.payload.status,
        );
        const title = thread?.title?.trim() ?? "";
        const report: CaptainReportInput = {
          workerThreadId: event.threadId,
          runId: event.payload.id,
          kind: event.payload.status,
          status: event.payload.status,
          ...(title.length > 0 ? { title } : {}),
          ...(summary.length > 0 ? { summary } : {}),
        };
        current.ingestReport(owner.id, report);
        return;
      }
      if (event.type === "runtime-request.updated") {
        const request = event.payload;
        if (request.status !== "pending") return;
        if (!PENDING_REQUEST_KINDS.has(request.kind)) return;
        const { owner, thread } = yield* lookupOwner(event.threadId);
        if (owner === null) return;
        current.recordAutoAdoptedWorker(owner.id, event.threadId);
        const { title, summary } = yield* readPendingRequestSummary(
          projections,
          event.threadId,
          request,
        );
        const threadTitle = thread?.title?.trim() ?? "";
        current.ingestReport(owner.id, {
          workerThreadId: event.threadId,
          runId: `request:${request.id}`,
          kind: "attention",
          status: request.kind,
          ...(threadTitle.length > 0 ? { title: threadTitle } : {}),
          summary,
          message: pendingRequestInstruction(event.threadId, request.id),
        });
        const latestRunId = yield* readLatestWorkerRunId(event.threadId);
        const attentionReason = request.kind === "user_input" ? "question" : "approval";
        current.claimAttentionNudge(owner.id, event.threadId, latestRunId, attentionReason);
        return;
      }
      if (event.type === "subagent.updated") {
        const task = event.payload;
        const coordinator =
          current.findByCoordinatorThreadId(task.threadId) ??
          current.findByCoordinatorThreadId(event.threadId);
        if (coordinator === null) return;
        if (task.childThreadId !== null) {
          current.recordAutoAdoptedWorker(coordinator.id, task.childThreadId);
        }
        if (!SUBAGENT_TERMINAL_STATUSES.has(task.status)) return;
        if (task.origin === "app_owned") return;
        const workerThreadId =
          task.childThreadId ?? task.remoteChild?.threadId ?? `subagent:${task.id}`;
        const runId =
          task.remoteResultRunId ?? task.runId ?? task.remoteChild?.runId ?? `subagent:${task.id}`;
        const summary = capSummary(summarizeSubagent(task));
        const title = capSummary(task.title?.trim() || task.prompt.trim());
        current.ingestReport(coordinator.id, {
          workerThreadId,
          runId,
          kind: task.status,
          status: task.status,
          ...(title.length > 0 ? { title } : {}),
          ...(summary.length > 0 ? { summary } : {}),
        });
      }
    });

    const handle: CaptainOrchestrationReactor["Service"]["handle"] = (event) =>
      handleEvent(event).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Captain orchestration event handling failed", {
            type: event.type,
            threadId: event.threadId,
            cause,
          }),
        ),
      );

    const collectCaptainWorkers = (captain: Captain) =>
      Effect.gen(function* () {
        const detached = new Set(captain.detachedThreadIds ?? []);
        const archived = new Set(captain.archivedCoordinatorIds ?? []);
        const workerIds = [...new Set(captain.internalThreadIds)].filter(
          (threadId) =>
            threadId !== captain.coordinatorThreadId &&
            !detached.has(threadId) &&
            !archived.has(threadId),
        );
        const workers: Array<CaptainStallWorkerInput> = [];
        for (const workerThreadId of workerIds) {
          const threadId = ThreadId.make(workerThreadId);
          const thread = yield* readThreadSafe(threadId);
          if (thread === null || thread.deletedAt !== null) continue;
          const records = yield* projections
            .getThreadRecords(threadId, ["runs", "subagents", "runtimeRequests"])
            .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
          if (records === undefined) continue;
          let latestRun = records.runs[0];
          for (const run of records.runs) {
            if (latestRun === undefined || run.ordinal > latestRun.ordinal) latestRun = run;
          }
          const pendingChildren = records.subagents.some((subagent) =>
            ["idle", "pending", "running", "waiting"].includes(subagent.status),
          );
          const pendingRequests = records.runtimeRequests.filter(
            (request) => request.status === "pending",
          );
          const pendingQuestion = pendingRequests.some((request) => request.kind === "user_input");
          const pendingApproval = pendingRequests.some((request) => request.kind !== "user_input");
          const messages = yield* projections
            .getThreadRecords(threadId, ["messages"], {
              messageRoles: ["assistant"],
              recentMessageLimit: 1,
            })
            .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
          const lastAssistant = messages?.messages.at(-1)?.text.trim() ?? "";
          const latestMessageActivityMs = readTimeMs(messages?.messages.at(-1)?.createdAt);
          const updatedAtMs = Math.max(
            readTimeMs(thread.updatedAt) ?? 0,
            readTimeMs((latestRun as { readonly updatedAt?: unknown } | undefined)?.updatedAt) ?? 0,
            readTimeMs(latestRun?.requestedAt) ?? 0,
            latestMessageActivityMs ?? 0,
          );
          const preview =
            lastAssistant.length > 0 ? capSummary(lastAssistant) : thread.title.trim();
          workers.push({
            threadId: workerThreadId,
            status: latestRun?.status ?? "idle",
            updatedAtMs,
            ...(preview.length > 0 ? { preview } : {}),
            ...(thread.title.trim().length > 0 ? { title: thread.title.trim() } : {}),
            hasPendingChildren: pendingChildren,
            ...(pendingRequests.length > 0 ? { needsAttention: true } : {}),
            ...(pendingQuestion ? { pendingQuestion: true } : {}),
            ...(pendingApproval ? { pendingApproval: true } : {}),
            ...(latestRun?.id === undefined ? {} : { runId: latestRun.id }),
          });
        }
        return workers;
      });

    const maybeInterruptCoordinatorPollingLoop = (captainId: string, coordinatorThreadId: string) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(coordinatorThreadId);
        const runRecords = yield* projections
          .getThreadRecords(threadId, ["runs"], { runStatuses: ["running"] })
          .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
        const runningRuns = (runRecords?.runs ?? []).filter(
          (run) => run.status === "running" && typeof run.id === "string" && run.id.length > 0,
        );
        if (runningRuns.length === 0) return;
        for (const run of runningRuns) {
          const dedupeKey = `${coordinatorThreadId}:${run.id}`;
          if (interruptedPollingRuns.has(dedupeKey)) continue;
          const itemRecords = yield* projections
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemRunIds: [run.id],
              turnItemTypes: ["command_execution"],
              turnItemStatuses: ["running"],
            })
            .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
          const runningCommands = (itemRecords?.turnItems ?? []).filter(
            (item) => item.type === "command_execution" && item.status === "running",
          );
          if (runningCommands.length === 0) continue;
          const nowMs = now();
          for (const item of runningCommands) {
            if (item.type !== "command_execution") continue;
            const matched = detectCoordinatorPollingCommand(item.input);
            if (matched === null) continue;
            const startedAtMs =
              readTimeMs(item.startedAt) ??
              readTimeMs(item.updatedAt) ??
              readTimeMs(run.startedAt) ??
              readTimeMs(run.requestedAt);
            if (startedAtMs === undefined) continue;
            if (nowMs - startedAtMs < coordinatorPollingInterruptMs) continue;
            rememberInterruptedPollingRun(dedupeKey);
            yield* Effect.logWarning(
              "Long polling command detected in coordinator; leaving run and background monitors intact",
              {
                captainId,
                coordinatorThreadId,
                runId: run.id,
                command: item.input,
                matched,
                elapsedMs: nowMs - startedAtMs,
              },
            );
            break;
          }
        }
      });

    const reconcileOrphanedWorkers: CaptainOrchestrationReactor["Service"]["reconcileOrphanedWorkers"] =
      Effect.fn("CaptainOrchestrationReactor.reconcileOrphanedWorkers")(function* () {
        const current = registry();
        for (const captain of current.list()) {
          const coordinatorThreadId = captain.coordinatorThreadId?.trim();
          if (coordinatorThreadId === undefined || coordinatorThreadId.length === 0) continue;
          yield* Effect.gen(function* () {
            const coordinatorRecords = yield* projections
              .getThreadRecords(ThreadId.make(coordinatorThreadId), ["runs"])
              .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
            let lastCoordinatorCompletedAtMs =
              readTimeMs(captain.coordinatorBoundAt) ?? readTimeMs(captain.createdAt) ?? 0;
            for (const run of coordinatorRecords?.runs ?? []) {
              if (run.status !== "completed") continue;
              const completedAtMs =
                readTimeMs(run.completedAt) ??
                readTimeMs(run.startedAt) ??
                readTimeMs(run.requestedAt);
              if (completedAtMs !== undefined) {
                lastCoordinatorCompletedAtMs = Math.max(
                  lastCoordinatorCompletedAtMs,
                  completedAtMs,
                );
              }
            }
            const detached = new Set(captain.detachedThreadIds ?? []);
            const archived = new Set(captain.archivedCoordinatorIds ?? []);
            const workerIds = [...new Set(captain.internalThreadIds)].filter(
              (workerThreadId) =>
                workerThreadId !== captain.coordinatorThreadId &&
                !detached.has(workerThreadId) &&
                !archived.has(workerThreadId),
            );
            for (const workerId of workerIds) {
              const workerThreadId = ThreadId.make(workerId);
              const thread = yield* readThreadSafe(workerThreadId);
              if (thread === null || thread.deletedAt !== null) continue;
              const records = yield* projections
                .getThreadRecords(workerThreadId, ["runs"])
                .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
              if (records === undefined) continue;
              let latestRun = records.runs[0];
              for (const run of records.runs) {
                if (latestRun === undefined || run.ordinal > latestRun.ordinal) latestRun = run;
              }
              if (latestRun === undefined) continue;
              if (!WORKER_RUN_REPORT_STATUSES.has(latestRun.status)) continue;
              const isDirectSubagentChild =
                thread.lineage.parentThreadId === captain.coordinatorThreadId &&
                thread.lineage.relationshipToParent === "subagent";
              if (
                isDirectSubagentChild &&
                DIRECT_SUBAGENT_TERMINAL_STATUSES.has(latestRun.status)
              ) {
                continue;
              }
              const finishedAtMs =
                readTimeMs(latestRun.completedAt) ??
                readTimeMs(latestRun.startedAt) ??
                readTimeMs(latestRun.requestedAt) ??
                0;
              if (finishedAtMs <= lastCoordinatorCompletedAtMs) continue;
              if (now() - finishedAtMs > ORPHANED_WORKER_MAX_AGE_MS) continue;
              if (
                registryHasSeenReport(current, captain.id, workerId, latestRun.id, latestRun.status)
              ) {
                continue;
              }
              const summary = yield* readWorkerSummary(
                workerThreadId,
                latestRun.id,
                latestRun.status,
              );
              const title = thread.title?.trim() ?? "";
              current.ingestReport(captain.id, {
                workerThreadId: workerId,
                runId: latestRun.id,
                kind: latestRun.status,
                status: latestRun.status,
                ...(title.length > 0 ? { title } : {}),
                ...(summary.length > 0 ? { summary } : {}),
              });
            }
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Captain orphaned worker reconciliation failed for captain", {
                captainId: captain.id,
                coordinatorThreadId,
                cause,
              }),
            ),
          );
        }
      });

    const sweepStalls: CaptainOrchestrationReactor["Service"]["sweepStalls"] = Effect.fn(
      "CaptainOrchestrationReactor.sweepStalls",
    )(function* () {
      const current = registry();
      yield* Effect.sync(() => sweepRegistryPendingWakes(current, now())).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Captain pending wake sweep failed", { cause }),
        ),
      );
      for (const captain of current.list()) {
        const coordinatorThreadId = captain.coordinatorThreadId?.trim();
        if (coordinatorThreadId !== undefined && coordinatorThreadId.length > 0) {
          yield* maybeInterruptCoordinatorPollingLoop(captain.id, coordinatorThreadId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Captain coordinator polling watchdog failed", {
                captainId: captain.id,
                coordinatorThreadId,
                cause,
              }),
            ),
          );
        }
        yield* collectCaptainWorkers(captain).pipe(
          Effect.flatMap((workers) => {
            if (workers.length === 0) return Effect.void;
            current.evaluateStalls(captain.id, workers);
            return Effect.void;
          }),
          Effect.catchCause((cause) =>
            Effect.logWarning("Captain stall watchdog sweep failed for captain", {
              captainId: captain.id,
              cause,
            }),
          ),
        );
      }
    });

    const dispatchCaptainWake = (captainId: string, batch: CaptainReportBatch) => {
      const program = Effect.suspend(() => {
        const latestRegistry = registry();
        const latestCaptain = latestRegistry.get(captainId);
        if (latestCaptain === undefined) {
          return Effect.fail(new Error("captain_coordinator_unavailable"));
        }
        const coordinatorThreadId = latestCaptain.coordinatorThreadId?.trim();
        if (!coordinatorThreadId) {
          return Effect.fail(new Error("captain_coordinator_unavailable"));
        }
        if (latestRegistry.findByCoordinatorThreadId(coordinatorThreadId)?.id !== captainId) {
          return Effect.fail(new Error("captain_coordinator_unavailable"));
        }
        return Effect.gen(function* () {
          if (yield* hasAnyQueuedCoordinatorRun(coordinatorThreadId)) {
            return yield* Effect.fail(new Error("captain_wake_deferred_queued_run"));
          }
          yield* engine
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`server:captain-wake:${captainId}:${batch.deliveryId}`),
              threadId: ThreadId.make(coordinatorThreadId),
              messageId: MessageId.make(`message:captain-wake:${captainId}:${batch.deliveryId}`),
              text: formatServerWakeMessage(latestCaptain, batch),
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.asVoid,
              Effect.catchCause((cause) =>
                Effect.logWarning("Captain wake dispatch failed", {
                  captainId,
                  batchId: batch.deliveryId,
                  cause,
                }).pipe(Effect.andThen(Effect.failCause(cause))),
              ),
            );
        });
      });
      return Effect.runPromise(program);
    };

    const start: CaptainOrchestrationReactor["Service"]["start"] = Effect.fn(
      "CaptainOrchestrationReactor.start",
    )(function* () {
      const registry = CaptainService.getCaptainRegistry(config.stateDir);
      CaptainService.setCaptainRegistryWakeHandler(config.stateDir, dispatchCaptainWake);
      const rearmed = yield* Effect.sync(() => rearmRegistryPendingWakes(registry)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Captain pending wake rearm failed", { cause }).pipe(Effect.as(0)),
        ),
      );
      if (rearmed > 0) {
        yield* Effect.logInfo("Captain pending wakes rearmed", { rearmed });
      }
      yield* forkParked(
        reconcileOrphanedWorkers().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Captain orphaned worker reconciliation failed", { cause }),
          ),
        ),
      );
      void registry.ensureAllBotFoldersPrepared().catch(() => {});
      const lifecycleStreamLoop = Effect.gen(function* () {
        let backoffMs = LIFECYCLE_RETRY_BASE_MS;
        for (;;) {
          const outcome = yield* Stream.runForEach(
            engine.streamReactorEvents("lifecycle"),
            (event) => handle(event),
          ).pipe(
            Effect.as("completed" as const),
            Effect.catchCause((cause) =>
              Effect.logWarning("Captain orchestration event stream failed", { cause }).pipe(
                Effect.andThen(Effect.sleep(backoffMs)),
                Effect.as("retrying" as const),
              ),
            ),
          );
          if (outcome === "completed") return;
          backoffMs = Math.min(backoffMs * 2, LIFECYCLE_RETRY_MAX_MS);
        }
      });
      yield* forkParked(lifecycleStreamLoop);
      yield* forkParked(
        sweepStalls().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Captain stall watchdog sweep failed", { cause }),
          ),
          Effect.repeat(Schedule.spaced("15 seconds")),
        ),
      );
    });

    return {
      start,
      handle,
      sweepStalls,
      reconcileOrphanedWorkers,
    } satisfies CaptainOrchestrationReactor["Service"];
  });

export const layerWithOptions = (options: CaptainOrchestrationReactorOptions = {}) =>
  Layer.effect(CaptainOrchestrationReactor, make(options));

export const layer = Layer.effect(CaptainOrchestrationReactor, make());

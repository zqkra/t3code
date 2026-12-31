import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as CaptainOrchestrationReactor from "./CaptainOrchestrationReactor.ts";
import {
  CaptainReactor,
  MAX_AUTONOMOUS_EXCHANGES,
  MAX_WAKE_RETRIES,
  NUDGE_RETRY_MS,
  PAIR_RATE_LIMIT,
  PAIR_RATE_WINDOW_MS,
  STALL_MS,
  WAKE_RETRY_BASE_MS,
} from "./captainReactor.ts";
import {
  CaptainRegistry,
  CaptainValidationError,
  getCaptainRegistry,
  resetCaptainRegistryCache,
} from "./captainService.ts";
import { MAX_AUTONOMOUS_HOPS, type CaptainReportBatch } from "./captainTypes.ts";

const tempDirs: Array<string> = [];
const originalBotsRoot = process.env.T3_CAPTAINS_BOTS_DIR;

function makeTempDir(prefix: string): string {
  const dir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetCaptainRegistryCache();
  if (originalBotsRoot === undefined) {
    delete process.env.T3_CAPTAINS_BOTS_DIR;
  } else {
    process.env.T3_CAPTAINS_BOTS_DIR = originalBotsRoot;
  }
  for (const dir of tempDirs.splice(0)) {
    NodeFs.rmSync(dir, { recursive: true, force: true });
  }
});

interface ManualClock {
  readonly now: () => number;
  readonly schedule: (fn: () => void, ms: number) => () => void;
  readonly advance: (ms: number) => void;
  readonly timerCount: () => number;
}

function createManualClock(startMs = 1_000_000): ManualClock {
  let current = startMs;
  let nextId = 1;
  const timers = new Map<number, { readonly at: number; readonly fn: () => void }>();
  const schedule = (fn: () => void, ms: number) => {
    const id = nextId;
    nextId += 1;
    timers.set(id, { at: current + Math.max(0, ms), fn });
    return () => {
      timers.delete(id);
    };
  };
  const advance = (ms: number) => {
    const target = current + ms;
    let fired = 0;
    for (;;) {
      let nextEntry:
        | readonly [number, { readonly at: number; readonly fn: () => void }]
        | undefined;
      for (const entry of timers) {
        if (entry[1].at > target) continue;
        if (
          nextEntry === undefined ||
          entry[1].at < nextEntry[1].at ||
          (entry[1].at === nextEntry[1].at && entry[0] < nextEntry[0])
        ) {
          nextEntry = entry;
        }
      }
      if (nextEntry === undefined) break;
      const [id, timer] = nextEntry;
      timers.delete(id);
      current = Math.max(current, timer.at);
      timer.fn();
      fired += 1;
      if (fired > 10_000) throw new Error("manual clock timer runaway");
    }
    current = target;
  };
  return {
    now: () => current,
    schedule,
    advance,
    timerCount: () => timers.size,
  };
}

interface WakeRecord {
  readonly captainId: string;
  readonly batch: CaptainReportBatch;
}

interface ReactorTestHarness {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly botsRoot: string;
  readonly clock: ManualClock;
  readonly registry: CaptainRegistry;
  readonly dispatches: Array<Record<string, unknown>>;
}

async function runReactorHarness<T>(
  options: {
    readonly prefix: string;
    readonly clockStartMs: number;
    readonly findThread?: (threadId: ThreadId) => Effect.Effect<unknown>;
    readonly getThreadRecords: (
      threadId: ThreadId,
      fields: ReadonlyArray<string>,
      filter?: unknown,
    ) => Effect.Effect<unknown>;
    readonly reactorOptions?: Parameters<typeof CaptainOrchestrationReactor.layerWithOptions>[0];
  },
  body: (
    harness: ReactorTestHarness & {
      readonly reactor: CaptainOrchestrationReactor.CaptainOrchestrationReactor["Service"];
    },
  ) => Effect.Effect<T>,
): Promise<T> {
  const baseDir = makeTempDir(options.prefix);
  const botsRoot = NodePath.join(baseDir, "bots");
  const stateDir = NodePath.join(baseDir, "userdata");
  process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
  const clock = createManualClock(options.clockStartMs);
  resetCaptainRegistryCache(stateDir);
  const registry = getCaptainRegistry(stateDir, {
    now: clock.now,
    schedule: clock.schedule,
  });
  const dispatches: Array<Record<string, unknown>> = [];
  const projectionStub = {
    findThread: options.findThread ?? (() => Effect.succeed(null)),
    getThreadRecords: options.getThreadRecords,
  } as unknown as ProjectionStore.ProjectionStoreV2Shape;
  const engineStub = {
    dispatch: (command: Record<string, unknown>) => {
      dispatches.push(command);
      return Effect.succeed({ sequence: 1, storedEvents: [] });
    },
    streamReactorEvents: () => Stream.empty,
  } as unknown as Orchestrator.OrchestratorV2Shape;
  const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const reactorLayer = CaptainOrchestrationReactor.layerWithOptions({
    ...(options.reactorOptions ?? {}),
    now: clock.now,
  }).pipe(
    Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
    Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
    Layer.provide(configLayer),
  );
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(reactorLayer);
          const reactor = Context.get(
            context,
            CaptainOrchestrationReactor.CaptainOrchestrationReactor,
          );
          return yield* body({
            baseDir,
            stateDir,
            botsRoot,
            clock,
            registry,
            dispatches,
            reactor,
          });
        }),
      ),
    );
  } finally {
    registry.reactor.dispose();
  }
}

function coordinatorRunUpdatedEvent(
  coordinatorThreadId: string,
  run: {
    readonly id: string;
    readonly status: string;
    readonly ordinal: number;
    readonly startedAt: string | null;
  },
): OrchestrationV2DomainEvent {
  return {
    type: "run.updated",
    threadId: ThreadId.make(coordinatorThreadId),
    payload: {
      id: RunId.make(run.id),
      status: run.status,
      ordinal: run.ordinal,
      startedAt: run.startedAt,
      requestedAt: run.startedAt ?? new Date(0).toISOString(),
      completedAt: null,
    },
  } as unknown as OrchestrationV2DomainEvent;
}

function makeRegistry(
  clock: ManualClock,
  options: {
    readonly stateDir: string;
    readonly botsRoot: string;
    readonly wakes?: Array<WakeRecord>;
    readonly stallMs?: number;
    readonly nudgeRetryMs?: number;
    readonly maxHops?: number;
  },
): CaptainRegistry {
  if (
    options.stallMs !== undefined ||
    options.nudgeRetryMs !== undefined ||
    options.maxHops !== undefined
  ) {
    const reactor = new CaptainReactor({
      statePath: NodePath.join(options.stateDir, "captains-reactor.json"),
      now: clock.now,
      schedule: clock.schedule,
      ...(options.stallMs === undefined ? {} : { stallMs: options.stallMs }),
      ...(options.nudgeRetryMs === undefined ? {} : { nudgeRetryMs: options.nudgeRetryMs }),
      ...(options.maxHops === undefined ? {} : { maxHops: options.maxHops }),
      onWake: (captainId, batch) => {
        options.wakes?.push({ captainId, batch });
      },
    });
    return new CaptainRegistry({
      stateDir: options.stateDir,
      botsRoot: options.botsRoot,
      reactor,
    });
  }
  return new CaptainRegistry({
    stateDir: options.stateDir,
    botsRoot: options.botsRoot,
    now: clock.now,
    schedule: clock.schedule,
    onWake: (captainId, batch) => {
      options.wakes?.push({ captainId, batch });
    },
  });
}

describe("captain orchestration reactor end to end", () => {
  it("coalesces two P1 worker completions inside the quiet window into one wake batch", async () => {
    const baseDir = makeTempDir("captains-e2e-coalesce-");
    const stateDir = NodePath.join(baseDir, "state");
    const botsRoot = NodePath.join(baseDir, "bots");
    const clock = createManualClock(1_000_000);
    const wakes: Array<WakeRecord> = [];
    const registry = makeRegistry(clock, { stateDir, botsRoot, wakes });
    try {
      const captain = await registry.create({
        id: "ada",
        name: "Ada",
        coordinatorThreadId: "coord-1",
      });
      const first = registry.ingestReport(captain.id, {
        workerThreadId: "worker-a",
        runId: "run-a",
        kind: "completed",
        summary: "Added the export button and focused tests pass",
      });
      expect(first.action).toBe("coalescing");
      clock.advance(1_000);
      expect(registry.reactor.pendingCount(captain.id)).toBe(1);
      expect(wakes).toHaveLength(0);

      const second = registry.ingestReport(captain.id, {
        workerThreadId: "worker-b",
        runId: "run-b",
        kind: "completed",
        summary: "Fixed spacing on the settings card",
      });
      expect(second.action).toBe("coalescing");
      expect(registry.reactor.pendingCount(captain.id)).toBe(2);
      expect(wakes).toHaveLength(0);

      clock.advance(2_999);
      expect(wakes).toHaveLength(0);
      clock.advance(1);
      expect(wakes).toHaveLength(1);

      const batch = wakes[0]!.batch;
      expect(wakes[0]!.captainId).toBe(captain.id);
      expect(batch.captainId).toBe(captain.id);
      expect(batch.reports).toHaveLength(2);
      expect(batch.reports.map((report) => report.workerThreadId)).toEqual([
        "worker-a",
        "worker-b",
      ]);
      expect(batch.reports.map((report) => report.summary)).toEqual([
        "Added the export button and focused tests pass",
        "Fixed spacing on the settings card",
      ]);
      expect(batch.reports.map((report) => report.priority)).toEqual(["P1", "P1"]);
      expect(batch.payload).toContain("Report 1/2");
      expect(batch.payload).toContain("Report 2/2");
      expect(batch.payload).toContain("worker-a");
      expect(batch.payload).toContain("worker-b");
      expect(batch.payload).toContain("Added the export button and focused tests pass");
      expect(batch.payload).toContain("Fixed spacing on the settings card");
      expect(registry.reactor.hopCount(captain.id)).toBe(1);

      clock.advance(30_000);
      expect(wakes).toHaveLength(1);
    } finally {
      registry.reactor.dispose();
    }
  });

  it("flushes immediately in one batch when P0 failure, approval or question arrives during a P1 window", async () => {
    const baseDir = makeTempDir("captains-e2e-p0-flush-");
    const stateDir = NodePath.join(baseDir, "state");
    const botsRoot = NodePath.join(baseDir, "bots");
    const clock = createManualClock(1_000_000);
    const wakes: Array<WakeRecord> = [];
    const registry = makeRegistry(clock, { stateDir, botsRoot, wakes });
    try {
      const failedCaptain = await registry.create({
        id: "ada",
        name: "Ada",
        coordinatorThreadId: "coord-ada",
      });
      expect(
        registry.ingestReport(failedCaptain.id, {
          workerThreadId: "worker-p1-a",
          runId: "run-p1-a",
          kind: "completed",
          summary: "P1 work finished before the crash",
        }).action,
      ).toBe("coalescing");
      clock.advance(500);
      const failedWake = registry.ingestReport(failedCaptain.id, {
        workerThreadId: "worker-p0-a",
        runId: "run-p0-a",
        kind: "failed",
        summary: "P0 build failed in checkout",
      });
      expect(failedWake.action).toBe("wake");
      expect(failedWake.batch?.reports).toHaveLength(2);
      expect(failedWake.batch?.reports.map((report) => report.workerThreadId)).toEqual([
        "worker-p1-a",
        "worker-p0-a",
      ]);
      expect(failedWake.batch?.reports.map((report) => report.priority)).toEqual(["P1", "P0"]);
      expect(failedWake.batch?.payload).toContain("P1 work finished before the crash");
      expect(failedWake.batch?.payload).toContain("P0 build failed in checkout");
      expect(wakes).toHaveLength(1);
      clock.advance(20_000);
      expect(wakes).toHaveLength(1);

      const approvalCaptain = await registry.create({
        id: "grace",
        name: "Grace",
        coordinatorThreadId: "coord-grace",
      });
      expect(
        registry.ingestReport(approvalCaptain.id, {
          workerThreadId: "worker-p1-b",
          runId: "run-p1-b",
          kind: "completed",
          summary: "P1 work ready for review",
        }).action,
      ).toBe("coalescing");
      clock.advance(500);
      const approvalWake = registry.ingestReport(approvalCaptain.id, {
        workerThreadId: "worker-p0-b",
        runId: "run-p0-b",
        kind: "approval",
        status: "approval",
        summary: "Worker needs approval to deploy",
      });
      expect(approvalWake.action).toBe("wake");
      expect(approvalWake.batch?.reports).toHaveLength(2);
      expect(approvalWake.batch?.reports.map((report) => report.kind)).toEqual([
        "completed",
        "approval",
      ]);
      expect(approvalWake.batch?.payload).toContain("P1 work ready for review");
      expect(approvalWake.batch?.payload).toContain("Worker needs approval to deploy");
      expect(wakes).toHaveLength(2);
      clock.advance(20_000);
      expect(wakes).toHaveLength(2);

      const questionCaptain = await registry.create({
        id: "linus",
        name: "Linus",
        coordinatorThreadId: "coord-linus",
      });
      expect(
        registry.ingestReport(questionCaptain.id, {
          workerThreadId: "worker-p1-c",
          runId: "run-p1-c",
          kind: "completed",
          summary: "P1 work waiting on a decision",
        }).action,
      ).toBe("coalescing");
      clock.advance(500);
      const questionWake = registry.ingestReport(questionCaptain.id, {
        workerThreadId: "worker-p0-c",
        runId: "run-p0-c",
        kind: "question",
        status: "question",
        summary: "Worker asked whether to drop the legacy table",
      });
      expect(questionWake.action).toBe("wake");
      expect(questionWake.batch?.reports).toHaveLength(2);
      expect(questionWake.batch?.reports.map((report) => report.kind)).toEqual([
        "completed",
        "question",
      ]);
      expect(questionWake.batch?.payload).toContain("P1 work waiting on a decision");
      expect(questionWake.batch?.payload).toContain(
        "Worker asked whether to drop the legacy table",
      );
      expect(wakes).toHaveLength(3);
      clock.advance(20_000);
      expect(wakes).toHaveLength(3);
    } finally {
      registry.reactor.dispose();
    }
  });

  it("cancels autonomous wakes on a user turn and delivers pending updates via piggyback", async () => {
    const baseDir = makeTempDir("captains-e2e-user-turn-");
    const stateDir = NodePath.join(baseDir, "state");
    const botsRoot = NodePath.join(baseDir, "bots");
    const clock = createManualClock(1_000_000);
    const wakes: Array<WakeRecord> = [];
    const registry = makeRegistry(clock, { stateDir, botsRoot, wakes });
    try {
      const captain = await registry.create({
        id: "ada",
        name: "Ada",
        coordinatorThreadId: "coord-1",
      });
      const initialWake = registry.ingestReport(captain.id, {
        workerThreadId: "worker-initial",
        runId: "run-initial",
        kind: "failed",
        summary: "Initial failure woke the captain",
      });
      expect(initialWake.action).toBe("wake");
      expect(registry.reactor.hopCount(captain.id)).toBe(1);
      expect(wakes).toHaveLength(1);

      expect(
        registry.ingestReport(captain.id, {
          workerThreadId: "worker-a",
          runId: "run-a",
          kind: "completed",
          summary: "Pending autonomous update one",
        }).action,
      ).toBe("coalescing");
      expect(registry.reactor.pendingCount(captain.id)).toBe(1);

      const piggyback = registry.consumeUserTurnPiggyback(captain.id);
      expect(typeof piggyback).toBe("string");
      expect(piggyback).toContain("[Captain internal report]");
      expect(piggyback).toContain("worker-a");
      expect(piggyback).toContain("Pending autonomous update one");
      expect(registry.reactor.hopCount(captain.id)).toBe(0);
      expect(registry.reactor.pendingCount(captain.id)).toBe(0);
      clock.advance(20_000);
      expect(wakes).toHaveLength(1);

      expect(
        registry.ingestReport(captain.id, {
          workerThreadId: "worker-b",
          runId: "run-b",
          kind: "completed",
          summary: "Pending autonomous update two",
        }).action,
      ).toBe("coalescing");
      const turn = registry.userTurn(captain.id);
      expect(turn.hopsReset).toBe(true);
      expect(turn.piggyback).toContain("worker-b");
      expect(turn.piggyback).toContain("Pending autonomous update two");
      expect(registry.reactor.hopCount(captain.id)).toBe(0);
      expect(registry.reactor.pendingCount(captain.id)).toBe(1);
      const consumed = registry.consumeUserTurnPiggyback(captain.id);
      expect(consumed).toContain("worker-b");
      expect(consumed).toContain("Pending autonomous update two");
      expect(registry.reactor.pendingCount(captain.id)).toBe(0);
      clock.advance(20_000);
      expect(wakes).toHaveLength(1);
    } finally {
      registry.reactor.dispose();
    }
  });

  it("caps autonomous exchanges at MAX_HOPS, pair rate limits bursts and resets on a user turn", async () => {
    const baseDir = makeTempDir("captains-e2e-antipingpong-");
    const stateDir = NodePath.join(baseDir, "state");
    const botsRoot = NodePath.join(baseDir, "bots");
    const clock = createManualClock(1_000_000);
    const wakes: Array<WakeRecord> = [];
    const registry = makeRegistry(clock, { stateDir, botsRoot, wakes });
    let breakerRegistry: CaptainRegistry | undefined;
    let floodRegistry: CaptainRegistry | undefined;
    try {
      expect(MAX_AUTONOMOUS_HOPS).toBe(24);
      const hopCaptain = await registry.create({
        id: "ada",
        name: "Ada",
        coordinatorThreadId: "coord-ada",
      });
      for (let index = 0; index < MAX_AUTONOMOUS_HOPS; index += 1) {
        const result = registry.ingestReport(hopCaptain.id, {
          workerThreadId: `worker-${index}`,
          runId: `run-${index}`,
          kind: "failed",
          summary: `Autonomous exchange ${index}`,
        });
        expect(result.action).toBe("wake");
        expect(registry.reactor.hopCount(hopCaptain.id)).toBe(index + 1);
      }
      expect(wakes).toHaveLength(MAX_AUTONOMOUS_HOPS);
      const blocked = registry.ingestReport(hopCaptain.id, {
        workerThreadId: "worker-over-limit",
        runId: "run-over-limit",
        kind: "failed",
        summary: "Blocked autonomous exchange",
      });
      expect(blocked.action).toBe("ignored");
      expect(blocked.reason).toBe("hop_limit");
      expect(wakes).toHaveLength(MAX_AUTONOMOUS_HOPS);
      expect(registry.reactor.hopCount(hopCaptain.id)).toBe(MAX_AUTONOMOUS_HOPS);

      const turn = registry.userTurn(hopCaptain.id);
      expect(turn.hopsReset).toBe(true);
      expect(registry.reactor.hopCount(hopCaptain.id)).toBe(0);
      const allowed = registry.ingestReport(hopCaptain.id, {
        workerThreadId: "worker-after-user",
        runId: "run-after-user",
        kind: "failed",
        summary: "Allowed after the user spoke",
      });
      expect(allowed.action).toBe("wake");
      expect(registry.reactor.hopCount(hopCaptain.id)).toBe(1);
      expect(wakes).toHaveLength(MAX_AUTONOMOUS_HOPS + 1);

      expect(MAX_AUTONOMOUS_EXCHANGES).toBe(5);
      breakerRegistry = makeRegistry(clock, {
        stateDir: NodePath.join(baseDir, "breaker-state"),
        botsRoot,
        wakes,
        maxHops: 10,
      });
      const breakerCaptain = await breakerRegistry.create({
        id: "grace",
        name: "Grace",
        coordinatorThreadId: "coord-grace",
      });
      const repeatedWorker = {
        threadId: "worker-loop",
        status: "attention",
        needsAttention: true,
        updatedAtMs: clock.now() - 5_000,
        reason: "needs-decision",
        preview: "Waiting for a decision",
      };
      for (let index = 0; index < MAX_AUTONOMOUS_EXCHANGES; index += 1) {
        clock.advance(NUDGE_RETRY_MS + 1_000);
        const result = breakerRegistry.evaluateStalls(breakerCaptain.id, [repeatedWorker]);
        expect(result.action).toBe("wake");
        expect(result.nudgedIds).toEqual(["worker-loop"]);
      }
      expect(breakerRegistry.reactor.hopCount(breakerCaptain.id)).toBe(MAX_AUTONOMOUS_EXCHANGES);
      clock.advance(NUDGE_RETRY_MS + 1_000);
      const parked = breakerRegistry.evaluateStalls(breakerCaptain.id, [repeatedWorker]);
      expect(parked.action).toBe("none");
      expect(parked.nudgedIds).toEqual([]);
      expect(parked.userAttentionIds).toEqual(["worker-loop"]);
      expect(parked.batch).toBeUndefined();

      const breakerReset = breakerRegistry.userTurn(breakerCaptain.id);
      expect(breakerReset.hopsReset).toBe(true);
      expect(breakerRegistry.reactor.hopCount(breakerCaptain.id)).toBe(0);
      clock.advance(NUDGE_RETRY_MS + 1_000);
      const recoveredBreaker = breakerRegistry.evaluateStalls(breakerCaptain.id, [repeatedWorker]);
      expect(recoveredBreaker.action).toBe("wake");
      expect(recoveredBreaker.nudgedIds).toEqual(["worker-loop"]);

      floodRegistry = makeRegistry(clock, {
        stateDir: NodePath.join(baseDir, "flood-state"),
        botsRoot,
        wakes,
        maxHops: PAIR_RATE_LIMIT + 2,
      });
      const floodCaptain = await floodRegistry.create({
        id: "linus",
        name: "Linus",
        coordinatorThreadId: "coord-linus",
      });
      let attentionCounter = 0;
      const nextAttentionWorker = () => {
        attentionCounter += 1;
        return {
          threadId: "worker-flood",
          status: "attention",
          needsAttention: true,
          updatedAtMs: clock.now() + attentionCounter,
          reason: `needs-attention-${attentionCounter}`,
          preview: "Waiting for a decision",
        };
      };

      expect(PAIR_RATE_LIMIT).toBe(20);
      for (let index = 0; index < PAIR_RATE_LIMIT; index += 1) {
        const result = floodRegistry.evaluateStalls(floodCaptain.id, [nextAttentionWorker()]);
        expect(result.action).toBe("wake");
        expect(result.nudgedIds).toEqual(["worker-flood"]);
        clock.advance(100);
      }
      const rateLimited = floodRegistry.evaluateStalls(floodCaptain.id, [nextAttentionWorker()]);
      expect(rateLimited.action).toBe("none");
      expect(rateLimited.nudgedIds).toEqual([]);
      expect(rateLimited.userAttentionIds).toEqual(["worker-flood"]);
      expect(rateLimited.batch).toBeUndefined();

      clock.advance(PAIR_RATE_WINDOW_MS + 1_000);
      const recovered = floodRegistry.evaluateStalls(floodCaptain.id, [nextAttentionWorker()]);
      expect(recovered.action).toBe("wake");
      expect(recovered.nudgedIds).toEqual(["worker-flood"]);
    } finally {
      registry.reactor.dispose();
      breakerRegistry?.reactor.dispose();
      floodRegistry?.reactor.dispose();
    }
  });

  it("wakes once for a stalled worker, persists nudge marks across restart and separates attention from stalls", async () => {
    const baseDir = makeTempDir("captains-e2e-stall-");
    const stateDir = NodePath.join(baseDir, "state");
    const botsRoot = NodePath.join(baseDir, "bots");
    const clock = createManualClock(2_000_000);
    const wakes: Array<WakeRecord> = [];
    const stallMs = 10_000;
    const registry = makeRegistry(clock, {
      stateDir,
      botsRoot,
      wakes,
      stallMs,
      nudgeRetryMs: NUDGE_RETRY_MS,
    });
    const stalledWorker = {
      threadId: "worker-stall",
      status: "running",
      updatedAtMs: clock.now() - stallMs - 5_000,
      preview: "Still running the focused test suite",
    };
    let freshRegistry: CaptainRegistry | undefined;
    let freshWakes: Array<WakeRecord> | undefined;
    try {
      const captain = await registry.create({
        id: "ada",
        name: "Ada",
        coordinatorThreadId: "coord-1",
      });
      const first = registry.evaluateStalls(captain.id, [stalledWorker]);
      expect(first.action).toBe("wake");
      expect(first.nudgedIds).toEqual(["worker-stall"]);
      expect(first.userAttentionIds).toEqual([]);
      expect(first.batch?.payload).toContain("worker-stall");
      expect(first.batch?.payload).toContain("Still running the focused test suite");
      expect(wakes).toHaveLength(1);

      const persisted = JSON.parse(
        NodeFs.readFileSync(NodePath.join(stateDir, "captains-reactor.json"), "utf8"),
      ) as { nudgeMarks?: Record<string, number> };
      expect(Object.keys(persisted.nudgeMarks ?? {}).length).toBe(1);

      clock.advance(10_000);
      const duplicate = registry.evaluateStalls(captain.id, [stalledWorker]);
      expect(duplicate.action).toBe("none");
      expect(duplicate.nudgedIds).toEqual([]);
      expect(wakes).toHaveLength(1);

      freshWakes = [];
      freshRegistry = new CaptainRegistry({
        stateDir,
        botsRoot,
        reactor: new CaptainReactor({
          statePath: NodePath.join(stateDir, "captains-reactor.json"),
          now: () => clock.now() + 20_000,
          schedule: clock.schedule,
          stallMs,
          nudgeRetryMs: NUDGE_RETRY_MS,
          onWake: (captainId, batch) => {
            freshWakes?.push({ captainId, batch });
          },
        }),
      });
      expect(freshRegistry.get(captain.id)).toBeDefined();
      const afterRestart = freshRegistry.evaluateStalls(captain.id, [stalledWorker]);
      expect(afterRestart.action).toBe("none");
      expect(afterRestart.nudgedIds).toEqual([]);
      expect(freshWakes).toHaveLength(0);

      const pendingChildren = freshRegistry.evaluateStalls(captain.id, [
        {
          threadId: "worker-parent",
          status: "waiting",
          updatedAtMs: clock.now() - stallMs - 1_000,
          hasPendingChildren: true,
          preview: "Waiting for two subagents",
        },
      ]);
      expect(pendingChildren.action).toBe("none");
      expect(pendingChildren.userAttentionIds).toEqual([]);
      expect(pendingChildren.nudgedIds).toEqual([]);
      expect(pendingChildren.batch).toBeUndefined();

      const nowMs = clock.now() + 40_000;
      const separated = freshRegistry.evaluateStalls(
        captain.id,
        [
          {
            threadId: "worker-approval",
            status: "running",
            pendingApproval: true,
            updatedAtMs: nowMs - 5_000,
            preview: "Needs approval to deploy",
          },
          {
            threadId: "worker-fixable",
            status: "running",
            updatedAtMs: nowMs - stallMs - 2_000,
            preview: "Stuck compiling the bundle",
          },
        ],
        nowMs,
      );
      expect(separated.action).toBe("wake");
      expect(separated.userAttentionIds).toEqual(["worker-approval"]);
      expect(separated.userAttentionIds).not.toContain("worker-fixable");
      expect(separated.nudgedIds).toContain("worker-approval");
      expect(separated.nudgedIds).toContain("worker-fixable");
      expect(separated.batch?.reports).toHaveLength(2);
      expect(separated.batch?.reports.map((report) => report.kind).sort()).toEqual([
        "approval",
        "stalled",
      ]);
      expect(separated.batch?.payload).toContain("Needs approval to deploy");
      expect(separated.batch?.payload).toContain("Stuck compiling the bundle");
      expect(freshWakes).toHaveLength(1);
    } finally {
      registry.reactor.dispose();
      freshRegistry?.reactor.dispose();
    }
  });

  it("auto-adopts workers idempotently, never re-adopts detached workers and survives restarts", async () => {
    const baseDir = makeTempDir("captains-e2e-adoption-");
    const stateDir = NodePath.join(baseDir, "state");
    const botsRoot = NodePath.join(baseDir, "bots");
    const clock = createManualClock(3_000_000);
    const registry = makeRegistry(clock, { stateDir, botsRoot });
    let freshRegistry: CaptainRegistry | undefined;
    try {
      const captain = await registry.create({
        id: "ada",
        name: "Ada",
        environmentId: "remote-env",
        coordinatorThreadId: "coord-1",
      });
      registry.recordAutoAdoptedWorker(captain.id, "remote-worker");
      expect(registry.get(captain.id)?.internalThreadIds).toEqual(["remote-worker"]);
      registry.recordAutoAdoptedWorker(captain.id, "remote-worker");
      expect(registry.get(captain.id)?.internalThreadIds).toEqual(["remote-worker"]);
      expect(registry.findOwnerOfWorkerThread("remote-worker")?.id).toBe(captain.id);

      await registry.update(captain.id, {
        detachedThreadIds: ["remote-worker"],
      });
      expect(registry.findOwnerOfWorkerThread("remote-worker")).toBeNull();
      expect(registry.findOwnerOfWorkerThread("remote-worker", ["coord-1"])).toBeNull();
      await registry.update(captain.id, { internalThreadIds: [] });
      registry.recordAutoAdoptedWorker(captain.id, "remote-worker");
      expect(registry.get(captain.id)?.internalThreadIds).toEqual([]);
      registry.recordAutoAdoptedWorker(captain.id, "remote-worker-2");
      expect(registry.get(captain.id)?.internalThreadIds).toEqual(["remote-worker-2"]);

      freshRegistry = new CaptainRegistry({
        stateDir,
        botsRoot,
        now: clock.now,
        schedule: clock.schedule,
      });
      expect(freshRegistry.get(captain.id)?.detachedThreadIds).toEqual(["remote-worker"]);
      expect(freshRegistry.get(captain.id)?.internalThreadIds).toEqual(["remote-worker-2"]);
      freshRegistry.recordAutoAdoptedWorker(captain.id, "remote-worker");
      expect(freshRegistry.get(captain.id)?.internalThreadIds).toEqual(["remote-worker-2"]);
      expect(freshRegistry.findOwnerOfWorkerThread("remote-worker")).toBeNull();
    } finally {
      registry.reactor.dispose();
      freshRegistry?.reactor.dispose();
    }
  });

  it("handles run completion events through CaptainOrchestrationReactor and honors detach", async () => {
    const baseDir = makeTempDir("captains-e2e-reactor-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(4_000_000);
    const wakes: Array<WakeRecord> = [];
    resetCaptainRegistryCache(stateDir);
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
      onWake: (captainId, batch) => {
        wakes.push({ captainId, batch });
      },
    });
    const workerThreadId = "remote-worker";
    const assistantSummary = "Remote worker finished the export fix";
    const workerThread = {
      lineage: {
        parentThreadId: "coord-1",
        relationshipToParent: null,
        rootThreadId: "coord-1",
      },
      title: "Remote worker",
      deletedAt: null,
      updatedAt: new Date(clock.now()).toISOString(),
    };
    const projectionStub = {
      findThread: (threadId: ThreadId) =>
        Effect.succeed(threadId === workerThreadId ? workerThread : null),
      getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>) => {
        if (threadId === workerThreadId && fields.includes("turnItems")) {
          return Effect.succeed({
            turnItems: [{ type: "assistant_message", text: assistantSummary }],
          });
        }
        return Effect.succeed({});
      },
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layer.pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    const runUpdatedEvent = (runId: string) =>
      ({
        type: "run.updated",
        threadId: ThreadId.make(workerThreadId),
        payload: { id: RunId.make(runId), status: "completed" },
      }) as unknown as OrchestrationV2DomainEvent;

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            const captain = yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                environmentId: "remote-env",
                coordinatorThreadId: "coord-1",
              }),
            );
            expect(registry.get(captain.id)?.internalThreadIds).toEqual([]);

            yield* reactor.handle(runUpdatedEvent("run-1"));
            expect(registry.get(captain.id)?.internalThreadIds).toEqual([workerThreadId]);
            expect(wakes).toHaveLength(0);

            yield* reactor.handle(runUpdatedEvent("run-1"));
            expect(registry.get(captain.id)?.internalThreadIds).toEqual([workerThreadId]);
            expect(wakes).toHaveLength(0);

            yield* Effect.sync(() => {
              clock.advance(3_000);
            });
            expect(wakes).toHaveLength(1);
            const batch = wakes[0]!.batch;
            expect(batch.reports).toHaveLength(1);
            expect(batch.reports[0]?.workerThreadId).toBe(workerThreadId);
            expect(batch.reports[0]?.summary).toBe(assistantSummary);
            expect(batch.payload).toContain(assistantSummary);

            yield* Effect.promise(() =>
              registry.update(captain.id, {
                internalThreadIds: [],
                detachedThreadIds: [workerThreadId],
              }),
            );
            expect(registry.get(captain.id)?.internalThreadIds).toEqual([]);
            yield* reactor.handle(runUpdatedEvent("run-2"));
            expect(registry.get(captain.id)?.internalThreadIds).toEqual([]);
            registry.recordAutoAdoptedWorker(captain.id, workerThreadId);
            expect(registry.get(captain.id)?.internalThreadIds).toEqual([]);
            yield* Effect.sync(() => {
              clock.advance(5_000);
            });
            expect(wakes).toHaveLength(1);
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("auto-adopts direct app_owned subagent completion without dispatching a duplicate wake", async () => {
    const baseDir = makeTempDir("captains-e2e-app-owned-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(4_500_000);
    const wakes: Array<WakeRecord> = [];
    resetCaptainRegistryCache(stateDir);
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
      onWake: (captainId, batch) => {
        wakes.push({ captainId, batch });
      },
    });
    const subagentThreadId = "sub-thread-1";
    const subagentThread = {
      lineage: {
        parentThreadId: "coord-1",
        relationshipToParent: "subagent",
        rootThreadId: "coord-1",
      },
      title: "Native subagent",
      deletedAt: null,
      updatedAt: new Date(clock.now()).toISOString(),
    };
    const projectionStub = {
      findThread: (threadId: ThreadId) =>
        Effect.succeed(threadId === subagentThreadId ? subagentThread : null),
      getThreadRecords: () => Effect.succeed({}),
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layer.pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    const runUpdatedEvent = {
      type: "run.updated",
      threadId: ThreadId.make(subagentThreadId),
      payload: { id: RunId.make("run-sub-1"), status: "completed" },
    } as unknown as OrchestrationV2DomainEvent;
    const subagentUpdatedEvent = {
      type: "subagent.updated",
      threadId: ThreadId.make("coord-1"),
      payload: {
        id: "task-1",
        threadId: "coord-1",
        childThreadId: "sub-thread-2",
        origin: "app_owned",
        status: "completed",
        prompt: "Review the queue fix",
        title: "Review the queue fix",
        result: "Looks good",
      },
    } as unknown as OrchestrationV2DomainEvent;
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            const captain = yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                coordinatorThreadId: "coord-1",
              }),
            );

            yield* reactor.handle(runUpdatedEvent);
            expect(registry.get(captain.id)?.internalThreadIds).toEqual([subagentThreadId]);
            expect(registry.reactor.pendingCount(captain.id)).toBe(0);

            yield* reactor.handle(subagentUpdatedEvent);
            expect(registry.get(captain.id)?.internalThreadIds).toEqual([
              subagentThreadId,
              "sub-thread-2",
            ]);
            expect(registry.reactor.pendingCount(captain.id)).toBe(0);

            yield* Effect.sync(() => {
              clock.advance(5_000);
            });
            expect(wakes).toHaveLength(0);
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("persists pending P1 reports across restart and flushes overdue work without losing it", async () => {
    const baseDir = makeTempDir("captains-e2e-pending-durability-");
    const stateDir = NodePath.join(baseDir, "state");
    const botsRoot = NodePath.join(baseDir, "bots");
    const clock = createManualClock(5_000_000);
    const wakes: Array<WakeRecord> = [];
    const registry = makeRegistry(clock, { stateDir, botsRoot, wakes });
    let reloadedRegistry: CaptainRegistry | undefined;
    const reloadedWakes: Array<WakeRecord> = [];
    try {
      const captain = await registry.create({
        id: "ada",
        name: "Ada",
        coordinatorThreadId: "coord-durable",
      });
      const result = registry.ingestReport(captain.id, {
        workerThreadId: "worker-durable",
        runId: "run-durable",
        kind: "completed",
        summary: "Pending work that must survive a restart",
      });
      expect(result.action).toBe("coalescing");
      expect(registry.reactor.pendingCount(captain.id)).toBe(1);

      const statePath = NodePath.join(stateDir, "captains-reactor.json");
      const persistedBefore = JSON.parse(NodeFs.readFileSync(statePath, "utf8")) as {
        captains?: Record<string, { pending?: { reports?: Array<{ summary?: string }> } }>;
      };
      expect(persistedBefore.captains?.[captain.id]?.pending?.reports).toHaveLength(1);

      clock.advance(1_000);
      registry.reactor.dispose();
      expect(wakes).toHaveLength(0);
      const persistedAfterDispose = JSON.parse(NodeFs.readFileSync(statePath, "utf8")) as {
        captains?: Record<string, { pending?: { reports?: Array<{ summary?: string }> } }>;
      };
      expect(persistedAfterDispose.captains?.[captain.id]?.pending?.reports).toHaveLength(1);

      clock.advance(2_500);
      reloadedRegistry = new CaptainRegistry({
        stateDir,
        botsRoot,
        now: clock.now,
        schedule: clock.schedule,
        onWake: (captainId, batch) => {
          reloadedWakes.push({ captainId, batch });
        },
      });
      expect(reloadedRegistry.reactor.pendingCount(captain.id)).toBe(1);
      clock.advance(0);
      expect(reloadedWakes).toHaveLength(1);
      expect(reloadedWakes[0]?.captainId).toBe(captain.id);
      expect(reloadedWakes[0]?.batch.reports).toHaveLength(1);
      expect(reloadedWakes[0]?.batch.reports[0]?.summary).toBe(
        "Pending work that must survive a restart",
      );
      expect(reloadedRegistry.reactor.pendingCount(captain.id)).toBe(0);
      expect(reloadedRegistry.reactor.hopCount(captain.id)).toBe(1);

      const duplicate = reloadedRegistry.ingestReport(captain.id, {
        workerThreadId: "worker-durable",
        runId: "run-durable",
        kind: "completed",
        summary: "Pending work that must survive a restart",
      });
      expect(duplicate.action).toBe("ignored");
      expect(duplicate.reason).toBe("duplicate_report");
    } finally {
      registry.reactor.dispose();
      reloadedRegistry?.reactor.dispose();
    }
  });

  it("enforces unique ids, coordinator threads and draft ids across captains", async () => {
    const baseDir = makeTempDir("captains-e2e-uniqueness-");
    const stateDir = NodePath.join(baseDir, "state");
    const botsRoot = NodePath.join(baseDir, "bots");
    const clock = createManualClock(5_500_000);
    const registry = new CaptainRegistry({
      stateDir,
      botsRoot,
      now: clock.now,
      schedule: clock.schedule,
    });
    try {
      const first = await registry.create({
        id: "ada",
        name: "Ada",
        projectId: "project-shared",
        coordinatorThreadId: "coord-1",
        draftId: "draft-1",
      });
      await expect(
        registry.create({ id: "grace", name: "Grace", coordinatorThreadId: "coord-1" }),
      ).rejects.toThrow(CaptainValidationError);
      await expect(
        registry.create({
          id: "grace",
          name: "Grace",
          coordinatorThreadId: "coord-2",
          draftId: "draft-1",
        }),
      ).rejects.toThrow(CaptainValidationError);
      await expect(
        registry.create({ id: "ada", name: "Duplicate", coordinatorThreadId: "coord-3" }),
      ).rejects.toThrow(CaptainValidationError);
      const second = await registry.create({
        id: "grace",
        name: "Grace",
        projectId: "project-shared",
        coordinatorThreadId: "coord-2",
        draftId: "draft-2",
      });
      await expect(registry.update(second.id, { coordinatorThreadId: "coord-1" })).rejects.toThrow(
        CaptainValidationError,
      );
      await expect(registry.update(second.id, { draftId: "draft-1" })).rejects.toThrow(
        CaptainValidationError,
      );
      const third = await registry.create({
        id: "linus",
        name: "Linus",
        projectId: "project-shared",
        coordinatorThreadId: "coord-3",
        draftId: "draft-3",
      });
      expect(registry.list().map((captain) => captain.id)).toEqual(["ada", "grace", "linus"]);
      expect(registry.findByCoordinatorThreadId("coord-1")?.id).toBe(first.id);
      expect(registry.findByCoordinatorThreadId("coord-2")?.id).toBe(second.id);
      expect(registry.findByCoordinatorThreadId("coord-3")?.id).toBe(third.id);
    } finally {
      registry.reactor.dispose();
    }
  });

  it("cancels pending wakes when a captain is deleted and blocks stale dispatches", async () => {
    const baseDir = makeTempDir("captains-e2e-delete-wake-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(6_000_000);
    resetCaptainRegistryCache(stateDir);
    const dispatches: Array<ThreadId> = [];
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
    });
    const projectionStub = {
      findThread: () => Effect.succeed(null),
      getThreadRecords: () => Effect.succeed({}),
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: (command: { readonly threadId: ThreadId }) => {
        dispatches.push(command.threadId);
        return Effect.succeed({ sequence: 1, storedEvents: [] });
      },
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layer.pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            yield* reactor.start();
            const captain = yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                coordinatorThreadId: "coord-delete",
              }),
            );
            const result = registry.ingestReport(captain.id, {
              workerThreadId: "worker-stale",
              runId: "run-stale",
              kind: "completed",
              summary: "Deleted before the quiet flush",
            });
            expect(result.action).toBe("coalescing");
            expect(clock.timerCount()).toBeGreaterThan(0);
            registry.remove(captain.id);
            expect(registry.get(captain.id)).toBeUndefined();
            expect(clock.timerCount()).toBe(0);
            clock.advance(20_000);
            yield* Effect.promise(() => Promise.resolve());
            expect(dispatches).toHaveLength(0);
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("skips dispatching a captain wake when a queued internal report already exists", async () => {
    const baseDir = makeTempDir("captains-e2e-queued-wake-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(6_200_000);
    resetCaptainRegistryCache(stateDir);
    const dispatches: Array<ThreadId> = [];
    let queueInternalReport = true;
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
    });
    const projectionStub = {
      findThread: () => Effect.succeed(null),
      getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>) => {
        if (
          queueInternalReport &&
          threadId === ThreadId.make("coord-queued") &&
          fields.includes("runs")
        ) {
          return Effect.succeed({
            runs: [{ status: "queued", userMessageId: "message-queued" }],
            messages: [
              {
                id: "message-queued",
                text: "[Captain internal report]\nCaptain: ada\n\nReport 1/1",
                createdBy: "agent",
                creationSource: "server",
              },
            ],
          });
        }
        return Effect.succeed({});
      },
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: (command: { readonly threadId: ThreadId }) => {
        dispatches.push(command.threadId);
        return Effect.succeed({ sequence: 1, storedEvents: [] });
      },
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layer.pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            yield* reactor.start();
            const captain = yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                coordinatorThreadId: "coord-queued",
              }),
            );
            const first = registry.ingestReport(captain.id, {
              workerThreadId: "worker-queued-a",
              runId: "run-queued-a",
              kind: "completed",
              summary: "First worker finished while a wake is already queued",
            });
            expect(first.action).toBe("coalescing");
            clock.advance(5_000);
            for (let index = 0; index < 5; index += 1) {
              yield* Effect.promise(() => Promise.resolve());
            }
            expect(dispatches).toHaveLength(0);
            expect(registry.reactor.pendingCount(captain.id)).toBe(1);
            expect(registry.reactor.hopCount(captain.id)).toBe(0);

            queueInternalReport = false;
            const second = registry.ingestReport(captain.id, {
              workerThreadId: "worker-queued-b",
              runId: "run-queued-b",
              kind: "completed",
              summary: "Second worker finished after the queue cleared",
            });
            expect(second.action).toBe("coalescing");
            clock.advance(5_000);
            for (let index = 0; index < 5; index += 1) {
              yield* Effect.promise(() => Promise.resolve());
            }
            expect(dispatches).toEqual([ThreadId.make("coord-queued")]);
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("requeues a captain wake when the coordinator has a queued human run", async () => {
    const baseDir = makeTempDir("captains-e2e-queued-human-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(6_300_000);
    resetCaptainRegistryCache(stateDir);
    const dispatches: Array<ThreadId> = [];
    let humanRunQueued = true;
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
    });
    const projectionStub = {
      findThread: () => Effect.succeed(null),
      getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>) => {
        if (
          humanRunQueued &&
          threadId === ThreadId.make("coord-human") &&
          fields.includes("runs")
        ) {
          return Effect.succeed({
            runs: [{ status: "queued", userMessageId: "message-human" }],
            messages: [
              {
                id: "message-human",
                text: "Please fix the flaky test",
                createdBy: "user",
                creationSource: "user",
              },
            ],
          });
        }
        return Effect.succeed({});
      },
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: (command: { readonly threadId: ThreadId }) => {
        dispatches.push(command.threadId);
        return Effect.succeed({ sequence: 1, storedEvents: [] });
      },
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layer.pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            yield* reactor.start();
            const captain = yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                coordinatorThreadId: "coord-human",
              }),
            );
            const first = registry.ingestReport(captain.id, {
              workerThreadId: "worker-human-a",
              runId: "run-human-a",
              kind: "completed",
              summary: "Worker finished while the user message waited",
            });
            expect(first.action).toBe("coalescing");
            clock.advance(5_000);
            for (let index = 0; index < 5; index += 1) {
              yield* Effect.promise(() => Promise.resolve());
            }
            expect(dispatches).toHaveLength(0);
            expect(registry.reactor.pendingCount(captain.id)).toBe(1);
            expect(registry.reactor.hopCount(captain.id)).toBe(0);
            expect(registry.peekUserTurnPiggyback(captain.id)?.payload).toContain(
              "Worker finished while the user message waited",
            );

            humanRunQueued = false;
            clock.advance(5_000);
            for (let index = 0; index < 5; index += 1) {
              yield* Effect.promise(() => Promise.resolve());
            }
            expect(dispatches).toEqual([ThreadId.make("coord-human")]);
            expect(registry.reactor.pendingCount(captain.id)).toBe(0);
            expect(registry.reactor.hopCount(captain.id)).toBe(1);
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("defers wakes for a queued coordinator run without burning retries and flushes after completion", async () => {
    const baseDir = makeTempDir("captains-e2e-deferred-queued-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(6_350_000);
    resetCaptainRegistryCache(stateDir);
    const dispatches: Array<ThreadId> = [];
    let queuedRun = true;
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
    });
    const projectionStub = {
      findThread: () => Effect.succeed(null),
      getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>) => {
        if (queuedRun && threadId === ThreadId.make("coord-deferred") && fields.includes("runs")) {
          return Effect.succeed({ runs: [{ status: "queued" }] });
        }
        return Effect.succeed({});
      },
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: (command: { readonly threadId: ThreadId }) => {
        dispatches.push(command.threadId);
        return Effect.succeed({ sequence: 1, storedEvents: [] });
      },
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layer.pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    const runUpdatedEvent = (status: string) =>
      ({
        type: "run.updated",
        threadId: ThreadId.make("coord-deferred"),
        payload: { id: RunId.make("run-coord"), status },
      }) as unknown as OrchestrationV2DomainEvent;
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            yield* reactor.start();
            const captain = yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                coordinatorThreadId: "coord-deferred",
              }),
            );
            const first = registry.ingestReport(captain.id, {
              workerThreadId: "worker-deferred",
              runId: "run-deferred",
              kind: "completed",
              summary: "Report deferred behind a queued coordinator run",
            });
            expect(first.action).toBe("coalescing");
            for (let index = 0; index < MAX_WAKE_RETRIES + 2; index += 1) {
              clock.advance(5_000);
              for (let step = 0; step < 8; step += 1) {
                yield* Effect.promise(() => Promise.resolve());
              }
              expect(dispatches).toHaveLength(0);
              expect(registry.reactor.pendingCount(captain.id)).toBe(1);
              expect(registry.reactor.hopCount(captain.id)).toBe(0);
            }
            const persisted = JSON.parse(
              NodeFs.readFileSync(NodePath.join(stateDir, "captains-reactor.json"), "utf8"),
            ) as {
              captains?: Record<string, { pending?: { failures?: number } }>;
            };
            expect(persisted.captains?.[captain.id]?.pending?.failures ?? 0).toBe(0);

            queuedRun = false;
            yield* reactor.handle(runUpdatedEvent("completed"));
            for (let step = 0; step < 8; step += 1) {
              yield* Effect.promise(() => Promise.resolve());
            }
            expect(dispatches).toEqual([ThreadId.make("coord-deferred")]);
            expect(registry.reactor.pendingCount(captain.id)).toBe(0);
            expect(registry.reactor.hopCount(captain.id)).toBe(1);
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("commits the captain folder on interrupted coordinator runs", async () => {
    const baseDir = makeTempDir("captains-e2e-interrupted-commit-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(6_400_000);
    resetCaptainRegistryCache(stateDir);
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
    });
    const projectionStub = {
      findThread: () => Effect.succeed(null),
      getThreadRecords: () => Effect.succeed({}),
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layer.pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    const interruptedEvent = {
      type: "run.updated",
      threadId: ThreadId.make("coord-interrupted"),
      payload: { id: RunId.make("run-interrupted"), status: "interrupted" },
    } as unknown as OrchestrationV2DomainEvent;
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            const captain = yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                coordinatorThreadId: "coord-interrupted",
              }),
            );
            NodeFs.appendFileSync(
              NodePath.join(captain.folderPath, "AGENTS.md"),
              "\n- Interrupted turn still persisted its notes.\n",
              "utf8",
            );
            yield* reactor.handle(interruptedEvent);
            const log = NodeChildProcess.execFileSync("git", ["log", "-1", "--format=%s"], {
              cwd: captain.folderPath,
              encoding: "utf8",
            }).trim();
            expect(log.startsWith("Turn update:")).toBe(true);
            const status = NodeChildProcess.execFileSync(
              "git",
              ["status", "--porcelain", "-uall"],
              { cwd: captain.folderPath, encoding: "utf8" },
            );
            expect(status).not.toContain("AGENTS.md");
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("claims the attention nudge mark from runtime-request updates so stall sweeps do not double wake", async () => {
    const baseDir = makeTempDir("captains-e2e-runtime-request-nudge-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(6_500_000);
    const wakes: Array<WakeRecord> = [];
    resetCaptainRegistryCache(stateDir);
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
      onWake: (captainId, batch) => {
        wakes.push({ captainId, batch });
      },
    });
    const workerThreadId = "worker-request";
    const workerThread = {
      lineage: {
        parentThreadId: "coord-request",
        relationshipToParent: null,
        rootThreadId: "coord-request",
      },
      title: "Worker waiting for input",
      deletedAt: null,
      updatedAt: new Date(clock.now()).toISOString(),
    };
    const runRecord = {
      id: RunId.make("run-request"),
      ordinal: 1,
      status: "running",
      updatedAt: new Date(clock.now()).toISOString(),
      requestedAt: new Date(clock.now()).toISOString(),
    };
    const projectionStub = {
      findThread: (threadId: ThreadId) =>
        Effect.succeed(threadId === ThreadId.make(workerThreadId) ? workerThread : null),
      getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>) => {
        if (threadId !== ThreadId.make(workerThreadId)) return Effect.succeed({});
        if (fields.includes("runs") && fields.includes("subagents")) {
          return Effect.succeed({
            runs: [runRecord],
            subagents: [],
            runtimeRequests: [{ status: "pending", kind: "user_input" }],
          });
        }
        if (fields.includes("runs")) return Effect.succeed({ runs: [runRecord] });
        if (fields.includes("turnItems")) return Effect.succeed({ turnItems: [] });
        if (fields.includes("messages")) return Effect.succeed({ messages: [] });
        return Effect.succeed({});
      },
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layer.pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    const runtimeRequestEvent = {
      type: "runtime-request.updated",
      threadId: ThreadId.make(workerThreadId),
      payload: {
        id: "request-1",
        kind: "user_input",
        status: "pending",
      },
    } as unknown as OrchestrationV2DomainEvent;
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            const captain = yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                coordinatorThreadId: "coord-request",
                internalThreadIds: [workerThreadId],
              }),
            );
            yield* reactor.handle(runtimeRequestEvent);
            expect(wakes).toHaveLength(1);
            expect(registry.reactor.hopCount(captain.id)).toBe(1);

            const persisted = JSON.parse(
              NodeFs.readFileSync(NodePath.join(stateDir, "captains-reactor.json"), "utf8"),
            ) as { nudgeMarks?: Record<string, number> };
            expect(persisted.nudgeMarks?.["worker-request:run-request:question"]).toBeDefined();

            clock.advance(30_000);
            yield* reactor.sweepStalls();
            expect(wakes).toHaveLength(1);
            expect(registry.reactor.hopCount(captain.id)).toBe(1);
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("requeues a captain wake when engine dispatch fails", async () => {
    const baseDir = makeTempDir("captains-e2e-dispatch-fail-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(6_400_000);
    resetCaptainRegistryCache(stateDir);
    const dispatches: Array<ThreadId> = [];
    let failDispatch = true;
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
    });
    const projectionStub = {
      findThread: () => Effect.succeed(null),
      getThreadRecords: () => Effect.succeed({}),
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: (command: { readonly threadId: ThreadId }) => {
        dispatches.push(command.threadId);
        return failDispatch
          ? Effect.fail(new Error("dispatch down"))
          : Effect.succeed({ sequence: 1, storedEvents: [] });
      },
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layer.pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            yield* reactor.start();
            const captain = yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                coordinatorThreadId: "coord-dispatch-fail",
              }),
            );
            const first = registry.ingestReport(captain.id, {
              workerThreadId: "worker-dispatch-fail",
              runId: "run-dispatch-fail",
              kind: "completed",
              summary: "Report survives a failed engine dispatch",
            });
            expect(first.action).toBe("coalescing");
            clock.advance(5_000);
            for (let index = 0; index < 5; index += 1) {
              yield* Effect.promise(() => Promise.resolve());
            }
            expect(dispatches).toEqual([ThreadId.make("coord-dispatch-fail")]);
            expect(registry.reactor.pendingCount(captain.id)).toBe(1);
            expect(registry.reactor.hopCount(captain.id)).toBe(0);
            expect(registry.peekUserTurnPiggyback(captain.id)?.payload).toContain(
              "Report survives a failed engine dispatch",
            );

            failDispatch = false;
            clock.advance(WAKE_RETRY_BASE_MS);
            for (let index = 0; index < 5; index += 1) {
              yield* Effect.promise(() => Promise.resolve());
            }
            expect(dispatches).toHaveLength(2);
            expect(registry.reactor.pendingCount(captain.id)).toBe(0);
            expect(registry.reactor.hopCount(captain.id)).toBe(1);
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("excludes archived coordinator chats from stall sweeps", async () => {
    const baseDir = makeTempDir("captains-e2e-archived-sweep-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(6_800_000);
    const wakes: Array<WakeRecord> = [];
    resetCaptainRegistryCache(stateDir);
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
      onWake: (captainId, batch) => {
        wakes.push({ captainId, batch });
      },
    });
    const stalledAt = new Date(clock.now() - STALL_MS - 5_000).toISOString();
    let archivedReads = 0;
    const projectionStub = {
      findThread: (threadId: ThreadId) =>
        Effect.succeed(
          threadId === ThreadId.make("coord-old")
            ? {
                id: threadId,
                title: "Old coordinator",
                lineage: { parentThreadId: null, rootThreadId: threadId },
                deletedAt: null,
                updatedAt: stalledAt,
              }
            : null,
        ),
      getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>) => {
        if (threadId === ThreadId.make("coord-old")) archivedReads += 1;
        if (
          fields.includes("runs") &&
          fields.includes("subagents") &&
          fields.includes("runtimeRequests")
        ) {
          return Effect.succeed({
            runs: [
              {
                id: RunId.make("run-old"),
                ordinal: 1,
                status: "running",
                updatedAt: stalledAt,
                requestedAt: stalledAt,
              },
            ],
            subagents: [],
            runtimeRequests: [],
          });
        }
        if (fields.includes("messages")) return Effect.succeed({ messages: [] });
        return Effect.succeed({});
      },
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layer.pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            const captain = yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                coordinatorThreadId: "coord-new",
                archivedCoordinatorIds: ["coord-old"],
                internalThreadIds: ["coord-old"],
              }),
            );
            expect(registry.hiddenThreadIds().has("coord-old")).toBe(true);
            yield* reactor.sweepStalls();
            expect(archivedReads).toBe(0);
            expect(wakes).toHaveLength(0);
            expect(registry.get(captain.id)?.internalThreadIds).toEqual(["coord-old"]);
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("reports hidden coordinator and active internal thread ids and clears them on delete", async () => {
    const baseDir = makeTempDir("captains-e2e-hidden-ids-");
    const stateDir = NodePath.join(baseDir, "state");
    const botsRoot = NodePath.join(baseDir, "bots");
    const clock = createManualClock(6_500_000);
    const registry = new CaptainRegistry({
      stateDir,
      botsRoot,
      now: clock.now,
      schedule: clock.schedule,
    });
    try {
      const ada = await registry.create({
        id: "ada",
        name: "Ada",
        coordinatorThreadId: "coord-1",
        internalThreadIds: ["worker-a", "worker-detached"],
        detachedThreadIds: ["worker-detached"],
      });
      const grace = await registry.create({
        id: "grace",
        name: "Grace",
        coordinatorThreadId: "coord-2",
        internalThreadIds: ["worker-b"],
      });
      expect([...registry.hiddenThreadIds()].sort()).toEqual([
        "coord-1",
        "coord-2",
        "worker-a",
        "worker-b",
      ]);
      expect(registry.hiddenThreadIds().has("worker-detached")).toBe(false);

      registry.remove(ada.id);
      expect([...registry.hiddenThreadIds()].sort()).toEqual(["coord-2", "worker-b"]);
      registry.remove(grace.id);
      expect(registry.hiddenThreadIds().size).toBe(0);
    } finally {
      registry.reactor.dispose();
    }
  });

  it("warns without interrupting a running coordinator polling command so background monitors survive overnight", async () => {
    const baseDir = makeTempDir("captains-e2e-polling-watchdog-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(7_100_000);
    resetCaptainRegistryCache(stateDir);
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
    });
    const coordinatorThreadId = "coord-poll";
    const startedAt = new Date(clock.now() - 500).toISOString();
    const dispatches: Array<Record<string, unknown>> = [];
    const projectionStub = {
      findThread: () => Effect.succeed(null),
      getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>) => {
        if (threadId !== ThreadId.make(coordinatorThreadId)) return Effect.succeed({});
        if (fields.includes("runs")) {
          return Effect.succeed({
            runs: [
              {
                id: RunId.make("run-poll"),
                ordinal: 1,
                status: "running",
                requestedAt: startedAt,
                startedAt,
                updatedAt: startedAt,
              },
            ],
          });
        }
        if (fields.includes("turnItems")) {
          return Effect.succeed({
            turnItems: [
              {
                id: "item-poll-command",
                type: "command_execution",
                threadId: coordinatorThreadId,
                runId: RunId.make("run-poll"),
                status: "running",
                input: "sleep 120",
                startedAt,
                updatedAt: startedAt,
              },
            ],
          });
        }
        return Effect.succeed({});
      },
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: (command: Record<string, unknown>) => {
        dispatches.push(command);
        return Effect.succeed({ sequence: 1, storedEvents: [] });
      },
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layerWithOptions({
      coordinatorPollingInterruptMs: 1_000,
      now: clock.now,
    }).pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                coordinatorThreadId,
              }),
            );
            expect(CaptainOrchestrationReactor.COORDINATOR_POLLING_INTERRUPT_MS).toBe(90_000);

            yield* reactor.sweepStalls();
            expect(dispatches).toHaveLength(0);

            clock.advance(600);
            yield* reactor.sweepStalls();
            expect(dispatches).toHaveLength(0);

            clock.advance(5_000);
            yield* reactor.sweepStalls();
            expect(dispatches).toHaveLength(0);
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("does not interrupt normal coordinator foreground commands", async () => {
    const baseDir = makeTempDir("captains-e2e-polling-watchdog-normal-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(7_200_000);
    resetCaptainRegistryCache(stateDir);
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
    });
    const coordinatorThreadId = "coord-normal";
    const startedAt = new Date(clock.now() - 200_000).toISOString();
    let commandInput = "git status";
    const dispatches: Array<Record<string, unknown>> = [];
    const projectionStub = {
      findThread: () => Effect.succeed(null),
      getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>) => {
        if (threadId !== ThreadId.make(coordinatorThreadId)) return Effect.succeed({});
        if (fields.includes("runs")) {
          return Effect.succeed({
            runs: [
              {
                id: RunId.make("run-normal"),
                ordinal: 1,
                status: "running",
                requestedAt: startedAt,
                startedAt,
                updatedAt: startedAt,
              },
            ],
          });
        }
        if (fields.includes("turnItems")) {
          return Effect.succeed({
            turnItems: [
              {
                id: "item-normal-command",
                type: "command_execution",
                threadId: coordinatorThreadId,
                runId: RunId.make("run-normal"),
                status: "running",
                input: commandInput,
                startedAt,
                updatedAt: startedAt,
              },
            ],
          });
        }
        return Effect.succeed({});
      },
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: (command: Record<string, unknown>) => {
        dispatches.push(command);
        return Effect.succeed({ sequence: 1, storedEvents: [] });
      },
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layerWithOptions({
      coordinatorPollingInterruptMs: 1_000,
      now: clock.now,
    }).pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                coordinatorThreadId,
              }),
            );
            for (const input of [
              "git status",
              "pnpm test",
              "curl -sS https://api.example.com/status",
              "ls -la",
            ]) {
              commandInput = input;
              yield* reactor.sweepStalls();
            }
            expect(dispatches).toHaveLength(0);
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("evaluates worker stalls even when a coordinator run is queued", async () => {
    const baseDir = makeTempDir("captains-e2e-stall-queued-");
    const botsRoot = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const clock = createManualClock(7_300_000);
    resetCaptainRegistryCache(stateDir);
    const registry = getCaptainRegistry(stateDir, {
      now: clock.now,
      schedule: clock.schedule,
    });
    const coordinatorThreadId = "coord-stall-queued";
    const workerThreadId = "worker-stalled";
    let coordinatorQueued = true;
    const stalledAt = new Date(clock.now() - STALL_MS - 5_000).toISOString();
    const dispatches: Array<Record<string, unknown>> = [];
    const workerThread = {
      lineage: {
        parentThreadId: coordinatorThreadId,
        relationshipToParent: null,
        rootThreadId: coordinatorThreadId,
      },
      title: "Stalled worker",
      deletedAt: null,
      updatedAt: stalledAt,
    };
    const projectionStub = {
      findThread: (threadId: ThreadId) =>
        Effect.succeed(threadId === ThreadId.make(workerThreadId) ? workerThread : null),
      getThreadRecords: (
        threadId: ThreadId,
        fields: ReadonlyArray<string>,
        filter?: { readonly runStatuses?: ReadonlyArray<string> },
      ) => {
        if (threadId === ThreadId.make(coordinatorThreadId) && fields.includes("runs")) {
          if (filter?.runStatuses?.includes("running") === true) {
            return Effect.succeed({ runs: [] });
          }
          return Effect.succeed({
            runs: coordinatorQueued ? [{ status: "queued" }] : [],
          });
        }
        if (threadId === ThreadId.make(workerThreadId)) {
          if (
            fields.includes("runs") &&
            fields.includes("subagents") &&
            fields.includes("runtimeRequests")
          ) {
            return Effect.succeed({
              runs: [
                {
                  id: RunId.make("run-worker-stalled"),
                  ordinal: 1,
                  status: "running",
                  updatedAt: stalledAt,
                  requestedAt: stalledAt,
                },
              ],
              subagents: [],
              runtimeRequests: [],
            });
          }
          if (fields.includes("messages")) return Effect.succeed({ messages: [] });
        }
        return Effect.succeed({});
      },
    } as unknown as ProjectionStore.ProjectionStoreV2Shape;
    const engineStub = {
      dispatch: (command: Record<string, unknown>) => {
        dispatches.push(command);
        return Effect.succeed({ sequence: 1, storedEvents: [] });
      },
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2Shape;
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reactorLayer = CaptainOrchestrationReactor.layer.pipe(
      Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engineStub)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStub)),
      Layer.provide(configLayer),
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(reactorLayer);
            const reactor = Context.get(
              context,
              CaptainOrchestrationReactor.CaptainOrchestrationReactor,
            );
            yield* reactor.start();
            const captain = yield* Effect.promise(() =>
              registry.create({
                id: "ada",
                name: "Ada",
                coordinatorThreadId,
                internalThreadIds: [workerThreadId],
              }),
            );

            yield* reactor.sweepStalls();
            for (let step = 0; step < 5; step += 1) {
              yield* Effect.promise(() => Promise.resolve());
            }
            expect(dispatches).toHaveLength(0);
            expect(registry.reactor.pendingCount(captain.id)).toBe(1);
            expect(registry.reactor.pendingPayload(captain.id)).toContain(workerThreadId);

            coordinatorQueued = false;
            clock.advance(5_000);
            for (let step = 0; step < 8; step += 1) {
              yield* Effect.promise(() => Promise.resolve());
            }
            expect(dispatches).toHaveLength(1);
            expect(dispatches[0]).toMatchObject({
              type: "message.dispatch",
              threadId: ThreadId.make(coordinatorThreadId),
            });
          }),
        ),
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("auto-resumes failed and interrupted coordinator runs once with idempotent command ids", async () => {
    const startedAt = new Date(7_500_000).toISOString();
    let currentRun = {
      id: "run-failed",
      status: "failed",
      ordinal: 1,
      startedAt,
    };
    await runReactorHarness(
      {
        prefix: "captains-e2e-auto-resume-",
        clockStartMs: 7_500_000,
        reactorOptions: { coordinatorAutoResumeDelayMs: 0 },
        getThreadRecords: (threadId, fields) => {
          if (threadId !== ThreadId.make("coord-auto")) return Effect.succeed({});
          if (fields.includes("runs")) {
            return Effect.succeed({
              runs: [
                {
                  id: RunId.make(currentRun.id),
                  ordinal: currentRun.ordinal,
                  status: currentRun.status,
                  startedAt: currentRun.startedAt,
                },
              ],
            });
          }
          if (fields.includes("turnItems")) return Effect.succeed({ turnItems: [] });
          return Effect.succeed({});
        },
      },
      (harness) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            harness.registry.create({
              id: "ada",
              name: "Ada",
              coordinatorThreadId: "coord-auto",
            }),
          );
          const failedEvent = coordinatorRunUpdatedEvent("coord-auto", currentRun);
          yield* harness.reactor.handle(failedEvent);
          expect(harness.dispatches).toHaveLength(1);
          expect(harness.dispatches[0]).toMatchObject({
            type: "message.dispatch",
            threadId: ThreadId.make("coord-auto"),
            commandId: CommandId.make("server:captain-auto-resume:ada:run-failed"),
            messageId: MessageId.make("message:captain-auto-resume:ada:run-failed"),
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            attachments: [],
          });
          expect(String(harness.dispatches[0]!.text)).toContain("Kind: coordinator_auto_resume");
          yield* harness.reactor.handle(failedEvent);
          expect(harness.dispatches).toHaveLength(1);

          currentRun = {
            id: "run-interrupted",
            status: "interrupted",
            ordinal: 2,
            startedAt,
          };
          yield* harness.reactor.handle(coordinatorRunUpdatedEvent("coord-auto", currentRun));
          expect(harness.dispatches).toHaveLength(2);
          expect(harness.dispatches[1]).toMatchObject({
            commandId: CommandId.make("server:captain-auto-resume:ada:run-interrupted"),
          });
        }),
    );
  });

  it("never auto-resumes a coordinator run stopped by a run_interrupt_request", async () => {
    const startedAt = new Date(7_600_000).toISOString();
    const currentRun = {
      id: "run-stopped",
      status: "interrupted",
      ordinal: 1,
      startedAt,
    };
    await runReactorHarness(
      {
        prefix: "captains-e2e-auto-resume-human-stop-",
        clockStartMs: 7_600_000,
        reactorOptions: { coordinatorAutoResumeDelayMs: 0 },
        getThreadRecords: (threadId, fields) => {
          if (threadId !== ThreadId.make("coord-human-stop")) return Effect.succeed({});
          if (fields.includes("runs")) {
            return Effect.succeed({
              runs: [
                {
                  id: RunId.make(currentRun.id),
                  ordinal: currentRun.ordinal,
                  status: currentRun.status,
                  startedAt: currentRun.startedAt,
                },
              ],
            });
          }
          if (fields.includes("turnItems")) {
            return Effect.succeed({
              turnItems: [{ type: "run_interrupt_request", message: "Stopped by user" }],
            });
          }
          return Effect.succeed({});
        },
      },
      (harness) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            harness.registry.create({
              id: "ada",
              name: "Ada",
              coordinatorThreadId: "coord-human-stop",
            }),
          );
          yield* harness.reactor.handle(coordinatorRunUpdatedEvent("coord-human-stop", currentRun));
          expect(harness.dispatches).toHaveLength(0);
        }),
    );
  });

  it("never auto-resumes coordinator runs blocked by usage or auth errors", async () => {
    const startedAt = new Date(7_700_000).toISOString();
    let currentRun = {
      id: "run-usage-limit",
      status: "failed",
      ordinal: 1,
      startedAt,
    };
    let errorMessage = "You have hit your usage limit; resets at 5pm";
    await runReactorHarness(
      {
        prefix: "captains-e2e-auto-resume-nonrecoverable-",
        clockStartMs: 7_700_000,
        reactorOptions: { coordinatorAutoResumeDelayMs: 0 },
        getThreadRecords: (threadId, fields) => {
          if (threadId !== ThreadId.make("coord-blocked")) return Effect.succeed({});
          if (fields.includes("runs")) {
            return Effect.succeed({
              runs: [
                {
                  id: RunId.make(currentRun.id),
                  ordinal: currentRun.ordinal,
                  status: currentRun.status,
                  startedAt: currentRun.startedAt,
                },
              ],
            });
          }
          if (fields.includes("turnItems")) {
            return Effect.succeed({
              turnItems: [{ type: "error", failure: { message: errorMessage, code: null } }],
            });
          }
          return Effect.succeed({});
        },
      },
      (harness) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            harness.registry.create({
              id: "ada",
              name: "Ada",
              coordinatorThreadId: "coord-blocked",
            }),
          );
          yield* harness.reactor.handle(coordinatorRunUpdatedEvent("coord-blocked", currentRun));
          expect(harness.dispatches).toHaveLength(0);

          currentRun = {
            id: "run-auth",
            status: "failed",
            ordinal: 2,
            startedAt,
          };
          errorMessage = "Authentication required: refresh token revoked";
          yield* harness.reactor.handle(coordinatorRunUpdatedEvent("coord-blocked", currentRun));
          expect(harness.dispatches).toHaveLength(0);

          currentRun = {
            id: "run-billing",
            status: "failed",
            ordinal: 3,
            startedAt,
          };
          errorMessage = "Payment required: insufficient credits";
          yield* harness.reactor.handle(coordinatorRunUpdatedEvent("coord-blocked", currentRun));
          expect(harness.dispatches).toHaveLength(0);
          expect(
            CaptainOrchestrationReactor.isNonRecoverableCoordinatorError("429 Too Many Requests"),
          ).toBe(true);
          expect(
            CaptainOrchestrationReactor.isNonRecoverableCoordinatorError(
              "temporary transport drop",
            ),
          ).toBe(false);
        }),
    );
  });

  it("caps consecutive auto-resumes and resets the cap after a completed coordinator run", async () => {
    const startedAt = new Date(7_800_000).toISOString();
    let currentRun = {
      id: "run-fail-1",
      status: "failed",
      ordinal: 1,
      startedAt,
    };
    await runReactorHarness(
      {
        prefix: "captains-e2e-auto-resume-cap-",
        clockStartMs: 7_800_000,
        reactorOptions: { coordinatorAutoResumeDelayMs: 0, maxCoordinatorAutoResumes: 2 },
        getThreadRecords: (threadId, fields) => {
          if (threadId !== ThreadId.make("coord-cap")) return Effect.succeed({});
          if (fields.includes("runs")) {
            return Effect.succeed({
              runs: [
                {
                  id: RunId.make(currentRun.id),
                  ordinal: currentRun.ordinal,
                  status: currentRun.status,
                  startedAt: currentRun.startedAt,
                },
              ],
            });
          }
          if (fields.includes("turnItems")) return Effect.succeed({ turnItems: [] });
          return Effect.succeed({});
        },
      },
      (harness) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            harness.registry.create({
              id: "ada",
              name: "Ada",
              coordinatorThreadId: "coord-cap",
            }),
          );
          yield* harness.reactor.handle(coordinatorRunUpdatedEvent("coord-cap", currentRun));
          expect(harness.dispatches).toHaveLength(1);

          currentRun = { id: "run-fail-2", status: "failed", ordinal: 2, startedAt };
          yield* harness.reactor.handle(coordinatorRunUpdatedEvent("coord-cap", currentRun));
          expect(harness.dispatches).toHaveLength(2);

          currentRun = { id: "run-fail-3", status: "failed", ordinal: 3, startedAt };
          yield* harness.reactor.handle(coordinatorRunUpdatedEvent("coord-cap", currentRun));
          expect(harness.dispatches).toHaveLength(2);

          currentRun = { id: "run-completed", status: "completed", ordinal: 4, startedAt };
          yield* harness.reactor.handle(coordinatorRunUpdatedEvent("coord-cap", currentRun));
          expect(harness.dispatches).toHaveLength(2);

          currentRun = { id: "run-fail-4", status: "failed", ordinal: 5, startedAt };
          yield* harness.reactor.handle(coordinatorRunUpdatedEvent("coord-cap", currentRun));
          expect(harness.dispatches).toHaveLength(3);
          expect(harness.dispatches[2]).toMatchObject({
            commandId: CommandId.make("server:captain-auto-resume:ada:run-fail-4"),
          });
        }),
    );
  });

  it("does not auto-resume when a queued or newer coordinator run already exists", async () => {
    const startedAt = new Date(7_900_000).toISOString();
    let currentRun = { id: "run-failed-active", status: "failed", ordinal: 1, startedAt };
    let coordinatorRuns = [
      {
        id: RunId.make("run-failed-active"),
        ordinal: 1,
        status: "failed",
        startedAt,
      },
      { id: RunId.make("run-queued"), ordinal: 2, status: "queued", startedAt: null },
    ];
    await runReactorHarness(
      {
        prefix: "captains-e2e-auto-resume-blocked-run-",
        clockStartMs: 7_900_000,
        reactorOptions: { coordinatorAutoResumeDelayMs: 0 },
        getThreadRecords: (threadId, fields) => {
          if (threadId !== ThreadId.make("coord-blocked-run")) return Effect.succeed({});
          if (fields.includes("runs")) return Effect.succeed({ runs: coordinatorRuns });
          if (fields.includes("turnItems")) return Effect.succeed({ turnItems: [] });
          return Effect.succeed({});
        },
      },
      (harness) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            harness.registry.create({
              id: "ada",
              name: "Ada",
              coordinatorThreadId: "coord-blocked-run",
            }),
          );
          yield* harness.reactor.handle(
            coordinatorRunUpdatedEvent("coord-blocked-run", currentRun),
          );
          expect(harness.dispatches).toHaveLength(0);

          currentRun = { id: "run-failed-newer", status: "failed", ordinal: 2, startedAt };
          coordinatorRuns = [
            {
              id: RunId.make("run-failed-newer"),
              ordinal: 2,
              status: "failed",
              startedAt,
            },
            {
              id: RunId.make("run-newer-completed"),
              ordinal: 3,
              status: "completed",
              startedAt,
            },
          ];
          yield* harness.reactor.handle(
            coordinatorRunUpdatedEvent("coord-blocked-run", currentRun),
          );
          expect(harness.dispatches).toHaveLength(0);
        }),
    );
  });

  it("reconciles orphaned terminal workers after the last coordinator completion without replaying old or seen reports", async () => {
    const baseNow = Date.now() + 60_000;
    const coordinatorThreadId = "coord-reconcile";
    let workerSeenDetailReads = 0;
    const at = (offsetMs: number) => new Date(baseNow + offsetMs).toISOString();
    const threadForWorker = (workerId: string, relationshipToParent: string | null = null) => ({
      lineage: {
        parentThreadId: coordinatorThreadId,
        relationshipToParent,
        rootThreadId: coordinatorThreadId,
      },
      title: `Worker ${workerId}`,
      deletedAt: null,
      updatedAt: at(-1_000),
    });
    await runReactorHarness(
      {
        prefix: "captains-e2e-reconcile-orphans-",
        clockStartMs: baseNow,
        findThread: (threadId) => {
          if (threadId === ThreadId.make("worker-deleted")) {
            return Effect.succeed({
              ...threadForWorker("worker-deleted"),
              deletedAt: at(-1_000),
            });
          }
          if (
            ["worker-missed", "worker-old", "worker-seen", "worker-subagent"].includes(threadId)
          ) {
            return Effect.succeed(
              threadForWorker(threadId, threadId === "worker-subagent" ? "subagent" : null),
            );
          }
          return Effect.succeed(null);
        },
        getThreadRecords: (threadId, fields) => {
          if (threadId === ThreadId.make(coordinatorThreadId) && fields.includes("runs")) {
            return Effect.succeed({
              runs: [
                {
                  id: RunId.make("coordinator-run"),
                  ordinal: 1,
                  status: "completed",
                  requestedAt: at(-11_000),
                  startedAt: at(-11_000),
                  completedAt: at(-10_000),
                },
              ],
            });
          }
          if (
            threadId === ThreadId.make("worker-seen") &&
            (fields.includes("turnItems") || fields.includes("messages"))
          ) {
            workerSeenDetailReads += 1;
          }
          if (fields.includes("runs")) {
            const finishedOffsets: Record<string, number> = {
              "worker-missed": -5_000,
              "worker-old": -20_000,
              "worker-seen": -4_000,
              "worker-subagent": -5_000,
              "worker-deleted": -5_000,
            };
            const offset = finishedOffsets[threadId];
            if (offset === undefined) return Effect.succeed({});
            return Effect.succeed({
              runs: [
                {
                  id: RunId.make(`run-${threadId}`),
                  ordinal: 1,
                  status: "completed",
                  requestedAt: at(offset - 1_000),
                  startedAt: at(offset - 1_000),
                  completedAt: at(offset),
                },
              ],
            });
          }
          if (threadId === ThreadId.make("worker-missed") && fields.includes("turnItems")) {
            return Effect.succeed({
              turnItems: [
                {
                  type: "assistant_message",
                  text: "Missed worker finished overnight",
                },
              ],
            });
          }
          if (fields.includes("turnItems")) return Effect.succeed({ turnItems: [] });
          if (fields.includes("messages")) return Effect.succeed({ messages: [] });
          return Effect.succeed({});
        },
      },
      (harness) =>
        Effect.gen(function* () {
          const captain = yield* Effect.promise(() =>
            harness.registry.create({
              id: "ada",
              name: "Ada",
              coordinatorThreadId,
              internalThreadIds: [
                "worker-missed",
                "worker-old",
                "worker-seen",
                "worker-subagent",
                "worker-deleted",
              ],
            }),
          );
          harness.registry.ingestReport(captain.id, {
            workerThreadId: "worker-seen",
            runId: "run-worker-seen",
            kind: "completed",
            summary: "Already seen report",
          });
          expect(harness.registry.reactor.pendingCount(captain.id)).toBe(1);

          yield* harness.reactor.reconcileOrphanedWorkers();
          expect(harness.registry.reactor.pendingCount(captain.id)).toBe(2);
          const payload = harness.registry.reactor.pendingPayload(captain.id) ?? "";
          expect(payload).toContain("worker-missed");
          expect(payload).toContain("Missed worker finished overnight");
          expect(payload).toContain("Already seen report");
          expect(payload).not.toContain("worker-old");
          expect(payload).not.toContain("worker-subagent");
          expect(payload).not.toContain("worker-deleted");
          expect(payload.split("Already seen report").length - 1).toBe(1);
          expect(workerSeenDetailReads).toBe(0);

          yield* harness.reactor.reconcileOrphanedWorkers();
          expect(harness.registry.reactor.pendingCount(captain.id)).toBe(2);
        }),
    );
  });

  it("keeps nudge retry windows bounded and uses the reactor pause defaults", () => {
    const reactor = new CaptainReactor();
    try {
      expect(STALL_MS).toBe(600_000);
      expect(NUDGE_RETRY_MS).toBeGreaterThanOrEqual(600_000);
      expect(PAIR_RATE_WINDOW_MS).toBeGreaterThan(0);
      expect(PAIR_RATE_LIMIT).toBe(20);
      expect(reactor.hopCount("unused")).toBe(0);
    } finally {
      reactor.dispose();
    }
  });
});

describe("coordinator polling command detection", () => {
  it("matches obvious blocking polling and sleep commands", () => {
    const detect = CaptainOrchestrationReactor.detectCoordinatorPollingCommand;
    for (const command of [
      "python3 -c 'import time; time.sleep(30)'",
      "while true; do curl -sS https://example.com/status; sleep 10; done",
      "sleep 120",
      "tail -f /tmp/build.log",
      "watch -n 5 kubectl get pods",
      "for i in 1 2 3; do sleep 5; done",
    ]) {
      expect(detect(command), command).not.toBeNull();
    }
  });

  it("ignores normal short commands", () => {
    const detect = CaptainOrchestrationReactor.detectCoordinatorPollingCommand;
    for (const command of [
      "git status",
      "pnpm test",
      "curl -sS https://api.example.com/status",
      "ls -la",
      "pnpm test --watch",
    ]) {
      expect(detect(command), command).toBeNull();
    }
  });
});

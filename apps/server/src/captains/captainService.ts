import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import {
  commitBotTurn,
  lessonIdFor,
  prepareBotFolder,
  readCaptainContextSnapshot,
  readLessonDiff,
  resolveBotFolder,
  resolveBotsRoot,
  undoLesson,
  updateBotAgentsName,
} from "./botFolder.ts";
import { buildCaptainTurn1Charter } from "./botPrompts.ts";
import {
  CaptainReactor,
  DEFERRED_WAKE_HANDLER_ERROR,
  type CaptainReactorSchedule,
  type CaptainStallEvaluationResult,
  type CaptainStallWorkerInput,
} from "./captainReactor.ts";
import {
  COALESCE_QUIET_WINDOW_MS,
  type Captain,
  type CaptainAppearance,
  type CaptainReportBatch,
  type CaptainReportIngestResult,
  type CaptainReportInput,
  type CreateCaptainInput,
  type LearnedLesson,
  type UpdateCaptainPatch,
} from "./captainTypes.ts";

export class CaptainNotFoundError extends Error {
  readonly code = "captain_not_found";
  readonly captainId: string;
  constructor(captainId: string) {
    super(`Captain not found: ${captainId}`);
    this.name = "CaptainNotFoundError";
    this.captainId = captainId;
  }
}

export class CaptainValidationError extends Error {
  readonly code = "captain_invalid";
  constructor(message: string) {
    super(message);
    this.name = "CaptainValidationError";
  }
}

export type CaptainWakeHandler = (
  captainId: string,
  batch: CaptainReportBatch,
) => void | Promise<void>;

export interface CaptainRegistryChangeEvent {
  readonly type: "upsert" | "delete" | "lessons" | "sync";
  readonly captainId?: string;
  readonly captain?: Captain;
  readonly timestamp: string;
}

export const MAX_LEARNED_LESSONS = 50;

export interface CaptainRegistryOptions {
  readonly stateDir: string;
  readonly botsRoot?: string;
  readonly reactor?: CaptainReactor;
  readonly onWake?: CaptainWakeHandler;
  readonly now?: () => number;
  readonly schedule?: CaptainReactorSchedule;
}

interface PersistedRegistry {
  readonly version: 1;
  readonly captains: ReadonlyArray<Captain>;
}

const hasOwn = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const EMPTY_HIDDEN_THREAD_IDS: ReadonlySet<string> = new Set();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const normalizeStringArray = (value: unknown): Array<string> | undefined => {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
};

const normalizeLearnedLessons = (value: unknown): ReadonlyArray<LearnedLesson> | undefined => {
  if (!Array.isArray(value)) return undefined;
  const result: Array<LearnedLesson> = [];
  const seen = new Set<string>();
  const now = new Date().toISOString();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const summary =
      typeof entry.summary === "string" && entry.summary.trim().length > 0
        ? entry.summary.trim()
        : typeof entry.text === "string" && entry.text.trim().length > 0
          ? entry.text.trim()
          : typeof entry.lesson === "string" && entry.lesson.trim().length > 0
            ? entry.lesson.trim()
            : "";
    const rawId = typeof entry.id === "string" ? entry.id.trim() : "";
    const createdAt = typeof entry.createdAt === "string" ? entry.createdAt : now;
    if (summary.length === 0 && rawId.length === 0) continue;
    const id = rawId.length > 0 ? rawId : `lesson-${createdAt}-${result.length}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const commit =
      typeof entry.commit === "string"
        ? entry.commit
        : typeof entry.commitHash === "string"
          ? entry.commitHash
          : "";
    const kind: LearnedLesson["kind"] =
      entry.kind === "memory" || entry.kind === "skill" ? entry.kind : "rule";
    const path =
      typeof entry.path === "string"
        ? entry.path
        : Array.isArray(entry.files) && typeof entry.files[0] === "string"
          ? entry.files[0]
          : "";
    const text = typeof entry.text === "string" ? entry.text : undefined;
    result.push({
      id,
      commit,
      kind,
      path,
      summary,
      ...(text === undefined ? {} : { text }),
      createdAt,
      undone: entry.undone === true,
    });
  }
  return result.slice(0, MAX_LEARNED_LESSONS);
};

const mergeLearnedLessons = (
  existing: ReadonlyArray<LearnedLesson> | undefined,
  incoming: ReadonlyArray<LearnedLesson>,
): ReadonlyArray<LearnedLesson> => {
  const seen = new Set<string>();
  const merged: Array<LearnedLesson> = [];
  for (const lesson of [...incoming, ...(existing ?? [])]) {
    if (seen.has(lesson.id)) continue;
    seen.add(lesson.id);
    merged.push(lesson);
    if (merged.length >= MAX_LEARNED_LESSONS) break;
  }
  return merged;
};

const normalizeColorId = (raw: string | undefined): string => {
  const trimmed = raw?.trim() ?? "";
  if (/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(trimmed)) return trimmed;
  return `captain-${NodeCrypto.randomUUID().slice(0, 8)}`;
};

const normalizeCaptainGroup = (value: unknown): string | null | undefined => {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, 64);
};

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

const normalizeCaptainAppearance = (value: unknown): CaptainAppearance => {
  if (!isRecord(value)) return {};
  const next: Record<string, unknown> = { ...value };
  if ("color" in next) {
    const color = typeof next.color === "string" ? next.color.trim() : "";
    if (HEX_COLOR_PATTERN.test(color)) next.color = color;
    else delete next.color;
  }
  for (const key of ["family", "mark", "paint"] as const) {
    if (key in next && !(typeof next[key] === "number" && Number.isFinite(next[key]))) {
      delete next[key];
    }
  }
  return next as CaptainAppearance;
};

export class CaptainRegistry {
  readonly stateDir: string;
  readonly botsRoot: string | undefined;
  readonly reactor: CaptainReactor;
  readonly registryPath: string;
  private readonly captainsById = new Map<string, Captain>();
  private readonly listeners = new Set<(event: CaptainRegistryChangeEvent) => void>();
  private wakeHandler: CaptainWakeHandler | undefined;

  constructor(options: CaptainRegistryOptions) {
    this.stateDir = options.stateDir;
    this.botsRoot = options.botsRoot;
    this.registryPath = NodePath.join(options.stateDir, "captains-registry.json");
    this.wakeHandler = options.onWake;
    this.reactor =
      options.reactor ??
      new CaptainReactor({
        statePath: NodePath.join(options.stateDir, "captains-reactor.json"),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
        onWake: (captainId, batch) => {
          const handler = this.wakeHandler;
          if (handler === undefined) throw new Error(DEFERRED_WAKE_HANDLER_ERROR);
          return handler(captainId, batch);
        },
      });
    this.load();
  }

  setWakeHandler(onWake: CaptainWakeHandler | undefined): void {
    this.wakeHandler = onWake;
    if (onWake !== undefined) this.reactor.rearmPendingWakes();
  }

  subscribe(listener: (event: CaptainRegistryChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: Omit<CaptainRegistryChangeEvent, "timestamp">): void {
    if (this.listeners.size === 0) return;
    const payload: CaptainRegistryChangeEvent = {
      ...event,
      timestamp: new Date().toISOString(),
    };
    for (const listener of [...this.listeners]) {
      try {
        listener(payload);
      } catch {
        // A subscriber failure must not break registry mutations.
      }
    }
  }

  private load(): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(NodeFs.readFileSync(this.registryPath, "utf8"));
    } catch {
      return;
    }
    const captains = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.captains)
        ? parsed.captains
        : [];
    for (const raw of captains) {
      if (!isRecord(raw)) continue;
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      if (id.length === 0) continue;
      const captain = this.normalizePersistedCaptain(raw, id);
      this.captainsById.set(captain.id, captain);
    }
  }

  private normalizePersistedCaptain(raw: Record<string, unknown>, id: string): Captain {
    const name = typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : "Captain";
    const now = new Date().toISOString();
    const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : now;
    const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt;
    const folderPath =
      typeof raw.folderPath === "string" && raw.folderPath.trim().length > 0
        ? raw.folderPath
        : NodePath.join(resolveBotsRoot(this.stateDir, this.botsRoot === undefined ? {} : { botsRoot: this.botsRoot }), id);
    const project =
      typeof raw.project === "string" || raw.project === null
        ? raw.project
        : typeof raw.projectId === "string" || raw.projectId === null
          ? raw.projectId
          : null;
    const projectId =
      typeof raw.projectId === "string" || raw.projectId === null ? raw.projectId : project;
    const appearance = normalizeCaptainAppearance(raw.appearance);
    const model =
      typeof raw.model === "string" || raw.model === null || isRecord(raw.model)
        ? (raw.model as Captain["model"])
        : null;
    const coordinatorThreadId =
      typeof raw.coordinatorThreadId === "string" || raw.coordinatorThreadId === null
        ? raw.coordinatorThreadId
        : null;
    const coordinatorBoundAt =
      typeof raw.coordinatorBoundAt === "string" ? raw.coordinatorBoundAt : undefined;
    const internalThreadIds = normalizeStringArray(raw.internalThreadIds) ?? [];
    const detachedThreadIds = normalizeStringArray(raw.detachedThreadIds);
    const archivedCoordinatorIds = normalizeStringArray(raw.archivedCoordinatorIds);
    const order = typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : 0;
    const group = normalizeCaptainGroup(raw.group);
    const role = typeof raw.role === "string" && raw.role.trim().length > 0 ? raw.role.trim() : undefined;
    const face = typeof raw.face === "number" && Number.isFinite(raw.face) ? raw.face : undefined;
    const environmentId = typeof raw.environmentId === "string" ? raw.environmentId : undefined;
    const projectTitle = typeof raw.projectTitle === "string" ? raw.projectTitle : undefined;
    const draftId = typeof raw.draftId === "string" ? raw.draftId : undefined;
    const localNotes = typeof raw.localNotes === "string" ? raw.localNotes : undefined;
    const learnedLessons = normalizeLearnedLessons(raw.learnedLessons);
    const reactions = Array.isArray(raw.reactions)
      ? raw.reactions.filter(isRecord)
      : undefined;
    const defaultModelSelection =
      raw.defaultModelSelection === null ||
      typeof raw.defaultModelSelection === "string" ||
      isRecord(raw.defaultModelSelection)
        ? (raw.defaultModelSelection as Captain["defaultModelSelection"])
        : model;
    return {
      id,
      name,
      ...(role === undefined ? {} : { role }),
      ...(face === undefined ? {} : { face }),
      appearance,
      ...(environmentId === undefined ? {} : { environmentId }),
      project,
      projectId,
      ...(projectTitle === undefined ? {} : { projectTitle }),
      model,
      ...(defaultModelSelection === undefined ? {} : { defaultModelSelection }),
      coordinatorThreadId,
      ...(coordinatorBoundAt === undefined ? {} : { coordinatorBoundAt }),
      ...(archivedCoordinatorIds === undefined ? {} : { archivedCoordinatorIds }),
      ...(draftId === undefined ? {} : { draftId }),
      internalThreadIds,
      ...(detachedThreadIds === undefined ? {} : { detachedThreadIds }),
      ...(localNotes === undefined ? {} : { localNotes }),
      ...(learnedLessons === undefined ? {} : { learnedLessons }),
      ...(reactions === undefined ? {} : { reactions }),
      ...(typeof group === "string" ? { group } : {}),
      order,
      folderPath,
      createdAt,
      updatedAt,
    };
  }

  private persist(): void {
    const payload: PersistedRegistry = {
      version: 1,
      captains: this.sorted(),
    };
    NodeFs.mkdirSync(this.stateDir, { recursive: true });
    const tempPath = `${this.registryPath}.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}.tmp`;
    NodeFs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    NodeFs.renameSync(tempPath, this.registryPath);
  }

  private sorted(): Array<Captain> {
    return [...this.captainsById.values()].sort((left, right) => {
      if (left.order !== right.order) return left.order - right.order;
      return left.createdAt.localeCompare(right.createdAt);
    });
  }

  list(): ReadonlyArray<Captain> {
    return this.sorted();
  }

  get(captainId: string): Captain | undefined {
    return this.captainsById.get(captainId);
  }

  findByCoordinatorThreadId(threadId: string): Captain | null {
    const id = threadId.trim();
    if (id.length === 0) return null;
    for (const captain of this.sorted()) {
      if (captain.coordinatorThreadId === id) return captain;
    }
    return null;
  }

  hiddenThreadIds(): ReadonlySet<string> {
    if (this.captainsById.size === 0) return EMPTY_HIDDEN_THREAD_IDS;
    const hidden = new Set<string>();
    for (const captain of this.captainsById.values()) {
      const coordinator = captain.coordinatorThreadId?.trim();
      if (coordinator !== undefined && coordinator.length > 0) hidden.add(coordinator);
      const detached = new Set(captain.detachedThreadIds ?? []);
      for (const internalId of captain.internalThreadIds) {
        const id = internalId.trim();
        if (id.length === 0 || detached.has(id)) continue;
        hidden.add(id);
      }
      for (const archived of captain.archivedCoordinatorIds ?? []) {
        const id = archived.trim();
        if (id.length > 0) hidden.add(id);
      }
    }
    return hidden.size === 0 ? EMPTY_HIDDEN_THREAD_IDS : hidden;
  }

  private assertUniqueOwnership(input: {
    readonly excludeId?: string;
    readonly coordinatorThreadId?: string | null;
    readonly draftId?: string;
  }): void {
    const coordinator =
      typeof input.coordinatorThreadId === "string"
        ? input.coordinatorThreadId.trim()
        : "";
    const draftId = typeof input.draftId === "string" ? input.draftId.trim() : "";
    if (coordinator.length === 0 && draftId.length === 0) return;
    for (const captain of this.captainsById.values()) {
      if (input.excludeId !== undefined && captain.id === input.excludeId) continue;
      if (
        coordinator.length > 0 &&
        captain.coordinatorThreadId?.trim() === coordinator
      ) {
        throw new CaptainValidationError(
          `Coordinator thread already belongs to Captain ${captain.id}: ${coordinator}`,
        );
      }
      if (draftId.length > 0 && captain.draftId?.trim() === draftId) {
        throw new CaptainValidationError(
          `Draft id already belongs to Captain ${captain.id}: ${draftId}`,
        );
      }
    }
  }

  findOwnerOfWorkerThread(
    threadId: string,
    ancestorIds: ReadonlyArray<string> = [],
  ): Captain | null {
    const id = threadId.trim();
    if (id.length === 0) return null;
    const ancestors = ancestorIds
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter((entry) => entry.length > 0 && entry !== id);
    for (const captain of this.sorted()) {
      const detached = new Set(captain.detachedThreadIds ?? []);
      const archived = new Set(captain.archivedCoordinatorIds ?? []);
      if (detached.has(id) || archived.has(id)) continue;
      if (captain.internalThreadIds.includes(id)) return captain;
      for (const ancestor of ancestors) {
        if (detached.has(ancestor) || archived.has(ancestor)) continue;
        if (
          captain.coordinatorThreadId === ancestor ||
          captain.internalThreadIds.includes(ancestor)
        ) {
          return captain;
        }
      }
    }
    return null;
  }

  recordAutoAdoptedWorker(captainId: string, workerThreadId: string): void {
    const captain = this.get(captainId);
    if (captain === undefined) return;
    const id = workerThreadId.trim();
    if (id.length === 0) return;
    if (captain.coordinatorThreadId === id) return;
    if (captain.archivedCoordinatorIds?.includes(id) === true) return;
    if (captain.detachedThreadIds?.includes(id) === true) return;
    if (captain.internalThreadIds.includes(id)) return;
    const next: Captain = {
      ...captain,
      internalThreadIds: [...captain.internalThreadIds, id],
      updatedAt: new Date().toISOString(),
    };
    this.captainsById.set(captainId, next);
    this.persist();
    this.emit({ type: "sync", captainId, captain: next });
  }

  require(captainId: string): Captain {
    const captain = this.captainsById.get(captainId);
    if (captain === undefined) throw new CaptainNotFoundError(captainId);
    return captain;
  }

  private folderOptions(): { readonly stateDir: string; readonly botsRoot?: string } {
    return {
      stateDir: this.stateDir,
      ...(this.botsRoot === undefined ? {} : { botsRoot: this.botsRoot }),
    };
  }

  async ensureAllBotFoldersPrepared(): Promise<void> {
    const options = this.folderOptions();
    for (const captain of this.captainsById.values()) {
      try {
        await prepareBotFolder(captain, options);
      } catch {
        // Non-fatal: startup folder upgrade must not block server startup.
      }
    }
  }

  async create(input: CreateCaptainInput = {}): Promise<Captain> {
    const alive = this.captainsById;
    let id: string;
    const requestedId = input.id?.trim();
    if (requestedId !== undefined && requestedId.length > 0) {
      const normalized = normalizeColorId(requestedId);
      if (normalized === requestedId) {
        if (alive.has(normalized)) {
          throw new CaptainValidationError(`Captain id already exists: ${normalized}`);
        }
        id = normalized;
      } else {
        do {
          id = normalizeColorId(requestedId);
        } while (alive.has(id));
      }
    } else {
      do {
        id = normalizeColorId(undefined);
      } while (alive.has(id));
    }
    const coordinatorThreadId =
      input.coordinatorThreadId === undefined ? null : input.coordinatorThreadId;
    const archivedCoordinatorIds = normalizeStringArray(input.archivedCoordinatorIds);
    const draftId = typeof input.draftId === "string" ? input.draftId : undefined;
    this.assertUniqueOwnership({
      coordinatorThreadId,
      ...(draftId === undefined ? {} : { draftId }),
    });
    const name = input.name?.trim() || "Captain";
    const now = new Date().toISOString();
    const root = resolveBotsRoot(
      this.stateDir,
      this.botsRoot === undefined ? {} : { botsRoot: this.botsRoot },
    );
    const folderPath = NodePath.join(root, id);
    const project = input.project ?? input.projectId ?? null;
    const projectId = input.projectId ?? input.project ?? null;
    const order =
      input.order !== undefined && Number.isFinite(input.order)
        ? input.order
        : alive.size === 0
          ? 0
          : Math.max(...[...alive.values()].map((captain) => captain.order)) + 1;
    const role = input.role?.trim();
    const resolvedModel =
      input.model !== undefined
        ? input.model
        : input.defaultModelSelection !== undefined
          ? input.defaultModelSelection
          : null;
    const initial: Captain = {
      id,
      name,
      ...(role ? { role } : {}),
      ...(typeof input.face === "number" && Number.isFinite(input.face) ? { face: input.face } : {}),
      appearance: normalizeCaptainAppearance(input.appearance),
      ...(typeof input.environmentId === "string" ? { environmentId: input.environmentId } : {}),
      project,
      projectId,
      ...(typeof input.projectTitle === "string" ? { projectTitle: input.projectTitle } : {}),
      model: resolvedModel,
      ...(resolvedModel !== null ? { defaultModelSelection: resolvedModel } : {}),
      coordinatorThreadId,
      ...(coordinatorThreadId !== null && coordinatorThreadId.trim().length > 0
        ? { coordinatorBoundAt: now }
        : {}),
      ...(archivedCoordinatorIds === undefined ? {} : { archivedCoordinatorIds }),
      ...(draftId === undefined ? {} : { draftId }),
      internalThreadIds: normalizeStringArray(input.internalThreadIds) ?? [],
      ...(Array.isArray(input.detachedThreadIds)
        ? { detachedThreadIds: normalizeStringArray(input.detachedThreadIds) ?? [] }
        : {}),
      ...(typeof input.localNotes === "string" ? { localNotes: input.localNotes } : {}),
      ...(input.learnedLessons === undefined
        ? {}
        : (() => {
            const lessons = normalizeLearnedLessons(input.learnedLessons);
            return lessons === undefined ? {} : { learnedLessons: lessons };
          })()),
      ...(Array.isArray(input.reactions) ? { reactions: input.reactions.filter(isRecord) } : {}),
      ...(() => {
        const group = normalizeCaptainGroup(input.group);
        return typeof group === "string" ? { group } : {};
      })(),
      order,
      folderPath,
      createdAt: now,
      updatedAt: now,
    };
    const preparedFolder = await prepareBotFolder(initial, this.folderOptions());
    if (this.captainsById.has(id)) {
      throw new CaptainValidationError(`Captain id already exists: ${id}`);
    }
    this.assertUniqueOwnership({
      excludeId: id,
      coordinatorThreadId,
      ...(draftId === undefined ? {} : { draftId }),
    });
    const captain: Captain = preparedFolder === initial.folderPath ? initial : { ...initial, folderPath: preparedFolder };
    this.captainsById.set(captain.id, captain);
    this.persist();
    this.emit({ type: "upsert", captainId: captain.id, captain });
    return captain;
  }

  async update(captainId: string, patch: UpdateCaptainPatch): Promise<Captain> {
    const current = this.require(captainId);
    const now = new Date().toISOString();
    let next: Captain = { ...current, updatedAt: now };

    if (hasOwn(patch, "name") && typeof patch.name === "string" && patch.name.trim().length > 0) {
      next = { ...next, name: patch.name.trim() };
    }
    if (hasOwn(patch, "role")) {
      if (patch.role === undefined) {
        const { role: _removed, ...rest } = next;
        next = rest;
      } else if (typeof patch.role === "string") {
        const role = patch.role.trim();
        if (role.length === 0) {
          const { role: _removed, ...rest } = next;
          next = rest;
        } else {
          next = { ...next, role };
        }
      }
    }
    if (hasOwn(patch, "appearance") && isRecord(patch.appearance)) {
      next = {
        ...next,
        appearance: normalizeCaptainAppearance({ ...current.appearance, ...patch.appearance }),
      };
    }
    if (hasOwn(patch, "project") || hasOwn(patch, "projectId")) {
      const raw = hasOwn(patch, "project") ? patch.project : patch.projectId;
      if (raw === null || typeof raw === "string") {
        next = { ...next, project: raw, projectId: raw };
      }
    }
    if (hasOwn(patch, "model")) {
      const model = patch.model;
      if (model === null || typeof model === "string" || isRecord(model)) {
        next = { ...next, model: model as NonNullable<Captain["model"]> | null };
      }
    }
    if (hasOwn(patch, "coordinatorThreadId")) {
      const threadId = patch.coordinatorThreadId;
      if (threadId === null || typeof threadId === "string") {
        next = { ...next, coordinatorThreadId: threadId };
      }
    }
    if (hasOwn(patch, "archivedCoordinatorIds")) {
      const archived = normalizeStringArray(patch.archivedCoordinatorIds);
      if (archived !== undefined) next = { ...next, archivedCoordinatorIds: archived };
    }
    if (hasOwn(patch, "internalThreadIds")) {
      const threadIds = normalizeStringArray(patch.internalThreadIds);
      if (threadIds !== undefined) next = { ...next, internalThreadIds: threadIds };
    }
    if (hasOwn(patch, "detachedThreadIds")) {
      const detached = normalizeStringArray(patch.detachedThreadIds);
      if (detached !== undefined) next = { ...next, detachedThreadIds: detached };
    }
    if (hasOwn(patch, "face") && typeof patch.face === "number" && Number.isFinite(patch.face)) {
      next = { ...next, face: patch.face };
    }
    if (hasOwn(patch, "environmentId") && typeof patch.environmentId === "string") {
      next = { ...next, environmentId: patch.environmentId };
    }
    if (hasOwn(patch, "projectTitle") && typeof patch.projectTitle === "string") {
      next = { ...next, projectTitle: patch.projectTitle };
    }
    if (hasOwn(patch, "draftId") && typeof patch.draftId === "string") {
      next = { ...next, draftId: patch.draftId };
    }
    if (hasOwn(patch, "localNotes") && typeof patch.localNotes === "string") {
      next = { ...next, localNotes: patch.localNotes };
    }
    if (hasOwn(patch, "learnedLessons") && Array.isArray(patch.learnedLessons)) {
      const lessons = normalizeLearnedLessons(patch.learnedLessons);
      if (lessons !== undefined) next = { ...next, learnedLessons: lessons };
    }
    if (hasOwn(patch, "reactions") && Array.isArray(patch.reactions)) {
      next = { ...next, reactions: patch.reactions.filter(isRecord) };
    }
    if (hasOwn(patch, "defaultModelSelection")) {
      const sel = patch.defaultModelSelection;
      if (sel === null || typeof sel === "string" || isRecord(sel)) {
        const resolved = sel as Captain["model"];
        next = {
          ...next,
          defaultModelSelection: resolved,
          model: resolved,
        };
      }
    }
    if (hasOwn(patch, "group")) {
      const group = normalizeCaptainGroup(patch.group);
      if (group === null) {
        const { group: _removed, ...rest } = next;
        next = rest;
      } else if (typeof group === "string") {
        next = { ...next, group };
      }
    }
    if (hasOwn(patch, "order") && typeof patch.order === "number" && Number.isFinite(patch.order)) {
      next = { ...next, order: patch.order };
    }

    const previousCoordinator = current.coordinatorThreadId?.trim() ?? "";
    const nextCoordinator = next.coordinatorThreadId?.trim() ?? "";
    if (previousCoordinator.length > 0 && previousCoordinator !== nextCoordinator) {
      const archived = normalizeStringArray([
        ...(next.archivedCoordinatorIds ?? []),
        previousCoordinator,
      ]) ?? [previousCoordinator];
      const filtered = archived.filter(
        (threadId) => nextCoordinator.length === 0 || threadId !== nextCoordinator,
      );
      next = { ...next, archivedCoordinatorIds: filtered };
    }
    if (nextCoordinator.length === 0) {
      if (next.coordinatorBoundAt !== undefined) {
        const { coordinatorBoundAt: _removed, ...rest } = next;
        next = rest;
      }
    } else if (nextCoordinator !== previousCoordinator) {
      const previousBoundMs = Date.parse(current.coordinatorBoundAt ?? "");
      const nowMs = Date.parse(now);
      const boundMs =
        Number.isFinite(previousBoundMs) && Number.isFinite(nowMs) && nowMs <= previousBoundMs
          ? previousBoundMs + 1
          : nowMs;
      next = {
        ...next,
        coordinatorBoundAt: new Date(Number.isFinite(boundMs) ? boundMs : now).toISOString(),
      };
    }

    this.assertUniqueOwnership({
      excludeId: captainId,
      coordinatorThreadId: next.coordinatorThreadId,
      ...(typeof next.draftId === "string" ? { draftId: next.draftId } : {}),
    });
    this.captainsById.set(captainId, next);
    this.persist();
    this.emit({ type: "upsert", captainId, captain: next });
    if (next.name !== current.name) {
      void updateBotAgentsName(current.folderPath, current.name, next.name).catch(() => {});
    }
    return next;
  }

  remove(captainId: string): { readonly deleted: true } {
    const removed = this.require(captainId);
    this.captainsById.delete(captainId);
    this.reactor.clearCaptain(captainId);
    this.persist();
    this.emit({ type: "delete", captainId, captain: removed });
    return { deleted: true };
  }

  async commitBot(captainId: string): Promise<ReadonlyArray<LearnedLesson>> {
    const captain = this.require(captainId);
    const lessons = await commitBotTurn(captain, this.folderOptions());
    const current = this.captainsById.get(captainId);
    if (current === undefined) return lessons;
    if (lessons.length === 0) {
      this.emit({ type: "lessons", captainId, captain: current });
      return lessons;
    }
    const next: Captain = {
      ...current,
      learnedLessons: mergeLearnedLessons(current.learnedLessons, lessons),
      updatedAt: new Date().toISOString(),
    };
    this.captainsById.set(captainId, next);
    this.persist();
    this.emit({ type: "lessons", captainId, captain: next });
    return lessons;
  }

  async commitTurn(captainId: string): Promise<ReadonlyArray<LearnedLesson>> {
    return this.commitBot(captainId);
  }

  async readLessonDiff(captainId: string, commit: string, lessonPath: string): Promise<string> {
    const captain = this.require(captainId);
    return readLessonDiff(captain, commit, lessonPath, this.folderOptions());
  }

  async undoLesson(
    captainId: string,
    commit: string,
    lessonPath: string,
  ): Promise<{ readonly undone: true; readonly commit: string | null }> {
    const captain = this.require(captainId);
    const result = await undoLesson(captain, commit, lessonPath, this.folderOptions());
    const current = this.captainsById.get(captainId);
    if (current === undefined) return result;
    const targetId = lessonIdFor(commit, lessonPath);
    const lessons = current.learnedLessons ?? [];
    const matchesTarget = (lesson: LearnedLesson): boolean =>
      lesson.id === targetId ||
      lessonIdFor(lesson.commit, lesson.path) === targetId ||
      (lesson.commit === commit.trim() && lesson.path === lessonPath.trim());
    const matched = lessons.some(matchesTarget);
    if (matched) {
      const nextLessons = lessons.map((lesson) =>
        matchesTarget(lesson) ? { ...lesson, undone: true } : lesson,
      );
      const next: Captain = {
        ...current,
        learnedLessons: nextLessons,
        updatedAt: new Date().toISOString(),
      };
      this.captainsById.set(captainId, next);
      this.persist();
      this.emit({ type: "lessons", captainId, captain: next });
    } else {
      this.persist();
      this.emit({ type: "lessons", captainId, captain: current });
    }
    return result;
  }

  getContext(
    captainId: string,
  ): ReturnType<typeof readCaptainContextSnapshot> & { readonly charter: string } {
    const captain = this.require(captainId);
    const folderPath = resolveBotFolder(captain, this.folderOptions());
    const snapshot = readCaptainContextSnapshot(folderPath);
    const charter = buildCaptainTurn1Charter({ ...captain, folderPath }, snapshot);
    return { ...snapshot, charter };
  }

  evaluateStalls(
    captainId: string,
    workers: ReadonlyArray<CaptainStallWorkerInput>,
    now?: number,
  ): CaptainStallEvaluationResult {
    this.require(captainId);
    return this.reactor.evaluateStalls(captainId, workers, now);
  }

  ingestReport(captainId: string, input: CaptainReportInput): CaptainReportIngestResult {
    this.require(captainId);
    if (input.flush === true) {
      const batch = this.reactor.flush(captainId);
      return batch ? { action: "wake", batch } : { action: "ignored", reason: "empty_queue" };
    }
    const result = this.reactor.ingestReport(captainId, input);
    if (result.action === "coalescing") {
      return { ...result, retryAt: Date.now() + COALESCE_QUIET_WINDOW_MS };
    }
    return result;
  }

  resetHopsOnly(
    captainId: string,
  ): { readonly piggyback: string | null; readonly hopsReset: true } {
    this.require(captainId);
    this.reactor.resetHopsOnly(captainId);
    return { piggyback: this.reactor.pendingPayload(captainId), hopsReset: true };
  }

  userTurn(captainId: string): { readonly piggyback: string | null; readonly hopsReset: true } {
    return this.resetHopsOnly(captainId);
  }

  consumeUserTurnPiggyback(captainId: string): string | null {
    this.require(captainId);
    return this.reactor.resetUserTurn(captainId);
  }

  peekUserTurnPiggyback(
    captainId: string,
  ): { readonly payload: string; readonly keys: ReadonlyArray<string> } | null {
    this.require(captainId);
    return this.reactor.peekUserTurnPiggyback(captainId);
  }

  peekUserTurnPiggybackBatch(
    captainId: string,
  ): { readonly payload: string; readonly keys: ReadonlyArray<string> } | null {
    this.require(captainId);
    return this.reactor.peekUserTurnPiggybackBatch(captainId);
  }

  commitUserTurnPiggyback(
    captainId: string,
    deliveredKeys?: ReadonlyArray<string>,
    options?: { readonly resetHops?: boolean },
  ): void {
    this.require(captainId);
    this.reactor.commitUserTurnPiggyback(captainId, deliveredKeys, options);
  }

  rearmPendingWakes(): number {
    return this.reactor.rearmPendingWakes();
  }

  sweepPendingWakes(nowOverride?: number): number {
    return this.reactor.sweepPendingWakes(nowOverride);
  }

  hasSeenReport(
    captainId: string,
    workerThreadId: string,
    runId: string,
    kind: string,
  ): boolean {
    return this.reactor.hasSeenReport(captainId, workerThreadId, runId, kind);
  }

  resumePendingWake(captainId: string): void {
    if (this.captainsById.get(captainId) === undefined) return;
    this.reactor.resumePendingWake(captainId);
  }

  claimAttentionNudge(
    captainId: string,
    workerThreadId: string,
    runId: string | null | undefined,
    reason: string,
    nowMs?: number,
  ): void {
    if (this.captainsById.get(captainId) === undefined) return;
    this.reactor.claimAttentionNudge(captainId, workerThreadId, runId, reason, nowMs);
  }
}

const registryCache = new Map<string, CaptainRegistry>();
const wakeHandlers = new Map<string, CaptainWakeHandler>();

export function getCaptainRegistry(
  stateDir: string,
  options: Omit<CaptainRegistryOptions, "stateDir"> = {},
): CaptainRegistry {
  const key = `${stateDir}\0${options.botsRoot ?? ""}`;
  let registry = registryCache.get(key);
  if (registry === undefined) {
    const effectiveWakeHandler = options.onWake ?? wakeHandlers.get(stateDir);
    registry = new CaptainRegistry({
      ...options,
      stateDir,
      ...(effectiveWakeHandler === undefined ? {} : { onWake: effectiveWakeHandler }),
    });
    registryCache.set(key, registry);
  } else if (options.onWake !== undefined) {
    registry.setWakeHandler(options.onWake);
  }
  return registry;
}

export function setCaptainRegistryWakeHandler(
  stateDir: string,
  onWake: CaptainWakeHandler | undefined,
): void {
  if (onWake === undefined) wakeHandlers.delete(stateDir);
  else wakeHandlers.set(stateDir, onWake);
  const prefix = `${stateDir}\0`;
  for (const [key, registry] of registryCache) {
    if (key === stateDir || key.startsWith(prefix)) registry.setWakeHandler(onWake);
  }
}

export function resetCaptainRegistryCache(stateDir?: string): void {
  const prefix = stateDir === undefined ? undefined : `${stateDir}\0`;
  for (const [key, registry] of [...registryCache]) {
    if (prefix !== undefined && !key.startsWith(prefix)) continue;
    registry.reactor.dispose();
    registryCache.delete(key);
  }
}

export class CaptainService extends Context.Service<CaptainService, CaptainRegistry>()(
  "@t3tools/captains/CaptainService",
) {
  static readonly layer = Layer.effect(
    CaptainService,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return getCaptainRegistry(config.stateDir);
    }),
  );
}

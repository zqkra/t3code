import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatModelSlugName } from "@t3tools/shared/model";
import { useMemo, useSyncExternalStore } from "react";

import { linkedThreadSurface } from "../linkedThreadSurface";
import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import {
  useQuietThreadProjection,
  useQuietThreadShell,
  useQuietThreadShells,
} from "../state/entities";
import { useEnvironmentIdentities } from "../state/environments";
import {
  resolveCaptainCoordinatorRef,
} from "./captainStore";
import type {
  CaptainInternalThreadRow,
  CaptainInternalThreadStatus,
  CaptainProfile,
} from "./captainTypes";

export interface CaptainThreadShellInput {
  readonly id: string;
  readonly environmentId?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly modelSelection?: {
    readonly model?: string | null | undefined;
    readonly instanceId?: string | null | undefined;
  } | null | undefined;
  readonly runtime?: {
    readonly status?: string | null | undefined;
    readonly activityStartedAt?: string | null | undefined;
    readonly lastError?: string | null | undefined;
  } | null | undefined;
  readonly latestRun?: {
    readonly runId?: string | null | undefined;
    readonly status?: string | null | undefined;
    readonly startedAt?: string | null | undefined;
    readonly completedAt?: string | null | undefined;
  } | null | undefined;
  readonly status?: string | null | undefined;
  readonly latestVisibleMessage?:
    | { readonly role?: string | null | undefined; readonly text?: string | null | undefined }
    | null
    | undefined;
  readonly pendingRuntimeRequest?:
    | { readonly kind?: string | null | undefined; readonly userOnly?: boolean | null | undefined }
    | null
    | undefined;
  readonly pendingSubagentRequest?: string | null | undefined;
  readonly pendingBackgroundTasks?: ReadonlyArray<unknown> | null | undefined;
  readonly remoteChild?: CaptainRemoteChildLike | null | undefined;
  readonly summary?: string | null | undefined;
  readonly lastMessage?: string | null | undefined;
  readonly result?: string | null | undefined;
  readonly progress?: string | null | undefined;
  readonly error?: string | null | undefined;
  readonly hasPendingApprovals?: boolean | null | undefined;
  readonly hasPendingUserInput?: boolean | null | undefined;
  readonly blockedOnThreadWait?: boolean | null | undefined;
  readonly lastError?: string | null | undefined;
  readonly lineage?: { readonly parentThreadId?: string | null | undefined } | null | undefined;
  readonly delegatedFrom?: {
    readonly environmentId?: string | null | undefined;
    readonly threadId?: string | null | undefined;
    readonly title?: string | null | undefined;
  } | null | undefined;
  readonly source?: object | null | undefined;
  readonly deletedAt?: string | null | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
  readonly updatedAt?: string | null | undefined;
}

export interface CaptainRemoteChildLike {
  readonly environmentId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly label?: string | null | undefined;
  readonly title?: string | null | undefined;
}

/** The subset of T3's projected subagent rows Captain rows need. */
export interface CaptainSubagentLike {
  readonly id?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly childThreadId?: string | null | undefined;
  readonly remoteChild?: CaptainRemoteChildLike | null | undefined;
  readonly status?: string | null | undefined;
  readonly parked?: boolean | null | undefined;
  readonly prompt?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly modelSelection?:
    | { readonly model?: string | null | undefined; readonly instanceId?: string | null | undefined }
    | null
    | undefined;
  readonly startedAt?: unknown;
  readonly completedAt?: unknown;
  readonly updatedAt?: unknown;
  readonly progress?: string | null | undefined;
  readonly result?: string | null | undefined;
}

export interface CaptainCrewBuildOptions {
  readonly rightPanelByThreadKey?: Readonly<Record<string, unknown>> | undefined;
  readonly coordinatorRef?: ScopedThreadRef | null | undefined;
  readonly environmentLabels?:
    | ReadonlyMap<string, string>
    | Readonly<Record<string, string>>
    | undefined;
  readonly modelLabels?:
    | ReadonlyMap<string, string>
    | Readonly<Record<string, string>>
    | undefined;
  /** Subagent rows projected on the coordinator thread, including remote linked children. */
  readonly subagents?: ReadonlyArray<CaptainSubagentLike> | undefined;
}

function labelFor(
  labels: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined,
  key: string,
): string | undefined {
  if (!labels) return undefined;
  if (typeof (labels as ReadonlyMap<string, string>).get === "function") {
    return (labels as ReadonlyMap<string, string>).get(key);
  }
  return (labels as Readonly<Record<string, string>>)[key];
}

function sourceOf(shell: CaptainThreadShellInput): Record<string, unknown> {
  return shell.source !== null && typeof shell.source === "object"
    ? (shell.source as Record<string, unknown>)
    : {};
}

function parseMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value !== null && typeof value === "object" && "epochMillis" in value) {
    const ms = (value as { readonly epochMillis?: unknown }).epochMillis;
    return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
  }
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const CAPTAIN_PREVIEW_MAX_CHARS = 1500;

function normalizePreviewText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return null;
  if (cleaned.length <= CAPTAIN_PREVIEW_MAX_CHARS) return cleaned;
  return cleaned.slice(0, CAPTAIN_PREVIEW_MAX_CHARS).trimEnd();
}

function firstPreviewText(...values: ReadonlyArray<unknown>): string | null {
  for (const value of values) {
    const normalized = normalizePreviewText(value);
    if (normalized !== null) return normalized;
  }
  return null;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function visibleMessageTexts(shell: CaptainThreadShellInput): {
  readonly assistant: string | null;
  readonly any: string | null;
} {
  const source = sourceOf(shell);
  let assistant: string | null = null;
  let any: string | null = null;
  for (const candidate of [shell.latestVisibleMessage, source.latestVisibleMessage]) {
    const record = recordOf(candidate);
    if (record === null) continue;
    const text = normalizePreviewText(record.text);
    if (text === null) continue;
    if (any === null) any = text;
    const role = typeof record.role === "string" ? record.role.toLowerCase() : "";
    if ((role === "assistant" || role.length === 0) && assistant === null) {
      assistant = text;
    }
  }
  return { assistant, any };
}

function pendingRequestKind(shell: CaptainThreadShellInput): string | null {
  const source = sourceOf(shell);
  for (const candidate of [shell.pendingRuntimeRequest, source.pendingRuntimeRequest]) {
    const record = recordOf(candidate);
    if (record === null) continue;
    const kind = nonEmptyString(record.kind);
    if (kind !== null) return kind;
  }
  return null;
}

function userActionTaskOf(shell: CaptainThreadShellInput): string | null {
  const source = sourceOf(shell);
  const collections = [shell.pendingBackgroundTasks, source.pendingBackgroundTasks];
  for (const collection of collections) {
    if (!Array.isArray(collection)) continue;
    for (const task of collection) {
      const record = recordOf(task);
      if (record === null || record.needsUserAction !== true) continue;
      return nonEmptyString(record.description) ?? "Needs input";
    }
  }
  return null;
}

function remoteChildOfShell(shell: CaptainThreadShellInput): Record<string, unknown> | null {
  const source = sourceOf(shell);
  return recordOf(shell.remoteChild) ?? recordOf(source.remoteChild);
}

function compactModelSlug(modelSlug: string): string {
  const slash = modelSlug.lastIndexOf("/");
  return slash >= 0 && slash < modelSlug.length - 1 ? modelSlug.slice(slash + 1) : modelSlug;
}

function modelLabelFor(
  modelSlug: string | null,
  instanceId: string | null,
  labels: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined,
): string | null {
  if (modelSlug === null) return null;
  const shortSlug = compactModelSlug(modelSlug);
  return (
    labelFor(labels, `${instanceId ?? ""}:${modelSlug}`) ??
    labelFor(labels, modelSlug) ??
    labelFor(labels, `${instanceId ?? ""}:${shortSlug}`) ??
    labelFor(labels, shortSlug) ??
    formatModelSlugName(shortSlug)
  );
}

function mapSubagentStatus(
  rawStatus: string | null,
  parked: boolean,
): CaptainInternalThreadStatus {
  switch (rawStatus) {
    case "pending":
      return "queued";
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "idle":
      return parked ? "waiting" : "idle";
    case "completed":
      return "completed";
    case "failed":
    case "cancelled":
    case "interrupted":
      return "failed";
    default:
      return "idle";
  }
}

interface NormalizedSubagentTarget {
  readonly key: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly remote: boolean;
  readonly remoteChild: CaptainRemoteChildLike | undefined;
  readonly title: string | null;
  readonly modelSlug: string | null;
  readonly instanceId: string | null;
  readonly status: CaptainInternalThreadStatus;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
  readonly preview: string | null;
}

function normalizeSubagentTarget(
  subagent: CaptainSubagentLike,
  localEnvironmentId: string,
): NormalizedSubagentTarget | null {
  const remoteRecord = recordOf(subagent.remoteChild);
  let environmentId = nonEmptyString(remoteRecord?.environmentId) ?? "";
  let threadId = nonEmptyString(remoteRecord?.threadId) ?? "";
  let remoteChild: CaptainRemoteChildLike | undefined;
  if (remoteRecord !== null && environmentId.length > 0 && threadId.length > 0) {
    remoteChild = {
      environmentId,
      threadId,
      label: nonEmptyString(remoteRecord.label) ?? environmentId,
      ...(nonEmptyString(remoteRecord.title) === null
        ? {}
        : { title: nonEmptyString(remoteRecord.title) ?? undefined }),
    };
  }
  if (threadId.length === 0) {
    const childThreadId = nonEmptyString(subagent.childThreadId);
    if (childThreadId === null) return null;
    threadId = childThreadId;
    environmentId = localEnvironmentId;
  }
  if (environmentId.length === 0) environmentId = localEnvironmentId;
  const rawStatus = nonEmptyString(subagent.status);
  const parked = subagent.parked === true;
  const status = mapSubagentStatus(rawStatus, parked);
  const startedAtMs = parseMs(subagent.startedAt);
  const terminal =
    status === "completed" || status === "failed" || status === "idle";
  const completedAtMs = terminal
    ? (parseMs(subagent.completedAt) ?? parseMs(subagent.updatedAt))
    : null;
  const remote =
    remoteRecord !== null || (localEnvironmentId.length > 0 && environmentId !== localEnvironmentId);
  const key = environmentId ? `${environmentId}:${threadId}` : threadId;
  return {
    key,
    environmentId,
    threadId,
    remote,
    remoteChild,
    title: nonEmptyString(remoteRecord?.title) ?? nonEmptyString(subagent.title),
    modelSlug:
      nonEmptyString(subagent.modelSelection?.model) ?? nonEmptyString(subagent.model),
    instanceId: nonEmptyString(subagent.modelSelection?.instanceId),
    status,
    startedAtMs,
    completedAtMs,
    preview: firstPreviewText(subagent.result, subagent.progress),
  };
}

function mapRunStatus(status: string | null | undefined): CaptainInternalThreadStatus | null {
  switch (status) {
    case "running":
    case "starting":
    case "preparing":
    case "queued":
    case "waiting":
    case "completed":
    case "failed":
    case "idle":
      return status;
    case "cancelled":
    case "interrupted":
    case "rolled_back":
      return "failed";
    default:
      return null;
  }
}

export function resolveCaptainThreadStatus(
  shell: Pick<
    CaptainThreadShellInput,
    "runtime" | "latestRun" | "status" | "lastError" | "blockedOnThreadWait"
  >,
): CaptainInternalThreadStatus {
  const runtimeStatus = mapRunStatus(shell.runtime?.status);
  if (runtimeStatus !== null) {
    if (runtimeStatus === "idle") {
      const runStatus = mapRunStatus(shell.latestRun?.status ?? shell.status);
      if (runStatus !== null && runStatus !== "idle") return runStatus;
      if (shell.lastError) return "failed";
    }
    return runtimeStatus;
  }
  const latestStatus = mapRunStatus(shell.latestRun?.status ?? shell.status);
  if (latestStatus !== null) return latestStatus;
  if (shell.blockedOnThreadWait) return "waiting";
  if (shell.lastError) return "failed";
  return "idle";
}

function isActiveStatus(status: CaptainInternalThreadStatus): boolean {
  return (
    status === "running" ||
    status === "starting" ||
    status === "preparing" ||
    status === "queued" ||
    status === "waiting"
  );
}

function shellOwnKeys(
  shell: CaptainThreadShellInput,
  fallbackEnvironmentId: string,
): { id: string; environmentId: string; keys: string[] } {
  const source = sourceOf(shell);
  const id = shell.id || (typeof source.id === "string" ? source.id : "");
  const environmentId =
    (typeof shell.environmentId === "string" ? shell.environmentId : "") ||
    (typeof source.environmentId === "string" ? source.environmentId : "") ||
    fallbackEnvironmentId;
  const keys = new Set<string>();
  if (id) {
    keys.add(id);
    if (environmentId) keys.add(`${environmentId}:${id}`);
  }
  return { id, environmentId, keys: [...keys] };
}

function shellParentKeys(
  shell: CaptainThreadShellInput,
  environmentId: string,
): string[] {
  const source = sourceOf(shell);
  const keys = new Set<string>();
  const sourceDelegated =
    source.delegatedFrom !== null && typeof source.delegatedFrom === "object"
      ? (source.delegatedFrom as Record<string, unknown>)
      : null;
  const delegated = shell.delegatedFrom ?? sourceDelegated;
  const delegatedThreadId =
    delegated && typeof (delegated as { threadId?: unknown }).threadId === "string"
      ? (delegated as { threadId: string }).threadId
      : null;
  if (delegatedThreadId) {
    const parentEnvValue = (delegated as { environmentId?: unknown }).environmentId;
    const parentEnv =
      typeof parentEnvValue === "string" && parentEnvValue.length > 0
        ? parentEnvValue
        : environmentId;
    keys.add(delegatedThreadId);
    if (parentEnv) keys.add(`${parentEnv}:${delegatedThreadId}`);
  }
  const sourceLineage =
    source.lineage !== null && typeof source.lineage === "object"
      ? (source.lineage as Record<string, unknown>)
      : null;
  const parentIdRaw = shell.lineage?.parentThreadId ?? sourceLineage?.parentThreadId ?? null;
  const parentId = typeof parentIdRaw === "string" && parentIdRaw.length > 0 ? parentIdRaw : null;
  if (parentId) {
    keys.add(parentId);
    if (environmentId) keys.add(`${environmentId}:${parentId}`);
  }
  return [...keys];
}

function captainThreadKeys(
  environmentId: string,
  ids: ReadonlyArray<string> | undefined,
): string[] {
  const keys = new Set<string>();
  for (const raw of ids ?? []) {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) continue;
    keys.add(value);
    if (environmentId) keys.add(`${environmentId}:${value}`);
    const separator = value.indexOf(":");
    if (separator > 0 && separator < value.length - 1) {
      const scopedEnvironmentId = value.slice(0, separator);
      const threadId = value.slice(separator + 1);
      keys.add(threadId);
      if (scopedEnvironmentId) keys.add(`${scopedEnvironmentId}:${threadId}`);
    }
  }
  return [...keys];
}

function captainExcludedThreadKeys(
  environmentId: string,
  extraEnvironmentId: string | undefined,
  ids: ReadonlyArray<string> | undefined,
): Set<string> {
  const keys = new Set(captainThreadKeys(environmentId, ids));
  if (extraEnvironmentId && extraEnvironmentId !== environmentId) {
    for (const key of captainThreadKeys(extraEnvironmentId, ids)) keys.add(key);
  }
  return keys;
}

/**
 * Selects the shells that belong to one Captain: attached internal threads,
 * subagents and any nested descendant up to eight hops. Detached threads and
 * archived coordinators are excluded so they stay out of crew rows.
 */
export function selectCaptainInternalShells(
  captain: Pick<
    CaptainProfile,
    | "environmentId"
    | "coordinatorThreadId"
    | "internalThreadIds"
    | "detachedThreadIds"
    | "archivedCoordinatorIds"
  >,
  shells: ReadonlyArray<CaptainThreadShellInput>,
): CaptainThreadShellInput[] {
  const environmentId = captain.environmentId;
  const excluded = captainExcludedThreadKeys(environmentId, undefined, [
    ...(captain.detachedThreadIds ?? []),
    ...(captain.archivedCoordinatorIds ?? []),
  ]);

  const baseKeys = new Set<string>();
  const addBase = (id: string | undefined) => {
    if (!id) return;
    const keys = environmentId ? [id, `${environmentId}:${id}`] : [id];
    if (keys.some((key) => excluded.has(key))) return;
    for (const key of keys) baseKeys.add(key);
  };
  addBase(captain.coordinatorThreadId);
  for (const id of captain.internalThreadIds) addBase(id);

  const entries = shells.map((shell) => {
    const own = shellOwnKeys(shell, environmentId);
    const parentKeys = shellParentKeys(shell, own.environmentId);
    const isDetached = own.keys.some((key) => excluded.has(key)) || excluded.has(own.id);
    return { shell, ...own, parentKeys, isDetached };
  });

  const childrenByParent = new Map<string, number[]>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    for (const parentKey of entry.parentKeys) {
      const list = childrenByParent.get(parentKey);
      if (list) list.push(index);
      else childrenByParent.set(parentKey, [index]);
    }
  }

  const selectedIndexes = new Set<number>();
  const visited = new Set<number>();
  const queue: Array<{ key: string; depth: number }> = [];
  for (const key of baseKeys) queue.push({ key, depth: 0 });

  // Attached internal threads are included even when the shell has no lineage back to the coordinator.
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.isDetached) continue;
    if (entry.keys.some((key) => baseKeys.has(key)) && entry.id !== captain.coordinatorThreadId) {
      selectedIndexes.add(index);
      visited.add(index);
      for (const key of entry.keys) queue.push({ key, depth: 0 });
    }
  }

  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor]!;
    if (current.depth >= 8) continue;
    const children = childrenByParent.get(current.key);
    if (!children) continue;
    for (const childIndex of children) {
      const child = entries[childIndex]!;
      if (child.isDetached) continue;
      if (child.id === captain.coordinatorThreadId) continue;
      if (!selectedIndexes.has(childIndex)) selectedIndexes.add(childIndex);
      if (visited.has(childIndex)) continue;
      visited.add(childIndex);
      for (const key of child.keys) {
        queue.push({ key, depth: current.depth + 1 });
      }
    }
  }

  return [...selectedIndexes]
    .sort((left, right) => left - right)
    .map((index) => entries[index]!.shell);
}

function attentionForShell(
  shell: CaptainThreadShellInput,
  status: CaptainInternalThreadStatus,
): { needsAttention: boolean; attentionLabel: string | null } {
  const pendingKind = pendingRequestKind(shell);
  if (
    shell.hasPendingApprovals ||
    shell.pendingSubagentRequest === "approval" ||
    (pendingKind !== null && pendingKind !== "user_input" && pendingKind !== "auth_refresh")
  ) {
    return { needsAttention: true, attentionLabel: "Needs approval" };
  }
  const userAction = userActionTaskOf(shell);
  if (
    shell.hasPendingUserInput ||
    shell.pendingSubagentRequest === "user_input" ||
    pendingKind === "user_input" ||
    userAction !== null
  ) {
    return { needsAttention: true, attentionLabel: "Needs input" };
  }
  if (shell.blockedOnThreadWait) {
    return { needsAttention: true, attentionLabel: "Waiting on worker" };
  }
  if (status === "waiting") {
    return { needsAttention: true, attentionLabel: "Waiting" };
  }
  if (status === "failed") {
    return { needsAttention: false, attentionLabel: null };
  }
  return { needsAttention: false, attentionLabel: null };
}

function previewForShell(
  shell: CaptainThreadShellInput,
  status: CaptainInternalThreadStatus,
  attentionLabel: string | null,
): string | null {
  const source = sourceOf(shell);
  const visible = visibleMessageTexts(shell);
  const summary = firstPreviewText(
    shell.result,
    source.result,
    shell.summary,
    source.summary,
    shell.lastMessage,
    source.lastMessage,
    visible.assistant,
    shell.progress,
    source.progress,
    visible.any,
  );
  const error = firstPreviewText(
    shell.runtime?.lastError,
    shell.lastError,
    source.lastError,
    shell.error,
    source.error,
  );
  if (status === "failed") return error ?? summary ?? attentionLabel;
  return summary ?? error ?? attentionLabel;
}

export function isCaptainRowOpenInRightPanel(
  rightPanelByThreadKey: Readonly<Record<string, unknown>> | undefined,
  coordinatorRef: ScopedThreadRef | null | undefined,
  row: Pick<CaptainInternalThreadRow, "kind" | "threadId" | "environmentId" | "key">,
): boolean {
  if (!coordinatorRef || !rightPanelByThreadKey) return false;
  const host = rightPanelHostRef(coordinatorRef);
  const state = selectThreadRightPanelState(
    rightPanelByThreadKey as Parameters<typeof selectThreadRightPanelState>[0],
    host,
  );
  if (!state || !Array.isArray(state.surfaces)) return false;
  if (row.kind === "remote") {
    const surface = linkedThreadSurface({
      viaEnvironmentId: coordinatorRef.environmentId,
      environmentId: EnvironmentId.make(row.environmentId),
      threadId: ThreadId.make(row.threadId),
      label: row.environmentId,
      title: null,
    });
    return state.surfaces.some(
      (entry) =>
        entry.id === surface.id ||
        (entry.kind === "linked-thread" &&
          entry.threadId === row.threadId &&
          entry.environmentId === row.environmentId),
    );
  }
  return state.surfaces.some(
    (entry) => entry.id === `thread:${row.threadId}` || (entry.kind === "thread" && entry.threadId === row.threadId),
  );
}

export function buildCaptainInternalThreadRows(
  captain: CaptainProfile,
  shells: ReadonlyArray<CaptainThreadShellInput>,
  options: CaptainCrewBuildOptions = {},
): CaptainInternalThreadRow[] {
  const coordinatorRef =
    options.coordinatorRef ?? resolveCaptainCoordinatorRef(captain);
  const localEnvironmentId = coordinatorRef?.environmentId ?? captain.environmentId;
  const selected = selectCaptainInternalShells(captain, shells);
  const rows: CaptainInternalThreadRow[] = [];
  const excluded = new Set<string>();
  const addExcluded = (ids: ReadonlyArray<string> | undefined) => {
    for (const key of captainExcludedThreadKeys(
      captain.environmentId,
      localEnvironmentId,
      ids,
    )) {
      excluded.add(key);
    }
  };
  addExcluded(captain.detachedThreadIds);
  addExcluded(captain.archivedCoordinatorIds);

  const subagentByKey = new Map<string, NormalizedSubagentTarget>();
  for (const subagent of options.subagents ?? []) {
    const target = normalizeSubagentTarget(subagent, localEnvironmentId);
    if (target === null) continue;
    if (target.threadId === captain.coordinatorThreadId) continue;
    if (excluded.has(target.threadId) || excluded.has(target.key)) continue;
    const prior = subagentByKey.get(target.key);
    if (prior === undefined || (target.completedAtMs ?? target.startedAtMs ?? 0) >= (prior.completedAtMs ?? prior.startedAtMs ?? 0)) {
      subagentByKey.set(target.key, target);
    }
  }

  for (const shell of selected) {
    const own = shellOwnKeys(shell, localEnvironmentId || captain.environmentId);
    if (!own.id) continue;
    if (own.id === captain.coordinatorThreadId) continue;
    const status = resolveCaptainThreadStatus(shell);
    const attention = attentionForShell(shell, status);
    const key = own.environmentId
      ? `${own.environmentId}:${own.id}`
      : scopedThreadKey(
          scopeThreadRef(
            localEnvironmentId as ScopedThreadRef["environmentId"],
            own.id as ScopedThreadRef["threadId"],
          ),
        );
    const subagent = subagentByKey.get(key);
    const remote =
      subagent?.remote === true ||
      (localEnvironmentId.length > 0 && own.environmentId !== localEnvironmentId);
    const source = sourceOf(shell);
    const remoteRecord = remoteChildOfShell(shell);
    const sourceModelSelection = recordOf(source.modelSelection);
    const modelSlug =
      shell.modelSelection?.model ??
      nonEmptyString(sourceModelSelection?.model) ??
      subagent?.modelSlug ??
      null;
    const instanceId =
      shell.modelSelection?.instanceId ??
      nonEmptyString(sourceModelSelection?.instanceId) ??
      subagent?.instanceId ??
      null;
    const modelLabel = modelLabelFor(modelSlug, instanceId, options.modelLabels);
    const machineLabel =
      labelFor(options.environmentLabels, own.environmentId) ??
      subagent?.remoteChild?.label ??
      nonEmptyString(remoteRecord?.label) ??
      (remote ? own.environmentId : null);
    const startedAtMs =
      parseMs(
        shell.runtime?.activityStartedAt ??
          shell.latestRun?.startedAt ??
          source.latestRunStartedAt,
      ) ??
      parseMs(shell.createdAt) ??
      subagent?.startedAtMs ??
      null;
    const completedAtMs =
      parseMs(shell.latestRun?.completedAt ?? source.latestRunCompletedAt) ??
      subagent?.completedAtMs ??
      null;
    const preview =
      previewForShell(shell, status, attention.attentionLabel) ??
      subagent?.preview ??
      null;
    const rowBase: CaptainInternalThreadRow = {
      key,
      kind: remote ? "remote" : "local",
      threadId: own.id,
      environmentId: own.environmentId,
      title:
        (shell.title ?? "").trim() ||
        nonEmptyString(remoteRecord?.title) ||
        subagent?.title ||
        "Agent",
      status,
      active: isActiveStatus(status),
      needsAttention: attention.needsAttention,
      attentionLabel: attention.attentionLabel,
      modelLabel,
      machineLabel,
      startedAtMs,
      completedAtMs,
      preview,
      isOpenInRightPanel: false,
      ...(remote
        ? {
            remoteChild: {
              environmentId: own.environmentId,
              threadId: own.id,
              label: machineLabel ?? own.environmentId,
            },
          }
        : {}),
    };
    rows.push({
      ...rowBase,
      isOpenInRightPanel: isCaptainRowOpenInRightPanel(
        options.rightPanelByThreadKey,
        coordinatorRef,
        rowBase,
      ),
    });
  }

  const seen = new Set(rows.map((row) => row.key));
  for (const target of subagentByKey.values()) {
    if (seen.has(target.key)) continue;
    if (excluded.has(target.threadId) || excluded.has(target.key)) continue;
    seen.add(target.key);
    const attention =
      target.status === "waiting"
        ? { needsAttention: true, attentionLabel: "Waiting" }
        : { needsAttention: false, attentionLabel: null };
    const modelLabel = modelLabelFor(target.modelSlug, target.instanceId, options.modelLabels);
    const machineLabel =
      labelFor(options.environmentLabels, target.environmentId) ??
      target.remoteChild?.label ??
      (target.remote ? target.environmentId : null);
    const preview = target.preview ?? attention.attentionLabel;
    const rowBase: CaptainInternalThreadRow = {
      key: target.key,
      kind: target.remote ? "remote" : "local",
      threadId: target.threadId,
      environmentId: target.environmentId,
      title: target.title ?? "Agent",
      status: target.status,
      active: isActiveStatus(target.status),
      needsAttention: attention.needsAttention,
      attentionLabel: attention.attentionLabel,
      modelLabel,
      machineLabel,
      startedAtMs: target.startedAtMs,
      completedAtMs: target.completedAtMs,
      preview,
      isOpenInRightPanel: false,
      ...(target.remote
        ? {
            remoteChild: {
              environmentId: target.environmentId,
              threadId: target.threadId,
              label: machineLabel ?? target.environmentId,
            },
          }
        : {}),
    };
    rows.push({
      ...rowBase,
      isOpenInRightPanel: isCaptainRowOpenInRightPanel(
        options.rightPanelByThreadKey,
        coordinatorRef,
        rowBase,
      ),
    });
  }

  const deduped = new Set<string>();
  return rows.filter((row) => {
    if (deduped.has(row.key)) return false;
    deduped.add(row.key);
    return true;
  });
}

function sortBucket(row: CaptainInternalThreadRow): number {
  if (row.needsAttention || row.status === "waiting") return 0;
  if (
    row.active ||
    row.status === "running" ||
    row.status === "starting" ||
    row.status === "preparing" ||
    row.status === "queued"
  ) {
    return 1;
  }
  if (row.status === "failed") return 2;
  if (row.status === "completed") return 3;
  return 4;
}

function rowTimestamp(row: CaptainInternalThreadRow): number {
  return row.completedAtMs ?? row.startedAtMs ?? 0;
}

export function sortCaptainInternalThreads(
  rows: ReadonlyArray<CaptainInternalThreadRow>,
): CaptainInternalThreadRow[] {
  return [...rows].sort((left, right) => {
    const bucketDiff = sortBucket(left) - sortBucket(right);
    if (bucketDiff !== 0) return bucketDiff;
    const timeDiff = rowTimestamp(right) - rowTimestamp(left);
    if (timeDiff !== 0) return timeDiff;
    const titleDiff = left.title.localeCompare(right.title);
    if (titleDiff !== 0) return titleDiff;
    return left.key.localeCompare(right.key);
  });
}

export interface CaptainCoordinatorShellLike {
  readonly latestRun?:
    | {
        readonly status?: string | null | undefined;
        readonly completedAt?: unknown;
      }
    | null
    | undefined;
  readonly latestUserMessageAt?: unknown;
  readonly updatedAt?: unknown;
}

/**
 * Authoritative moment the Captain last moved past prior worker state: its
 * latest completed turn or the newest user message. Deliberately ignores
 * updatedAt because renames and metadata edits bump it.
 */
export function resolveCaptainMovedOnAtMs(
  coordinatorShell: CaptainCoordinatorShellLike | null | undefined,
): number | null {
  if (coordinatorShell === null || coordinatorShell === undefined) return null;
  let movedOnAtMs: number | null = null;
  if (coordinatorShell.latestRun?.status === "completed") {
    const completedAtMs = parseMs(coordinatorShell.latestRun.completedAt);
    if (completedAtMs !== null) movedOnAtMs = completedAtMs;
  }
  const userMessageAtMs = parseMs(coordinatorShell.latestUserMessageAt);
  if (userMessageAtMs !== null && (movedOnAtMs === null || userMessageAtMs > movedOnAtMs)) {
    movedOnAtMs = userMessageAtMs;
  }
  return movedOnAtMs;
}

export type CaptainWorkerHumanRequest = "approval" | "input";

export function resolveWorkerHumanRequest(
  row: Pick<CaptainInternalThreadRow, "needsAttention" | "attentionLabel">,
): CaptainWorkerHumanRequest | null {
  if (row.needsAttention !== true) return null;
  if (row.attentionLabel === "Needs approval") return "approval";
  if (row.attentionLabel === "Needs input") return "input";
  return null;
}

export function isLiveHumanBlockerRow(
  row: Pick<CaptainInternalThreadRow, "needsAttention" | "attentionLabel">,
): boolean {
  return resolveWorkerHumanRequest(row) !== null;
}

export interface CaptainCrewLifecycle {
  readonly rows: ReadonlyArray<CaptainInternalThreadRow>;
  readonly liveBlockers: ReadonlyArray<CaptainInternalThreadRow>;
  readonly activeWorkers: ReadonlyArray<CaptainInternalThreadRow>;
  readonly activeWaveFailures: ReadonlyArray<CaptainInternalThreadRow>;
  readonly historyRows: ReadonlyArray<CaptainInternalThreadRow>;
  readonly captainMovedOnAtMs: number | null;
}

export function classifyCaptainCrewRows(
  rows: ReadonlyArray<CaptainInternalThreadRow>,
  coordinatorShell: CaptainCoordinatorShellLike | null | undefined,
): CaptainCrewLifecycle {
  const captainMovedOnAtMs = resolveCaptainMovedOnAtMs(coordinatorShell);
  const liveBlockers: CaptainInternalThreadRow[] = [];
  const activeWorkers: CaptainInternalThreadRow[] = [];
  const activeWaveFailures: CaptainInternalThreadRow[] = [];
  const historyRows: CaptainInternalThreadRow[] = [];
  for (const row of rows) {
    if (isLiveHumanBlockerRow(row)) {
      liveBlockers.push(row);
      continue;
    }
    if (row.active) {
      activeWorkers.push(row);
      continue;
    }
    if (row.status === "failed") {
      const failedAtMs = row.completedAtMs ?? row.startedAtMs;
      if (failedAtMs === null) {
        historyRows.push(row);
        continue;
      }
      if (captainMovedOnAtMs !== null && failedAtMs <= captainMovedOnAtMs) {
        historyRows.push(row);
        continue;
      }
      activeWaveFailures.push(row);
      continue;
    }
    historyRows.push(row);
  }
  return {
    rows,
    liveBlockers,
    activeWorkers,
    activeWaveFailures,
    historyRows,
    captainMovedOnAtMs,
  };
}

const EMPTY_COORDINATOR_SUBAGENTS: ReadonlyArray<CaptainSubagentLike> = [];

export interface UseCaptainInternalThreadsOptions {
  readonly includeRightPanel?: boolean | undefined;
}

const subscribeRightPanelByThreadKey = (listener: () => void) =>
  useRightPanelStore.subscribe(listener);
const getRightPanelByThreadKey = () => useRightPanelStore.getState().byThreadKey;
const noopSubscribe = () => () => {};
const getUndefined = () => undefined;

function useOptionalRightPanelByThreadKey(
  includeRightPanel: boolean,
): Readonly<Record<string, unknown>> | undefined {
  return useSyncExternalStore<Readonly<Record<string, unknown>> | undefined>(
    includeRightPanel ? subscribeRightPanelByThreadKey : noopSubscribe,
    includeRightPanel ? getRightPanelByThreadKey : getUndefined,
    getUndefined,
  );
}

export function useCaptainInternalThreads(
  captain: CaptainProfile,
  coordinatorRef?: ScopedThreadRef | null,
  options?: UseCaptainInternalThreadsOptions,
): CaptainInternalThreadRow[] {
  const shells = useQuietThreadShells();
  const identities = useEnvironmentIdentities();
  const includeRightPanel = options?.includeRightPanel !== false;
  const rightPanelByThreadKey = useOptionalRightPanelByThreadKey(includeRightPanel);
  const resolvedCoordinatorRef = coordinatorRef ?? resolveCaptainCoordinatorRef(captain);
  // Unsent drafts have no server thread yet; skip the detail stream until a shell exists.
  const coordinatorShell = useQuietThreadShell(resolvedCoordinatorRef);
  const coordinatorProjection = useQuietThreadProjection(
    coordinatorShell !== null ? resolvedCoordinatorRef : null,
  );

  const environmentLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const identity of identities) {
      map.set(identity.environmentId, identity.label);
    }
    return map;
  }, [identities]);

  const coordinatorSubagents =
    coordinatorProjection?.projection.subagents ?? EMPTY_COORDINATOR_SUBAGENTS;

  return useMemo(
    () =>
      sortCaptainInternalThreads(
        buildCaptainInternalThreadRows(captain, shells, {
          rightPanelByThreadKey,
          coordinatorRef: resolvedCoordinatorRef,
          environmentLabels,
          subagents: coordinatorSubagents,
        }),
      ),
    [
      captain,
      shells,
      rightPanelByThreadKey,
      resolvedCoordinatorRef,
      environmentLabels,
      coordinatorSubagents,
    ],
  );
}

export function useCaptainCrewLifecycle(
  captain: CaptainProfile,
  coordinatorRef?: ScopedThreadRef | null,
  options?: UseCaptainInternalThreadsOptions,
): CaptainCrewLifecycle {
  const rows = useCaptainInternalThreads(captain, coordinatorRef, options);
  const resolvedCoordinatorRef = coordinatorRef ?? resolveCaptainCoordinatorRef(captain);
  const coordinatorShell = useQuietThreadShell(resolvedCoordinatorRef);
  return useMemo(
    () => classifyCaptainCrewRows(rows, coordinatorShell),
    [rows, coordinatorShell],
  );
}

export function rowRightPanelSurfaceId(
  coordinatorRef: ScopedThreadRef,
  row: Pick<CaptainInternalThreadRow, "kind" | "threadId" | "environmentId">,
): string {
  if (row.kind === "remote") {
    return linkedThreadSurface({
      viaEnvironmentId: coordinatorRef.environmentId,
      environmentId: EnvironmentId.make(row.environmentId),
      threadId: ThreadId.make(row.threadId),
      label: row.environmentId,
      title: null,
    }).id;
  }
  return `thread:${row.threadId}`;
}

/**
 * Opens or focuses an internal worker as a tab beside the Captain. It never
 * navigates away from the Captain view and never consults sideThreadOpenTarget.
 */
export function openCaptainInternalThread(
  coordinatorRef: ScopedThreadRef,
  row: Pick<CaptainInternalThreadRow, "kind" | "threadId" | "environmentId" | "title" | "machineLabel">,
): void {
  const store = useRightPanelStore.getState();
  const threadId = ThreadId.make(row.threadId);
  if (row.kind === "remote") {
    const target = {
      viaEnvironmentId: coordinatorRef.environmentId,
      environmentId: EnvironmentId.make(row.environmentId),
      threadId,
      label: row.machineLabel ?? row.environmentId,
      title: row.title,
    };
    store.openLinkedThread(coordinatorRef, target);
    store.activateSurface(coordinatorRef, linkedThreadSurface(target).id);
    return;
  }
  store.openThread(coordinatorRef, threadId);
  store.activateSurface(coordinatorRef, `thread:${row.threadId}`);
}

export function closeCaptainInternalThreadTab(
  coordinatorRef: ScopedThreadRef,
  row: Pick<CaptainInternalThreadRow, "kind" | "threadId" | "environmentId">,
): void {
  const store = useRightPanelStore.getState();
  const surfaceId = rowRightPanelSurfaceId(coordinatorRef, row);
  store.closeSurface(coordinatorRef, surfaceId);
}

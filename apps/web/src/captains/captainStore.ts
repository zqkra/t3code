import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useAtomValue } from "@effect/atom-react";
import { useMemo } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";


import { environmentThreadShells } from "../state/threads";
import { CAPTAIN_PAINTS } from "./companionAvatars";
import {
  createCaptainOnServer,
  deleteCaptainOnServer,
  listCaptainsResult,
  normalizeCaptainProfile,
  patchCaptainOnServer,
  subscribeCaptainEvents,
  type CaptainServerEvent,
} from "./captainApi";
import {
  CAPTAIN_COMPANION_COUNT,
  CAPTAIN_PAINT_COUNT,
  emptyStudioDialogState,
  normalizeCaptainAppearance,
  normalizeCaptainGroup,
  type CaptainAppearance,
  type CaptainGroupMeta,
  type CaptainProfile,
  type CaptainProfileInput,
  type CaptainReaction,
  type CaptainStudioDialogState,
} from "./captainTypes";

export const CAPTAINS_STORAGE_KEY = "t3code:captains:v2";
export const CAPTAINS_STORAGE_VERSION = 2;

export interface CaptainShellLike {
  readonly id?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly environmentId?: string | null | undefined;
  readonly lineage?: { readonly parentThreadId?: string | null | undefined } | null | undefined;
  readonly delegatedFrom?: {
    readonly environmentId?: string | null | undefined;
    readonly threadId?: string | null | undefined;
  } | null | undefined;
  readonly source?: {
    readonly id?: string | null | undefined;
    readonly environmentId?: string | null | undefined;
    readonly lineage?: { readonly parentThreadId?: string | null | undefined } | null | undefined;
    readonly delegatedFrom?: {
      readonly environmentId?: string | null | undefined;
      readonly threadId?: string | null | undefined;
    } | null | undefined;
  } | null | undefined;
}

interface CaptainStateStorage {
  getItem: (name: string) => string | null;
  setItem: (name: string, value: string) => void;
  removeItem: (name: string) => void;
}

function memoryOrLocalStorage(): CaptainStateStorage {
  const memory = new Map<string, string>();
  const storage = () => {
    if (typeof window === "undefined") return null;
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  };
  return {
    getItem: (name) => {
      const target = storage();
      if (target !== null) {
        try {
          return target.getItem(name);
        } catch {
          // Fall through to memory.
        }
      }
      return memory.get(name) ?? null;
    },
    setItem: (name, value) => {
      const target = storage();
      if (target !== null) {
        try {
          target.setItem(name, value);
          return;
        } catch {
          // Fall through to memory.
        }
      }
      memory.set(name, value);
    },
    removeItem: (name) => {
      const target = storage();
      if (target !== null) {
        try {
          target.removeItem(name);
        } catch {
          // Ignore and clear memory too.
        }
      }
      memory.delete(name);
    },
  };
}

const captainStorage = memoryOrLocalStorage();

interface CaptainPersistedState {
  readonly groups?: CaptainGroupMeta[];
  readonly profiles: CaptainProfile[];
}

function makeId(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    // Fall through to a timestamp id.
  }
  return `captain-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function uniqueStrings(values: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function resolveProfile(
  input: CaptainProfileInput,
  existing: ReadonlyArray<CaptainProfile>,
): CaptainProfile {
  const createdAt = nowIso();
  const face =
    typeof input.face === "number" && Number.isFinite(input.face)
      ? ((Math.trunc(input.face) % 8) + 8) % 8
      : 0;
  const appearance = normalizeCaptainAppearance(input.appearance, face);
  const id = typeof input.id === "string" && input.id.length > 0 ? input.id : makeId();
  const name = input.name.trim().length > 0 ? input.name.trim() : "Captain";
  const maxOrder = existing.reduce((max, profile) => Math.max(max, profile.order), -1);
  return {
    id,
    name,
    face,
    appearance,
    folderPath: input.folderPath ?? "",
    environmentId: input.environmentId ?? "",
    projectId: input.projectId ?? "",
    projectTitle: input.projectTitle ?? "",
    coordinatorThreadId: input.coordinatorThreadId ?? "",
    draftId: input.draftId ?? "",
    internalThreadIds: uniqueStrings(input.internalThreadIds ?? []),
    group: normalizeCaptainGroup(input.group),
    order: typeof input.order === "number" && Number.isFinite(input.order) ? input.order : maxOrder + 1,
    createdAt: input.createdAt ?? createdAt,
    updatedAt: input.updatedAt ?? createdAt,
    localNotes: input.localNotes ?? "",
    learnedLessons: input.learnedLessons ?? [],
    ...(input.detachedThreadIds !== undefined
      ? { detachedThreadIds: uniqueStrings(input.detachedThreadIds) }
      : {}),
    ...(input.archivedCoordinatorIds !== undefined
      ? { archivedCoordinatorIds: uniqueStrings(input.archivedCoordinatorIds) }
      : {}),
    ...(input.reactions !== undefined ? { reactions: input.reactions } : {}),
    ...(input.defaultModelSelection !== undefined
      ? { defaultModelSelection: input.defaultModelSelection }
      : {}),
  };
}

function updateProfileList(
  profiles: ReadonlyArray<CaptainProfile>,
  id: string,
  updater: (profile: CaptainProfile) => CaptainProfile,
): CaptainProfile[] {
  return profiles.map((profile) => (profile.id === id ? updater(profile) : profile));
}

function parseThreadId(value: unknown): { environmentId: string | null; threadId: string } {
  const raw = typeof value === "string" ? value : "";
  const separator = raw.indexOf(":");
  if (separator > 0 && separator < raw.length - 1) {
    return { environmentId: raw.slice(0, separator), threadId: raw.slice(separator + 1) };
  }
  return { environmentId: null, threadId: raw };
}

function shellThreadId(shell: CaptainShellLike): string | null {
  const id = shell.id ?? shell.threadId ?? shell.source?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function shellEnvironmentId(shell: CaptainShellLike): string {
  return shell.environmentId ?? shell.source?.environmentId ?? "";
}

function shellParentKeys(shell: CaptainShellLike): string[] {
  const keys: string[] = [];
  const env = shellEnvironmentId(shell);
  const delegated = shell.delegatedFrom ?? shell.source?.delegatedFrom ?? null;
  if (delegated?.threadId) {
    const parentEnv = delegated.environmentId ?? env;
    keys.push(`${parentEnv}:${delegated.threadId}`);
    keys.push(delegated.threadId);
  }
  const parentId = shell.lineage?.parentThreadId ?? shell.source?.lineage?.parentThreadId ?? null;
  if (parentId) {
    if (env.length > 0) keys.push(`${env}:${parentId}`);
    keys.push(parentId);
  }
  return uniqueStrings(keys);
}

/**
 * Every thread key owned by a Captain or by anything it spawned. The result
 * contains scoped keys (`environmentId:threadId`) and raw thread ids so callers
 * can filter both kinds of lists. Detached threads are left out so a person can
 * promote an internal worker back to ordinary Threads.
 */
export function collectCaptainOwnedThreadKeys(
  profiles: ReadonlyArray<CaptainProfile>,
  shells: ReadonlyArray<CaptainShellLike>,
): ReadonlySet<string> {
  const hidden = new Set<string>();
  const detached = new Set<string>();
  const baseKeys: string[] = [];

  const addProfileKeys = (environmentId: string, value: string | undefined) => {
    if (!value) return;
    hidden.add(value);
    if (environmentId) hidden.add(`${environmentId}:${value}`);
  };

  for (const profile of profiles) {
    const serviceEnvironmentId = profile.environmentId;
    if (profile.coordinatorThreadId) {
      addProfileKeys(serviceEnvironmentId, profile.coordinatorThreadId);
      baseKeys.push(profile.coordinatorThreadId);
      if (serviceEnvironmentId) baseKeys.push(`${serviceEnvironmentId}:${profile.coordinatorThreadId}`);
    }
    if (profile.draftId) {
      addProfileKeys(serviceEnvironmentId, profile.draftId);
    }
    for (const internalId of profile.internalThreadIds ?? []) {
      if (!internalId) continue;
      addProfileKeys(serviceEnvironmentId, internalId);
      baseKeys.push(internalId);
      if (serviceEnvironmentId) baseKeys.push(`${serviceEnvironmentId}:${internalId}`);
    }
    for (const archivedId of profile.archivedCoordinatorIds ?? []) {
      if (!archivedId) continue;
      addProfileKeys(serviceEnvironmentId, archivedId);
      baseKeys.push(archivedId);
      if (serviceEnvironmentId) baseKeys.push(`${serviceEnvironmentId}:${archivedId}`);
    }
    for (const detachedId of profile.detachedThreadIds ?? []) {
      if (!detachedId) continue;
      detached.add(detachedId);
      if (serviceEnvironmentId) detached.add(`${serviceEnvironmentId}:${detachedId}`);
      if (detachedId.includes(":")) {
        const parsed = parseThreadId(detachedId);
        if (parsed.environmentId) detached.add(`${parsed.environmentId}:${parsed.threadId}`);
        if (parsed.threadId) detached.add(parsed.threadId);
      }
    }
  }

  const fallbackEnvironmentId =
    profiles.length === 1 ? (profiles[0]?.environmentId ?? "") : "";
  const info = shells.map((shell) => {
    const id = shellThreadId(shell);
    const delegatedEnv = shell.delegatedFrom?.environmentId ?? shell.source?.delegatedFrom?.environmentId;
    const env =
      shellEnvironmentId(shell) ||
      (typeof delegatedEnv === "string" ? delegatedEnv : "") ||
      fallbackEnvironmentId;
    const scoped = id && env ? `${env}:${id}` : id;
    return {
      shell,
      id,
      env,
      scoped,
      ownKeys: uniqueStrings([...(id ? [id] : []), ...(scoped ? [scoped] : [])]),
      parentKeys: shellParentKeys(shell),
    };
  });

  const childrenByParent = new Map<string, number[]>();
  for (let index = 0; index < info.length; index += 1) {
    const entry = info[index]!;
    for (const parentKey of entry.parentKeys) {
      const list = childrenByParent.get(parentKey);
      if (list) list.push(index);
      else childrenByParent.set(parentKey, [index]);
    }
  }

  const isDetached = (entry: (typeof info)[number]): boolean =>
    entry.ownKeys.some((key) => detached.has(key)) ||
    (entry.id !== null && detached.has(entry.id)) ||
    (entry.scoped !== null && detached.has(entry.scoped));

  const isBaselineCoordinator = (entry: (typeof info)[number]): boolean =>
    profiles.some(
      (profile) =>
        profile.coordinatorThreadId.length > 0 &&
        entry.id === profile.coordinatorThreadId &&
        (!profile.environmentId || !entry.env || profile.environmentId === entry.env),
    );

  const enqueue = (
    queue: Array<{ key: string; depth: number }>,
    keys: ReadonlyArray<string>,
    depth: number,
  ) => {
    for (const key of keys) {
      if (key) queue.push({ key, depth });
    }
  };

  const visitedShellIndexes = new Set<number>();
  const queue: Array<{ key: string; depth: number }> = [];
  enqueue(queue, baseKeys, 0);

  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor]!;
    if (current.depth >= 8) continue;
    const children = childrenByParent.get(current.key);
    if (!children) continue;
    for (const childIndex of children) {
      const child = info[childIndex]!;
      if (isDetached(child)) continue;
      if (isBaselineCoordinator(child)) {
        // Coordinator keys are already hidden. Its descendants may still expand.
      } else if (child.ownKeys.length > 0) {
        for (const key of child.ownKeys) hidden.add(key);
      }
      if (visitedShellIndexes.has(childIndex)) continue;
      visitedShellIndexes.add(childIndex);
      if (current.depth + 1 <= 8) {
        enqueue(queue, child.ownKeys, current.depth + 1);
      }
    }
  }

  for (const key of detached) hidden.delete(key);
  return hidden;
}

export function collectCaptainInternalThreadKeys(
  profiles: ReadonlyArray<CaptainProfile>,
  shells: ReadonlyArray<CaptainShellLike>,
): ReadonlySet<string> {
  const internalKeys = new Set(collectCaptainOwnedThreadKeys(profiles, shells));
  for (const profile of profiles) {
    const coordinator = profile.coordinatorThreadId;
    if (!coordinator) continue;
    internalKeys.delete(coordinator);
    if (profile.environmentId) {
      internalKeys.delete(`${profile.environmentId}:${coordinator}`);
    }
  }
  return internalKeys;
}

export interface CaptainMemoryIndexEntry {
  readonly file: string;
  readonly description: string;
}

export interface CaptainSkillIndexEntry {
  readonly name: string;
  readonly description: string;
}

export interface CaptainContext {
  readonly folderPath: string;
  readonly agentsMd: string;
  readonly memoryIndex: ReadonlyArray<CaptainMemoryIndexEntry>;
  readonly skillsIndex: ReadonlyArray<CaptainSkillIndexEntry>;
  readonly charter: string;
}

// Server profiles carry names only. Keep inferred folders separate from local
// metadata so remote renames do not leave empty copies on a fresh client.
export function captainGroups(state: {
  groups: readonly CaptainGroupMeta[];
  profiles: readonly CaptainProfile[];
}) {
  const groups = new Map(state.groups.map((group) => [group.name.toLowerCase(), group]));
  for (const profile of state.profiles) {
    const name = profile.group?.trim();
    if (name && !groups.has(name.toLowerCase())) {
      groups.set(name.toLowerCase(), { id: "server:" + name.toLowerCase(), name });
    }
  }
  return Array.from(groups.values());
}

export interface CaptainStoreState {
  readonly groups: CaptainGroupMeta[];
  readonly profiles: CaptainProfile[];
  readonly hydrated: boolean;
  readonly studioDialog: CaptainStudioDialogState;
  /** Non-persisted runtime cache of each Captain's folder context. */
  readonly contextByCaptainId: Record<string, CaptainContext>;
  setCaptainContext: (captainId: string, context: CaptainContext) => void;
  hydrateFromServer: () => Promise<void>;
  replaceProfiles: (profiles: ReadonlyArray<CaptainProfile>) => void;
  createCaptain: (input: CaptainProfileInput) => CaptainProfile;
  upsertCaptain: (profile: CaptainProfile) => void;
  updateCaptain: (id: string, patch: CaptainProfileInput | Partial<CaptainProfile>) => void;
  deleteCaptain: (id: string) => void;
  reorderCaptains: (
    ids: ReadonlyArray<string>,
    groupOverrides?: Readonly<Record<string, string | null>>,
  ) => void;
  createCaptainGroup: (name: string) => void;
  renameCaptainGroup: (oldName: string, newName: string) => void;
  deleteCaptainGroup: (name: string) => void;
  toggleCaptainGroupCollapsed: (name: string) => void;
  moveCaptainToGroup: (id: string, group: string | null) => void;
  setCaptainLocalNotes: (id: string, notes: string) => void;
  setCaptainLearnedLessons: (
    id: string,
    lessons: CaptainProfile["learnedLessons"],
  ) => void;
  applyCommitResult: (
    id: string,
    result: {
      readonly lessons?: ReadonlyArray<CaptainProfile["learnedLessons"][number]> | undefined;
      readonly learnedLessons?: ReadonlyArray<CaptainProfile["learnedLessons"][number]> | undefined;
      readonly notes?: string | undefined;
    },
  ) => void;
  attachInternalThread: (captainId: string, threadId: string) => CaptainProfile | undefined;
  adoptInternalThreads: (captainId: string, threadIds: ReadonlyArray<string>) => void;
  detachInternalThread: (captainId: string, threadId: string) => CaptainProfile | undefined;
  toggleReaction: (
    captainId: string,
    targetId: string,
    emoji: string,
    on?: boolean,
  ) => ReadonlyArray<CaptainReaction>;
  setDefaultModelSelection: (
    captainId: string,
    selection: CaptainProfile["defaultModelSelection"],
  ) => void;
  openCreateCaptainDialog: () => void;
  openEditCaptainDialog: (captainId: string) => void;
  closeStudioDialog: () => void;
}

function sortProfiles(profiles: ReadonlyArray<CaptainProfile>): CaptainProfile[] {
  return [...profiles].sort(
    (left, right) =>
      left.order - right.order ||
      left.createdAt.localeCompare(right.createdAt) ||
      left.name.localeCompare(right.name),
  );
}

function shallowEqualProfile(
  left: CaptainProfile,
  right: CaptainProfile,
): boolean {
  if (left === right) return true;
  const leftRecord = left as unknown as Record<string, unknown>;
  const rightRecord = right as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
  for (const key of keys) {
    if (!Object.is(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

function shallowEqualProfiles(
  left: ReadonlyArray<CaptainProfile>,
  right: ReadonlyArray<CaptainProfile>,
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const leftProfile = left[index];
    const rightProfile = right[index];
    if (leftProfile === undefined || rightProfile === undefined) {
      if (leftProfile !== rightProfile) return false;
      continue;
    }
    if (!shallowEqualProfile(leftProfile, rightProfile)) return false;
  }
  return true;
}

const MAX_HYDRATE_RETRIES = 5;
const HYDRATE_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;

let hydrateInFlight: Promise<void> | null = null;
let hydrateRetryTimer: ReturnType<typeof setTimeout> | null = null;
let hydrateRetryCount = 0;
let liveSyncStop: (() => void) | null = null;
// Delete requests in flight (or queued) block resurrection until the server answers.
const deletedCaptainIds = new Set<string>();
// Settled deletes keep their profile timestamp so stale snapshots stay hidden while a newer
// profile with the same id is treated as a recreation.
const settledCaptainDeletes = new Map<string, number | null>();
const captainSyncChains = new Map<string, Promise<void>>();
const captainSyncInFlight = new Set<string>();
let captainHydrationRequested = false;

function profileFreshnessMs(
  profile: Pick<CaptainProfile, "createdAt" | "updatedAt">,
): number {
  const updated = Date.parse(profile.updatedAt);
  const created = Date.parse(profile.createdAt);
  return Math.max(Number.isFinite(updated) ? updated : 0, Number.isFinite(created) ? created : 0);
}

function markSettledCaptainDelete(
  id: string,
  profile: Pick<CaptainProfile, "createdAt" | "updatedAt"> | undefined,
): void {
  if (!id) return;
  if (profile === undefined) {
    if (!settledCaptainDeletes.has(id)) settledCaptainDeletes.set(id, null);
    return;
  }
  const watermark = profileFreshnessMs(profile);
  const existing = settledCaptainDeletes.get(id);
  settledCaptainDeletes.set(
    id,
    existing !== undefined && existing !== null ? Math.max(existing, watermark) : watermark,
  );
}

function isCaptainBlockedByDelete(
  profile: Pick<CaptainProfile, "id" | "createdAt" | "updatedAt">,
): boolean {
  if (deletedCaptainIds.has(profile.id)) return true;
  if (!settledCaptainDeletes.has(profile.id)) return false;
  const watermark = settledCaptainDeletes.get(profile.id);
  if (watermark === undefined) return false;
  if (watermark === null || profileFreshnessMs(profile) > watermark) {
    settledCaptainDeletes.delete(profile.id);
    return false;
  }
  return true;
}

function hasCaptainDeleteMarker(id: string): boolean {
  return deletedCaptainIds.has(id) || settledCaptainDeletes.has(id);
}

function clearHydrateRetryTimer(): void {
  if (hydrateRetryTimer === null) return;
  clearTimeout(hydrateRetryTimer);
  hydrateRetryTimer = null;
}

function hydrateRetryDelayMs(retryNumber: number): number {
  const index = Math.max(0, retryNumber - 1);
  return HYDRATE_RETRY_DELAYS_MS[Math.min(index, HYDRATE_RETRY_DELAYS_MS.length - 1)] ?? 10_000;
}

function scheduleHydrateRetry(): void {
  if (hydrateRetryTimer !== null || hydrateRetryCount >= MAX_HYDRATE_RETRIES) return;
  hydrateRetryCount += 1;
  const delay = hydrateRetryDelayMs(hydrateRetryCount);
  hydrateRetryTimer = setTimeout(() => {
    hydrateRetryTimer = null;
    if (useCaptainStore.getState().hydrated) return;
    void useCaptainStore.getState().hydrateFromServer().catch(() => {});
  }, delay);
  const timerRecord = hydrateRetryTimer as unknown as { unref?: () => void };
  if (typeof timerRecord.unref === "function") timerRecord.unref();
}

export function resetCaptainStoreMemory(): void {
  stopCaptainLiveSync();
  clearHydrateRetryTimer();
  hydrateRetryCount = 0;
  captainHydrationRequested = false;
  deletedCaptainIds.clear();
  settledCaptainDeletes.clear();
  captainSyncChains.clear();
  captainSyncInFlight.clear();
}

/** True only once hydration has started and has not yet succeeded. */
export function isCaptainHydrationPending(): boolean {
  return captainHydrationRequested && !useCaptainStore.getState().hydrated;
}

function enqueueCaptainSync(id: string, task: () => Promise<void>): void {
  const previous = captainSyncChains.get(id) ?? Promise.resolve();
  captainSyncInFlight.add(id);
  let next: Promise<void>;
  next = previous
    .catch(() => {})
    .then(task)
    .catch(() => {})
    .finally(() => {
      if (captainSyncChains.get(id) === next) {
        captainSyncChains.delete(id);
        captainSyncInFlight.delete(id);
      }
    });
  captainSyncChains.set(id, next);
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function mergeServerAuthoritativeProfileFields(
  local: CaptainProfile,
  server: CaptainProfile,
): CaptainProfile {
  let merged = local;
  if (!sameJsonValue(local.learnedLessons, server.learnedLessons)) {
    merged = { ...merged, learnedLessons: server.learnedLessons };
  }
  if (
    server.archivedCoordinatorIds !== undefined &&
    !sameJsonValue(local.archivedCoordinatorIds ?? [], server.archivedCoordinatorIds)
  ) {
    merged = { ...merged, archivedCoordinatorIds: server.archivedCoordinatorIds };
  }
  return merged;
}

function pushCaptainPatch(id: string, patch: Partial<CaptainProfile>): void {
  if (!id || hasCaptainDeleteMarker(id)) return;
  enqueueCaptainSync(id, async () => {
    if (hasCaptainDeleteMarker(id)) return;
    const updated = await patchCaptainOnServer(id, patch).catch(() => null);
    if (updated === null || hasCaptainDeleteMarker(id)) return;
    useCaptainStore.setState((state) => {
      const existing = state.profiles.find((profile) => profile.id === id);
      if (existing === undefined) return state;
      const merged = mergeServerAuthoritativeProfileFields(existing, updated);
      if (merged === existing) return state;
      return {
        profiles: sortProfiles([
          ...state.profiles.filter((profile) => profile.id !== id),
          merged,
        ]),
      };
    });
  });
}

function mergeHydratedProfiles(
  serverProfiles: ReadonlyArray<CaptainProfile>,
  localProfiles: ReadonlyArray<CaptainProfile>,
): CaptainProfile[] {
  const allowedServer = serverProfiles.filter((profile) => !isCaptainBlockedByDelete(profile));
  const pendingLocal = localProfiles.filter(
    (profile) =>
      captainSyncInFlight.has(profile.id) &&
      !deletedCaptainIds.has(profile.id) &&
      !settledCaptainDeletes.has(profile.id),
  );
  const pendingIds = new Set(pendingLocal.map((profile) => profile.id));
  const serverById = new Map(allowedServer.map((profile) => [profile.id, profile]));
  return [
    ...allowedServer.filter((profile) => !pendingIds.has(profile.id)),
    ...pendingLocal.map((profile) => {
      const serverProfile = serverById.get(profile.id);
      return serverProfile === undefined
        ? profile
        : mergeServerAuthoritativeProfileFields(profile, serverProfile);
    }),
  ];
}

function moveGroupMembers(oldName: string, group: string | null, groups: CaptainGroupMeta[]) {
  const state = useCaptainStore.getState();
  const members = state.profiles.filter((p) => p.group?.toLowerCase() === oldName.toLowerCase());
  const updatedAt = nowIso();
  const ids = new Set(members.map((p) => p.id));
  useCaptainStore.setState({
    groups,
    profiles: state.profiles.map((p) => (ids.has(p.id) ? { ...p, group, updatedAt } : p)),
  });
  for (const id of ids) pushCaptainPatch(id, { group, updatedAt });
}

export const useCaptainStore = create<CaptainStoreState>()(
  persist<CaptainStoreState, [], [], CaptainPersistedState>(
    (set, get) => ({
      groups: [],
      profiles: [],
      hydrated: false,
      studioDialog: emptyStudioDialogState(),
      contextByCaptainId: {},
      setCaptainContext: (captainId, context) => {
        if (!captainId) return;
        set((state) => ({
          contextByCaptainId: {
            ...state.contextByCaptainId,
            [captainId]: context,
          },
        }));
      },
      hydrateFromServer: () => {
        captainHydrationRequested = true;
        if (hydrateInFlight !== null) return hydrateInFlight;
        clearHydrateRetryTimer();
        const request = (async () => {
          const result = await listCaptainsResult();
          const state = get();
          if (result.ok) {
            hydrateRetryCount = 0;
            const profiles = sortProfiles(
              mergeHydratedProfiles(result.profiles, state.profiles),
            );
            if (!shallowEqualProfiles(state.profiles, profiles) || !state.hydrated) {
              set({ profiles, hydrated: true });
            }
          } else if (!state.hydrated) {
            scheduleHydrateRetry();
          }
        })();
        const inFlight = request.finally(() => {
          hydrateInFlight = null;
        });
        hydrateInFlight = inFlight;
        return inFlight;
      },
      replaceProfiles: (profiles) => {
        const next = sortProfiles(
          profiles.filter((profile) => !isCaptainBlockedByDelete(profile)),
        );
        if (shallowEqualProfiles(get().profiles, next)) return;
        set({ profiles: next });
      },
      createCaptain: (input) => {
        const profile = resolveProfile(input, get().profiles);
        deletedCaptainIds.delete(profile.id);
        settledCaptainDeletes.delete(profile.id);
        set((state) => ({
          profiles: sortProfiles([
            ...state.profiles.filter((entry) => entry.id !== profile.id),
            profile,
          ]),
        }));
        enqueueCaptainSync(profile.id, async () => {
          if (deletedCaptainIds.has(profile.id)) return;
          settledCaptainDeletes.delete(profile.id);
          const created = await createCaptainOnServer(profile).catch(() => null);
          if (!created) {
            if (deletedCaptainIds.has(profile.id)) return;
            set((state) => {
              if (!state.profiles.some((entry) => entry.id === profile.id)) return state;
              return {
                profiles: state.profiles.filter((entry) => entry.id !== profile.id),
              };
            });
            return;
          }
          if (deletedCaptainIds.has(profile.id) || deletedCaptainIds.has(created.id)) {
            await deleteCaptainOnServer(created.id).catch(() => false);
            return;
          }
          settledCaptainDeletes.delete(created.id);
          settledCaptainDeletes.delete(profile.id);
          set((state) => {
            const local = state.profiles.find(
              (entry) => entry.id === created.id || entry.id === profile.id,
            );
            if (local === undefined) {
              return {
                profiles: sortProfiles([
                  ...state.profiles.filter(
                    (entry) => entry.id !== created.id && entry.id !== profile.id,
                  ),
                  created,
                ]),
              };
            }
            const merged: CaptainProfile = {
              ...created,
              ...local,
              id: created.id,
              folderPath: created.folderPath || local.folderPath,
              createdAt: created.createdAt || local.createdAt,
              updatedAt: local.updatedAt || created.updatedAt,
            };
            if (local.id === merged.id && shallowEqualProfile(local, merged)) return state;
            return {
              profiles: sortProfiles([
                ...state.profiles.filter(
                  (entry) => entry.id !== created.id && entry.id !== profile.id,
                ),
                merged,
              ]),
            };
          });
        });
        return profile;
      },
      upsertCaptain: (profile) => {
        if (isCaptainBlockedByDelete(profile)) return;
        const next = sortProfiles([
          ...get().profiles.filter((entry) => entry.id !== profile.id),
          profile,
        ]);
        if (shallowEqualProfiles(get().profiles, next)) return;
        set({ profiles: next });
      },
      updateCaptain: (id, patch) => {
        const input = {
          ...(patch as Partial<CaptainProfile>),
          ...(patch.group === undefined ? {} : { group: normalizeCaptainGroup(patch.group) }),
        };
        const updatedAt = nowIso();
        const current = get().profiles.find((profile) => profile.id === id);
        const nextFace =
          typeof input.face === "number" && Number.isFinite(input.face)
            ? input.face
            : current?.face;
        const nextAppearance =
          input.appearance !== undefined
            ? normalizeCaptainAppearance(input.appearance, nextFace)
            : undefined;
        const serverPatch: Partial<CaptainProfile> = {
          ...input,
          ...(nextAppearance === undefined ? {} : { appearance: nextAppearance }),
          updatedAt,
        };
        set((state) => ({
          profiles: sortProfiles(
            updateProfileList(state.profiles, id, (profile) => ({
              ...profile,
              ...input,
              ...(nextAppearance === undefined ? {} : { appearance: nextAppearance }),
              id: profile.id,
              updatedAt,
              ...(input.internalThreadIds !== undefined
                ? { internalThreadIds: uniqueStrings(input.internalThreadIds) }
                : {}),
              ...(input.detachedThreadIds !== undefined
                ? { detachedThreadIds: uniqueStrings(input.detachedThreadIds) }
                : {}),
              ...(input.archivedCoordinatorIds !== undefined
                ? { archivedCoordinatorIds: uniqueStrings(input.archivedCoordinatorIds) }
                : {}),
            })),
          ),
        }));
        pushCaptainPatch(id, serverPatch);
      },
      deleteCaptain: (id) => {
        if (!id) return;
        const removedProfile = get().profiles.find((profile) => profile.id === id);
        settledCaptainDeletes.delete(id);
        deletedCaptainIds.add(id);
        set((state) => ({ profiles: state.profiles.filter((profile) => profile.id !== id) }));
        const restore = () => {
          if (removedProfile === undefined) return;
          set((state) =>
            state.profiles.some((profile) => profile.id === id)
              ? state
              : { profiles: sortProfiles([...state.profiles, removedProfile]) },
          );
        };
        enqueueCaptainSync(id, async () => {
          let ok = false;
          try {
            ok = await deleteCaptainOnServer(id);
          } catch {
            ok = false;
          }
          if (ok) {
            deletedCaptainIds.delete(id);
            const recreatedLocally = useCaptainStore
              .getState()
              .profiles.some((profile) => profile.id === id);
            if (recreatedLocally) settledCaptainDeletes.delete(id);
            else markSettledCaptainDelete(id, removedProfile);
            return;
          }
          if (!deletedCaptainIds.has(id)) return;
          deletedCaptainIds.delete(id);
          restore();
        });
      },
      reorderCaptains: (ids, overrides = {}) => {
        const current = get().profiles;
        const byId = new Map(current.map((profile) => [profile.id, profile]));
        const ordered = new Set([...ids, ...byId.keys()]);
        const updatedAt = nowIso();
        const profiles: CaptainProfile[] = [];
        const changed: CaptainProfile[] = [];
        for (const id of ordered) {
          const profile = byId.get(id);
          if (!profile) continue;
          const order = profiles.length;
          const group = Object.hasOwn(overrides, id)
            ? normalizeCaptainGroup(overrides[id])
            : (profile.group ?? null);
          if (profile.order === order && (profile.group ?? null) === group) {
            profiles.push(profile);
          } else {
            const next = { ...profile, group, order, updatedAt };
            profiles.push(next);
            changed.push(next);
          }
        }
        if (!changed.length) return;
        set({ profiles });
        for (const { id, order, group } of changed) {
          pushCaptainPatch(id, { order, group, updatedAt });
        }
      },
      createCaptainGroup: (raw) => {
        const name = normalizeCaptainGroup(raw);
        const groups = captainGroups(get());
        if (!name || groups.some((g) => g.name.toLowerCase() === name.toLowerCase())) return;
        set({ groups: [...groups, { id: makeId(), name }] });
      },
      renameCaptainGroup: (oldName, newName) => {
        const name = normalizeCaptainGroup(newName);
        const groups = captainGroups(get());
        const target = groups.find((g) => g.name === oldName);
        if (
          !target ||
          !name ||
          name === oldName ||
          groups.some((g) => g !== target && g.name.toLowerCase() === name.toLowerCase())
        )
          return;
        moveGroupMembers(
          oldName,
          name,
          groups.map((g) =>
            g === target ? { ...g, id: g.id.startsWith("server:") ? makeId() : g.id, name } : g,
          ),
        );
      },
      deleteCaptainGroup: (name) => {
        moveGroupMembers(
          name,
          null,
          captainGroups(get()).filter((g) => g.name !== name),
        );
      },
      toggleCaptainGroupCollapsed: (name) => {
        set({
          groups: captainGroups(get()).map((g) =>
            g.name === name ? { ...g, collapsed: !g.collapsed } : g,
          ),
        });
      },
      moveCaptainToGroup: (id, raw) => {
        const profile = get().profiles.find((p) => p.id === id);
        const name = normalizeCaptainGroup(raw);
        const group =
          captainGroups(get()).find((g) => g.name.toLowerCase() === name?.toLowerCase())?.name ??
          name;
        if (profile && (profile.group ?? null) !== group) get().updateCaptain(id, { group });
      },
      setCaptainLocalNotes: (id, notes) => {
        const updatedAt = nowIso();
        set((state) => ({
          profiles: updateProfileList(state.profiles, id, (profile) => ({
            ...profile,
            localNotes: notes,
            updatedAt,
          })),
        }));
        pushCaptainPatch(id, { localNotes: notes, updatedAt });
      },
      setCaptainLearnedLessons: (id, lessons) => {
        const updatedAt = nowIso();
        set((state) => ({
          profiles: updateProfileList(state.profiles, id, (profile) => ({
            ...profile,
            learnedLessons: lessons,
            updatedAt,
          })),
        }));
        pushCaptainPatch(id, { learnedLessons: lessons, updatedAt });
      },
      applyCommitResult: (id, result) => {
        const lessons = result.lessons ?? result.learnedLessons;
        const updatedAt = nowIso();
        set((state) => ({
          profiles: updateProfileList(state.profiles, id, (profile) => ({
            ...profile,
            ...(lessons !== undefined ? { learnedLessons: lessons } : {}),
            ...(result.notes !== undefined ? { localNotes: result.notes } : {}),
            updatedAt,
          })),
        }));
        if (lessons !== undefined || result.notes !== undefined) {
          pushCaptainPatch(id, {
            ...(lessons !== undefined ? { learnedLessons: lessons } : {}),
            ...(result.notes !== undefined ? { localNotes: result.notes } : {}),
            updatedAt,
          });
        }
      },
      attachInternalThread: (captainId, threadId) => {
        if (!captainId || !threadId) return undefined;
        let updated: CaptainProfile | undefined;
        const updatedAt = nowIso();
        const parsedThreadId = parseThreadId(threadId);
        const rawThreadId = parsedThreadId.threadId || threadId;
        set((state) => ({
          profiles: updateProfileList(state.profiles, captainId, (profile) => {
            if (
              threadId === profile.coordinatorThreadId ||
              rawThreadId === profile.coordinatorThreadId ||
              threadId === profile.draftId ||
              rawThreadId === profile.draftId
            ) {
              updated = profile;
              return profile;
            }
            const next: CaptainProfile = {
              ...profile,
              internalThreadIds: uniqueStrings([...profile.internalThreadIds, threadId]),
              detachedThreadIds: (profile.detachedThreadIds ?? []).filter(
                (entry) =>
                  entry !== threadId &&
                  entry !== rawThreadId &&
                  !entry.endsWith(`:${rawThreadId}`),
              ),
              updatedAt,
            };
            updated = next;
            return next;
          }),
        }));
        if (updated) {
          pushCaptainPatch(captainId, {
            internalThreadIds: updated.internalThreadIds,
            detachedThreadIds: updated.detachedThreadIds ?? [],
            updatedAt,
          });
        }
        return updated;
      },
      adoptInternalThreads: (captainId, threadIds) => {
        if (!captainId || threadIds.length === 0) return;
        const profile = get().profiles.find((entry) => entry.id === captainId);
        if (!profile) return;

        const known = new Set<string>();
        for (const existing of profile.internalThreadIds) {
          if (!existing) continue;
          known.add(existing);
          const parsedExisting = parseThreadId(existing);
          if (parsedExisting.threadId) known.add(parsedExisting.threadId);
        }

        const detached = new Set<string>();
        for (const raw of profile.detachedThreadIds ?? []) {
          const value = typeof raw === "string" ? raw.trim() : "";
          if (!value) continue;
          detached.add(value);
          if (profile.environmentId) detached.add(`${profile.environmentId}:${value}`);
          const parsedDetached = parseThreadId(value);
          if (parsedDetached.threadId) {
            detached.add(parsedDetached.threadId);
            if (parsedDetached.environmentId) {
              detached.add(`${parsedDetached.environmentId}:${parsedDetached.threadId}`);
            }
          }
        }

        const additions: string[] = [];
        for (const raw of threadIds) {
          const value = typeof raw === "string" ? raw.trim() : "";
          if (!value) continue;
          const parsed = parseThreadId(value);
          const threadId = parsed.threadId || value;
          if (!threadId) continue;
          if (threadId === profile.coordinatorThreadId || threadId === profile.draftId) continue;
          const environmentId = parsed.environmentId ?? profile.environmentId;
          const scoped = environmentId ? `${environmentId}:${threadId}` : value;
          if (
            detached.has(value) ||
            detached.has(threadId) ||
            detached.has(scoped)
          ) {
            continue;
          }
          if (known.has(value) || known.has(threadId) || known.has(scoped)) continue;
          known.add(threadId);
          additions.push(threadId);
        }
        if (additions.length === 0) return;

        const updatedAt = nowIso();
        const nextInternal = uniqueStrings([...profile.internalThreadIds, ...additions]);
        set((state) => ({
          profiles: updateProfileList(state.profiles, captainId, (entry) => ({
            ...entry,
            internalThreadIds: nextInternal,
            updatedAt,
          })),
        }));
        pushCaptainPatch(captainId, {
          internalThreadIds: nextInternal,
          updatedAt,
        });
      },
      detachInternalThread: (captainId, threadId) => {
        if (!captainId || !threadId) return undefined;
        let updated: CaptainProfile | undefined;
        const updatedAt = nowIso();
        const parsedThreadId = parseThreadId(threadId);
        const rawThreadId = parsedThreadId.threadId || threadId;
        set((state) => ({
          profiles: updateProfileList(state.profiles, captainId, (profile) => {
            if (
              threadId === profile.coordinatorThreadId ||
              rawThreadId === profile.coordinatorThreadId ||
              threadId === profile.draftId ||
              rawThreadId === profile.draftId
            ) {
              updated = profile;
              return profile;
            }
            const detachedCandidates = [
              threadId,
              rawThreadId,
              ...(profile.environmentId ? [`${profile.environmentId}:${rawThreadId}`] : []),
              ...(parsedThreadId.environmentId
                ? [`${parsedThreadId.environmentId}:${rawThreadId}`]
                : []),
            ];
            const next: CaptainProfile = {
              ...profile,
              internalThreadIds: profile.internalThreadIds.filter(
                (entry) =>
                  entry !== threadId &&
                  entry !== rawThreadId &&
                  !entry.endsWith(`:${rawThreadId}`),
              ),
              detachedThreadIds: uniqueStrings([
                ...(profile.detachedThreadIds ?? []),
                ...detachedCandidates,
              ]),
              updatedAt,
            };
            updated = next;
            return next;
          }),
        }));
        if (updated) {
          pushCaptainPatch(captainId, {
            internalThreadIds: updated.internalThreadIds,
            detachedThreadIds: updated.detachedThreadIds ?? [],
            updatedAt,
          });
        }
        return updated;
      },
      toggleReaction: (captainId, targetId, emoji, on) => {
        let reactions: CaptainReaction[] = [];
        const updatedAt = nowIso();
        set((state) => ({
          profiles: updateProfileList(state.profiles, captainId, (profile) => {
            const prev = profile.reactions ?? [];
            const exists = prev.some(
              (reaction) => reaction.targetId === targetId && reaction.emoji === emoji,
            );
            const shouldAdd = on === undefined ? !exists : on;
            const next = shouldAdd
              ? [
                  ...prev.filter(
                    (reaction) =>
                      reaction.targetId !== targetId || reaction.emoji !== emoji,
                  ),
                  { targetId, emoji, userId: "me", createdAt: Date.now() },
                ].slice(-200)
              : prev.filter(
                  (reaction) =>
                    reaction.targetId !== targetId || reaction.emoji !== emoji,
                );
            reactions = next;
            return { ...profile, reactions: next, updatedAt };
          }),
        }));
        pushCaptainPatch(captainId, { reactions, updatedAt });
        return reactions;
      },
      setDefaultModelSelection: (captainId, selection) => {
        const updatedAt = nowIso();
        set((state) => ({
          profiles: updateProfileList(state.profiles, captainId, (profile) => ({
            ...profile,
            defaultModelSelection: selection,
            updatedAt,
          })),
        }));
        pushCaptainPatch(captainId, {
          defaultModelSelection: selection,
          updatedAt,
        });
      },
      openCreateCaptainDialog: () =>
        set({ studioDialog: { open: true, mode: "create", captainId: null } }),
      openEditCaptainDialog: (captainId) =>
        set({ studioDialog: { open: true, mode: "edit", captainId } }),
      closeStudioDialog: () => set({ studioDialog: emptyStudioDialogState() }),
    }),
    {
      name: CAPTAINS_STORAGE_KEY,
      version: CAPTAINS_STORAGE_VERSION,
      storage: createJSONStorage<CaptainPersistedState>(() => captainStorage),
      partialize: (state) => ({
        profiles: state.profiles,
        groups: state.groups,
      }),
      migrate: (persisted, _version) => {
        if (persisted && typeof persisted === "object" && "profiles" in persisted) {
          const profiles = (persisted as { profiles?: unknown }).profiles;
          if (Array.isArray(profiles)) {
            return { profiles: profiles as CaptainProfile[] };
          }
        }
        return { profiles: [] };
      },
    },
  ),
);

useCaptainStore.subscribe((state, previous) => {
  if (state.hydrated !== previous.hydrated || state.profiles !== previous.profiles) {
    captainHydrationRequested = true;
  }
});

export function getCaptainProfile(
  profiles: ReadonlyArray<CaptainProfile>,
  id: string | null | undefined,
): CaptainProfile | undefined {
  if (!id) return undefined;
  return profiles.find((profile) => profile.id === id);
}

function applyLiveCaptainSnapshot(
  serverProfiles: ReadonlyArray<CaptainProfile>,
  markHydrated: boolean,
  groups?: CaptainGroupMeta[],
): void {
  const state = useCaptainStore.getState();
  const profiles = sortProfiles(mergeHydratedProfiles(serverProfiles, state.profiles));
  hydrateRetryCount = 0;
  clearHydrateRetryTimer();
  if (
    (groups && !sameJsonValue(state.groups, groups)) ||
    !shallowEqualProfiles(state.profiles, profiles) ||
    (markHydrated && !state.hydrated)
  ) {
    useCaptainStore.setState({
      profiles,
      ...(groups ? { groups } : {}),
      ...(markHydrated ? { hydrated: true } : {}),
    });
  }
}

function applyLiveCaptainChange(event: Extract<CaptainServerEvent, { type: "change" }>): void {
  if (event.captains !== undefined) {
    applyLiveCaptainSnapshot(event.captains, false);
  }
  const captainId = event.captainId ?? event.captain?.id ?? null;
  if (event.deleted) {
    if (!captainId) return;
    if (!deletedCaptainIds.has(captainId)) {
      const existing = useCaptainStore
        .getState()
        .profiles.find((profile) => profile.id === captainId);
      markSettledCaptainDelete(captainId, existing);
    }
    useCaptainStore.setState((state) => {
      const profiles = state.profiles.filter((profile) => profile.id !== captainId);
      return shallowEqualProfiles(state.profiles, profiles) ? state : { profiles };
    });
    return;
  }
  const captain = event.captain;
  if (captain === null || captain === undefined) return;
  if (isCaptainBlockedByDelete(captain)) return;
  const syncInFlight = captainSyncInFlight.has(captain.id);
  useCaptainStore.setState((state) => {
    const existing = state.profiles.find((profile) => profile.id === captain.id);
    if (syncInFlight) {
      if (existing === undefined) return state;
      const merged = mergeServerAuthoritativeProfileFields(existing, captain);
      if (merged === existing) return state;
      return {
        profiles: sortProfiles([
          ...state.profiles.filter((profile) => profile.id !== captain.id),
          merged,
        ]),
      };
    }
    if (existing !== undefined && shallowEqualProfile(existing, captain)) return state;
    return {
      profiles: sortProfiles([
        ...state.profiles.filter((profile) => profile.id !== captain.id),
        captain,
      ]),
    };
  });
}

function applyCaptainServerEvent(event: CaptainServerEvent): void {
  if (event.type === "snapshot") {
    applyLiveCaptainSnapshot(event.captains, true);
    return;
  }
  applyLiveCaptainChange(event);
}

function parseStoredCaptains(raw: string | null): CaptainPersistedState | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const root = parsed as Record<string, unknown>;
  const state =
    root.state && typeof root.state === "object" ? (root.state as Record<string, unknown>) : root;
  const rawProfiles = Array.isArray(state) ? state : state.profiles;
  if (!Array.isArray(rawProfiles)) return null;
  const groups = Array.isArray(state.groups)
    ? state.groups.filter(
        (g): g is CaptainGroupMeta =>
          !!g && typeof g.id === "string" && typeof g.name === "string" && !!g.name.trim(),
      )
    : [];
  const profiles = rawProfiles
    .map((entry, index) => normalizeCaptainProfile(entry, index))
    .filter((entry): entry is CaptainProfile => entry !== null);
  return { profiles, groups };
}

/**
 * Starts the shared live sync singleton: server SSE updates plus the browser
 * storage event fallback for other windows. Safe to call from every mount.
 */
export function startCaptainLiveSync(): () => void {
  if (liveSyncStop !== null) return liveSyncStop;
  const unsubscribeEvents = subscribeCaptainEvents(
    (event) => applyCaptainServerEvent(event),
    { onError: () => {} },
  );
  const handleStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== CAPTAINS_STORAGE_KEY) return;
    const stored = parseStoredCaptains(event.newValue);
    if (stored === null) return;
    applyLiveCaptainSnapshot(stored.profiles, false, stored.groups);
  };
  const hasWindow =
    typeof window !== "undefined" && typeof window.addEventListener === "function";
  if (hasWindow) window.addEventListener("storage", handleStorage);
  const stop = () => {
    if (liveSyncStop !== stop) {
      unsubscribeEvents();
      return;
    }
    liveSyncStop = null;
    unsubscribeEvents();
    if (hasWindow) window.removeEventListener("storage", handleStorage);
  };
  liveSyncStop = stop;
  return stop;
}

export function stopCaptainLiveSync(): void {
  liveSyncStop?.();
}

export function useCaptains(): ReadonlyArray<CaptainProfile> {
  return useCaptainStore((state) => state.profiles);
}

export function useCaptain(captainId: string | null | undefined): CaptainProfile | null {
  return useCaptainStore(
    (state) => (captainId ? state.profiles.find((profile) => profile.id === captainId) : null) ?? null,
  );
}

export function useCaptainStudioDialog(): CaptainStudioDialogState {
  return useCaptainStore((state) => state.studioDialog);
}

export function useCaptainOwnedThreadKeys(): ReadonlySet<string> {
  const profiles = useCaptainStore((state) => state.profiles);
  const shells = useAtomValue(environmentThreadShells.threadShellsAtom);
  return useMemo(
    () =>
      profiles.length === 0
        ? EMPTY_OWNED_THREAD_KEYS
        : collectCaptainOwnedThreadKeys(profiles, shells),
    [profiles, shells],
  );
}

export function useCaptainInternalThreadKeys(): ReadonlySet<string> {
  const profiles = useCaptainStore((state) => state.profiles);
  const shells = useAtomValue(environmentThreadShells.threadShellsAtom);
  return useMemo(
    () =>
      profiles.length === 0
        ? EMPTY_OWNED_THREAD_KEYS
        : collectCaptainInternalThreadKeys(profiles, shells),
    [profiles, shells],
  );
}

export function findCaptainByThread(
  profiles: ReadonlyArray<CaptainProfile>,
  environmentId: string,
  threadId: string,
): CaptainProfile | undefined;
export function findCaptainByThread(
  profiles: ReadonlyArray<CaptainProfile>,
  threadId: string,
): CaptainProfile | undefined;
export function findCaptainByThread(
  profiles: ReadonlyArray<CaptainProfile>,
  environmentIdOrThreadId: string,
  maybeThreadId?: string,
): CaptainProfile | undefined {
  let environmentId: string | null = maybeThreadId === undefined ? null : environmentIdOrThreadId;
  let threadId = maybeThreadId === undefined ? environmentIdOrThreadId : maybeThreadId;
  if (maybeThreadId === undefined && threadId.includes(":")) {
    const parsed = parseThreadId(threadId);
    if (parsed.environmentId) {
      environmentId = parsed.environmentId;
      threadId = parsed.threadId;
    }
  }
  if (!threadId) return undefined;
  return profiles.find((profile) => {
    const detachedMatches = threadIdMatchesList(
      profile.detachedThreadIds,
      threadId,
      environmentId,
    );
    if (detachedMatches && profile.coordinatorThreadId !== threadId) return false;
    const coordinatorMatches =
      profile.coordinatorThreadId === threadId &&
      (environmentId === null ||
        !profile.environmentId ||
        profile.environmentId === environmentId);
    if (coordinatorMatches) return true;
    return threadIdMatchesList(profile.internalThreadIds, threadId, environmentId);
  });
}

function threadIdMatchesList(
  ids: ReadonlyArray<string> | undefined,
  threadId: string,
  environmentId: string | null,
): boolean {
  if (!ids || ids.length === 0 || !threadId) return false;
  for (const rawEntry of ids) {
    if (typeof rawEntry !== "string" || rawEntry.length === 0) continue;
    if (rawEntry === threadId) return true;
    if (environmentId !== null && rawEntry === `${environmentId}:${threadId}`) return true;
    const parsedEntry = parseThreadId(rawEntry);
    if (parsedEntry.environmentId !== null) {
      if (parsedEntry.threadId !== threadId) continue;
      if (environmentId === null || parsedEntry.environmentId === environmentId) return true;
    } else if (rawEntry === threadId) {
      return true;
    }
  }
  return false;
}

export function findCaptainByCoordinatorOrDraft(
  profiles: ReadonlyArray<CaptainProfile>,
  threadId: string | null | undefined,
  draftId?: string | null | undefined,
  environmentId?: string | null,
): CaptainProfile | undefined {
  const safeDraftId = typeof draftId === "string" ? draftId.trim() : "";
  if (safeDraftId.length > 0) {
    const byDraft = profiles.find((profile) => profile.draftId === safeDraftId);
    if (byDraft) return byDraft;
  }
  const safeThreadId = typeof threadId === "string" ? threadId.trim() : "";
  if (safeThreadId.length === 0) return undefined;
  const parsed = parseThreadId(safeThreadId);
  const env =
    parsed.environmentId ??
    (typeof environmentId === "string" && environmentId.trim().length > 0
      ? environmentId.trim()
      : null);
  const rawThreadId = parsed.threadId || safeThreadId;
  const byCoordinator = profiles.find((profile) => {
    if (env !== null && profile.environmentId && profile.environmentId !== env) return false;
    const isCoordinator =
      profile.coordinatorThreadId === rawThreadId ||
      profile.coordinatorThreadId === safeThreadId;
    if (!isCoordinator) return false;
    if (
      threadIdMatchesList(
        profile.archivedCoordinatorIds,
        rawThreadId,
        env ?? profile.environmentId ?? null,
      )
    ) {
      return false;
    }
    return true;
  });
  if (byCoordinator) return byCoordinator;
  return profiles.find((profile) => profile.draftId === rawThreadId || profile.draftId === safeThreadId);
}

export function findCaptainOwnerOfWorker(
  profiles: ReadonlyArray<CaptainProfile>,
  threadId: string | null | undefined,
  environmentId?: string | null,
): CaptainProfile | null {
  const safeThreadId = typeof threadId === "string" ? threadId.trim() : "";
  if (safeThreadId.length === 0) return null;
  const parsed = parseThreadId(safeThreadId);
  const rawThreadId = parsed.threadId || safeThreadId;
  const env =
    typeof environmentId === "string" && environmentId.length > 0
      ? environmentId
      : parsed.environmentId;
  for (const profile of profiles) {
    const profileEnv = env ?? profile.environmentId ?? null;
    const coordinatorMatches =
      profile.coordinatorThreadId === rawThreadId ||
      profile.coordinatorThreadId === safeThreadId;
    if (
      coordinatorMatches &&
      (env === null || !profile.environmentId || profile.environmentId === env)
    ) {
      return null;
    }
    if (
      profile.draftId === rawThreadId ||
      profile.draftId === safeThreadId ||
      threadIdMatchesList(profile.archivedCoordinatorIds, rawThreadId, profileEnv)
    ) {
      return null;
    }
  }
  const owner = profiles.find((profile) => {
    const profileEnv = env ?? profile.environmentId ?? null;
    if (threadIdMatchesList(profile.detachedThreadIds, rawThreadId, profileEnv)) return false;
    return threadIdMatchesList(profile.internalThreadIds, rawThreadId, profileEnv);
  });
  return owner ?? null;
}

export function findCaptainByDraft(
  profiles: ReadonlyArray<CaptainProfile>,
  draftId: string,
): CaptainProfile | undefined {
  if (!draftId) return undefined;
  return profiles.find((profile) => profile.draftId === draftId);
}

export interface NextCompanionIdentity {
  readonly face: number;
  readonly appearance: CaptainAppearance;
}

const EMPTY_OWNED_THREAD_KEYS: ReadonlySet<string> = new Set<string>();

function pickRandomIndex(count: number, random: () => number): number {
  if (count <= 1) return 0;
  const value = random();
  const normalized = Number.isFinite(value) ? Math.min(0.999999999, Math.max(0, value)) : 0;
  return Math.floor(normalized * count);
}

export function pickNextCompanionIdentity(
  profiles: ReadonlyArray<CaptainProfile>,
  random: () => number = Math.random,
): NextCompanionIdentity {
  const palette: ReadonlyArray<string> =
    CAPTAIN_PAINTS.length > 0 ? CAPTAIN_PAINTS : ["#ac9cf5"];
  const paletteCount = palette.length;
  const usedColors = new Set<string>();
  for (const profile of profiles) {
    const look = normalizeCaptainAppearance(profile.appearance, profile.face);
    const color = (look.color ?? palette[look.paint % paletteCount] ?? palette[0])?.toLowerCase();
    if (color) usedColors.add(color);
  }
  const availableIndexes: number[] = [];
  for (let index = 0; index < paletteCount; index += 1) {
    const color = palette[index];
    if (color && !usedColors.has(color.toLowerCase())) availableIndexes.push(index);
  }
  const paintIndex =
    availableIndexes.length > 0
      ? availableIndexes[pickRandomIndex(availableIndexes.length, random)]!
      : pickRandomIndex(paletteCount, random);
  const color = palette[paintIndex] ?? palette[0]!;
  const face = pickRandomIndex(CAPTAIN_COMPANION_COUNT, random);
  return {
    face,
    appearance: {
      family: 2,
      mark: face,
      paint: paintIndex % CAPTAIN_PAINT_COUNT,
      color,
    },
  };
}

export function detachInternalThread(
  captainId: string,
  threadId: string,
): CaptainProfile | undefined {
  return useCaptainStore.getState().detachInternalThread(captainId, threadId);
}

export function attachInternalThread(
  captainId: string,
  threadId: string,
): CaptainProfile | undefined {
  return useCaptainStore.getState().attachInternalThread(captainId, threadId);
}

export function adoptInternalThreads(
  captainId: string,
  threadIds: ReadonlyArray<string>,
): void {
  useCaptainStore.getState().adoptInternalThreads(captainId, threadIds);
}

export function setCaptainContext(captainId: string, context: CaptainContext): void {
  useCaptainStore.getState().setCaptainContext(captainId, context);
}

export function toggleReaction(
  captainId: string,
  targetId: string,
  emoji: string,
  on?: boolean,
): ReadonlyArray<CaptainReaction> {
  return useCaptainStore.getState().toggleReaction(captainId, targetId, emoji, on);
}

export function openCreateCaptainDialog(): void {
  useCaptainStore.getState().openCreateCaptainDialog();
}

export function openEditCaptainDialog(captainId: string): void {
  useCaptainStore.getState().openEditCaptainDialog(captainId);
}

export function closeStudioDialog(): void {
  useCaptainStore.getState().closeStudioDialog();
}

/** Scoped ref for a Captain's coordinator, or null before its first thread exists. */
export function resolveCaptainCoordinatorRef(
  captain: Pick<CaptainProfile, "environmentId" | "coordinatorThreadId"> | null | undefined,
): ScopedThreadRef | null {
  if (!captain?.coordinatorThreadId || !captain.environmentId) return null;
  return scopeThreadRef(
    captain.environmentId as ScopedThreadRef["environmentId"],
    captain.coordinatorThreadId as ScopedThreadRef["threadId"],
  );
}

export function captainThreadKey(
  captain: Pick<CaptainProfile, "environmentId">,
  threadId: string,
): string {
  return scopedThreadKey(
    scopeThreadRef(
      captain.environmentId as ScopedThreadRef["environmentId"],
      threadId as ScopedThreadRef["threadId"],
    ),
  );
}

export async function hydrateCaptainStore(): Promise<void> {
  await useCaptainStore.getState().hydrateFromServer();
}

/** Exposed for integration boot and for tests checking persistence behavior. */
export function captainStorageSnapshot(): string | null {
  return captainStorage.getItem(CAPTAINS_STORAGE_KEY);
}

// Start loading server profiles when the frontend mounts outside a test environment.
if (
  typeof window !== "undefined" &&
  typeof globalThis.fetch === "function" &&
  (import.meta as unknown as { env?: { MODE?: string } }).env?.MODE !== "test"
) {
  queueMicrotask(() => {
    if (useCaptainStore.getState().hydrated) return;
    void useCaptainStore.getState().hydrateFromServer().catch(() => {});
  });
}

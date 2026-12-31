import type {
  CaptainCommitResult,
  CaptainProfileInput,
  CaptainLearnedLesson,
  CaptainProfile,
  CaptainReaction,
  CaptainReportResponse,
  CaptainUserTurnResult,
  CaptainWakeBatch,
  CaptainWorkerReport,
} from "./captainTypes";
import {
  defaultCaptainAppearance,
  normalizeCaptainAppearance,
  normalizeCaptainGroup,
} from "./captainTypes";

export interface CaptainApiOptions {
  /** Override the resolved origin, mostly for tests and embedded hosts. */
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
}

export interface CaptainServerContext {
  readonly folderPath: string;
  readonly agentsMd: string;
  readonly memoryIndex: ReadonlyArray<{ readonly file: string; readonly description: string }>;
  readonly skillsIndex: ReadonlyArray<{ readonly name: string; readonly description: string }>;
  readonly charter: string;
}

export interface CaptainStallWorkerInput {
  readonly threadId: string;
  readonly title: string;
  readonly status: string;
  readonly updatedAtMs?: number | undefined;
  readonly needsAttention?: boolean | undefined;
  readonly attentionLabel?: string | null | undefined;
  readonly preview?: string | null | undefined;
  readonly hasPendingChildren?: boolean | undefined;
}

export interface CaptainStallCheckResult {
  readonly action: "wake" | "none";
  readonly batch?: CaptainWakeBatch | undefined;
  readonly userAttentionIds: ReadonlyArray<string>;
  readonly nudgedIds: ReadonlyArray<string>;
}

interface CaptainApiResult<T> {
  readonly ok: boolean;
  readonly status: number;
  readonly data: T | null;
}

const API_PATH = "/api/captains";

function trimTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function envHttpUrl(): string | null {
  try {
    const raw = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_HTTP_URL;
    if (typeof raw === "string" && raw.trim().length > 0) {
      return new URL(raw).origin;
    }
  } catch {
    // Ignore malformed build env values and keep looking.
  }
  return null;
}

function desktopPrimaryHttpUrl(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const bridge = window.desktopBridge;
    const bootstraps = bridge?.getLocalEnvironmentBootstraps?.() ?? [];
    const primary = bootstraps.find((entry) => entry.id === "primary") ?? bootstraps[0];
    if (primary?.httpBaseUrl) return new URL(primary.httpBaseUrl).origin;
  } catch {
    // Desktop bootstrap may not be ready yet.
  }
  return null;
}

function windowOrigin(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const origin = window.location?.origin;
    if (typeof origin === "string" && (origin.startsWith("http:") || origin.startsWith("https:"))) {
      return origin;
    }
  } catch {
    // No usable window origin.
  }
  return null;
}

/**
 * Resolves the active T3 server's HTTP origin. Browser builds use the page origin,
 * desktop builds use the primary local bootstrap, and configured remote builds use
 * VITE_HTTP_URL. Returns an empty string when no HTTP server exists (SSR or tests).
 */
export function resolveCaptainApiOrigin(): string {
  const desktop = desktopPrimaryHttpUrl();
  if (desktop !== null) return desktop;
  const configured = envHttpUrl();
  if (configured !== null) return configured;
  const page = windowOrigin();
  if (page !== null) return page;
  return "";
}

export function resolveCaptainApiBaseUrl(): string {
  const origin = resolveCaptainApiOrigin();
  return origin.length > 0 ? trimTrailingSlash(origin) : "";
}

async function desktopBearerToken(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  try {
    const bridge = window.desktopBridge;
    if (!bridge?.getLocalEnvironmentBearerToken) return null;
    const token = await bridge.getLocalEnvironmentBearerToken();
    return typeof token === "string" && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

async function requestJson<T>(
  path: string,
  init: RequestInit = {},
  options: CaptainApiOptions = {},
): Promise<CaptainApiResult<T>> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { ok: false, status: 0, data: null };
  }
  const base = options.baseUrl !== undefined ? trimTrailingSlash(options.baseUrl) : resolveCaptainApiBaseUrl();
  const url = `${base}${path}`;
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  const token = await desktopBearerToken();
  if (token !== null) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  const sameOriginBrowser =
    typeof window !== "undefined" &&
    window.location !== undefined &&
    base === window.location.origin;
  try {
    const requestInit: RequestInit = {
      ...init,
      headers,
      credentials: sameOriginBrowser ? "include" : init.credentials ?? "omit",
    };
    const signal = options.signal ?? init.signal;
    if (signal !== undefined && signal !== null) requestInit.signal = signal;
    const response = await fetchImpl(url, requestInit);
    const status = response.status;
    const text = await response.text().catch(() => "");
    let data: T | null = null;
    if (text.length > 0) {
      try {
        data = JSON.parse(text) as T;
      } catch {
        data = null;
      }
    }
    return { ok: response.ok, status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

function normalizeIso(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.trim().length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  return fallback;
}

function normalizeReaction(raw: unknown): CaptainReaction | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const targetId = typeof value.targetId === "string" ? value.targetId : "";
  const emoji = typeof value.emoji === "string" ? value.emoji : "";
  if (!targetId || !emoji) return null;
  return {
    targetId,
    emoji,
    userId: typeof value.userId === "string" && value.userId ? value.userId : "me",
    createdAt:
      typeof value.createdAt === "number" && Number.isFinite(value.createdAt)
        ? value.createdAt
        : Date.parse(normalizeIso(value.createdAt, new Date().toISOString())) || Date.now(),
  };
}

function normalizeLesson(raw: unknown, index: number): CaptainLearnedLesson | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const textCandidate =
    typeof value.text === "string" && value.text.trim().length > 0
      ? value.text
      : typeof value.summary === "string" && value.summary.trim().length > 0
        ? value.summary
        : typeof value.lesson === "string"
          ? value.lesson
          : "";
  if (!textCandidate.trim()) return null;
  const createdAt = normalizeIso(value.createdAt ?? value.learnedAt, new Date().toISOString());
  const id =
    typeof value.id === "string" && value.id.length > 0
      ? value.id
      : `lesson-${createdAt}-${index}`;
  const commit =
    typeof value.commit === "string"
      ? value.commit
      : typeof value.commitHash === "string"
        ? value.commitHash
        : undefined;
  const commitHash =
    typeof value.commitHash === "string" || value.commitHash === null
      ? (value.commitHash as string | null)
      : commit;
  const files = Array.isArray(value.files)
    ? value.files.filter((entry): entry is string => typeof entry === "string")
    : typeof value.path === "string" && value.path.length > 0
      ? [value.path]
      : undefined;
  const committed =
    typeof value.committed === "boolean"
      ? value.committed
      : typeof commitHash === "string" && commitHash.length > 0
        ? true
        : undefined;
  return {
    id,
    text: textCandidate,
    createdAt,
    ...(typeof value.summary === "string" ? { summary: value.summary } : {}),
    ...(typeof value.updatedAt === "string" ? { updatedAt: value.updatedAt } : {}),
    ...(typeof value.sourceThreadId === "string" || value.sourceThreadId === null
      ? { sourceThreadId: value.sourceThreadId as string | null }
      : {}),
    ...(files !== undefined ? { files } : {}),
    ...(commit !== undefined ? { commit } : {}),
    ...(commitHash !== undefined ? { commitHash } : {}),
    ...(typeof value.kind === "string" ? { kind: value.kind } : {}),
    ...(typeof value.path === "string" ? { path: value.path } : {}),
    ...(committed !== undefined ? { committed } : {}),
    ...(typeof value.undone === "boolean" ? { undone: value.undone } : {}),
  };
}

/**
 * Coerces partial server rows into complete profiles so old or offline payloads
 * never leave the store with missing arrays or appearance fields.
 */
export function normalizeCaptainProfile(raw: unknown, index = 0): CaptainProfile | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === "string" && value.id.trim() ? value.id : "";
  if (!id) return null;
  const now = new Date().toISOString();
  const face =
    typeof value.face === "number" && Number.isFinite(value.face)
      ? ((Math.trunc(value.face) % 8) + 8) % 8
      : 0;
  const appearance = normalizeCaptainAppearance(
    value.appearance as Partial<CaptainProfile["appearance"]> | undefined,
    face,
  );
  const internalThreadIds = Array.isArray(value.internalThreadIds)
    ? value.internalThreadIds.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : [];
  const detachedThreadIds = Array.isArray(value.detachedThreadIds)
    ? value.detachedThreadIds.filter(
        (entry): entry is string => typeof entry === "string" && entry.length > 0,
      )
    : [];
  const archivedCoordinatorIds = Array.isArray(value.archivedCoordinatorIds)
    ? value.archivedCoordinatorIds.filter(
        (entry): entry is string => typeof entry === "string" && entry.length > 0,
      )
    : [];
  const learnedLessons = Array.isArray(value.learnedLessons)
    ? value.learnedLessons
        .map((entry, lessonIndex) => normalizeLesson(entry, lessonIndex))
        .filter((entry): entry is CaptainLearnedLesson => entry !== null)
    : [];
  const reactions = Array.isArray(value.reactions)
    ? value.reactions
        .map(normalizeReaction)
        .filter((entry): entry is CaptainReaction => entry !== null)
    : [];
  const createdAt = normalizeIso(value.createdAt, now);
  const updatedAt = normalizeIso(value.updatedAt ?? value.createdAt, createdAt);
  return {
    id,
    name: typeof value.name === "string" && value.name.trim() ? value.name.trim() : "Captain",
    face,
    appearance,
    folderPath: typeof value.folderPath === "string" ? value.folderPath : "",
    environmentId: typeof value.environmentId === "string" ? value.environmentId : "",
    projectId: typeof value.projectId === "string" ? value.projectId : "",
    projectTitle: typeof value.projectTitle === "string" ? value.projectTitle : "",
    coordinatorThreadId:
      typeof value.coordinatorThreadId === "string" ? value.coordinatorThreadId : "",
    draftId: typeof value.draftId === "string" ? value.draftId : "",
    internalThreadIds,
    group: normalizeCaptainGroup(value.group),
    order: typeof value.order === "number" && Number.isFinite(value.order) ? value.order : index,
    createdAt,
    updatedAt,
    localNotes: typeof value.localNotes === "string" ? value.localNotes : "",
    learnedLessons,
    ...(detachedThreadIds.length > 0 || Array.isArray(value.detachedThreadIds)
      ? { detachedThreadIds }
      : {}),
    ...(archivedCoordinatorIds.length > 0 || Array.isArray(value.archivedCoordinatorIds)
      ? { archivedCoordinatorIds }
      : {}),
    ...(Array.isArray(value.reactions) ? { reactions } : {}),
    ...(value.defaultModelSelection !== undefined
      ? {
          defaultModelSelection:
            value.defaultModelSelection === null
              ? null
              : (value.defaultModelSelection as NonNullable<
                  CaptainProfile["defaultModelSelection"]
                >),
        }
      : {}),
  };
}

function unwrapProfiles(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  const value = data as Record<string, unknown>;
  if (Array.isArray(value.captains)) return value.captains;
  if (Array.isArray(value.profiles)) return value.profiles;
  if (Array.isArray(value.items)) return value.items;
  if (value.captain !== undefined) return [value.captain];
  if (value.profile !== undefined) return [value.profile];
  return [];
}

function unwrapProfile(data: unknown): CaptainProfile | null {
  if (!data || typeof data !== "object") return null;
  const value = data as Record<string, unknown>;
  if (value.captain !== undefined) return normalizeCaptainProfile(value.captain);
  if (value.profile !== undefined) return normalizeCaptainProfile(value.profile);
  if (value.data !== undefined) {
    const nested = value.data;
    if (nested && typeof nested === "object") {
      const inner = nested as Record<string, unknown>;
      if (inner.captain !== undefined) return normalizeCaptainProfile(inner.captain);
      if (inner.profile !== undefined) return normalizeCaptainProfile(inner.profile);
    }
    return normalizeCaptainProfile(nested);
  }
  return normalizeCaptainProfile(data);
}

async function listCaptainsResult(options: CaptainApiOptions = {}): Promise<{
  readonly ok: boolean;
  readonly profiles: ReadonlyArray<CaptainProfile>;
}> {
  const response = await requestJson<unknown>(API_PATH, { method: "GET" }, options);
  if (!response.ok) return { ok: false, profiles: [] };
  const profiles = unwrapProfiles(response.data)
    .map((entry, index) => normalizeCaptainProfile(entry, index))
    .filter((entry): entry is CaptainProfile => entry !== null);
  return { ok: true, profiles };
}

export async function listCaptains(options: CaptainApiOptions = {}): Promise<ReadonlyArray<CaptainProfile>> {
  const result = await listCaptainsResult(options);
  return result.profiles;
}

export { listCaptainsResult };

export type CaptainServerEvent =
  | {
      readonly type: "snapshot";
      readonly captains: ReadonlyArray<CaptainProfile>;
    }
  | {
      readonly type: "change";
      readonly captain: CaptainProfile | null;
      readonly captainId: string | null;
      readonly deleted: boolean;
      readonly captains?: ReadonlyArray<CaptainProfile> | undefined;
    };

export interface SubscribeCaptainEventsOptions extends CaptainApiOptions {
  readonly retryBaseMs?: number | undefined;
  readonly retryMaxMs?: number | undefined;
  readonly onError?: ((error: unknown) => void) | undefined;
  readonly onConnect?: (() => void) | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeCaptainList(raw: unknown): ReadonlyArray<CaptainProfile> {
  return unwrapProfiles(raw)
    .map((entry, index) => normalizeCaptainProfile(entry, index))
    .filter((entry): entry is CaptainProfile => entry !== null);
}

function parseCaptainChangeEvent(parsed: unknown): CaptainServerEvent | null {
  if (Array.isArray(parsed)) {
    return { type: "change", captain: null, captainId: null, deleted: false, captains: normalizeCaptainList(parsed) };
  }
  if (!isPlainRecord(parsed)) return null;
  const action =
    typeof parsed.action === "string"
      ? parsed.action.toLowerCase()
      : typeof parsed.type === "string"
        ? parsed.type.toLowerCase()
        : "";
  const deleted =
    parsed.deleted === true ||
    parsed.removed === true ||
    action === "deleted" ||
    action === "delete" ||
    action === "removed" ||
    action === "remove";
  const explicitCaptain =
    Object.prototype.hasOwnProperty.call(parsed, "captain")
      ? parsed.captain
      : Object.prototype.hasOwnProperty.call(parsed, "profile")
        ? parsed.profile
        : undefined;
  const rawCaptain =
    explicitCaptain !== undefined
      ? explicitCaptain
      : !deleted && (typeof parsed.id === "string" || typeof parsed.name === "string")
        ? parsed
        : null;
  const captain =
    rawCaptain !== null && rawCaptain !== undefined
      ? normalizeCaptainProfile(rawCaptain)
      : null;
  const rawCaptainId =
    parsed.captainId ??
    parsed.deletedCaptainId ??
    parsed.captain_id ??
    parsed.id ??
    captain?.id ??
    null;
  const captainId =
    typeof rawCaptainId === "string" && rawCaptainId.length > 0 ? rawCaptainId : null;
  const rawCaptains = parsed.captains;
  if (Array.isArray(rawCaptains)) {
    return {
      type: "change",
      captain,
      captainId,
      deleted,
      captains: normalizeCaptainList(rawCaptains),
    };
  }
  return { type: "change", captain, captainId, deleted };
}

function parseCaptainServerEvent(eventName: string, data: string): CaptainServerEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch {
    return null;
  }
  const event = eventName.trim().toLowerCase();
  if (event === "snapshot") {
    return { type: "snapshot", captains: normalizeCaptainList(parsed) };
  }
  if (event === "change") {
    return parseCaptainChangeEvent(parsed);
  }
  if (event === "" || event === "message") {
    if (
      isPlainRecord(parsed) &&
      !Object.prototype.hasOwnProperty.call(parsed, "captain") &&
      !Object.prototype.hasOwnProperty.call(parsed, "profile") &&
      (Array.isArray(parsed.captains) || Array.isArray(parsed.profiles) || Array.isArray(parsed.items))
    ) {
      return { type: "snapshot", captains: normalizeCaptainList(parsed) };
    }
    return parseCaptainChangeEvent(parsed);
  }
  return null;
}

function sseLineValue(line: string): { readonly field: string; readonly value: string } | null {
  if (line.length === 0 || line.startsWith(":")) return null;
  const colon = line.indexOf(":");
  const field = colon < 0 ? line : line.slice(0, colon);
  let value = colon < 0 ? "" : line.slice(colon + 1);
  if (value.startsWith(" ")) value = value.slice(1);
  return { field, value };
}

async function consumeCaptainEventStream(
  body: unknown,
  signal: AbortSignal,
  onFrame: (eventName: string, data: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "";
  let dataLines: Array<string> = [];
  const emit = () => {
    if (dataLines.length > 0) onFrame(eventName, dataLines.join("\n"));
    eventName = "";
    dataLines = [];
  };
  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      emit();
      return;
    }
    const entry = sseLineValue(line);
    if (entry === null) return;
    if (entry.field === "event") {
      eventName = entry.value;
    } else if (entry.field === "data") {
      dataLines.push(entry.value);
    }
  };
  const processChunk = (text: string) => {
    buffer += text;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      processLine(line);
      newline = buffer.indexOf("\n");
    }
  };
  const finish = () => {
    const tail = decoder.decode();
    if (tail.length > 0) processChunk(tail);
    if (buffer.length > 0) {
      processLine(buffer);
      buffer = "";
    }
    emit();
  };

  const readerCandidate = body as {
    readonly getReader?: () => {
      read: () => Promise<{ readonly done: boolean; readonly value?: unknown }>;
      cancel?: () => Promise<void>;
      releaseLock?: () => void;
    };
  } | null;
  if (readerCandidate !== null && typeof readerCandidate?.getReader === "function") {
    const reader = readerCandidate.getReader();
    try {
      while (!signal.aborted) {
        const result = await reader.read();
        if (result.done) break;
        if (result.value !== undefined) {
          const chunk =
            typeof result.value === "string"
              ? result.value
              : decoder.decode(result.value as Uint8Array, { stream: true });
          processChunk(chunk);
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (signal.aborted) {
        await reader.cancel?.().catch(() => {});
      }
      reader.releaseLock?.();
    }
    finish();
    return;
  }

  const asyncBody = body as AsyncIterable<unknown> | null;
  if (asyncBody !== null && typeof asyncBody?.[Symbol.asyncIterator] === "function") {
    try {
      for await (const chunk of asyncBody) {
        if (signal.aborted) break;
        const text =
          typeof chunk === "string"
            ? chunk
            : decoder.decode(chunk as Uint8Array, { stream: true });
        processChunk(text);
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    finish();
    return;
  }
  throw new Error("Captain events response has no readable body.");
}

/**
 * Streams Captain registry updates over the server SSE endpoint using fetch so
 * desktop bearer auth headers travel with the request. Reconnects with capped
 * exponential backoff until the returned unsubscribe function is called.
 */
export function subscribeCaptainEvents(
  onEvent: (event: CaptainServerEvent) => void,
  options: SubscribeCaptainEventsOptions = {},
): () => void {
  const externalSignal = options.signal;
  if (externalSignal?.aborted) return () => {};

  let stopped = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let activeController: AbortController | null = null;
  let attempt = 0;
  const retryBaseMs =
    typeof options.retryBaseMs === "number" && options.retryBaseMs > 0
      ? options.retryBaseMs
      : 2_000;
  const retryMaxMs =
    typeof options.retryMaxMs === "number" && options.retryMaxMs >= retryBaseMs
      ? options.retryMaxMs
      : 15_000;

  const clearRetryTimer = () => {
    if (retryTimer === null) return;
    clearTimeout(retryTimer);
    retryTimer = null;
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearRetryTimer();
    externalSignal?.removeEventListener("abort", stop);
    activeController?.abort();
    activeController = null;
  };
  const scheduleReconnect = () => {
    if (stopped || retryTimer !== null) return;
    const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** attempt);
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!stopped) void connect();
    }, delay);
    const timerRecord = retryTimer as unknown as { unref?: () => void };
    if (typeof timerRecord.unref === "function") timerRecord.unref();
  };
  const connect = async (): Promise<void> => {
    if (stopped) return;
    const controller = new AbortController();
    activeController = controller;
    let receivedEvent = false;
    try {
      const fetchImpl = options.fetch ?? globalThis.fetch;
      if (typeof fetchImpl !== "function") {
        throw new Error("fetch is unavailable for Captain events.");
      }
      const base =
        options.baseUrl !== undefined ? trimTrailingSlash(options.baseUrl) : resolveCaptainApiBaseUrl();
      const headers = new Headers();
      headers.set("Accept", "text/event-stream");
      const token = await desktopBearerToken();
      if (token !== null) headers.set("Authorization", `Bearer ${token}`);
      const sameOriginBrowser =
        typeof window !== "undefined" &&
        window.location !== undefined &&
        base === window.location.origin;
      const response = await fetchImpl(`${base}${API_PATH}/events`, {
        method: "GET",
        headers,
        credentials: sameOriginBrowser ? "include" : "omit",
        cache: "no-store",
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel?.().catch(() => {});
        stop();
        options.onError?.(
          new Error(`Captain events request failed with status ${response.status}.`),
        );
        return;
      }
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error(`Captain events request failed with status ${response.status}.`);
      }
      options.onConnect?.();
      await consumeCaptainEventStream(response.body, controller.signal, (eventName, data) => {
        if (stopped) return;
        const event = parseCaptainServerEvent(eventName, data);
        if (event === null) return;
        receivedEvent = true;
        attempt = 0;
        try {
          onEvent(event);
        } catch (error) {
          options.onError?.(error);
        }
      });
      if (!stopped) {
        if (receivedEvent) attempt = 0;
        scheduleReconnect();
      }
    } catch (error) {
      if (stopped) return;
      options.onError?.(error);
      scheduleReconnect();
    } finally {
      if (activeController === controller) activeController = null;
    }
  };

  externalSignal?.addEventListener("abort", stop, { once: true });
  void connect();
  return stop;
}

function profilePath(id: string): string {
  return `${API_PATH}/${encodeURIComponent(id)}`;
}

export async function createCaptainOnServer(
  profile: CaptainProfile | CaptainProfileInput,
  options: CaptainApiOptions = {},
): Promise<CaptainProfile | null> {
  const response = await requestJson<unknown>(
    API_PATH,
    { method: "POST", body: JSON.stringify(profile) },
    options,
  );
  if (!response.ok) return null;
  const created = unwrapProfile(response.data);
  if (created !== null) return created;
  const fallback = normalizeCaptainProfile(profile);
  return fallback;
}

export async function patchCaptainOnServer(
  id: string,
  patch: Partial<CaptainProfile>,
  options: CaptainApiOptions = {},
): Promise<CaptainProfile | null> {
  if (!id) return null;
  const response = await requestJson<unknown>(
    profilePath(id),
    { method: "PATCH", body: JSON.stringify(patch) },
    options,
  );
  if (!response.ok) return null;
  return unwrapProfile(response.data);
}

export async function deleteCaptainOnServer(
  id: string,
  options: CaptainApiOptions = {},
): Promise<boolean> {
  if (!id) return false;
  const response = await requestJson<unknown>(
    profilePath(id),
    { method: "DELETE" },
    options,
  );
  return response.ok || response.status === 404;
}

function normalizeLessonList(raw: unknown): ReadonlyArray<CaptainLearnedLesson> | null {
  if (!Array.isArray(raw)) return null;
  const lessons = raw
    .map((entry, index) => {
      if (entry && typeof entry === "object") {
        const value = entry as Record<string, unknown>;
        return normalizeLesson(
          value.lesson && typeof value.lesson === "object" ? value.lesson : value,
          index,
        );
      }
      return null;
    })
    .filter((entry): entry is CaptainLearnedLesson => entry !== null);
  return lessons;
}

export async function commitCaptainTurnOnServer(
  captainId: string,
  payload: Record<string, unknown> = {},
  options: CaptainApiOptions = {},
): Promise<CaptainCommitResult | null> {
  if (!captainId) return null;
  const response = await requestJson<unknown>(
    `${profilePath(captainId)}/commit`,
    {
      method: "POST",
      body: JSON.stringify({ at: new Date().toISOString(), ...payload }),
    },
    options,
  );
  if (!response.ok || response.data === null) return null;
  const data = response.data;
  if (typeof data !== "object") return {};
  const value = data as Record<string, unknown>;
  const nested =
    value.result && typeof value.result === "object"
      ? (value.result as Record<string, unknown>)
      : value;
  const lessons =
    normalizeLessonList(nested.lessons) ?? normalizeLessonList(nested.learnedLessons);
  const filesRaw = nested.committedFiles ?? nested.files;
  const committedFiles = Array.isArray(filesRaw)
    ? filesRaw.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  return {
    ...(lessons !== null ? { lessons } : {}),
    ...(committedFiles !== undefined ? { committedFiles } : {}),
    ...(typeof nested.commitHash === "string" || nested.commitHash === null
      ? { commitHash: nested.commitHash as string | null }
      : {}),
    ...(typeof nested.notes === "string" ? { notes: nested.notes } : {}),
  };
}

export async function undoCaptainLessonOnServer(
  captainId: string,
  lessonId: string,
  options: CaptainApiOptions = {},
): Promise<CaptainCommitResult | null> {
  if (!captainId || !lessonId) return null;
  const body = JSON.stringify({ lessonId });
  let response = await requestJson<unknown>(
    `${profilePath(captainId)}/lessons/${encodeURIComponent(lessonId)}/undo`,
    { method: "POST", body },
    options,
  );
  // Accept servers that expose one undo endpoint instead of a path parameter.
  for (const fallbackPath of [
    `${profilePath(captainId)}/lessons/undo`,
    `${profilePath(captainId)}/undo-lesson`,
  ]) {
    if (response.status !== 404 && response.status !== 405) break;
    response = await requestJson<unknown>(
      fallbackPath,
      { method: "POST", body },
      options,
    );
  }
  if (!response.ok) return null;
  if (response.data === null) return {};
  if (typeof response.data !== "object") return {};
  const value = response.data as Record<string, unknown>;
  const nested =
    value.result && typeof value.result === "object"
      ? (value.result as Record<string, unknown>)
      : value;
  const lessons =
    normalizeLessonList(nested.lessons) ?? normalizeLessonList(nested.learnedLessons);
  return {
    ...(lessons !== null ? { lessons } : {}),
    ...(typeof nested.notes === "string" ? { notes: nested.notes } : {}),
  };
}

export async function reportCaptainWorkerOnServer(
  captainId: string,
  report: CaptainWorkerReport | Record<string, unknown>,
  options: CaptainApiOptions = {},
): Promise<CaptainReportResponse | null> {
  if (!captainId) return null;
  const response = await requestJson<CaptainReportResponse>(
    `${profilePath(captainId)}/report`,
    { method: "POST", body: JSON.stringify(report) },
    options,
  );
  if (!response.ok || response.data === null) return null;
  if (typeof response.data !== "object") return null;
  return response.data;
}

export async function notifyCaptainUserTurnOnServer(
  captainId: string,
  payload: Record<string, unknown> = {},
  options: CaptainApiOptions = {},
): Promise<CaptainUserTurnResult | null> {
  if (!captainId) return null;
  const response = await requestJson<unknown>(
    `${profilePath(captainId)}/user-turn`,
    {
      method: "POST",
      body: JSON.stringify({ at: new Date().toISOString(), ...payload }),
    },
    options,
  );
  if (!response.ok || response.data === null) return null;
  if (typeof response.data !== "object") return {};
  const root = response.data as Record<string, unknown>;
  const value =
    root.result !== null && typeof root.result === "object"
      ? (root.result as Record<string, unknown>)
      : root;
  const updatesRaw = value.updates ?? value.pendingReports;
  return {
    ...(typeof value.piggyback === "string" || value.piggyback === null
      ? { piggyback: value.piggyback as string | null }
      : {}),
    ...(Array.isArray(updatesRaw)
      ? {
          updates: updatesRaw.filter(
            (entry): entry is CaptainWorkerReport =>
              entry !== null && typeof entry === "object",
          ),
        }
      : {}),
    ...(typeof value.hopsReset === "boolean" ? { hopsReset: value.hopsReset } : {}),
  };
}

export async function fetchCaptainContextFromServer(
  captainId: string,
  options: CaptainApiOptions = {},
): Promise<CaptainServerContext | null> {
  if (!captainId) return null;
  const response = await requestJson<unknown>(
    `${profilePath(captainId)}/context`,
    { method: "GET" },
    options,
  );
  if (!response.ok || response.data === null) return null;
  if (typeof response.data !== "object") return null;
  const root = response.data as Record<string, unknown>;
  const value =
    root.context !== null && typeof root.context === "object"
      ? (root.context as Record<string, unknown>)
      : root;
  const memoryRaw = Array.isArray(value.memoryIndex)
    ? value.memoryIndex
    : Array.isArray(value.memory)
      ? value.memory
      : [];
  const skillsRaw = Array.isArray(value.skillsIndex)
    ? value.skillsIndex
    : Array.isArray(value.skills)
      ? value.skills
      : [];
  const memoryIndex = memoryRaw
    .map((entry) => {
      if (typeof entry === "string") {
        const file = entry.trim();
        return file.length > 0 ? { file, description: "" } : null;
      }
      if (!entry || typeof entry !== "object") return null;
      const record = entry as Record<string, unknown>;
      const file = typeof record.file === "string" ? record.file : typeof record.path === "string" ? record.path : typeof record.name === "string" ? record.name : "";
      if (file.trim().length === 0) return null;
      const description = typeof record.description === "string" ? record.description : "";
      return { file: file.trim(), description: description.trim() };
    })
    .filter(
      (entry): entry is { readonly file: string; readonly description: string } =>
        entry !== null,
    );
  const skillsIndex = skillsRaw
    .map((entry) => {
      if (typeof entry === "string") {
        const name = entry.trim();
        return name.length > 0 ? { name, description: "" } : null;
      }
      if (!entry || typeof entry !== "object") return null;
      const record = entry as Record<string, unknown>;
      const name = typeof record.name === "string" ? record.name : typeof record.id === "string" ? record.id : "";
      if (name.trim().length === 0) return null;
      const description = typeof record.description === "string" ? record.description : "";
      return { name: name.trim(), description: description.trim() };
    })
    .filter(
      (entry): entry is { readonly name: string; readonly description: string } =>
        entry !== null,
    );
  const folderPath =
    typeof value.folderPath === "string"
      ? value.folderPath
      : typeof value.folder === "string"
        ? value.folder
        : "";
  const agentsMd =
    typeof value.agentsMd === "string"
      ? value.agentsMd
      : typeof value.agents_md === "string"
        ? value.agents_md
        : "";
  const charter = typeof value.charter === "string" ? value.charter : "";
  return { folderPath, agentsMd, memoryIndex, skillsIndex, charter };
}

export async function checkCaptainStallsOnServer(
  captainId: string,
  workers: ReadonlyArray<CaptainStallWorkerInput>,
  options: CaptainApiOptions = {},
): Promise<CaptainStallCheckResult | null> {
  if (!captainId) return null;
  const response = await requestJson<unknown>(
    `${profilePath(captainId)}/stall-check`,
    { method: "POST", body: JSON.stringify({ workers }) },
    options,
  );
  if (!response.ok || response.data === null) return null;
  if (typeof response.data !== "object") return null;
  const value = response.data as Record<string, unknown>;
  const rawBatch = value.batch;
  const batch =
    rawBatch !== null && typeof rawBatch === "object"
      ? (rawBatch as CaptainWakeBatch)
      : undefined;
  const userAttentionIds = Array.isArray(value.userAttentionIds)
    ? value.userAttentionIds.filter((entry): entry is string => typeof entry === "string")
    : [];
  const nudgedIds = Array.isArray(value.nudgedIds)
    ? value.nudgedIds.filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    action: value.action === "wake" ? "wake" : "none",
    ...(batch !== undefined ? { batch } : {}),
    userAttentionIds,
    nudgedIds,
  };
}

/** Used by tests and error recovery when a profile lacks a look. */
export function ensureCaptainAppearance(profile: CaptainProfile): CaptainProfile {
  return {
    ...profile,
    appearance: normalizeCaptainAppearance(
      profile.appearance ?? defaultCaptainAppearance(profile.face),
      profile.face,
    ),
  };
}

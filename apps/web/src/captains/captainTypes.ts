import type { ModelSelection } from "@t3tools/contracts/modelSelection";

/**
 * A companion look. `mark` selects one of the eight glass silhouettes and `paint`
 * selects one of the eight glass tints. `family` is kept for profile compatibility
 * and layout grouping in the studio.
 */
export interface CaptainAppearance {
  readonly family: number;
  readonly mark: number;
  readonly paint: number;
  readonly color?: string | undefined;
}

export type CaptainInternalThreadStatus =
  | "running"
  | "starting"
  | "preparing"
  | "queued"
  | "waiting"
  | "completed"
  | "failed"
  | "idle";

export interface CaptainLearnedLesson {
  readonly id: string;
  readonly text: string;
  readonly summary?: string | undefined;
  readonly createdAt: string;
  readonly updatedAt?: string | undefined;
  readonly sourceThreadId?: string | null | undefined;
  readonly files?: ReadonlyArray<string> | undefined;
  readonly commit?: string | undefined;
  readonly commitHash?: string | null | undefined;
  readonly kind?: string | undefined;
  readonly path?: string | undefined;
  readonly committed?: boolean | undefined;
  readonly undone?: boolean | undefined;
}

export interface CaptainReaction {
  readonly targetId: string;
  readonly emoji: string;
  readonly userId: string;
  readonly createdAt: number;
}

export function normalizeCaptainGroup(value: unknown): string | null {
  return typeof value === "string" ? value.trim().slice(0, 64) || null : null;
}

export interface CaptainGroupMeta {
  readonly id: string;
  readonly name: string;
  readonly collapsed?: boolean;
}

export interface CaptainProfile {
  readonly group?: string | null | undefined;
  readonly id: string;
  readonly name: string;
  readonly face: number;
  readonly appearance: CaptainAppearance;
  readonly folderPath: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly coordinatorThreadId: string;
  readonly draftId: string;
  readonly internalThreadIds: ReadonlyArray<string>;
  readonly order: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly localNotes: string;
  readonly learnedLessons: ReadonlyArray<CaptainLearnedLesson>;
  /** Threads intentionally promoted back to the ordinary Threads list. */
  readonly detachedThreadIds?: ReadonlyArray<string> | undefined;
  /** Previous coordinator threads that stay hidden after a chat rollover. */
  readonly archivedCoordinatorIds?: ReadonlyArray<string> | undefined;
  readonly reactions?: ReadonlyArray<CaptainReaction> | undefined;
  /** Mirrored from the coordinator thread when T3 reports it, for reference only. */
  readonly defaultModelSelection?: ModelSelection | null | undefined;
}

export type CaptainProfileInput = Partial<
  Omit<CaptainProfile, "id" | "createdAt" | "updatedAt">
> & {
  readonly id?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
  readonly name: string;
};

export interface CaptainRemoteChild {
  readonly environmentId: string;
  readonly threadId: string;
  readonly label: string;
}

export interface CaptainInternalThreadRow {
  /** Scoped thread key (`environmentId:threadId`). */
  readonly key: string;
  readonly kind: "local" | "remote";
  readonly threadId: string;
  readonly environmentId: string;
  readonly title: string;
  readonly status: CaptainInternalThreadStatus;
  readonly active: boolean;
  readonly needsAttention: boolean;
  readonly attentionLabel: string | null;
  readonly modelLabel: string | null;
  readonly machineLabel: string | null;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
  readonly preview: string | null;
  readonly isOpenInRightPanel: boolean;
  readonly remoteChild?: CaptainRemoteChild | undefined;
}

export interface CaptainStudioDialogState {
  readonly open: boolean;
  readonly mode: "create" | "edit";
  readonly captainId: string | null;
}

export type CaptainWorkerTransitionKind = "completed" | "failed" | "waiting" | "attention";

export interface CaptainWorkerReport {
  readonly captainId?: string | undefined;
  readonly threadId: string;
  readonly environmentId?: string | undefined;
  readonly key?: string | undefined;
  readonly title: string;
  readonly from: CaptainInternalThreadStatus;
  readonly to: CaptainInternalThreadStatus;
  readonly kind: CaptainWorkerTransitionKind;
  readonly attentionLabel?: string | null | undefined;
  readonly needsAttention?: boolean | undefined;
  readonly preview?: string | null | undefined;
  readonly modelLabel?: string | null | undefined;
  readonly occurredAt?: number | undefined;
}

export interface CaptainWakeBatch {
  readonly captainId: string;
  readonly captainName: string;
  readonly reports: ReadonlyArray<CaptainWorkerReport>;
  readonly summary: string;
  readonly message: string;
  readonly createdAt: number;
}

export type CaptainProactiveDecision =
  | { readonly action: "sleep"; readonly retryAt?: number }
  | { readonly action: "wake"; readonly batch: CaptainWakeBatch };

export interface CaptainCommitResult {
  readonly lessons?: ReadonlyArray<CaptainLearnedLesson> | undefined;
  readonly learnedLessons?: ReadonlyArray<CaptainLearnedLesson> | undefined;
  readonly committedFiles?: ReadonlyArray<string> | undefined;
  readonly files?: ReadonlyArray<string> | undefined;
  readonly commitHash?: string | null | undefined;
  readonly notes?: string | undefined;
}

export interface CaptainUserTurnResult {
  readonly piggyback?: string | null | undefined;
  readonly updates?: ReadonlyArray<CaptainWorkerReport> | undefined;
  readonly pendingReports?: ReadonlyArray<CaptainWorkerReport> | undefined;
  readonly hopsReset?: boolean | undefined;
}

export interface CaptainReportResponse {
  readonly action?:
    | "wake"
    | "sleep"
    | "quiet"
    | "none"
    | "coalesce"
    | "coalescing"
    | "ignored"
    | undefined;
  readonly wake?: boolean | undefined;
  readonly batch?: unknown;
  readonly payload?: unknown;
  readonly retryAt?: number | undefined;
  readonly dueAt?: number | undefined;
  readonly reports?: ReadonlyArray<CaptainWorkerReport> | undefined;
}

export const CAPTAIN_APPEARANCE_FAMILIES = 3;
export const CAPTAIN_COMPANION_COUNT = 8;
export const CAPTAIN_PAINT_COUNT = 8;

export function defaultCaptainAppearance(face = 0): CaptainAppearance {
  const safeFace = Number.isFinite(face) ? Math.abs(Math.trunc(face)) % CAPTAIN_COMPANION_COUNT : 0;
  return {
    family: 2,
    mark: safeFace,
    paint: safeFace,
  };
}

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export function normalizeCaptainColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const color = value.trim();
  return HEX_COLOR_PATTERN.test(color) ? color : undefined;
}

export function normalizeCaptainAppearance(
  appearance: Partial<CaptainAppearance> | null | undefined,
  face = 0,
): CaptainAppearance {
  const fallback = defaultCaptainAppearance(face);
  const safeMark = normalizeIndex(appearance?.mark, fallback.mark, CAPTAIN_COMPANION_COUNT);
  const safePaint = normalizeIndex(appearance?.paint, fallback.paint, CAPTAIN_PAINT_COUNT);
  const safeFamily = normalizeIndex(appearance?.family, fallback.family, CAPTAIN_APPEARANCE_FAMILIES);
  const color = normalizeCaptainColor(appearance?.color);
  return {
    family: safeFamily,
    mark: safeMark,
    paint: safePaint,
    ...(color === undefined ? {} : { color }),
  };
}

function normalizeIndex(value: unknown, fallback: number, count: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? ((Math.trunc(value) % count) + count) % count
    : fallback;
}

export function emptyStudioDialogState(): CaptainStudioDialogState {
  return { open: false, mode: "create", captainId: null };
}

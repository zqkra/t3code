export type CaptainId = string;

export interface CaptainAppearance {
  readonly family?: number;
  readonly mark?: number;
  readonly paint?: number;
  readonly color?: string;
  readonly emoji?: string;
  readonly avatar?: string;
  readonly [key: string]: unknown;
}

export interface CaptainModelSelection {
  readonly providerInstanceId?: string;
  readonly model?: string;
  readonly options?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

export type CaptainModel = string | CaptainModelSelection;

export interface Captain {
  readonly id: CaptainId;
  readonly name: string;
  readonly role?: string;
  readonly face?: number;
  readonly appearance: CaptainAppearance;
  readonly environmentId?: string;
  readonly project: string | null;
  readonly projectId: string | null;
  readonly projectTitle?: string;
  readonly model: CaptainModel | null;
  readonly defaultModelSelection?: CaptainModel | null;
  readonly coordinatorThreadId: string | null;
  readonly coordinatorBoundAt?: string;
  readonly archivedCoordinatorIds?: ReadonlyArray<string>;
  readonly draftId?: string;
  readonly internalThreadIds: ReadonlyArray<string>;
  readonly detachedThreadIds?: ReadonlyArray<string>;
  readonly localNotes?: string;
  readonly learnedLessons?: ReadonlyArray<LearnedLesson>;
  readonly reactions?: ReadonlyArray<Record<string, unknown>>;
  readonly group?: string | null;
  readonly order: number;
  readonly folderPath: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateCaptainInput {
  readonly id?: string;
  readonly name?: string;
  readonly role?: string;
  readonly face?: number;
  readonly appearance?: CaptainAppearance;
  readonly environmentId?: string;
  readonly project?: string | null;
  readonly projectId?: string | null;
  readonly projectTitle?: string;
  readonly model?: CaptainModel | null;
  readonly defaultModelSelection?: CaptainModel | null;
  readonly coordinatorThreadId?: string | null;
  readonly archivedCoordinatorIds?: ReadonlyArray<string>;
  readonly draftId?: string;
  readonly internalThreadIds?: ReadonlyArray<string>;
  readonly detachedThreadIds?: ReadonlyArray<string>;
  readonly localNotes?: string;
  readonly learnedLessons?: ReadonlyArray<LearnedLesson>;
  readonly reactions?: ReadonlyArray<Record<string, unknown>>;
  readonly group?: string | null;
  readonly order?: number;
}

export interface UpdateCaptainPatch {
  readonly name?: string;
  readonly role?: string;
  readonly face?: number;
  readonly appearance?: CaptainAppearance;
  readonly environmentId?: string;
  readonly project?: string | null;
  readonly projectId?: string | null;
  readonly projectTitle?: string;
  readonly model?: CaptainModel | null;
  readonly defaultModelSelection?: CaptainModel | null;
  readonly coordinatorThreadId?: string | null;
  readonly archivedCoordinatorIds?: ReadonlyArray<string>;
  readonly draftId?: string;
  readonly internalThreadIds?: ReadonlyArray<string>;
  readonly detachedThreadIds?: ReadonlyArray<string>;
  readonly localNotes?: string;
  readonly learnedLessons?: ReadonlyArray<LearnedLesson>;
  readonly reactions?: ReadonlyArray<Record<string, unknown>>;
  readonly group?: string | null;
  readonly order?: number;
}

export type LearnedLessonKind = "rule" | "memory" | "skill";

export interface LearnedLesson {
  readonly id: string;
  readonly commit: string;
  readonly kind: LearnedLessonKind;
  readonly path: string;
  readonly summary: string;
  readonly text?: string;
  readonly createdAt: string;
  readonly undone: boolean;
}

export type CaptainPriority = "P0" | "P1" | "P2";

export interface CaptainReportInput {
  readonly workerThreadId?: string;
  readonly workerId?: string;
  readonly threadId?: string;
  readonly runId?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly title?: string;
  readonly summary?: string;
  readonly message?: string;
  readonly body?: string;
  readonly text?: string;
  readonly content?: string;
  readonly proof?: string;
  readonly tests?: ReadonlyArray<string> | string;
  readonly [key: string]: unknown;
}

export interface CaptainReport {
  readonly workerThreadId: string;
  readonly runId: string;
  readonly kind: string;
  readonly status?: string;
  readonly title?: string;
  readonly summary?: string;
  readonly message?: string;
  readonly body?: string;
  readonly proof?: string;
  readonly tests: ReadonlyArray<string>;
  readonly content: string;
  readonly priority: CaptainPriority;
  readonly idempotencyKey: string;
  readonly contentHash: string;
  readonly receivedAt: string;
}

export interface CaptainReportBatch {
  readonly captainId: string;
  readonly deliveryId: string;
  readonly reports: ReadonlyArray<CaptainReport>;
  readonly payload: string;
  readonly createdAt: string;
}

export type CaptainReportAction = "wake" | "coalescing" | "ignored";

export interface CaptainReportIngestResult {
  readonly action: CaptainReportAction;
  readonly batch?: CaptainReportBatch;
  readonly retryAt?: number;
  readonly reason?: string;
}

export const MAX_AUTONOMOUS_HOPS = 24;
export const COALESCE_QUIET_WINDOW_MS = 3_000;
export const COALESCE_HARD_CAP_MS = 10_000;

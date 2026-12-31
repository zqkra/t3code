import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  commitCaptainTurnOnServer,
  createCaptainOnServer,
  deleteCaptainOnServer,
  listCaptains,
  normalizeCaptainProfile,
  notifyCaptainUserTurnOnServer,
  patchCaptainOnServer,
  reportCaptainWorkerOnServer,
  subscribeCaptainEvents,
  undoCaptainLessonOnServer,
} from "./captainApi";
import {
  buildCaptainInternalThreadRows,
  classifyCaptainCrewRows,
  closeCaptainInternalThreadTab,
  isLiveHumanBlockerRow,
  openCaptainInternalThread,
  resolveCaptainMovedOnAtMs,
  resolveWorkerHumanRequest,
  rowRightPanelSurfaceId,
  selectCaptainInternalShells,
  sortCaptainInternalThreads,
} from "./captainCrewData";
import {
  buildCaptainStallWorkerInputs,
  buildCaptainWakeBatch,
  createCaptainWakeCoalescer,
  diffCaptainThreadTransitions,
  normalizeCaptainReportDecision,
} from "./captainProactive";
import {
  buildCaptainCharter,
  shouldHideCaptainReply,
  formatCaptainStatusSnapshot,
  formatCaptainWorkerReportMessage,
  isHiddenCaptainInternalMessage,
  isSilentCaptainReply,
  prepareCaptainOutboundPrompt,
  captainSupportsNonDestructiveSteering,
  shouldSkipSteerForCaptain,
  stripCaptainCharterPrefix,
  extractMentionedInternalThreadIds,
} from "./captainSendHook";
import {
  adoptInternalThreads,
  attachInternalThread,
  captainGroups,
  captainStorageSnapshot,
  collectCaptainInternalThreadKeys,
  collectCaptainOwnedThreadKeys,
  detachInternalThread,
  findCaptainByCoordinatorOrDraft,
  findCaptainByDraft,
  findCaptainByThread,
  findCaptainOwnerOfWorker,
  pickNextCompanionIdentity,
  resetCaptainStoreMemory,
  startCaptainLiveSync,
  useCaptainStore,
} from "./captainStore";
import {
  CAPTAIN_PAINT_COUNT,
  defaultCaptainAppearance,
  normalizeCaptainAppearance,
  type CaptainInternalThreadRow,
  type CaptainProfile,
} from "./captainTypes";
import {
  CAPTAIN_COMPANION_NAMES,
  CAPTAIN_PAINTS,
  CompanionAvatar,
} from "./companionAvatars";
import {
  isHiddenCaptainUserMessage,
  selectCaptainQueuedRuns,
} from "./CaptainQueuedMessages";
import { useRightPanelStore } from "../rightPanelStore";

const mockFetch = vi.fn();

function okResponse(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (data === undefined ? "" : JSON.stringify(data)),
  } as unknown as Response;
}

function makeProfile(overrides: Partial<CaptainProfile> = {}): CaptainProfile {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: "captain-1",
    name: "Astra",
    face: 1,
    appearance: { family: 2, mark: 1, paint: 2 },
    folderPath: "/tmp/project",
    environmentId: "env-a",
    projectId: "project-1",
    projectTitle: "Project One",
    coordinatorThreadId: "coord-1",
    draftId: "draft-1",
    internalThreadIds: [],
    order: 0,
    createdAt: now,
    updatedAt: now,
    localNotes: "",
    learnedLessons: [],
    ...overrides,
  };
}

function makeRow(
  overrides: Partial<CaptainInternalThreadRow> = {},
): CaptainInternalThreadRow {
  return {
    key: "env-a:worker-1",
    kind: "local",
    threadId: "worker-1",
    environmentId: "env-a",
    title: "Worker One",
    status: "running",
    active: true,
    needsAttention: false,
    attentionLabel: null,
    modelLabel: "Model A",
    machineLabel: "Local machine",
    startedAtMs: 1000,
    completedAtMs: null,
    preview: null,
    isOpenInRightPanel: false,
    ...overrides,
  };
}

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => okResponse({ captains: [] }));
  vi.stubGlobal("fetch", mockFetch);
  resetCaptainStoreMemory();
  useCaptainStore.setState({
    profiles: [],
    groups: [],
    hydrated: true,
    studioDialog: { open: false, mode: "create", captainId: null },
    contextByCaptainId: {},
  });
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    terminalObservationsByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("captainStore hidden thread isolation", () => {
  it("collects coordinator, draft, internal threads and recursive descendants", () => {
    const profile = makeProfile({
      internalThreadIds: ["int-1"],
      detachedThreadIds: ["detached-1"],
    });
    const shells = [
      { environmentId: "env-a", id: "coord-1" },
      { environmentId: "env-a", id: "int-1", lineage: { parentThreadId: "coord-1" } },
      { environmentId: "env-a", id: "sub-1", lineage: { parentThreadId: "int-1" } },
      {
        environmentId: "env-remote",
        id: "remote-1",
        delegatedFrom: { environmentId: "env-a", threadId: "coord-1" },
      },
      {
        environmentId: "env-a",
        id: "detached-1",
        lineage: { parentThreadId: "coord-1" },
      },
      { environmentId: "env-a", id: "unrelated", lineage: { parentThreadId: null } },
    ];
    const hidden = collectCaptainOwnedThreadKeys([profile], shells);
    expect(hidden.has("env-a:coord-1")).toBe(true);
    expect(hidden.has("coord-1")).toBe(true);
    expect(hidden.has("env-a:draft-1")).toBe(true);
    expect(hidden.has("env-a:int-1")).toBe(true);
    expect(hidden.has("env-a:sub-1")).toBe(true);
    expect(hidden.has("env-remote:remote-1")).toBe(true);
    expect(hidden.has("remote-1")).toBe(true);
    expect(hidden.has("env-a:detached-1")).toBe(false);
    expect(hidden.has("detached-1")).toBe(false);
    expect(hidden.has("unrelated")).toBe(false);
    expect(hidden.has("env-a:unrelated")).toBe(false);
  });

  it("hides archived coordinators and separates coordinator/draft lookup from worker ownership", () => {
    const profile = makeProfile({
      internalThreadIds: ["worker-1"],
      detachedThreadIds: ["detached-1"],
      archivedCoordinatorIds: ["coord-old"],
    });
    const hidden = collectCaptainOwnedThreadKeys([profile], []);
    expect(hidden.has("coord-old")).toBe(true);
    expect(hidden.has("env-a:coord-old")).toBe(true);
    expect(findCaptainByCoordinatorOrDraft([profile], "coord-1", null)?.id).toBe(profile.id);
    expect(findCaptainByCoordinatorOrDraft([profile], "", "draft-1")?.id).toBe(profile.id);
    expect(findCaptainByCoordinatorOrDraft([profile], "coord-old", null)).toBeUndefined();
    expect(findCaptainOwnerOfWorker([profile], "worker-1", "env-a")?.id).toBe(profile.id);
    expect(findCaptainOwnerOfWorker([profile], "worker-1", "env-b")?.id).toBe(profile.id);
    expect(findCaptainOwnerOfWorker([profile], "coord-1", "env-a")).toBeNull();
    expect(findCaptainOwnerOfWorker([profile], "draft-1", "env-a")).toBeNull();
    expect(findCaptainOwnerOfWorker([profile], "detached-1", "env-a")).toBeNull();
    expect(findCaptainOwnerOfWorker([profile], "coord-old", "env-a")).toBeNull();
    expect(findCaptainOwnerOfWorker([profile], "unknown", "env-a")).toBeNull();
  });

  it("normalizes canonical server lessons and archived coordinator ids", () => {
    const normalized = normalizeCaptainProfile({
      id: "canonical",
      name: "Canonical",
      archivedCoordinatorIds: ["old-coord", "", 7],
      learnedLessons: [
        {
          id: "lesson-1",
          commit: "abc123",
          kind: "rule",
          path: "memory/rules.md",
          summary: "Keep the tests green",
          createdAt: "2026-01-01T00:00:00.000Z",
          undone: false,
        },
      ],
    });
    expect(normalized?.archivedCoordinatorIds).toEqual(["old-coord"]);
    expect(normalized?.learnedLessons[0]).toMatchObject({
      id: "lesson-1",
      text: "Keep the tests green",
      commit: "abc123",
      kind: "rule",
      path: "memory/rules.md",
      undone: false,
    });
  });

  it("collects remote workers whose delegatedFrom points at a Captain coordinator or internal thread", () => {
    const profile = makeProfile({
      internalThreadIds: ["int-1"],
      detachedThreadIds: ["remote-detached"],
    });
    const shells = [
      { environmentId: "env-a", id: "coord-1" },
      { environmentId: "env-a", id: "int-1" },
      {
        environmentId: "remote-env",
        id: "remote-from-coord",
        delegatedFrom: { environmentId: "env-a", threadId: "coord-1" },
      },
      {
        environmentId: "remote-env",
        id: "remote-from-internal",
        delegatedFrom: { environmentId: "env-a", threadId: "int-1" },
      },
      {
        environmentId: "remote-env",
        id: "remote-detached",
        delegatedFrom: { environmentId: "env-a", threadId: "coord-1" },
      },
      {
        environmentId: "remote-env",
        id: "remote-unrelated",
        delegatedFrom: { environmentId: "env-a", threadId: "someone-else" },
      },
    ];
    const hidden = collectCaptainOwnedThreadKeys([profile], shells);
    expect(hidden.has("remote-env:remote-from-coord")).toBe(true);
    expect(hidden.has("remote-from-coord")).toBe(true);
    expect(hidden.has("remote-env:remote-from-internal")).toBe(true);
    expect(hidden.has("remote-from-internal")).toBe(true);
    expect(hidden.has("remote-env:remote-detached")).toBe(false);
    expect(hidden.has("remote-detached")).toBe(false);
    expect(hidden.has("remote-env:remote-unrelated")).toBe(false);
    expect(hidden.has("remote-unrelated")).toBe(false);
  });

  it("stops descendant collection after eight hops", () => {
    const profile = makeProfile({ internalThreadIds: [] });
    const shells: Array<{
      environmentId: string;
      id: string;
      delegatedFrom?: { environmentId: string; threadId: string };
    }> = [];
    let parent = "coord-1";
    for (let depth = 1; depth <= 10; depth += 1) {
      const id = `deep-${depth}`;
      shells.push({
        environmentId: "env-a",
        id,
        delegatedFrom: { environmentId: "env-a", threadId: parent },
      });
      parent = id;
    }
    const hidden = collectCaptainOwnedThreadKeys([profile], shells);
    expect(hidden.has("deep-8")).toBe(true);
    expect(hidden.has("deep-9")).toBe(false);
    expect(hidden.has("deep-10")).toBe(false);
  });

  it("detach and attach move a thread between internal and detached sets", () => {
    const profile = makeProfile({ internalThreadIds: ["worker-1"] });
    useCaptainStore.setState({ profiles: [profile] });
    mockFetch.mockImplementation(async () => okResponse({ captain: profile }));

    const detached = detachInternalThread(profile.id, "worker-1");
    expect(detached?.internalThreadIds).toEqual([]);
    expect(detached?.detachedThreadIds).toEqual(["worker-1", "env-a:worker-1"]);
    const afterDetach = useCaptainStore.getState().profiles[0]!;
    const hiddenAfterDetach = collectCaptainOwnedThreadKeys([afterDetach], [
      { environmentId: "env-a", id: "worker-1", lineage: { parentThreadId: "coord-1" } },
    ]);
    expect(hiddenAfterDetach.has("env-a:worker-1")).toBe(false);

    const attached = attachInternalThread(profile.id, "worker-1");
    expect(attached?.internalThreadIds).toEqual(["worker-1"]);
    expect(attached?.detachedThreadIds).toEqual([]);
  });

  it("detaches scoped remote worker keys and strips both raw and scoped counterparts", () => {
    const profile = makeProfile({
      environmentId: "mac-local",
      internalThreadIds: ["worker-1", "remote-env:worker-1", "remote-env:worker-2"],
    });
    useCaptainStore.setState({ profiles: [profile] });
    mockFetch.mockImplementation(async () => okResponse({ captain: profile }));

    const detached = detachInternalThread(profile.id, "remote-env:worker-1");
    expect(detached?.internalThreadIds).toEqual(["remote-env:worker-2"]);
    expect(detached?.detachedThreadIds).toContain("remote-env:worker-1");
    expect(detached?.detachedThreadIds).toContain("worker-1");
    expect(detached?.detachedThreadIds).toContain("mac-local:worker-1");
    const afterDetach = useCaptainStore.getState().profiles[0]!;
    const hiddenAfterDetach = collectCaptainOwnedThreadKeys([afterDetach], [
      {
        environmentId: "remote-env",
        id: "worker-1",
        delegatedFrom: { environmentId: "mac-local", threadId: "coord-1" },
      },
      {
        environmentId: "remote-env",
        id: "worker-2",
        delegatedFrom: { environmentId: "mac-local", threadId: "coord-1" },
      },
    ]);
    expect(hiddenAfterDetach.has("remote-env:worker-1")).toBe(false);
    expect(hiddenAfterDetach.has("worker-1")).toBe(false);
    expect(hiddenAfterDetach.has("remote-env:worker-2")).toBe(true);
  });

  it("keeps coordinators searchable while hiding internal workers, drafts and archived coordinators", () => {
    const profile = makeProfile({
      coordinatorThreadId: "coord-1",
      draftId: "draft-1",
      internalThreadIds: ["worker-1", "remote-env:worker-2"],
      archivedCoordinatorIds: ["coord-old"],
    });
    const shells = [
      { environmentId: "env-a", id: "coord-1" },
      { environmentId: "env-a", id: "worker-1" },
      { environmentId: "remote-env", id: "worker-2" },
      { environmentId: "env-a", id: "coord-old" },
      { environmentId: "env-a", id: "coord-child", lineage: { parentThreadId: "coord-1" } },
    ];
    const keys = collectCaptainInternalThreadKeys([profile], shells);
    expect(keys.has("coord-1")).toBe(false);
    expect(keys.has("env-a:coord-1")).toBe(false);
    expect(keys.has("coord-child")).toBe(true);
    expect(keys.has("env-a:coord-child")).toBe(true);
    expect(keys.has("worker-1")).toBe(true);
    expect(keys.has("env-a:worker-1")).toBe(true);
    expect(keys.has("remote-env:worker-2")).toBe(true);
    expect(keys.has("draft-1")).toBe(true);
    expect(keys.has("env-a:draft-1")).toBe(true);
    expect(keys.has("coord-old")).toBe(true);
    expect(keys.has("env-a:coord-old")).toBe(true);
  });

  it("matches remote env workers to a local captain by raw and scoped internal ids", () => {
    const captain = makeProfile({
      id: "mac-captain",
      environmentId: "mac-local",
      coordinatorThreadId: "coord-1",
      internalThreadIds: ["worker-raw", "remote-env:worker-scoped"],
    });
    expect(findCaptainByThread([captain], "remote-env", "worker-raw")?.id).toBe(captain.id);
    expect(findCaptainByThread([captain], "remote-env", "worker-scoped")?.id).toBe(captain.id);
    expect(findCaptainByThread([captain], "remote-env:worker-scoped")?.id).toBe(captain.id);
    expect(findCaptainByThread([captain], "mac-local", "coord-1")?.id).toBe(captain.id);
    expect(findCaptainByThread([captain], "remote-env", "coord-1")).toBeUndefined();
    expect(findCaptainOwnerOfWorker([captain], "worker-raw", "remote-env")?.id).toBe(captain.id);
    expect(findCaptainOwnerOfWorker([captain], "worker-scoped", "remote-env")?.id).toBe(captain.id);
    expect(findCaptainOwnerOfWorker([captain], "coord-1", "remote-env")).toBeNull();
  });

  it("finds Captains by thread, scoped key, draft and picks unused identities", () => {
    const firstColor = CAPTAIN_PAINTS[0] ?? "#ac9cf5";
    const secondColor = CAPTAIN_PAINTS[1] ?? "#79cabb";
    const first = makeProfile({
      id: "a",
      face: 0,
      appearance: { family: 2, mark: 0, paint: 0, color: firstColor },
    });
    const second = makeProfile({
      id: "b",
      face: 1,
      appearance: { family: 2, mark: 1, paint: 1, color: secondColor },
      coordinatorThreadId: "coord-2",
      draftId: "draft-2",
      environmentId: "env-b",
    });
    expect(findCaptainByThread([first, second], "env-a", "coord-1")?.id).toBe("a");
    expect(findCaptainByThread([first, second], "env-b:coord-2")?.id).toBe("b");
    expect(findCaptainByThread([first, second], "env-a", "coord-2")).toBeUndefined();
    expect(findCaptainByDraft([first, second], "draft-2")?.id).toBe("b");
    const next = pickNextCompanionIdentity([first, second], () => 0.5);
    expect(next.appearance.color).toBeDefined();
    expect(CAPTAIN_PAINTS).toContain(next.appearance.color as (typeof CAPTAIN_PAINTS)[number]);
    expect(next.appearance.color).not.toBe(firstColor);
    expect(next.appearance.color).not.toBe(secondColor);
    const colorIndex = CAPTAIN_PAINTS.findIndex(
      (color) => color.toLowerCase() === next.appearance.color?.toLowerCase(),
    );
    expect(colorIndex).toBeGreaterThanOrEqual(0);
    expect(next.appearance.paint).toBe(colorIndex % CAPTAIN_PAINT_COUNT);
  });

  it("caches Captain context in memory without writing it to persisted storage", () => {
    const profile = makeProfile();
    useCaptainStore.setState({ profiles: [profile] });
    const context = {
      folderPath: "/tmp/captain-1",
      agentsMd: "# Rules",
      memoryIndex: [{ file: "memory/notes.md", description: "Notes" }],
      skillsIndex: [{ name: "deploy", description: "Ship it" }],
      charter: "Captain charter text",
    };
    useCaptainStore.getState().setCaptainContext(profile.id, context);
    expect(useCaptainStore.getState().contextByCaptainId[profile.id]).toEqual(context);
    expect(captainStorageSnapshot() ?? "").not.toContain("agentsMd");
  });

  it("auto-adopts new internal threads idempotently and never re-adopts detached ones", async () => {
    const profile = makeProfile({
      internalThreadIds: ["worker-1"],
      detachedThreadIds: ["worker-2", "env-remote:worker-3"],
    });
    useCaptainStore.setState({ profiles: [profile] });
    mockFetch.mockImplementation(async () => okResponse({ captain: profile }));

    useCaptainStore.getState().adoptInternalThreads(profile.id, [
      "coord-1",
      "draft-1",
      "worker-1",
      "worker-2",
      "env-remote:worker-3",
      "remote-4",
      "remote-4",
    ]);
    const afterFirst = useCaptainStore.getState().profiles[0]!;
    expect(afterFirst.internalThreadIds).toEqual(["worker-1", "remote-4"]);
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    const patchBody = JSON.parse(String(mockFetch.mock.calls[0]?.[1]?.body)) as {
      internalThreadIds?: ReadonlyArray<string>;
    };
    expect(patchBody.internalThreadIds).toEqual(["worker-1", "remote-4"]);

    const profilesBeforeRepeat = useCaptainStore.getState().profiles;
    adoptInternalThreads(profile.id, ["worker-1", "remote-4", "worker-2"]);
    await Promise.resolve();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(useCaptainStore.getState().profiles).toBe(profilesBeforeRepeat);
  });

  it("falls back to a random palette color when every palette color is used", () => {
    const all = CAPTAIN_PAINTS.map((color, index) =>
      makeProfile({
        id: `captain-${index}`,
        face: index % 8,
        appearance: { family: 2, mark: index % 8, paint: index % 8, color },
      }),
    );
    const next = pickNextCompanionIdentity(all, () => 0.5);
    expect(CAPTAIN_PAINTS).toContain(next.appearance.color as (typeof CAPTAIN_PAINTS)[number]);
  });

  it("toggles reactions and manages the studio dialog", () => {
    const profile = makeProfile();
    useCaptainStore.setState({ profiles: [profile] });
    mockFetch.mockImplementation(async () => okResponse({ captain: profile }));
    const added = useCaptainStore.getState().toggleReaction(profile.id, "msg-1", "check", true);
    expect(added).toHaveLength(1);
    const removed = useCaptainStore.getState().toggleReaction(profile.id, "msg-1", "check");
    expect(removed).toHaveLength(0);
    useCaptainStore.getState().openCreateCaptainDialog();
    expect(useCaptainStore.getState().studioDialog).toEqual({
      open: true,
      mode: "create",
      captainId: null,
    });
    useCaptainStore.getState().openEditCaptainDialog(profile.id);
    expect(useCaptainStore.getState().studioDialog.captainId).toBe(profile.id);
    useCaptainStore.getState().closeStudioDialog();
    expect(useCaptainStore.getState().studioDialog.open).toBe(false);
  });
});

describe("captainApi server bridge", () => {
  it("lists, creates, patches and deletes profiles through /api/captains", async () => {
    mockFetch.mockImplementationOnce(async () =>
      okResponse({
        captains: [
          {
            id: "c1",
            name: "  Captain One  ",
            face: 15,
            appearance: { mark: 11, paint: -1, color: "#A1B2C3" },
            internalThreadIds: ["t1", "", 5],
          },
        ],
      }),
    );
    const list = await listCaptains({ baseUrl: "http://localhost:1234/" });
    expect(mockFetch.mock.calls[0]?.[0]).toBe("http://localhost:1234/api/captains");
    expect(list).toHaveLength(1);
    expect(list[0]?.name).toBe("Captain One");
    expect(list[0]?.face).toBe(7);
    expect(list[0]?.appearance.mark).toBe(3);
    expect(list[0]?.appearance.paint).toBe(7);
    expect(list[0]?.appearance.color).toBe("#A1B2C3");
    expect(list[0]?.internalThreadIds).toEqual(["t1"]);

    mockFetch.mockImplementationOnce(async () => okResponse({ captain: makeProfile({ id: "c2", name: "Two" }) }));
    const created = await createCaptainOnServer(
      { name: "Two", face: 2 },
      { baseUrl: "http://localhost:1234" },
    );
    expect(mockFetch.mock.calls[1]?.[1]?.method).toBe("POST");
    expect(created?.id).toBe("c2");

    mockFetch.mockImplementationOnce(async () => okResponse({ captain: makeProfile({ name: "Renamed" }) }));
    const patched = await patchCaptainOnServer(
      "c2",
      { name: "Renamed" },
      { baseUrl: "http://localhost:1234" },
    );
    expect(String(mockFetch.mock.calls[2]?.[0])).toContain("/api/captains/c2");
    expect(mockFetch.mock.calls[2]?.[1]?.method).toBe("PATCH");
    expect(patched?.name).toBe("Renamed");

    mockFetch.mockImplementationOnce(async () => okResponse(undefined, 204));
    const deleted = await deleteCaptainOnServer("c2", { baseUrl: "http://localhost:1234" });
    expect(deleted).toBe(true);
    expect(mockFetch.mock.calls[3]?.[1]?.method).toBe("DELETE");
  });

  it("preserves appearance.color through create, patch, optimistic store updates and hydration", async () => {
    const createdColor = "#336699";
    mockFetch.mockImplementationOnce(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { appearance?: { color?: string } };
      expect(body.appearance?.color).toBe(createdColor);
      return okResponse({
        captain: makeProfile({
          id: "colored",
          appearance: { family: 2, mark: 1, paint: 2, color: createdColor },
        }),
      });
    });
    const created = await createCaptainOnServer(
      makeProfile({
        id: "colored",
        appearance: { family: 2, mark: 1, paint: 2, color: createdColor },
      }),
      { baseUrl: "http://localhost:1234" },
    );
    expect(created?.appearance.color).toBe(createdColor);

    const patchedColor = "#abcdef";
    mockFetch.mockImplementationOnce(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { appearance?: { color?: string } };
      expect(body.appearance?.color).toBe(patchedColor);
      return okResponse({
        captain: makeProfile({
          id: "colored",
          appearance: { family: 2, mark: 1, paint: 3, color: patchedColor },
        }),
      });
    });
    const patched = await patchCaptainOnServer(
      "colored",
      { appearance: { family: 2, mark: 1, paint: 3, color: patchedColor } },
      { baseUrl: "http://localhost:1234" },
    );
    expect(patched?.appearance.color).toBe(patchedColor);

    mockFetch.mockImplementationOnce(async () =>
      okResponse({
        captains: [
          {
            id: "colored",
            name: "Color Captain",
            face: 1,
            appearance: { family: 2, mark: 1, paint: 4, color: "#00ff00" },
          },
        ],
      }),
    );
    const hydrated = await listCaptains({ baseUrl: "http://localhost:1234" });
    expect(hydrated[0]?.appearance.color).toBe("#00ff00");

    mockFetch.mockImplementation(async () => okResponse({ captains: [] }));
    const optimistic = useCaptainStore.getState().createCaptain({
      name: "Optimistic",
      face: 3,
      appearance: { family: 2, mark: 3, paint: 5, color: "#224466" },
    });
    expect(optimistic.appearance.color).toBe("#224466");
    expect(
      useCaptainStore.getState().profiles.find((profile) => profile.id === optimistic.id)
        ?.appearance.color,
    ).toBe("#224466");
    useCaptainStore.getState().updateCaptain(optimistic.id, {
      appearance: { family: 2, mark: 3, paint: 6, color: "#abcdef" },
    });
    expect(
      useCaptainStore.getState().profiles.find((profile) => profile.id === optimistic.id)
        ?.appearance.color,
    ).toBe("#abcdef");
  });

  it("commits turns, undoes lessons, reports workers and notifies user turns", async () => {
    mockFetch.mockImplementationOnce(async () =>
      okResponse({
        lessons: [{ id: "l1", text: "Keep tests green", createdAt: "2026-01-01T00:00:00.000Z" }],
        commitHash: "abc123",
      }),
    );
    const commit = await commitCaptainTurnOnServer(
      "c1",
      {},
      { baseUrl: "http://localhost:1234" },
    );
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("/api/captains/c1/commit");
    expect(commit?.lessons?.[0]?.text).toBe("Keep tests green");
    expect(commit?.commitHash).toBe("abc123");

    mockFetch.mockImplementationOnce(async () => okResponse({ lessons: [] }));
    const undo = await undoCaptainLessonOnServer(
      "c1",
      "l1",
      { baseUrl: "http://localhost:1234" },
    );
    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/api/captains/c1/lessons/l1/undo");
    expect(undo?.lessons).toEqual([]);

    mockFetch.mockImplementationOnce(async () => okResponse({ action: "wake", batch: { reports: [] } }));
    const report = await reportCaptainWorkerOnServer(
      "c1",
      {
        threadId: "worker-1",
        title: "Worker",
        from: "running",
        to: "completed",
        kind: "completed",
      },
      { baseUrl: "http://localhost:1234" },
    );
    expect(String(mockFetch.mock.calls[2]?.[0])).toContain("/api/captains/c1/report");
    expect(report?.action).toBe("wake");

    mockFetch.mockImplementationOnce(async () => okResponse({ hopsReset: true }));
    const turn = await notifyCaptainUserTurnOnServer(
      "c1",
      { text: "hello" },
      { baseUrl: "http://localhost:1234" },
    );
    expect(String(mockFetch.mock.calls[3]?.[0])).toContain("/api/captains/c1/user-turn");
    expect(turn?.hopsReset).toBe(true);
  });

  it("returns safe fallbacks when the server is offline", async () => {
    mockFetch.mockRejectedValue(new Error("offline"));
    await expect(listCaptains({ baseUrl: "http://localhost:1234" })).resolves.toEqual([]);
    await expect(deleteCaptainOnServer("c1", { baseUrl: "http://localhost:1234" })).resolves.toBe(false);
    await expect(
      reportCaptainWorkerOnServer(
        "c1",
        { threadId: "w", title: "W", from: "running", to: "completed", kind: "completed" },
        { baseUrl: "http://localhost:1234" },
      ),
    ).resolves.toBeNull();
  });
});

describe("captain delete and edit resilience", () => {
  it("treats 404 from DELETE as already deleted and still fails on real server errors", async () => {
    mockFetch.mockImplementationOnce(async () => okResponse({ error: "captain_not_found" }, 404));
    await expect(
      deleteCaptainOnServer("already-gone", { baseUrl: "http://localhost:1234" }),
    ).resolves.toBe(true);

    mockFetch.mockImplementationOnce(async () => okResponse(undefined, 204));
    await expect(
      deleteCaptainOnServer("gone", { baseUrl: "http://localhost:1234" }),
    ).resolves.toBe(true);

    mockFetch.mockImplementationOnce(async () => okResponse({ error: "captain_error" }, 500));
    await expect(
      deleteCaptainOnServer("still-there", { baseUrl: "http://localhost:1234" }),
    ).resolves.toBe(false);
  });

  it("keeps a captain deleted on server 200 and 404, rolls back on 500, and ignores stale hydration", async () => {
    const first = makeProfile({ id: "delete-ok" });
    const second = makeProfile({ id: "delete-404", name: "Second" });
    useCaptainStore.setState({ profiles: [first, second], hydrated: true });

    mockFetch.mockImplementation(async (url, init) => {
      const method = init?.method ?? "GET";
      if (method === "DELETE") {
        return String(url).endsWith("/delete-ok")
          ? okResponse(undefined, 204)
          : okResponse({ error: "captain_not_found" }, 404);
      }
      return okResponse({ captains: [first, second] });
    });

    useCaptainStore.getState().deleteCaptain(first.id);
    useCaptainStore.getState().deleteCaptain(second.id);
    expect(useCaptainStore.getState().profiles).toEqual([]);

    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useCaptainStore.getState().profiles).toEqual([]);

    await useCaptainStore.getState().hydrateFromServer();
    expect(useCaptainStore.getState().profiles).toEqual([]);

    const failing = makeProfile({ id: "delete-fail", name: "Failing" });
    useCaptainStore.setState({ profiles: [failing], hydrated: true });
    mockFetch.mockImplementation(async () => okResponse({ error: "captain_error" }, 500));
    useCaptainStore.getState().deleteCaptain(failing.id);
    expect(useCaptainStore.getState().profiles).toEqual([]);
    await vi.waitFor(() =>
      expect(
        useCaptainStore.getState().profiles.find((profile) => profile.id === failing.id),
      ).toBeDefined(),
    );
  });

  it("allows recreating a deleted captain id when a newer server snapshot arrives", async () => {
    const original = makeProfile({
      id: "reuse-me",
      name: "Original",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    useCaptainStore.setState({ profiles: [original], hydrated: true });
    mockFetch.mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return okResponse(undefined, 204);
      return okResponse({ captains: [original] });
    });

    useCaptainStore.getState().deleteCaptain(original.id);
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useCaptainStore.getState().profiles).toEqual([]);

    await useCaptainStore.getState().hydrateFromServer();
    expect(useCaptainStore.getState().profiles).toEqual([]);

    const recreated = makeProfile({
      id: "reuse-me",
      name: "Recreated",
      createdAt: "2026-02-01T00:00:00.000Z",
      updatedAt: "2026-02-01T00:00:00.000Z",
    });
    mockFetch.mockImplementation(async () => okResponse({ captains: [recreated] }));
    await useCaptainStore.getState().hydrateFromServer();
    expect(
      useCaptainStore.getState().profiles.find((profile) => profile.id === original.id)?.name,
    ).toBe("Recreated");
  });

  it("never resurrects a captain deleted while its create POST is still in flight", async () => {
    const createDeferred: { resolve: ((response: Response) => void) | null } = { resolve: null };
    const postCalls: Array<unknown> = [];
    const deleteCalls: Array<unknown> = [];
    mockFetch.mockImplementation((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        postCalls.push({ url, init });
        return new Promise<Response>((resolve) => {
          createDeferred.resolve = resolve;
        });
      }
      if (method === "DELETE") {
        deleteCalls.push({ url, init });
        return Promise.resolve(okResponse(undefined, 204));
      }
      return Promise.resolve(okResponse({ captains: [] }));
    });

    const created = useCaptainStore.getState().createCaptain({
      name: "Ephemeral",
      face: 1,
      appearance: { family: 2, mark: 1, paint: 1, color: "#112233" },
    });
    await vi.waitFor(() => expect(postCalls).toHaveLength(1));
    expect(useCaptainStore.getState().profiles.find((p) => p.id === created.id)).toBeDefined();

    useCaptainStore.getState().deleteCaptain(created.id);
    expect(useCaptainStore.getState().profiles.find((p) => p.id === created.id)).toBeUndefined();

    createDeferred.resolve?.(
      okResponse({
        captain: makeProfile({
          ...created,
          folderPath: "/tmp/server-created-folder",
        }),
      }),
    );
    await vi.waitFor(() => expect(deleteCalls.length).toBeGreaterThanOrEqual(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      useCaptainStore.getState().profiles.find((profile) => profile.id === created.id),
    ).toBeUndefined();
    const deleteInit = (deleteCalls[0] as { init?: RequestInit } | undefined)?.init;
    expect(new Headers(deleteInit?.headers).has("content-type")).toBe(false);
  });

  it("stops Captain event subscription without retrying on auth errors", async () => {
    for (const status of [401, 403]) {
      const calls: Array<unknown> = [];
      const onError = vi.fn();
      const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
        calls.push({ url, init });
        return { ok: false, status, body: null } as unknown as Response;
      });
      const stop = subscribeCaptainEvents(() => {}, {
        baseUrl: "http://localhost:1234",
        fetch: fetchMock as unknown as typeof globalThis.fetch,
        retryBaseMs: 1,
        retryMaxMs: 5,
        onError,
      });
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls).toHaveLength(1);
      expect(onError).toHaveBeenCalledTimes(1);
      stop();
    }
  });

  it("persists edits to name, color, project and model through PATCH", async () => {
    const profile = makeProfile({ id: "edit-me" });
    useCaptainStore.setState({ profiles: [profile], hydrated: true });
    const patchRequests: Array<{ readonly body: Record<string, unknown> }> = [];
    mockFetch.mockImplementation(async (_url, init) => {
      if (init?.method === "PATCH") {
        patchRequests.push({ body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return okResponse({ captain: profile });
      }
      return okResponse({ captains: [] });
    });

    const modelSelection = { instanceId: ProviderInstanceId.make("pi"), model: "test-model" };
    useCaptainStore.getState().updateCaptain(profile.id, {
      name: "Renamed",
      appearance: { family: 2, mark: 1, paint: 6, color: "#abcdef" },
      projectId: "project-9",
      projectTitle: "Project Nine",
      defaultModelSelection: modelSelection,
    });
    const local = useCaptainStore.getState().profiles.find((p) => p.id === profile.id);
    expect(local?.name).toBe("Renamed");
    expect(local?.appearance.color).toBe("#abcdef");
    expect(local?.projectId).toBe("project-9");
    expect(local?.projectTitle).toBe("Project Nine");
    expect(local?.defaultModelSelection).toEqual(modelSelection);

    await vi.waitFor(() => expect(patchRequests).toHaveLength(1));
    expect(mockFetch.mock.calls[0]?.[1]?.method).toBe("PATCH");
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("/api/captains/edit-me");
    expect(patchRequests[0]?.body).toMatchObject({
      name: "Renamed",
      appearance: { family: 2, mark: 1, paint: 6, color: "#abcdef" },
      projectId: "project-9",
      projectTitle: "Project Nine",
      defaultModelSelection: modelSelection,
    });
  });

  it("serializes an edit after its create POST and keeps local edits in the merged profile", async () => {
    const createDeferred: { resolve: ((response: Response) => void) | null } = { resolve: null };
    const calls: Array<{ readonly method: string; readonly body?: Record<string, unknown> }> = [];
    mockFetch.mockImplementation((_url, init) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        calls.push({ method });
        return new Promise<Response>((resolve) => {
          createDeferred.resolve = resolve;
        });
      }
      if (method === "PATCH") {
        calls.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return Promise.resolve(okResponse({ captain: makeProfile({ id: "race-edit", name: "Edited" }) }));
      }
      return Promise.resolve(okResponse({ captains: [] }));
    });

    const created = useCaptainStore.getState().createCaptain({
      id: "race-edit",
      name: "Original",
      face: 2,
      appearance: { family: 2, mark: 2, paint: 2, color: "#111111" },
    });
    useCaptainStore.getState().updateCaptain(created.id, {
      name: "Edited",
      appearance: { family: 2, mark: 2, paint: 3, color: "#222222" },
      projectId: "project-race",
      projectTitle: "Race Project",
      defaultModelSelection: { instanceId: ProviderInstanceId.make("pi"), model: "race-model" },
    });

    await vi.waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(1));
    expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(0);
    createDeferred.resolve?.(
      okResponse({
        captain: makeProfile({
          ...created,
          name: "Original",
          folderPath: "/tmp/race-folder",
        }),
      }),
    );
    await vi.waitFor(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(1));
    expect(calls.map((call) => call.method)).toEqual(["POST", "PATCH"]);
    expect(calls[1]?.body).toMatchObject({
      name: "Edited",
      appearance: { color: "#222222" },
      projectId: "project-race",
      projectTitle: "Race Project",
      defaultModelSelection: { instanceId: ProviderInstanceId.make("pi"), model: "race-model" },
    });
    const local = useCaptainStore.getState().profiles.find((profile) => profile.id === created.id);
    expect(local?.name).toBe("Edited");
    expect(local?.appearance.color).toBe("#222222");
    expect(local?.folderPath).toBe("/tmp/race-folder");
  });
  it("keeps hydrated false on failed hydration and retries until the server answers", async () => {
    vi.useFakeTimers();
    try {
      useCaptainStore.setState({ profiles: [], hydrated: false });
      mockFetch.mockReset();
      mockFetch.mockRejectedValueOnce(new Error("offline"));
      await useCaptainStore.getState().hydrateFromServer();
      expect(useCaptainStore.getState().hydrated).toBe(false);
      expect(useCaptainStore.getState().profiles).toEqual([]);

      const recovered = makeProfile({ id: "recovered" });
      mockFetch.mockImplementation(async () => okResponse({ captains: [recovered] }));
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(useCaptainStore.getState().hydrated).toBe(true);
      expect(useCaptainStore.getState().profiles.map((profile) => profile.id)).toEqual([
        "recovered",
      ]);
    } finally {
      resetCaptainStoreMemory();
      vi.useRealTimers();
    }
  });

  it("applies live SSE snapshot and change events while honoring deleted tombstones", async () => {
    const encoder = new TextEncoder();
    const streamHandle: {
      controller: ReadableStreamDefaultController<Uint8Array> | null;
    } = { controller: null };
    const stream = new ReadableStream<Uint8Array>({
      start(nextController) {
        streamHandle.controller = nextController;
      },
    });
    const gone = makeProfile({ id: "gone", name: "Gone" });
    const live = makeProfile({ id: "live", name: "Live" });
    useCaptainStore.setState({ profiles: [gone], hydrated: true });
    mockFetch.mockImplementation(async (url, init) => {
      if (String(url).endsWith("/api/captains/events")) {
        return { ok: true, status: 200, body: stream } as unknown as Response;
      }
      if (init?.method === "DELETE") return okResponse(undefined, 204);
      return okResponse({ captains: [] });
    });
    useCaptainStore.getState().deleteCaptain(gone.id);
    const stop = startCaptainLiveSync();
    try {
      await vi.waitFor(() =>
        expect(
          mockFetch.mock.calls.some(([url]) => String(url).endsWith("/api/captains/events")),
        ).toBe(true),
      );
      const send = (event: string, data: unknown) => {
        streamHandle.controller?.enqueue(
          encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
        );
      };
      send("snapshot", { captains: [gone, live] });
      await vi.waitFor(() =>
        expect(useCaptainStore.getState().profiles.some((profile) => profile.id === "live")).toBe(
          true,
        ),
      );
      expect(useCaptainStore.getState().profiles.some((profile) => profile.id === "gone")).toBe(
        false,
      );

      send("change", {
        captain: {
          ...live,
          learnedLessons: [
            {
              id: "lesson-1",
              commit: "abc123",
              kind: "rule",
              path: "memory/rules.md",
              summary: "Verify every change",
              createdAt: "2026-01-01T00:00:00.000Z",
              undone: false,
            },
          ],
        },
      });
      await vi.waitFor(() => {
        const current = useCaptainStore
          .getState()
          .profiles.find((profile) => profile.id === "live");
        expect(current?.learnedLessons[0]?.text).toBe("Verify every change");
        expect(current?.learnedLessons[0]?.commit).toBe("abc123");
        expect(current?.learnedLessons[0]?.kind).toBe("rule");
        expect(current?.learnedLessons[0]?.path).toBe("memory/rules.md");
      });
      streamHandle.controller?.close();
    } finally {
      stop();
      resetCaptainStoreMemory();
    }
  });

  it("merges server lessons and archived coordinators while a local patch is in flight", async () => {
    const encoder = new TextEncoder();
    const streamHandle: {
      controller: ReadableStreamDefaultController<Uint8Array> | null;
    } = { controller: null };
    const stream = new ReadableStream<Uint8Array>({
      start(nextController) {
        streamHandle.controller = nextController;
      },
    });
    const patchDeferred: { resolve: ((response: Response) => void) | null } = {
      resolve: null,
    };
    const local = makeProfile({
      id: "sync-live",
      name: "Local Name",
      learnedLessons: [],
    });
    const serverProfile = makeProfile({
      id: local.id,
      name: "Server Name",
      learnedLessons: [
        {
          id: "lesson-server",
          text: "Server lesson",
          createdAt: "2026-01-02T00:00:00.000Z",
        },
      ],
      archivedCoordinatorIds: ["coord-old"],
    });
    useCaptainStore.setState({ profiles: [local], hydrated: true });
    mockFetch.mockImplementation((url, init) => {
      if (String(url).endsWith("/api/captains/events")) {
        return Promise.resolve({ ok: true, status: 200, body: stream } as unknown as Response);
      }
      if (init?.method === "PATCH") {
        return new Promise<Response>((resolve) => {
          patchDeferred.resolve = resolve;
        });
      }
      return Promise.resolve(okResponse({ captains: [] }));
    });
    const stop = startCaptainLiveSync();
    try {
      await vi.waitFor(() =>
        expect(
          mockFetch.mock.calls.some(([url]) => String(url).endsWith("/api/captains/events")),
        ).toBe(true),
      );
      useCaptainStore.getState().updateCaptain(local.id, { name: "Edited Locally" });
      await vi.waitFor(() =>
        expect(mockFetch.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true),
      );
      streamHandle.controller?.enqueue(
        encoder.encode(
          `event: change\ndata: ${JSON.stringify({ captain: serverProfile })}\n\n`,
        ),
      );
      await vi.waitFor(() => {
        const current = useCaptainStore
          .getState()
          .profiles.find((profile) => profile.id === local.id);
        expect(current?.learnedLessons[0]?.text).toBe("Server lesson");
        expect(current?.archivedCoordinatorIds).toEqual(["coord-old"]);
      });
      const current = useCaptainStore
        .getState()
        .profiles.find((profile) => profile.id === local.id);
      expect(current?.name).toBe("Edited Locally");
      const resolvePatch = patchDeferred.resolve;
      patchDeferred.resolve = null;
      resolvePatch?.(okResponse({ captain: serverProfile }));
      streamHandle.controller?.close();
    } finally {
      patchDeferred.resolve?.(okResponse({ captain: serverProfile }));
      stop();
      resetCaptainStoreMemory();
    }
  });

  it("rolls back an optimistic captain when the server rejects its create", async () => {
    mockFetch.mockImplementation(async (_url, init) => {
      if (init?.method === "POST") return okResponse({ error: "duplicate" }, 400);
      return okResponse({ captains: [] });
    });
    const created = useCaptainStore.getState().createCaptain({
      id: "duplicate-ghost",
      name: "Ghost",
      face: 0,
    });
    expect(
      useCaptainStore.getState().profiles.some((profile) => profile.id === created.id),
    ).toBe(true);
    await vi.waitFor(() =>
      expect(
        useCaptainStore.getState().profiles.some((profile) => profile.id === created.id),
      ).toBe(false),
    );
  });
});

describe("captainCrewData selectors and right-panel tabs", () => {
  const captain = makeProfile();
  const coordinatorRef = scopeThreadRef(
    EnvironmentId.make("env-a"),
    ThreadId.make("coord-1"),
  );

  it("builds rows with attention, model, machine and status", () => {
    const rows = buildCaptainInternalThreadRows(captain, [
      {
        environmentId: "env-a",
        id: "worker-1",
        title: "Picker review",
        modelSelection: { model: "gpt-6.3-astra", instanceId: "codex" },
        runtime: { status: "running", activityStartedAt: "2026-01-01T00:00:01.000Z" },
        latestRun: { runId: "r1", status: "running", startedAt: "2026-01-01T00:00:01.000Z", completedAt: null },
        lineage: { parentThreadId: "coord-1" },
        latestVisibleMessage: { text: "Checking the picker" },
      },
      {
        environmentId: "env-a",
        id: "worker-2",
        title: "Needs approval",
        runtime: { status: "running" },
        hasPendingApprovals: true,
        delegatedFrom: { environmentId: "env-a", threadId: "coord-1" },
      },
      {
        environmentId: "env-remote",
        id: "worker-3",
        title: "Remote task",
        runtime: { status: "completed" },
        latestRun: { runId: "r3", status: "completed", completedAt: "2026-01-01T00:05:00.000Z" },
        delegatedFrom: { environmentId: "env-a", threadId: "coord-1" },
      },
    ], {
      coordinatorRef,
      environmentLabels: new Map([
        ["env-a", "Local machine"],
        ["env-remote", "Build box"],
      ]),
    });
    expect(rows).toHaveLength(3);
    const first = rows.find((row) => row.threadId === "worker-1")!;
    expect(first.kind).toBe("local");
    expect(first.status).toBe("running");
    expect(first.active).toBe(true);
    expect(first.modelLabel).toBeTruthy();
    expect(first.machineLabel).toBe("Local machine");
    expect(first.preview).toBe("Checking the picker");
    expect(first.startedAtMs).toBe(Date.parse("2026-01-01T00:00:01.000Z"));
    const second = rows.find((row) => row.threadId === "worker-2")!;
    expect(second.needsAttention).toBe(true);
    expect(second.attentionLabel).toBe("Needs approval");
    const third = rows.find((row) => row.threadId === "worker-3")!;
    expect(third.kind).toBe("remote");
    expect(third.status).toBe("completed");
    expect(third.machineLabel).toBe("Build box");
    expect(third.remoteChild?.environmentId).toBe("env-remote");
  });

  it("selects remote delegatedFrom shells for the coordinator, internal threads and nested descendants", () => {
    const withInternal = makeProfile({
      internalThreadIds: ["int-1"],
      detachedThreadIds: ["remote-detached"],
    });
    const shells = [
      { environmentId: "env-a", id: "coord-1" },
      { environmentId: "env-a", id: "int-1" },
      {
        environmentId: "remote-env",
        id: "remote-from-coord",
        delegatedFrom: { environmentId: "env-a", threadId: "coord-1" },
      },
      {
        environmentId: "remote-env",
        id: "remote-from-internal",
        delegatedFrom: { environmentId: "env-a", threadId: "int-1" },
      },
      {
        environmentId: "remote-env",
        id: "remote-descendant",
        delegatedFrom: { environmentId: "remote-env", threadId: "remote-from-coord" },
      },
      {
        environmentId: "remote-env",
        id: "remote-detached",
        delegatedFrom: { environmentId: "env-a", threadId: "coord-1" },
      },
      {
        environmentId: "remote-env",
        id: "remote-unrelated",
        delegatedFrom: { environmentId: "env-a", threadId: "someone-else" },
      },
    ];
    const selectedIds = selectCaptainInternalShells(withInternal, shells).map((shell) => shell.id);
    expect(selectedIds).toEqual([
      "int-1",
      "remote-from-coord",
      "remote-from-internal",
      "remote-descendant",
    ]);
  });

  it("excludes archived coordinators from selected shells and crew rows", () => {
    const withArchived = makeProfile({
      coordinatorThreadId: "coord-1",
      internalThreadIds: ["worker-1", "coord-old"],
      archivedCoordinatorIds: ["coord-old", "env-a:coord-old-scoped"],
    });
    const shells = [
      { environmentId: "env-a", id: "coord-1" },
      { environmentId: "env-a", id: "coord-old" },
      { environmentId: "env-a", id: "coord-old-scoped" },
      {
        environmentId: "env-a",
        id: "worker-1",
        delegatedFrom: { environmentId: "env-a", threadId: "coord-1" },
      },
    ];
    expect(selectCaptainInternalShells(withArchived, shells).map((shell) => shell.id)).toEqual([
      "worker-1",
    ]);
    const rows = buildCaptainInternalThreadRows(withArchived, shells, {
      subagents: [
        { id: "sub-old", childThreadId: "coord-old", status: "running" },
        { id: "sub-old-scoped", childThreadId: "coord-old-scoped", status: "running" },
        { id: "sub-worker", childThreadId: "worker-1", status: "running" },
      ],
    });
    expect(rows.map((row) => row.threadId)).toEqual(["worker-1"]);
  });

  it("captures rich previews, errors, attention and remote env children", () => {
    const rows = buildCaptainInternalThreadRows(
      captain,
      [
        {
          environmentId: "env-a",
          id: "worker-long",
          title: "Long output",
          runtime: { status: "completed" },
          latestRun: { runId: "r-long", status: "completed", completedAt: "2026-01-01T00:01:00.000Z" },
          latestVisibleMessage: {
            role: "assistant",
            text: "  Finished   the audit.  " + "x".repeat(1700),
          },
          delegatedFrom: { environmentId: "env-a", threadId: "coord-1" },
        },
        {
          environmentId: "env-a",
          id: "worker-error",
          title: "Broken build",
          runtime: { status: "failed", lastError: "  tsc failed on captainCrewData.ts  " },
          latestRun: { runId: "r-err", status: "failed", completedAt: "2026-01-01T00:02:00.000Z" },
          delegatedFrom: { environmentId: "env-a", threadId: "coord-1" },
        },
        {
          environmentId: "env-a",
          id: "worker-question",
          title: "Waiting question",
          runtime: { status: "running" },
          pendingRuntimeRequest: { kind: "user_input" },
          delegatedFrom: { environmentId: "env-a", threadId: "coord-1" },
        },
      ],
      {
        coordinatorRef,
        environmentLabels: new Map([["env-a", "Local machine"]]),
        subagents: [
          {
            id: "sub-remote",
            threadId: "coord-1",
            childThreadId: null,
            remoteChild: {
              environmentId: "env-ib1",
              threadId: "remote-9",
              label: "remote-env",
              title: "Remote audit",
            },
            status: "running",
            modelSelection: { model: "deepseek-v4.1-flash", instanceId: "pi" },
            startedAt: "2026-01-01T00:00:03.000Z",
            progress: "Checking the union types",
          },
        ],
      },
    );
    const longRow = rows.find((row) => row.threadId === "worker-long")!;
    expect(longRow.preview?.startsWith("Finished the audit.")).toBe(true);
    expect(longRow.preview?.length).toBeLessThanOrEqual(1500);
    expect(longRow.preview).not.toContain("\n");
    const errorRow = rows.find((row) => row.threadId === "worker-error")!;
    expect(errorRow.status).toBe("failed");
    expect(errorRow.preview).toBe("tsc failed on captainCrewData.ts");
    const questionRow = rows.find((row) => row.threadId === "worker-question")!;
    expect(questionRow.needsAttention).toBe(true);
    expect(questionRow.attentionLabel).toBe("Needs input");
    expect(questionRow.preview).toBe("Needs input");
    const remoteRow = rows.find((row) => row.threadId === "remote-9")!;
    expect(remoteRow.kind).toBe("remote");
    expect(remoteRow.machineLabel).toBe("remote-env");
    expect(remoteRow.modelLabel).toBeTruthy();
    expect(remoteRow.status).toBe("running");
    expect(remoteRow.preview).toBe("Checking the union types");
    expect(remoteRow.remoteChild?.environmentId).toBe("env-ib1");
  });

  it("sorts attention then active then failed, completed and idle, newest first", () => {
    const rows: CaptainInternalThreadRow[] = [
      makeRow({ key: "idle", threadId: "idle", status: "idle", active: false, startedAtMs: 900 }),
      makeRow({ key: "done-old", threadId: "done-old", status: "completed", active: false, completedAtMs: 500 }),
      makeRow({ key: "done-new", threadId: "done-new", status: "completed", active: false, completedAtMs: 700 }),
      makeRow({ key: "failed", threadId: "failed", status: "failed", active: false }),
      makeRow({ key: "running-old", threadId: "running-old", status: "running", active: true, startedAtMs: 100 }),
      makeRow({ key: "running-new", threadId: "running-new", status: "running", active: true, startedAtMs: 200 }),
      makeRow({ key: "attention", threadId: "attention", status: "waiting", needsAttention: true, active: true }),
    ];
    const sorted = sortCaptainInternalThreads(rows);
    expect(sorted.map((row) => row.threadId)).toEqual([
      "attention",
      "running-new",
      "running-old",
      "failed",
      "done-new",
      "done-old",
      "idle",
    ]);
  });

  it("opens and closes local and remote internal threads as right-panel tabs", () => {
    const localRow = makeRow({ threadId: "worker-1", kind: "local" });
    openCaptainInternalThread(coordinatorRef, localRow);
    let panel = useRightPanelStore.getState().byThreadKey["env-a:coord-1"];
    expect(panel?.surfaces.map((surface) => surface.id)).toContain("thread:worker-1");
    expect(panel?.activeSurfaceId).toBe("thread:worker-1");
    expect(panel?.isOpen).toBe(true);
    const localWithPanel = buildCaptainInternalThreadRows(captain, [
      {
        environmentId: "env-a",
        id: "worker-1",
        title: "Worker One",
        lineage: { parentThreadId: "coord-1" },
      },
    ], {
      coordinatorRef,
      rightPanelByThreadKey: useRightPanelStore.getState().byThreadKey,
    });
    expect(localWithPanel[0]?.isOpenInRightPanel).toBe(true);
    closeCaptainInternalThreadTab(coordinatorRef, localRow);
    panel = useRightPanelStore.getState().byThreadKey["env-a:coord-1"];
    expect(panel?.surfaces.map((surface) => surface.id) ?? []).not.toContain("thread:worker-1");

    const remoteRow = makeRow({
      key: "env-remote:worker-3",
      kind: "remote",
      threadId: "worker-3",
      environmentId: "env-remote",
      machineLabel: "Build box",
    });
    openCaptainInternalThread(coordinatorRef, remoteRow);
    panel = useRightPanelStore.getState().byThreadKey["env-a:coord-1"];
    const remoteSurfaceId = rowRightPanelSurfaceId(coordinatorRef, remoteRow);
    expect(panel?.surfaces.map((surface) => surface.id) ?? []).toContain(remoteSurfaceId);
    expect(remoteSurfaceId.startsWith("linked-thread:")).toBe(true);
    closeCaptainInternalThreadTab(coordinatorRef, remoteRow);
    panel = useRightPanelStore.getState().byThreadKey["env-a:coord-1"];
    expect(panel?.surfaces.map((surface) => surface.id) ?? []).not.toContain(remoteSurfaceId);
  });
});

describe("captainCrewData failure lifecycle classification", () => {
  const failedRow = (overrides: Partial<CaptainInternalThreadRow> = {}) =>
    makeRow({
      key: "env-a:failed-1",
      threadId: "failed-1",
      title: "Failed worker",
      status: "failed",
      active: false,
      startedAtMs: 1_000,
      completedAtMs: null,
      ...overrides,
    });

  it("resolves the authoritative moved-on watermark from completed turns and user messages", () => {
    expect(resolveCaptainMovedOnAtMs(null)).toBeNull();
    expect(resolveCaptainMovedOnAtMs({})).toBeNull();
    expect(
      resolveCaptainMovedOnAtMs({
        latestRun: { status: "running", completedAt: "2026-01-01T00:05:00.000Z" },
      }),
    ).toBeNull();
    expect(
      resolveCaptainMovedOnAtMs({
        latestRun: { status: "completed", completedAt: "2026-01-01T00:05:00.000Z" },
      }),
    ).toBe(Date.parse("2026-01-01T00:05:00.000Z"));
    expect(
      resolveCaptainMovedOnAtMs({
        latestUserMessageAt: "2026-01-01T00:06:00.000Z",
      }),
    ).toBe(Date.parse("2026-01-01T00:06:00.000Z"));
    expect(
      resolveCaptainMovedOnAtMs({
        latestRun: { status: "completed", completedAt: "2026-01-01T00:05:00.000Z" },
        latestUserMessageAt: "2026-01-01T00:06:00.000Z",
      }),
    ).toBe(Date.parse("2026-01-01T00:06:00.000Z"));
    expect(
      resolveCaptainMovedOnAtMs({
        latestRun: { status: "completed", completedAt: "2026-01-01T00:07:00.000Z" },
        latestUserMessageAt: "2026-01-01T00:06:00.000Z",
      }),
    ).toBe(Date.parse("2026-01-01T00:07:00.000Z"));
  });

  it("ignores coordinatorShell.updatedAt when resolving the moved-on watermark", () => {
    const shell = {
      updatedAt: "2026-01-01T00:09:00.000Z",
      latestRun: { status: "completed", completedAt: "2026-01-01T00:05:00.000Z" },
    };
    expect(resolveCaptainMovedOnAtMs(shell)).toBe(Date.parse("2026-01-01T00:05:00.000Z"));
    expect(resolveCaptainMovedOnAtMs({ updatedAt: "2026-01-01T00:09:00.000Z" })).toBeNull();
  });

  it("classifies only genuine approval and input requests as live human blockers", () => {
    const approval = makeRow({
      key: "env-a:approval",
      status: "waiting",
      active: true,
      needsAttention: true,
      attentionLabel: "Needs approval",
    });
    const input = makeRow({
      key: "env-a:input",
      status: "waiting",
      active: true,
      needsAttention: true,
      attentionLabel: "Needs input",
    });
    const waiting = makeRow({
      key: "env-a:waiting",
      status: "waiting",
      active: true,
      needsAttention: true,
      attentionLabel: "Waiting",
    });
    const waitingOnWorker = makeRow({
      key: "env-a:waiting-worker",
      status: "waiting",
      active: true,
      needsAttention: true,
      attentionLabel: "Waiting on worker",
    });
    const bareFailed = failedRow({
      key: "env-a:bare-failed",
      startedAtMs: null,
      completedAtMs: null,
    });

    expect(resolveWorkerHumanRequest(approval)).toBe("approval");
    expect(resolveWorkerHumanRequest(input)).toBe("input");
    expect(resolveWorkerHumanRequest(waiting)).toBeNull();
    expect(resolveWorkerHumanRequest(waitingOnWorker)).toBeNull();
    expect(resolveWorkerHumanRequest(bareFailed)).toBeNull();
    expect(isLiveHumanBlockerRow(approval)).toBe(true);
    expect(isLiveHumanBlockerRow(input)).toBe(true);
    expect(isLiveHumanBlockerRow(waiting)).toBe(false);
    expect(isLiveHumanBlockerRow(waitingOnWorker)).toBe(false);
    expect(isLiveHumanBlockerRow(bareFailed)).toBe(false);

    const lifecycle = classifyCaptainCrewRows(
      [approval, input, waiting, waitingOnWorker, bareFailed],
      null,
    );
    expect(lifecycle.liveBlockers.map((row) => row.key)).toEqual([
      "env-a:approval",
      "env-a:input",
    ]);
    expect(lifecycle.activeWorkers.map((row) => row.key)).toEqual([
      "env-a:waiting",
      "env-a:waiting-worker",
    ]);
    expect(lifecycle.activeWaveFailures).toEqual([]);
    expect(lifecycle.historyRows.map((row) => row.key)).toEqual(["env-a:bare-failed"]);
  });

  it("retires a failed row superseded by the Captain's moved-on watermark", () => {
    const failedAtMs = Date.parse("2026-01-01T00:02:00.000Z");
    const shell = {
      latestRun: { status: "completed", completedAt: "2026-01-01T00:05:00.000Z" },
    };
    const rows = [
      failedRow({
        key: "env-a:old-failure",
        completedAtMs: failedAtMs,
        startedAtMs: failedAtMs - 1_000,
      }),
    ];
    const lifecycle = classifyCaptainCrewRows(rows, shell);
    expect(lifecycle.captainMovedOnAtMs).toBe(Date.parse("2026-01-01T00:05:00.000Z"));
    expect(lifecycle.liveBlockers).toEqual([]);
    expect(lifecycle.activeWaveFailures).toEqual([]);
    expect(lifecycle.historyRows.map((row) => row.key)).toEqual(["env-a:old-failure"]);

    const equalBoundary = classifyCaptainCrewRows(
      [failedRow({ key: "env-a:boundary", completedAtMs: Date.parse("2026-01-01T00:05:00.000Z") })],
      shell,
    );
    expect(equalBoundary.activeWaveFailures).toEqual([]);
    expect(equalBoundary.historyRows.map((row) => row.key)).toEqual(["env-a:boundary"]);
  });

  it("retires failed rows with null timestamps to history", () => {
    const rows = [
      failedRow({
        key: "env-a:no-timestamps",
        startedAtMs: null,
        completedAtMs: null,
      }),
    ];
    const lifecycle = classifyCaptainCrewRows(rows, {
      latestUserMessageAt: "2026-01-01T00:00:00.000Z",
    });
    expect(lifecycle.liveBlockers).toEqual([]);
    expect(lifecycle.activeWaveFailures).toEqual([]);
    expect(lifecycle.historyRows.map((row) => row.key)).toEqual(["env-a:no-timestamps"]);
  });

  it("keeps an unresolved current-wave failure out of live blockers while workers stay active", () => {
    const failedAtMs = Date.parse("2026-01-01T00:04:00.000Z");
    const currentFailure = failedRow({
      key: "env-a:current-failure",
      startedAtMs: failedAtMs - 1_000,
      completedAtMs: failedAtMs,
    });
    const running = makeRow({
      key: "env-a:running",
      threadId: "running",
      status: "running",
      active: true,
      startedAtMs: failedAtMs + 1_000,
    });
    const shell = {
      latestRun: { status: "completed", completedAt: "2026-01-01T00:03:00.000Z" },
      latestUserMessageAt: "2026-01-01T00:03:00.000Z",
    };
    const lifecycle = classifyCaptainCrewRows([currentFailure, running], shell);
    expect(lifecycle.captainMovedOnAtMs).toBe(Date.parse("2026-01-01T00:03:00.000Z"));
    expect(lifecycle.liveBlockers).toEqual([]);
    expect(lifecycle.activeWaveFailures.map((row) => row.key)).toEqual([
      "env-a:current-failure",
    ]);
    expect(lifecycle.activeWorkers.map((row) => row.key)).toEqual(["env-a:running"]);
    expect(lifecycle.historyRows).toEqual([]);
  });

  it("retires a current-wave failure once a newer Captain turn or user message arrives", () => {
    const failedAtMs = Date.parse("2026-01-01T00:04:00.000Z");
    const rows = [
      failedRow({
        key: "env-a:current-failure",
        completedAtMs: failedAtMs,
        startedAtMs: failedAtMs - 1_000,
      }),
    ];
    const afterCompletedTurn = classifyCaptainCrewRows(rows, {
      latestRun: { status: "completed", completedAt: "2026-01-01T00:05:00.000Z" },
    });
    expect(afterCompletedTurn.activeWaveFailures).toEqual([]);
    expect(afterCompletedTurn.historyRows.map((row) => row.key)).toEqual([
      "env-a:current-failure",
    ]);

    const afterUserMessage = classifyCaptainCrewRows(rows, {
      latestRun: { status: "completed", completedAt: "2026-01-01T00:03:00.000Z" },
      latestUserMessageAt: "2026-01-01T00:05:00.000Z",
    });
    expect(afterUserMessage.activeWaveFailures).toEqual([]);
    expect(afterUserMessage.historyRows.map((row) => row.key)).toEqual([
      "env-a:current-failure",
    ]);
  });
});

describe("captainSendHook prompt preparation", () => {
  it("binds a kickoff charter on first turn and passes follow-ups raw", () => {
    const captain = makeProfile();
    const first = prepareCaptainOutboundPrompt({
      captain,
      userText: "Fix the bug",
      isFirstTurn: true,
    });
    expect(first).toContain("[Captain kickoff]");
    expect(first).toContain("Astra");
    expect(first).toContain("Fix the bug");

    const followUp = prepareCaptainOutboundPrompt({
      captain,
      userText: "  raw   follow up  ",
      isFirstTurn: false,
    });
    expect(followUp).toBe("  raw   follow up  ");
    expect(shouldSkipSteerForCaptain(captain)).toBe(true);
    expect(shouldSkipSteerForCaptain(captain, false)).toBe(true);
    expect(shouldSkipSteerForCaptain(captain, true)).toBe(false);
    expect(shouldSkipSteerForCaptain(null)).toBe(false);
    expect(
      captainSupportsNonDestructiveSteering({
        thread: { id: "coord-1", activeProviderThreadId: "pt-1" },
        runs: [{ status: "running", providerThreadId: "pt-1" }],
        providerThreads: [{ id: "pt-1", appThreadId: "coord-1", providerSessionId: "ps-1" }],
        providerSessions: [
          {
            id: "ps-1",
            status: "ready",
            capabilities: { turns: { supportsActiveSteering: true } },
          },
        ],
      }),
    ).toBe(true);
    expect(
      captainSupportsNonDestructiveSteering({
        thread: { id: "coord-1", activeProviderThreadId: "pt-1" },
        runs: [{ status: "running", providerThreadId: "pt-1" }],
        providerThreads: [{ id: "pt-1", appThreadId: "coord-1", providerSessionId: "ps-1" }],
        providerSessions: [
          {
            id: "ps-1",
            status: "ready",
            capabilities: {
              turns: { supportsActiveSteering: true, activeSteeringInterruptsTools: true },
            },
          },
        ],
      }),
    ).toBe(false);
  });

  it("answers /status and /estado locally and writes local notes", () => {
    const captain = makeProfile();
    const rows = [
      makeRow({ threadId: "worker-1", title: "Picker review", status: "running", active: true }),
      makeRow({ threadId: "worker-2", title: "Build check", status: "failed", active: false }),
    ];
    const status = prepareCaptainOutboundPrompt({
      captain,
      userText: "/status",
      isFirstTurn: false,
      rows,
    });
    expect(status).toBeNull();
    expect(captain.localNotes).toContain("Astra status");
    expect(captain.localNotes).toContain("Picker review: running");
    expect(captain.localNotes).toContain("Build check: failed");

    const estado = prepareCaptainOutboundPrompt({
      captain,
      userText: "/estado picker",
      isFirstTurn: false,
      rows,
    });
    expect(estado).toBeNull();
    expect(captain.localNotes).toContain("Picker review");
    expect(captain.localNotes).not.toContain("Build check");
    expect(formatCaptainStatusSnapshot(captain, rows, "missing")).toContain("No workers match");
  });

  it("only suppresses silent responses and their streaming prefixes outside human turns", () => {
    for (const [text, streaming] of [
      ["[no_reply_needed]", false],
      ["[no_reply_", true],
    ] as const) {
      expect(shouldHideCaptainReply(text, streaming, true)).toBe(false);
      expect(shouldHideCaptainReply(text, streaming, false)).toBe(true);
    }
    expect(shouldHideCaptainReply("Done", false, false)).toBe(false);
  });

  it("keeps long foreground waits out of the fallback charter workflow", () => {
    expect(buildCaptainCharter(makeProfile())).toContain(
      "Never run foreground sleep, polling loops, or commands that may block for more than 30 seconds",
    );
  });

  it("detects hidden internal messages, silent replies and mentioned threads", () => {
    expect(isHiddenCaptainInternalMessage("[Captain internal report] done")).toBe(true);
    expect(isHiddenCaptainInternalMessage("  [Captain kickoff] hello")).toBe(true);
    expect(isHiddenCaptainInternalMessage("Normal user text")).toBe(false);
    const charterMessage =
      "[Captain charter]\n[Captain kickoff]\nYou are Astra.\n[/Captain charter]\n\nUser request:\nFix the bug";
    expect(isHiddenCaptainInternalMessage(charterMessage)).toBe(false);
    expect(stripCaptainCharterPrefix(charterMessage)).toBe("Fix the bug");
    const withPending =
      "[Captain charter]\n[Captain kickoff]\nYou are Astra.\n[/Captain charter]\n\n[Captain pending updates]\nWorker done\n[/Captain pending updates]\n\nUser request:\nShip it";
    expect(isHiddenCaptainInternalMessage(withPending)).toBe(false);
    expect(stripCaptainCharterPrefix(withPending)).toBe("Ship it");
    expect(stripCaptainCharterPrefix("Plain user text")).toBe("Plain user text");
    expect(isSilentCaptainReply("")).toBe(true);
    expect(isSilentCaptainReply("   \n ")).toBe(true);
    expect(isSilentCaptainReply("[no_reply_needed]")).toBe(true);
    expect(isSilentCaptainReply("[no_reply_needed].")).toBe(true);
    expect(
      isSilentCaptainReply(
        '[no_reply_needed]\nuser\n<USER_REQUEST>\nDelegated task "W2" [completed]\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-31T14:43:29-05:00.\n</ADDITIONAL_METADATA>',
      ),
    ).toBe(true);
    expect(isSilentCaptainReply("[no_reply_needed]\nActual user update here")).toBe(false);
    expect(isSilentCaptainReply("Here is the result")).toBe(false);

    const rows = [
      makeRow({ threadId: "worker-1", key: "env-a:worker-1", title: "Picker review" }),
      makeRow({ threadId: "worker-2", key: "env-a:worker-2", title: "Build check" }),
    ];
    expect(
      extractMentionedInternalThreadIds("See Build check then worker-1", rows),
    ).toEqual(["worker-2", "worker-1"]);
    expect(extractMentionedInternalThreadIds("No mentions", rows)).toEqual([]);
  });
});

describe("captainProactive transitions and coalescing", () => {
  it("emits transitions for completed, failed and attention changes only", () => {
    const prev = new Map<string, CaptainInternalThreadRow>([
      ["env-a:a", makeRow({ key: "env-a:a", threadId: "a", status: "running", active: true })],
      ["env-a:b", makeRow({ key: "env-a:b", threadId: "b", status: "running", active: true })],
      ["env-a:c", makeRow({ key: "env-a:c", threadId: "c", status: "running", active: true })],
      ["env-a:d", makeRow({ key: "env-a:d", threadId: "d", status: "completed", active: false })],
    ]);
    const current = [
      makeRow({ key: "env-a:a", threadId: "a", title: "A", status: "completed", active: false }),
      makeRow({ key: "env-a:b", threadId: "b", title: "B", status: "failed", active: false }),
      makeRow({
        key: "env-a:c",
        threadId: "c",
        title: "C",
        status: "waiting",
        active: true,
        needsAttention: true,
        attentionLabel: "Waiting",
      }),
      makeRow({ key: "env-a:d", threadId: "d", title: "D", status: "completed", active: false }),
      makeRow({ key: "env-a:new", threadId: "new", title: "New", status: "running", active: true }),
    ];
    const reports = diffCaptainThreadTransitions(prev, current);
    expect(reports.map((report) => [report.threadId, report.kind])).toEqual([
      ["a", "completed"],
      ["b", "failed"],
      ["c", "waiting"],
    ]);
  });

  it("coalesces local reports into one wake batch and formats a message", () => {
    const captain = makeProfile({ name: "Astra" });
    const coalescer = createCaptainWakeCoalescer({ captainId: captain.id, captainName: captain.name });
    expect(coalescer.flush(captain)).toEqual({ action: "sleep" });
    coalescer.record({
      threadId: "a",
      title: "Worker A",
      from: "running",
      to: "completed",
      kind: "completed",
    });
    coalescer.record({
      threadId: "b",
      title: "Worker B",
      from: "running",
      to: "waiting",
      kind: "waiting",
      attentionLabel: "Waiting",
    });
    const decision = coalescer.flush(captain);
    expect(decision.action).toBe("wake");
    if (decision.action !== "wake") return;
    expect(decision.batch.reports).toHaveLength(2);
    expect(decision.batch.message).toContain("[Captain internal report]");
    expect(decision.batch.message).toContain("Worker A");
    expect(decision.batch.message).toContain("Worker B");
    expect(decision.batch.message).toContain("[no_reply_needed]");
  });

  it("propagates rich previews in worker report messages and stall inputs", () => {
    const captain = makeProfile({ name: "Astra" });
    const message = formatCaptainWorkerReportMessage(captain, [
      {
        threadId: "worker-1",
        title: "Picker review",
        kind: "completed",
        from: "running",
        to: "completed",
        attentionLabel: "Needs approval",
        preview: "Fixed the picker layout and verified the tests.",
      },
    ]);
    expect(message).toContain("[Captain internal report]");
    expect(message).toContain("[worker-1]");
    expect(message).toContain("Needs approval");
    expect(message).toContain("Fixed the picker layout and verified the tests.");

    const now = Date.now();
    const workers = buildCaptainStallWorkerInputs(
      [
        makeRow({
          threadId: "active-1",
          status: "running",
          active: true,
          startedAtMs: now - 60_000,
          preview: "Working",
        }),
        makeRow({
          threadId: "failed-recent",
          status: "failed",
          active: false,
          completedAtMs: now - 30_000,
          preview: "Build failed",
        }),
        makeRow({
          threadId: "failed-old",
          status: "failed",
          active: false,
          completedAtMs: now - 24 * 60 * 60_000,
        }),
        makeRow({
          threadId: "failed-no-timestamp",
          status: "failed",
          active: false,
          startedAtMs: null,
          completedAtMs: null,
        }),
        makeRow({
          threadId: "done-1",
          status: "completed",
          active: false,
          completedAtMs: now - 10_000,
        }),
      ],
      now,
    );
    expect(workers.map((worker) => worker.threadId)).toEqual(["active-1", "failed-recent"]);
    expect(workers[0]?.preview).toBe("Working");
    expect(workers[0]?.updatedAtMs).toBe(now - 60_000);
    // Active worker with null timestamps must not fabricate Date.now() as updatedAtMs.
    const activeNoTimestamp = buildCaptainStallWorkerInputs(
      [
        makeRow({
          threadId: "active-no-ts",
          status: "running",
          active: true,
          startedAtMs: null,
          completedAtMs: null,
        }),
      ],
      now,
    );
    expect(activeNoTimestamp).toHaveLength(1);
    expect(activeNoTimestamp[0]?.updatedAtMs).toBeUndefined();
  });

  it("normalizes server wake and sleep responses", () => {
    const captain = makeProfile({ name: "Astra" });
    const fallback = {
      threadId: "w",
      title: "Worker",
      from: "running" as const,
      to: "completed" as const,
      kind: "completed" as const,
    };
    const wake = normalizeCaptainReportDecision({ action: "wake", batch: {} }, captain, fallback);
    expect(wake.action).toBe("wake");
    const sleep = normalizeCaptainReportDecision({ action: "sleep", retryAt: 10 }, captain, fallback);
    expect(sleep).toEqual({ action: "sleep", retryAt: 10 });
    const batch = buildCaptainWakeBatch(captain, [fallback]);
    expect(batch.summary).toContain("Worker completed");
  });
});

describe("companionAvatars", () => {
  it("exports a non-empty companion roster and palette and renders cleanly", () => {
    expect(CAPTAIN_COMPANION_NAMES.length).toBeGreaterThan(0);
    expect(CAPTAIN_PAINTS.length).toBeGreaterThan(0);
    expect(defaultCaptainAppearance(3)).toEqual({ family: 2, mark: 3, paint: 3 });
    expect(normalizeCaptainAppearance({ color: "#a1b2c3" }, 2)).toMatchObject({
      family: 2,
      mark: 2,
      paint: 2,
      color: "#a1b2c3",
    });
    expect(normalizeCaptainAppearance({ color: "red" }, 2)).not.toHaveProperty("color");
  });

  it("renders CompanionAvatar without throwing", () => {
    const html = renderToStaticMarkup(
      createElement(CompanionAvatar, {
        face: 2,
        appearance: { paint: 4, color: "#e6ba70" },
        size: 48,
        status: "working",
      }),
    );
    expect(html.length).toBeGreaterThan(0);
  });

  it("stays compatible with the extended 26-color square palette", () => {
    expect(CAPTAIN_PAINTS.length).toBeGreaterThanOrEqual(26);
    const legacyColors = CAPTAIN_PAINTS.slice(0, CAPTAIN_PAINT_COUNT).map((color) =>
      color.toLowerCase(),
    );
    const profiles = legacyColors.map((color, index) =>
      makeProfile({
        id: `legacy-${index}`,
        face: index % 8,
        appearance: { family: 2, mark: index % 8, paint: index % CAPTAIN_PAINT_COUNT, color },
      }),
    );
    const next = pickNextCompanionIdentity(profiles, () => 0);
    expect(legacyColors).not.toContain(next.appearance.color?.toLowerCase());
    expect(CAPTAIN_PAINTS).toContain(next.appearance.color as (typeof CAPTAIN_PAINTS)[number]);
    const colorIndex = CAPTAIN_PAINTS.findIndex(
      (color) => color.toLowerCase() === next.appearance.color?.toLowerCase(),
    );
    expect(colorIndex).toBeGreaterThanOrEqual(CAPTAIN_PAINT_COUNT);
    expect(next.appearance.paint).toBe(colorIndex % CAPTAIN_PAINT_COUNT);
    const lastColor = CAPTAIN_PAINTS[CAPTAIN_PAINTS.length - 1]!;
    const html = renderToStaticMarkup(
      createElement(CompanionAvatar, {
        face: 7,
        appearance: { paint: CAPTAIN_PAINTS.length - 1, color: lastColor },
        size: 48,
        status: "idle",
      }),
    );
    expect(html).toContain("companion-avatar");
    expect(html.toLowerCase()).toContain(lastColor.toLowerCase());
  });
});

describe("CaptainQueuedMessages outline safety", () => {
  it("reads queued user runs from ThreadOutline without turnItems and hides internal wakes", () => {
    // ThreadOutline has runs and messages, never turnItems.
    const outlineProjection = {
      runs: [
        { id: "run-2", status: "queued", ordinal: 2, queuePosition: 2, userMessageId: "msg-2" },
        { id: "run-1", status: "queued", ordinal: 3, queuePosition: 1, userMessageId: "msg-1" },
        { id: "run-3", status: "queued", ordinal: 4, queuePosition: 3, userMessageId: "msg-3" },
        { id: "run-done", status: "completed", ordinal: 1, userMessageId: "msg-0" },
      ],
      messages: [
        { id: "msg-1", text: "First follow-up", createdBy: "user", creationSource: "web", attachments: [] },
        {
          id: "msg-2",
          text: "[Captain internal report]\nWorker done",
          createdBy: "system",
          creationSource: "server",
          attachments: [],
        },
        {
          id: "msg-3",
          text: "Guest attributed text",
          createdBy: "agent",
          creationSource: "server",
          context: { guest: { text: "Guest bubble" } },
          attachments: [],
        },
      ],
    } as never;

    const queued = selectCaptainQueuedRuns(outlineProjection);
    expect(queued.map((entry) => entry.message?.id)).toEqual(["msg-1", "msg-2", "msg-3"]);
    const visible = queued.filter(
      (entry) => entry.message !== undefined && !isHiddenCaptainUserMessage(entry.message),
    );
    expect(visible.map((entry) => entry.text)).toEqual(["First follow-up", "Guest bubble"]);
    expect(selectCaptainQueuedRuns(null)).toEqual([]);
  });
});

describe("Captain folders", () => {
  it("normalizes server groups and discovers folders without local metadata", () => {
    const profile = normalizeCaptainProfile(makeProfile({ group: "  Infra " }))!;
    expect(profile.group).toBe("Infra");
    expect(normalizeCaptainProfile(makeProfile({ group: "  " }))?.group).toBeNull();
    useCaptainStore.getState().replaceProfiles([profile]);
    expect(captainGroups(useCaptainStore.getState())).toMatchObject([{ name: "Infra" }]);
  });

  it("reorders and moves together, patching only changed profiles", async () => {
    const store = useCaptainStore.getState();
    store.replaceProfiles(["a", "b", "c"].map((id, order) => makeProfile({ id, order })));
    store.reorderCaptains(["b", "a", "c"], { b: "Infra" });
    expect(
      useCaptainStore.getState().profiles.map((p) => [p.id, p.order, p.group ?? null]),
    ).toEqual([
      ["b", 0, "Infra"],
      ["a", 1, null],
      ["c", 2, null],
    ]);
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(
      mockFetch.mock.calls.map(([url, init]) => [
        String(url).split("/").pop(),
        init.method,
        JSON.parse(init.body),
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["b", "PATCH", expect.objectContaining({ order: 0, group: "Infra" })],
        ["a", "PATCH", expect.objectContaining({ order: 1 })],
      ]),
    );
  });

  it("persists empty folders and collapse state, ignoring duplicate names", () => {
    const store = useCaptainStore.getState();
    store.createCaptainGroup("  Design ");
    store.createCaptainGroup("design");
    store.toggleCaptainGroupCollapsed("Design");
    expect(JSON.parse(captainStorageSnapshot()!).state.groups).toMatchObject([
      { name: "Design", collapsed: true },
    ]);
    store.toggleCaptainGroupCollapsed("Design");
    expect(useCaptainStore.getState().groups[0]?.collapsed).toBe(false);
  });

  it("moves members, renames their folder and ungroups without deleting them", async () => {
    const store = useCaptainStore.getState();
    store.replaceProfiles([makeProfile({ id: "a" }), makeProfile({ id: "b", order: 1 })]);
    store.createCaptainGroup("Tools");
    store.moveCaptainToGroup("a", "Tools");
    store.moveCaptainToGroup("b", "Tools");
    store.renameCaptainGroup("Tools", " Platform ");
    expect(useCaptainStore.getState().profiles.map((p) => p.group)).toEqual([
      "Platform",
      "Platform",
    ]);
    store.deleteCaptainGroup("Platform");
    expect(captainGroups(useCaptainStore.getState())).toEqual([]);
    expect(useCaptainStore.getState().profiles.map((p) => [p.id, p.group])).toEqual([
      ["a", null],
      ["b", null],
    ]);
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(6));
    for (const id of ["a", "b"]) {
      expect(
        mockFetch.mock.calls
          .filter(([url]) => String(url).endsWith("/" + id))
          .map(([, init]) => JSON.parse(init.body).group),
      ).toEqual(["Tools", "Platform", null]);
    }
  });
});

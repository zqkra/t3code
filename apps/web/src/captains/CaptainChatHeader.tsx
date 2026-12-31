import { resolveThreadRequest } from "@t3tools/client-runtime/state/thread-status";
import { CaptainIndicator } from "./CaptainInlineThreadCards";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Button } from "../components/ui/button";
import { WorkspaceGlyph } from "../components/ui/WorkspaceGlyph";
import { useScratchProject } from "../hooks/useScratchProject";
import { useProject, useQuietThreadShell } from "../state/entities";
import {
  openCaptainInternalThread,
  resolveWorkerHumanRequest,
  useCaptainCrewLifecycle,
  resolveCaptainThreadStatus,
} from "./captainCrewData";
import {
  findCaptainByThread,
  openEditCaptainDialog,
  pickNextCompanionIdentity,
  resolveCaptainCoordinatorRef,
  useCaptainStore,
} from "./captainStore";
import type { CaptainProfile } from "./captainTypes";
import {
  CAPTAIN_COMPANION_NAMES,
  CompanionAvatar,
  randomCaptainAppearance,
} from "./companionAvatars";

interface HeaderProps {
  readonly captain: CaptainProfile | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly projectId: string | null;
  readonly projectTitle: string | null;
  readonly onOpenCrewPanel?: (() => void) | undefined;
}

export function CaptainChatHeader(props: HeaderProps) {
  if (props.captain) return <Identity {...props} captain={props.captain} />;
  return props.threadRef ? <Promote {...props} threadRef={props.threadRef} /> : null;
}

function Promote({
  threadRef,
  projectId,
  projectTitle,
}: HeaderProps & { threadRef: ScopedThreadRef }) {
  const shell = useQuietThreadShell(threadRef);
  const hydrated = useCaptainStore((state) => state.hydrated);
  const owner = useCaptainStore((state) =>
    findCaptainByThread(state.profiles, threadRef.environmentId, threadRef.threadId),
  );
  const resolvedId = shell?.projectId ?? projectId;
  const { scratchWorkspaceRootFor } = useScratchProject();
  const project = useProject(
    resolvedId ? scopeProjectRef(threadRef.environmentId, ProjectId.make(resolvedId)) : null,
  );
  if (!hydrated || owner) return null;
  function promote() {
    const store = useCaptainStore.getState();
    if (!store.hydrated) return;
    if (findCaptainByThread(store.profiles, threadRef.environmentId, threadRef.threadId)) return;
    const scratch =
      project && isScratchProject(project, scratchWorkspaceRootFor(threadRef.environmentId));
    const title = scratch
      ? ""
      : project?.title.trim() || (resolvedId === projectId ? projectTitle?.trim() : "") || "";
    const identity = pickNextCompanionIdentity(store.profiles);
    store.createCaptain({
      ...identity,
      appearance: randomCaptainAppearance(identity.appearance, store.profiles),
      name: shell?.title?.trim() || title || CAPTAIN_COMPANION_NAMES[identity.face] || "Captain",
      environmentId: threadRef.environmentId,
      defaultModelSelection: shell?.modelSelection ?? null,
      coordinatorThreadId: threadRef.threadId,
      projectId: scratch ? "" : (resolvedId ?? ""),
      projectTitle: title,
      folderPath: shell?.worktreePath ?? project?.workspaceRoot ?? "",
    });
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      title="Promote to Captain"
      aria-label="Promote to Captain"
      className="shrink-0 text-muted-foreground hover:text-foreground focus-visible:text-foreground"
      onClick={promote}
    >
      <WorkspaceGlyph mark="activity" />
    </Button>
  );
}

function Identity({
  captain,
  threadRef,
  projectTitle,
  onOpenCrewPanel,
}: HeaderProps & { captain: CaptainProfile }) {
  const ref = threadRef ?? resolveCaptainCoordinatorRef(captain);
  const { rows, liveBlockers, activeWorkers, activeWaveFailures } = useCaptainCrewLifecycle(
    captain,
    ref,
    { includeRightPanel: false },
  );
  const coordinator = useQuietThreadShell(ref);
  const state = coordinator && resolveCaptainThreadStatus(coordinator);
  const active = activeWorkers[0];
  const attention = liveBlockers[0];
  const request =
    (coordinator && resolveThreadRequest(coordinator)) ||
    (attention && resolveWorkerHumanRequest(attention));
  const working =
    active ||
    coordinator?.remoteWorking ||
    coordinator?.runningSubagentCount ||
    (state && state !== "idle" && state !== "completed" && state !== "failed");
  const indicator = request || (working ? "working" : null);
  const first = attention ?? active ?? activeWaveFailures[0] ?? rows[0];
  const status =
    request === "approval" ? "Needs approval" : request ? "Needs input" : working ? "Working" : "";
  const summary = [`${rows.length} internal thread${rows.length === 1 ? "" : "s"}`, status]
    .filter(Boolean)
    .join(", ");
  const context = [projectTitle || captain.projectTitle, captain.folderPath]
    .filter(Boolean)
    .join("\n");
  return (
    <div data-captains="" className="t3-captains-header">
      <button
        type="button"
        className="t3-captains-name"
        title={[`Edit Captain ${captain.name}`, context].filter(Boolean).join("\n")}
        aria-label={`Edit Captain ${captain.name}`}
        onClick={() => openEditCaptainDialog(captain.id)}
      >
        <CompanionAvatar
          face={captain.face}
          appearance={captain.appearance}
          size={16}
          status={request ? "attention" : working ? "working" : "idle"}
        />
        <span className="t3-captains-title" dir="auto">
          {captain.name}
        </span>
      </button>
      {first && (ref || onOpenCrewPanel) ? (
        <button
          type="button"
          className="t3-captains-count"
          title={summary}
          aria-label={`Open ${summary}`}
          onClick={() => {
            if (onOpenCrewPanel) onOpenCrewPanel();
            else if (ref) openCaptainInternalThread(ref, first);
          }}
        >
          {indicator ? <CaptainIndicator status={indicator} /> : <WorkspaceGlyph mark="right" />}
          {rows.length}
        </button>
      ) : indicator ? (
        <CaptainIndicator status={indicator} />
      ) : null}
    </div>
  );
}

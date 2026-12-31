import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  hasUnseenCompletion,
  resolveThreadRequest,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  DndContext,
  PointerSensor,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  CheckIcon,
  ChevronRightIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  PencilIcon,
  Trash2Icon,
} from "lucide-react";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../components/ui/menu";

import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { useUiStateStore } from "../uiStateStore";
import { CaptainIndicator } from "./CaptainInlineThreadCards";
import { RelativeTimeLabel } from "../components/sidebar/SidebarThreadRow";
import { useComposerDraftStore } from "../composerDraftStore";
import { toastManager } from "../components/ui/toast";
import { WorkspaceGlyph } from "../components/ui/WorkspaceGlyph";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { cn, isMacPlatform } from "../lib/utils";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { selectPendingBackgroundTasks } from "../components/chat/threadSelections";
import { getCoordinatorWork } from "./captainStatusLabel";
import { useQuietThreadShells, useThreadStructureValue } from "../state/entities";
import { CaptainStudioDialog, useOpenCaptain } from "./CaptainStudioDialog";
import {
  buildCaptainInternalThreadRows,
  classifyCaptainCrewRows,
  resolveCaptainThreadStatus,
  resolveWorkerHumanRequest,
} from "./captainCrewData";
import {
  captainGroups,
  hydrateCaptainStore,
  openCreateCaptainDialog,
  openEditCaptainDialog,
  useCaptainStore,
  useCaptains,
} from "./captainStore";
import type { CaptainGroupMeta, CaptainProfile } from "./captainTypes";
import { CompanionAvatar, type CompanionAvatarStatus } from "./companionAvatars";

type QuietThreadShell = ReturnType<typeof useQuietThreadShells>[number];

const selectSubagents = (structure: ThreadStructure | null) => structure?.subagents;

function shellKey(environmentId: string, id: string) {
  return environmentId ? environmentId + ":" + id : id;
}

function indexShells(shells: readonly QuietThreadShell[]) {
  const byId = new Map<string, QuietThreadShell>();
  const children = new Map<string, QuietThreadShell[]>();
  function link(key: string, shell: QuietThreadShell) {
    const siblings = children.get(key);
    if (siblings) siblings.push(shell);
    else children.set(key, [shell]);
  }
  for (const shell of shells) {
    // Legacy profiles have no machine binding. Preserve first-match lookup for them.
    if (!byId.has(shell.id)) byId.set(shell.id, shell);
    byId.set(shellKey(shell.environmentId, shell.id), shell);
    const parent = shell.lineage?.parentThreadId;
    if (parent) link(shellKey(shell.environmentId, parent), shell);
    const source = shell.delegatedFrom;
    if (source) link(shellKey(source.environmentId, source.threadId), shell);
  }
  return { byId, children };
}

// Bound each Captain's lifecycle calculation to its indexed descendants.
function crewFor(captain: CaptainProfile, index: ReturnType<typeof indexShells>) {
  const { byId, children } = index;
  const excluded = new Set([
    ...(captain.detachedThreadIds ?? []),
    ...(captain.archivedCoordinatorIds ?? []),
  ]);
  const crew = new Set<QuietThreadShell>();
  const queue: string[] = [];
  function attach(shell: QuietThreadShell) {
    const key = shellKey(shell.environmentId, shell.id);
    if (crew.has(shell) || excluded.has(shell.id) || excluded.has(key)) return;
    if (shell.id === captain.coordinatorThreadId) return;
    crew.add(shell);
    queue.push(key);
  }
  const root = captain.coordinatorThreadId;
  const machine = captain.environmentId || byId.get(root)?.environmentId || "";
  if (root) queue.push(shellKey(machine, root));
  for (const id of captain.internalThreadIds) {
    const key = shellKey(machine, id);
    if (excluded.has(id) || excluded.has(key)) continue;
    const shell = byId.get(key) ?? byId.get(id);
    if (shell) attach(shell);
    else queue.push(key);
  }
  let cursor = 0;
  for (let depth = 0; depth < 8 && cursor < queue.length; depth++) {
    const end = queue.length;
    while (cursor < end) children.get(queue[cursor++]!)?.forEach(attach);
  }
  return Array.from(crew);
}

function isWorking(shell?: QuietThreadShell) {
  if (!shell) return false;
  if (shell.remoteWorking || shell.runningSubagentCount) return true;
  const state = resolveCaptainThreadStatus(shell);
  return state !== "idle" && state !== "failed" && state !== "completed";
}

// Only mount the draft subscription while a legacy or optimistic binding is incomplete.
function RecoverBindings({
  captains,
  byId,
}: {
  captains: readonly CaptainProfile[];
  byId: ReadonlyMap<string, QuietThreadShell>;
}) {
  const drafts = useComposerDraftStore((state) => state.draftThreadsByThreadKey);
  useEffect(() => {
    const entries = new Map<string, [string, string]>();
    for (const [id, draft] of Object.entries(drafts)) {
      const entry: [string, string] = [id, draft.environmentId];
      if (!entries.has(draft.threadId)) entries.set(draft.threadId, entry);
      entries.set(shellKey(draft.environmentId, draft.threadId), entry);
    }
    for (const captain of captains) {
      const entry = entries.get(shellKey(captain.environmentId, captain.coordinatorThreadId));
      const environmentId = entry?.[1] ?? byId.get(captain.coordinatorThreadId)?.environmentId;
      if (!environmentId || (!entry && captain.environmentId)) continue;
      useCaptainStore.getState().upsertCaptain({
        ...captain,
        environmentId,
        draftId: entry?.[0] ?? captain.draftId,
      });
    }
  }, [captains, byId, drafts]);
  return null;
}

type GroupEdit = { rename?: string; captainId?: string };

function focusGroupInput(input: HTMLInputElement | null) {
  input?.focus();
  input?.select();
}

function GroupInput({
  edit,
  groups,
  close,
}: {
  edit: GroupEdit;
  groups: CaptainGroupMeta[];
  close: () => void;
}) {
  return (
    <div className="flex h-[34px] items-center gap-2 rounded-lg bg-sidebar-row-hover px-2">
      <FolderIcon className="size-4 shrink-0 text-sidebar-muted-foreground" />
      <input
        ref={focusGroupInput}
        className="min-w-0 flex-1 bg-transparent text-sm outline-none"
        aria-label={edit.rename ? "Rename group" : "New group name"}
        maxLength={64}
        placeholder="Group name"
        defaultValue={edit.rename ?? ""}
        onBlur={close}
        onInput={(event) => event.currentTarget.setCustomValidity("")}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") return close();
          if (event.key !== "Enter") return;
          event.preventDefault();
          const name = event.currentTarget.value.trim();
          const duplicate = groups.find((g) => g.name.toLowerCase() === name.toLowerCase());
          if (!name || (duplicate && duplicate.name !== edit.rename && !edit.captainId)) {
            event.currentTarget.setCustomValidity(
              !name ? "Enter a group name" : "Group already exists",
            );
            event.currentTarget.reportValidity();
            return;
          }
          const store = useCaptainStore.getState();
          if (edit.rename) store.renameCaptainGroup(edit.rename, name);
          else store.createCaptainGroup(name);
          if (edit.captainId) store.moveCaptainToGroup(edit.captainId, name);
          close();
        }}
      />
    </div>
  );
}

function RowMenu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Menu>
      <MenuTrigger
        aria-label={label}
        title={label}
        className="t3-captains-edit absolute end-1 grid size-7 place-items-center rounded-md"
      >
        <WorkspaceGlyph mark="more" />
      </MenuTrigger>
      <MenuPopup align="end" finalFocus={false}>
        {children}
      </MenuPopup>
    </Menu>
  );
}

function GroupTarget({ group, children }: { group: CaptainGroupMeta | null; children: ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({
    id: group ? "folder:" + group.id : "ungrouped",
    data: { group: group?.name ?? null },
  });
  return (
    <div
      ref={setNodeRef}
      data-sidebar-row={group?.id}
      data-drop={isOver}
      className="t3-captains-folder relative flex h-8 items-center rounded-lg text-sidebar-muted-foreground hover:bg-sidebar-row-hover focus-within:bg-sidebar-row-hover"
    >
      {children}
    </div>
  );
}

function SortableCaptain({
  captain,
  groups,
  active,
  opening,
  open,
  createGroup,
  children,
}: {
  captain: CaptainProfile;
  groups: CaptainGroupMeta[];
  active: boolean;
  opening: boolean;
  open: () => void;
  createGroup: () => void;
  children: ReactNode;
}) {
  const {
    setNodeRef,
    listeners,
    transform,
    transition,
    isDragging,
    isOver,
    active: drag,
  } = useSortable({
    id: "captain:" + captain.id,
    data: { captainId: captain.id, group: captain.group ?? null },
  });
  const move = (name: string | null) =>
    useCaptainStore.getState().moveCaptainToGroup(captain.id, name);
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      data-sidebar-row={"captain-" + captain.id}
      data-dragging={isDragging}
      data-drop={isOver && !isDragging && drag?.data.current?.group !== (captain.group ?? null)}
      aria-current={active ? "page" : undefined}
      className={cn(
        "group/captain t3-captains-sortable relative flex h-[34px] items-center rounded-lg",
        active
          ? "bg-sidebar-row-active"
          : "hover:bg-sidebar-row-hover focus-within:bg-sidebar-row-hover",
      )}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.querySelector<HTMLButtonElement>(".t3-captains-edit")?.click();
      }}
    >
      <button
        {...listeners}
        type="button"
        onClick={open}
        aria-busy={opening}
        aria-current={active ? "page" : undefined}
        className={cn(
          "flex size-full min-w-0 items-center gap-2.5 rounded-lg pe-2 text-start text-sm outline-offset-[-2px]",
          captain.group ? "ps-7" : "ps-2",
        )}
      >
        {children}
      </button>
      <RowMenu label={"Options for " + captain.name}>
        <MenuItem onClick={() => openEditCaptainDialog(captain.id)}>
          <PencilIcon />
          Edit Captain
        </MenuItem>
        <MenuSub>
          <MenuSubTrigger>
            <FolderIcon />
            Move to group
          </MenuSubTrigger>
          <MenuSubPopup>
            {groups.map((group) => (
              <MenuItem key={group.id} onClick={() => move(group.name)}>
                <span className="max-w-48 truncate">{group.name}</span>
                {group.name.toLowerCase() === captain.group?.toLowerCase() && (
                  <CheckIcon className="ms-auto" />
                )}
              </MenuItem>
            ))}
            {captain.group && <MenuItem onClick={() => move(null)}>Remove from group</MenuItem>}
            {groups.length > 0 && <MenuSeparator />}
            <MenuItem onClick={createGroup}>
              <FolderPlusIcon />
              New group…
            </MenuItem>
          </MenuSubPopup>
        </MenuSub>
      </RowMenu>
    </div>
  );
}

export function SidebarCaptainsSection() {
  const captains = useCaptains();
  const metadata = useCaptainStore((state) => state.groups);
  const groups = captainGroups({ profiles: captains, groups: metadata });
  const membersByGroup = Map.groupBy(captains, (p) => p.group?.toLowerCase() || null);
  const [editing, setEditing] = useState<GroupEdit | null>(null);
  const [dragging, setDragging] = useState(false);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  function finishDrag({ active, over }: DragEndEvent) {
    setDragging(false);
    if (!over || active.id === over.id) return;
    const id = active.data.current?.captainId;
    const target = over.data.current?.captainId;
    const group = over.data.current?.group ?? null;
    const ids = captains.map((p) => p.id);
    const from = ids.indexOf(id);
    if (from < 0) return;
    const to = target ? ids.indexOf(target) : ids.length - 1;
    if (to < 0) return;
    useCaptainStore.getState().reorderCaptains(arrayMove(ids, from, to), { [id]: group });
  }
  const hydrated = useCaptainStore((state) => state.hydrated);
  const route = useThreadRouteTarget();
  const currentDraft = route?.kind === "draft" ? route.draftId : null;
  const currentThread = useComposerDraftStore((state) =>
    route?.kind === "draft"
      ? state.getDraftSession(route.draftId)?.threadId
      : route?.threadRef.threadId,
  );
  const shells = useQuietThreadShells();
  const openCaptain = useOpenCaptain();
  const [opening, setOpening] = useState<string | null>(null);
  const shortcut = isMacPlatform(navigator.platform) ? "⌘⇧K" : "Ctrl+Shift+K";

  useEffect(() => {
    if (!useCaptainStore.getState().hydrated) void hydrateCaptainStore();
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        !event.shiftKey ||
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== "k"
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat && !useCaptainStore.getState().studioDialog.open) openCreateCaptainDialog();
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const hasCaptains = captains.length > 0;
  const index = useMemo(() => indexShells(hasCaptains ? shells : []), [hasCaptains, shells]);
  const unbound = useMemo(
    () => captains.filter((c) => c.coordinatorThreadId && (!c.environmentId || !c.draftId)),
    [captains],
  );

  const activeRef =
    route &&
    route.kind !== "draft" &&
    captains.some(
      (captain) =>
        captain.coordinatorThreadId === route.threadRef.threadId &&
        (!captain.environmentId || captain.environmentId === route.threadRef.environmentId),
    )
      ? route.threadRef
      : null;
  const subagents = useThreadStructureValue(activeRef, selectSubagents);
  const activeKey = activeRef ? shellKey(activeRef.environmentId, activeRef.threadId) : null;
  const current = activeKey ? index.byId.get(activeKey) : undefined;
  const runId = isWorking(current)
    ? (current?.runtime?.activeRunId ?? current?.latestRun?.runId)
    : undefined;
  const selectAction = useMemo(
    () => (structure: ThreadStructure | null) =>
      structure && runId
        ? getCoordinatorWork(structure.turnItems, runId, selectPendingBackgroundTasks(structure))
            ?.label
        : undefined,
    [runId],
  );
  const action = useThreadStructureValue(activeRef, selectAction);
  const crews = useMemo(
    () =>
      captains.map((captain) => {
        const coordinator = index.byId.get(
          shellKey(captain.environmentId, captain.coordinatorThreadId),
        );
        const crew = crewFor(captain, index);
        const { liveBlockers, activeWorkers } = classifyCaptainCrewRows(
          buildCaptainInternalThreadRows(captain, crew, {
            subagents:
              coordinator && shellKey(coordinator.environmentId, coordinator.id) === activeKey
                ? subagents
                : undefined,
          }),
          coordinator,
        );
        return {
          captain,
          coordinator,
          crew,
          blocker: liveBlockers[0],
          activeCount: activeWorkers.length,
        };
      }),
    [captains, index, activeKey, subagents],
  );
  const visits = useUiStateStore((state) => state.threadLastVisitedAtById);
  const statuses = useMemo(() => {
    function visitedAt(shell: QuietThreadShell) {
      return resolveThreadLastVisitedAt(
        shell.lastVisitedAt,
        visits[scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id))],
      );
    }
    const result = new Map<
      string,
      {
        status: CompanionAvatarStatus;
        indicator: ThreadListStatus | null;
        unread: boolean;
        concurrentWork: boolean;
        running: number;
        updatedAt: string | null;
      }
    >();
    for (const { captain, coordinator, crew, blocker, activeCount } of crews) {
      const attention =
        (coordinator && resolveThreadRequest(coordinator)) ||
        (blocker && resolveWorkerHumanRequest(blocker));
      const coordinatorVisit = coordinator && visitedAt(coordinator);
      const unread =
        (!!coordinator &&
          coordinator.latestRun?.status !== "failed" &&
          hasUnseenCompletion({ ...coordinator, lastVisitedAt: coordinatorVisit })) ||
        crew.some((shell) => {
          if (shell.latestRun?.status === "failed") return false;
          const visit = visitedAt(shell);
          // Opening either the Captain or the worker acknowledges its result.
          const lastVisitedAt =
            coordinatorVisit && (!visit || Date.parse(coordinatorVisit) > Date.parse(visit))
              ? coordinatorVisit
              : visit;
          return hasUnseenCompletion({ ...shell, lastVisitedAt });
        });
      const running = Math.max(activeCount, coordinator?.runningSubagentCount ?? 0);
      const working = running > 0 || isWorking(coordinator);
      result.set(captain.id, {
        unread,
        concurrentWork: !!attention && running > 0,
        indicator: attention || (working ? "working" : null),
        status: attention ? "attention" : working ? "working" : "idle",
        running,
        updatedAt:
          coordinator?.latestUserMessageAt || coordinator?.latestRun
            ? resolveThreadActivityTimestamp(coordinator)
            : null,
      });
    }
    return result;
  }, [crews, visits]);

  async function open(captain: CaptainProfile) {
    if (opening) return;
    setOpening(captain.id);
    try {
      await openCaptain(captain);
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: "Could not open " + captain.name,
        description: cause instanceof Error ? cause.message : "Check the machine connection.",
      });
    } finally {
      setOpening(null);
    }
  }

  function renderRows(members: readonly CaptainProfile[]) {
    return (
      <SortableContext
        items={members.map((p) => "captain:" + p.id)}
        strategy={verticalListSortingStrategy}
      >
        {members.map((captain) => {
          const active =
            (!!currentThread &&
              currentThread === captain.coordinatorThreadId &&
              (route?.kind === "draft" ||
                !captain.environmentId ||
                route?.threadRef.environmentId === captain.environmentId)) ||
            (!!currentDraft && currentDraft === captain.draftId);
          const { status, running, indicator, unread, concurrentWork, updatedAt } = statuses.get(
            captain.id,
          )!;
          return (
            <SortableCaptain
              key={captain.id}
              captain={captain}
              groups={groups}
              active={active}
              opening={opening === captain.id}
              open={() => void open(captain)}
              createGroup={() => setEditing({ captainId: captain.id })}
            >
              <CompanionAvatar
                face={captain.face}
                appearance={captain.appearance}
                size={20}
                status={status}
              />
              <span className="truncate" dir="auto" title={captain.name}>
                {captain.name}
              </span>
              {indicator || unread ? (
                <span className="t3-captains-activity ms-auto shrink-0">
                  {running > 0 ? (
                    <span
                      aria-hidden="true"
                      className="text-xs tabular-nums text-sidebar-muted-foreground"
                    >
                      {running}
                    </span>
                  ) : null}
                  {concurrentWork && <CaptainIndicator status="working" />}
                  {indicator ? (
                    <CaptainIndicator
                      status={indicator}
                      label={
                        indicator === "working"
                          ? [active && action, running && running + " running"]
                              .filter(Boolean)
                              .join(", ")
                          : undefined
                      }
                    />
                  ) : (
                    <CaptainIndicator status="ready" label="Unread completion" />
                  )}
                </span>
              ) : (
                <span
                  aria-hidden="true"
                  className="ms-auto min-w-6 shrink-0 text-end text-xs tabular-nums text-sidebar-muted-foreground group-focus-within/captain:opacity-0 group-hover/captain:opacity-0 pointer-coarse:opacity-0"
                >
                  {updatedAt && <RelativeTimeLabel timestamp={updatedAt} />}
                </span>
              )}
            </SortableCaptain>
          );
        })}
      </SortableContext>
    );
  }

  return (
    <section data-captains="" aria-label="Captains" className="t3-captains-section min-w-0">
      {unbound.length > 0 && <RecoverBindings captains={unbound} byId={index.byId} />}
      <div className="thread-tools flex items-center justify-between">
        <h2 className="px-2 text-[0.9375rem] font-[590] tracking-[-0.015em] text-sidebar-foreground">
          Captains
        </h2>
        <div className="flex items-center">
          <button
            type="button"
            aria-label="New group"
            title="New group"
            className="grid place-items-center rounded-lg hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            onClick={() => setEditing({})}
          >
            <FolderPlusIcon />
          </button>
          <button
            type="button"
            aria-label="New Captain"
            title={"New Captain (" + shortcut + ")"}
            aria-keyshortcuts="Meta+Shift+K Control+Shift+K"
            className="grid place-items-center rounded-lg hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            onClick={openCreateCaptainDialog}
          >
            <WorkspaceGlyph mark="add" />
          </button>
        </div>
      </div>
      <div
        className="t3-captains-sidebar min-h-[34px] max-h-[38dvh] overflow-y-auto overscroll-contain"
        onKeyDown={(event) => {
          if (!event.currentTarget.contains(event.target as Node)) return;
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          const rows = Array.from(event.currentTarget.querySelectorAll("[data-sidebar-row]"));
          const current = rows.findIndex((row) => row.contains(event.target as Node));
          if (current < 0) return;
          event.preventDefault();
          event.stopPropagation();
          const step = event.key === "ArrowDown" ? 1 : -1;
          rows[(current + step + rows.length) % rows.length]?.querySelector("button")?.focus();
        }}
      >
        {hydrated && !captains.length && !groups.length && !editing && (
          <button
            type="button"
            onClick={openCreateCaptainDialog}
            className="flex h-[34px] w-full items-center justify-between gap-2 rounded-lg px-2 text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          >
            New Captain
            <span className="text-xs">{shortcut}</span>
          </button>
        )}
        <DndContext
          sensors={sensors}
          modifiers={[restrictToVerticalAxis]}
          collisionDetection={pointerWithin}
          onDragStart={() => setDragging(true)}
          onDragCancel={() => setDragging(false)}
          onDragEnd={finishDrag}
        >
          {editing && !editing.rename && (
            <GroupInput edit={editing} groups={groups} close={() => setEditing(null)} />
          )}
          {groups.map((group) => {
            const members = membersByGroup.get(group.name.toLowerCase()) ?? [];
            const states = members.map((p) => statuses.get(p.id)!);
            const attention = states.find((s) => s.status === "attention")?.indicator;
            const working = states.some((s) => s.status === "working" || s.concurrentWork);
            const Folder = group.collapsed ? FolderIcon : FolderOpenIcon;
            return (
              <div key={group.id}>
                {editing?.rename === group.name ? (
                  <GroupInput edit={editing} groups={groups} close={() => setEditing(null)} />
                ) : (
                  <GroupTarget group={group}>
                    <button
                      type="button"
                      aria-expanded={!group.collapsed}
                      onClick={() =>
                        useCaptainStore.getState().toggleCaptainGroupCollapsed(group.name)
                      }
                      className="flex size-full min-w-0 items-center gap-1.5 rounded-lg ps-2 pe-2 text-sm"
                    >
                      <ChevronRightIcon className="size-3 shrink-0" />
                      <Folder className="size-4 shrink-0" />
                      <span
                        className="truncate font-medium text-sidebar-foreground"
                        title={group.name}
                      >
                        {group.name}
                      </span>
                      <span className="t3-captains-activity ms-auto shrink-0 text-xs tabular-nums">
                        {group.collapsed && working && <CaptainIndicator status="working" />}
                        {group.collapsed && attention && <CaptainIndicator status={attention} />}
                        {members.length}
                      </span>
                    </button>
                    <RowMenu label={"Options for " + group.name}>
                      <MenuItem onClick={() => setEditing({ rename: group.name })}>
                        <PencilIcon />
                        Rename group
                      </MenuItem>
                      <MenuItem
                        variant="destructive"
                        onClick={() => useCaptainStore.getState().deleteCaptainGroup(group.name)}
                      >
                        <Trash2Icon />
                        Delete group
                      </MenuItem>
                    </RowMenu>
                  </GroupTarget>
                )}
                {!group.collapsed && renderRows(members)}
              </div>
            );
          })}
          {renderRows(membersByGroup.get(null) ?? [])}
          {dragging && groups.length > 0 && (
            <GroupTarget group={null}>
              <span className="px-2 text-xs">Ungrouped</span>
            </GroupTarget>
          )}
        </DndContext>
      </div>
      <CaptainStudioDialog />
    </section>
  );
}

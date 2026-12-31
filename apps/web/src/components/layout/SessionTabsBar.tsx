import { DndContext, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { useMatches, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  PanelLeftIcon,
  PinIcon,
  PlusIcon,
  SettingsIcon,
  SquarePenIcon,
  UserPlusIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { CaptainStudioDialog, useOpenCaptain } from "../../captains/CaptainStudioDialog";
import {
  findCaptainByCoordinatorOrDraft,
  openCreateCaptainDialog,
  useCaptains,
} from "../../captains/captainStore";
import type { CaptainProfile } from "../../captains/captainTypes";
import { CompanionAvatar } from "../../captains/companionAvatars";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { readNewThreadProjectRef } from "../../lib/newThreadProject";
import { newDraftId } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { useQuietThreadShells } from "../../state/entities";
import { resolveThreadRouteTarget } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { TopStatusIcon, resolveThreadStatusPresentation } from "../sidebar/SidebarThreadRow";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { type SessionTabItem, useSessionTabsStore } from "./sessionTabsStore";
import "./sessionTabs.css";

type Shell = ReturnType<typeof useQuietThreadShells>[number];

function SessionIcon({
  captain,
  shell,
}: {
  captain: CaptainProfile | undefined;
  shell: Shell | undefined;
}) {
  const gt = useGT();
  const visit = useUiStateStore(
    (state) =>
      shell &&
      state.threadLastVisitedAtById[scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id))],
  );
  const thread = shell && {
    ...shell,
    lastVisitedAt: resolveThreadLastVisitedAt(shell.lastVisitedAt, visit),
  };
  const status = thread && resolveThreadListRowStatus(thread);
  const presentation =
    thread &&
    status &&
    resolveThreadStatusPresentation(gt, {
      status: status === "ready" && thread.runningSubagentCount ? "working" : status,
      goal: false,
      woke: false,
      unread: hasUnseenCompletion(thread),
    });
  return (
    <>
      {captain && <CompanionAvatar face={captain.face} appearance={captain.appearance} size={15} />}
      {presentation && (
        <span className="inline-flex" role="img" aria-label={presentation.label}>
          <TopStatusIcon icon={presentation.icon} className={presentation.className} />
        </span>
      )}
    </>
  );
}

function SessionTab({
  tab,
  active,
  captain,
  shell,
  activate,
  close,
}: {
  tab: SessionTabItem;
  active: boolean;
  captain: CaptainProfile | undefined;
  shell: Shell | undefined;
  activate: () => void;
  close: () => void;
}) {
  const gt = useGT();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: tab.id,
  });
  const button = useRef<HTMLButtonElement>(null);
  const title = captain?.name || shell?.title || tab.title;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveal the newly selected route in the horizontal scroll area
  useEffect(() => {
    if (active) button.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);
  async function contextMenu(x: number, y: number) {
    const action = await readLocalApi()?.contextMenu.show(
      [
        { id: "pin", label: tab.pinned ? gt`Unpin tab` : gt`Pin tab` },
        { id: "close", label: gt`Close tab` },
        { id: "others", label: gt`Close other tabs` },
      ],
      { x, y },
      "mouse",
    );
    const store = useSessionTabsStore.getState();
    if (action === "pin") store.togglePinTab(tab.id);
    if (action === "close") close();
    if (action === "others") {
      if (!active) activate();
      for (const other of store.tabs)
        if (other.id !== tab.id && !other.pinned) store.closeTab(other.id);
    }
  }
  return (
    <div
      ref={setNodeRef}
      data-session-tab=""
      data-active={active}
      data-dragging={isDragging}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      onContextMenu={(event) => {
        event.preventDefault();
        void contextMenu(event.clientX, event.clientY);
      }}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault();
          close();
        }
      }}
    >
      <SharedTooltipTrigger
        side="bottom"
        label={title}
        render={
          <button
            type="button"
            ref={button}
            {...attributes}
            {...listeners}
            aria-current={active ? "page" : undefined}
            className="flex h-full min-w-0 touch-pan-y items-center gap-1.5 ps-2.5 pe-1"

            onClick={activate}
          >
            {tab.pinned && <PinIcon size={12} />}
            <SessionIcon captain={captain} shell={shell} />
            <span dir="auto" className="max-w-[180px] truncate">
              {title}
            </span>
          </button>
        }
      />
      <button
        type="button"
        data-session-tab-close=""
        aria-label={gt`Close ${{ title }}`}
        onClick={close}
      >
        <XIcon size={13} />
      </button>
    </div>
  );
}

export function SessionTabsBar() {
  const gt = useGT();
  const navigate = useNavigate();
  const tabs = useSessionTabsStore((state) => state.tabs);
  const captains = useCaptains();
  const openCaptain = useOpenCaptain();
  const shells = useQuietThreadShells();
  const { handleNewThread, defaultProjectRef, activeThread, activeDraftThread } =
    useHandleNewThread();
  const match = useMatches({ select: (matches) => matches.at(-1) });
  const route = resolveThreadRouteTarget(match?.params ?? {});
  const draftId = useComposerDraftStore((state) => {
    if (route?.kind === "draft") return route.draftId;
    if (route?.kind !== "server") return null;
    const ref = route.threadRef;
    return (
      state.getDraftIdByRef(ref) ??
      Object.entries(state.promotedDraftRedirects).find(
        ([, target]) =>
          target.threadId === ref.threadId && target.environmentId === ref.environmentId,
      )?.[0]
    );
  });
  const ref = route?.kind === "server" ? route.threadRef : activeDraftThread;
  const environmentId = ref?.environmentId;
  const threadId = ref?.threadId;
  const captain = findCaptainByCoordinatorOrDraft(captains, threadId, draftId, environmentId);
  const captainId = captain?.id;
  const path = match?.pathname;
  const activeId = !route
    ? null
    : captain
      ? "captain:" + captain.id
      : route.kind === "draft"
        ? "draft:" + route.draftId
        : `thread:${environmentId}:${threadId}`;
  const title = captain?.name || activeThread?.title || gt`New thread`;
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const byThread = indexShells(shells);
  function indexShells(shells: readonly Shell[]) {
    const index = new Map<string, Shell>();
    for (const shell of shells) {
      index.set(shell.environmentId + ":" + shell.id, shell);
      if (!index.has(shell.id)) index.set(shell.id, shell);
    }
    return index;
  }
  function shellFor(env?: string, id?: string) {
    return id ? byThread.get(env ? env + ":" + id : id) : undefined;
  }
  function activate(tab: SessionTabItem) {
    void navigate({ href: tab.path });
  }
  function close(tab: SessionTabItem) {
    const neighbor = useSessionTabsStore.getState().closeTab(tab.id);
    if (tab.id === activeId) void navigate({ href: neighbor?.path ?? "/" });
  }
  function reportError(error: unknown) {
    toastManager.add({
      type: "error",
      title: gt`Could not open session`,
      description: error instanceof Error ? error.message : gt`Check the machine connection.`,
    });
  }
  function newThread() {
    const current = activeThread ?? activeDraftThread;
    const project = current
      ? scopeProjectRef(current.environmentId, current.projectId)
      : defaultProjectRef;
    if (project)
      void handleNewThread(readNewThreadProjectRef(project), {
        isolatedKey: "tab:" + newDraftId(),
      }).catch(reportError);
    else void navigate({ to: "/" });
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirror committed router sessions into persisted tabs
  useEffect(() => {
    if (!activeId || !path) return;
    useSessionTabsStore.getState().ensureTab({
      id: activeId,
      kind: captainId ? "captain" : route?.kind === "draft" ? "draft" : "thread",
      captainId,
      threadId,
      environmentId,
      draftId: draftId ?? undefined,
      path,
      title,
    });
  }, [activeId, path, title, captainId, route?.kind, threadId, environmentId, draftId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register tab shortcuts only while the bar is mounted
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        !(event.ctrlKey || event.metaKey) ||
        (event.target instanceof Element &&
          event.target.closest("[data-keybinding-capture], [role=dialog]"))
      )
        return;
      const reopen = event.shiftKey && event.key.toLowerCase() === "t";
      if (!reopen && (event.shiftKey || !/^[1-9]$/.test(event.key))) return;
      const store = useSessionTabsStore.getState();
      const target = reopen
        ? store.reopenClosedTab()
        : store.tabs.at(event.key === "9" ? -1 : Number(event.key) - 1);
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      void navigate({ href: target.path });
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [navigate]);
  const ids = tabs.map((tab) => tab.id);
  return (
    <>
      <nav aria-label={gt`Sessions`} data-session-tabs-bar="" className="drag-region">
        <div data-session-tabs-scroll="" data-drag-region-clipped-no-drag="">
          <DndContext
            sensors={sensors}
            modifiers={[restrictToHorizontalAxis]}
            onDragEnd={({ active, over }) => {
              if (over && active.id !== over.id)
                useSessionTabsStore
                  .getState()
                  .reorderTabs(
                    arrayMove(ids, ids.indexOf(String(active.id)), ids.indexOf(String(over.id))),
                  );
            }}
          >
            <SortableContext items={ids} strategy={horizontalListSortingStrategy}>
              {tabs.map((tab) => (
                <SessionTab
                  key={tab.id}
                  tab={tab}
                  active={tab.id === activeId}
                  captain={captains.find((item) => item.id === tab.captainId)}
                  shell={shellFor(tab.environmentId, tab.threadId)}
                  activate={() => activate(tab)}
                  close={() => close(tab)}
                />
              ))}
            </SortableContext>
          </DndContext>
        </div>
        <Menu>
          <SharedTooltipTrigger
            side="bottom"
            label={gt`New session`}
            render={
              <MenuTrigger data-session-tool="" aria-label={gt`New session`}>
                <PlusIcon />
              </MenuTrigger>
            }
          />
          <MenuPopup align="end" className="min-w-52 max-w-xs [-webkit-app-region:no-drag]">
            <MenuItem onClick={newThread}>
              <SquarePenIcon />
              {gt`New thread`}
            </MenuItem>
            <MenuItem onClick={openCreateCaptainDialog}>
              <UserPlusIcon />
              {gt`New Captain`}
            </MenuItem>
            {captains.length > 0 && <MenuSeparator />}
            {captains.map((item) => (
              <MenuItem key={item.id} onClick={() => void openCaptain(item).catch(reportError)}>
                <SessionIcon
                  captain={item}
                  shell={shellFor(item.environmentId, item.coordinatorThreadId)}
                />
                <span dir="auto" className="truncate">
                  {item.name}
                </span>
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
        <SharedTooltipTrigger
          side="bottom"
          label={gt`Settings`}
          render={
            <button
              data-session-tool=""
              type="button"

              aria-label={gt`Settings`}
              onClick={() => void navigate({ to: "/settings/general" })}
            >
              <SettingsIcon />
            </button>
          }
        />
        <SharedTooltipTrigger
          side="bottom"
          label={gt`Switch to Sidebar layout`}
          render={
            <button
              data-session-tool=""
              type="button"

              aria-label={gt`Switch to Sidebar layout`}
              onClick={() => useSessionTabsStore.getState().setLayoutMode("sidebar")}
            >
              <PanelLeftIcon />
            </button>
          }
        />
      </nav>
      <CaptainStudioDialog />
    </>
  );
}

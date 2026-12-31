import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import {
  CommandOutputPanel,
  useCommandOutputStreaming,
} from "../components/chat/CommandOutputPanel";
import { ShellCommandBlock } from "../components/chat/ShellCommandBlock";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { LaptopIcon, ServerIcon } from "lucide-react";
import { useRef, useState } from "react";
import { AgentElapsed } from "../components/chat/AgentElapsed";
import { toastManager } from "../components/ui/toast";
import { WorkspaceGlyph } from "../components/ui/WorkspaceGlyph";
import { useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../components/ui/collapsible";
import { CaptainIndicator, CaptainThreadStatus } from "./CaptainInlineThreadCards";
import {
  closeCaptainInternalThreadTab,
  openCaptainInternalThread,
  type CaptainCrewLifecycle,
  isLiveHumanBlockerRow,
  useCaptainCrewLifecycle,
} from "./captainCrewData";
import {
  detachInternalThread,
  resolveCaptainCoordinatorRef,
  useCaptainStore,
} from "./captainStore";
import type { CaptainInternalThreadRow, CaptainProfile } from "./captainTypes";

import type { getCoordinatorWork } from "./captainStatusLabel";

interface BackgroundWork {
  readonly coordinatorWork: ReturnType<typeof getCoordinatorWork>;
  readonly onStopCoordinator: (() => Promise<void>) | null;
  readonly tasks: readonly OrchestrationV2PendingBackgroundTask[];
  readonly turnItems: ThreadStructure["turnItems"];
  readonly onStopBackgroundWork: (() => Promise<void>) | null;
}

interface DockProps extends BackgroundWork {
  readonly threadRef: ScopedThreadRef | null;
  readonly captain: CaptainProfile | null;
}

export function CaptainRunningDock({ threadRef, captain, ...background }: DockProps) {
  if (!captain) return null;
  return (
    <Dock
      {...background}
      key={captain.id}
      captain={captain}
      threadRef={threadRef ?? resolveCaptainCoordinatorRef(captain)}
    />
  );
}

function Dock({ threadRef, captain, ...background }: DockProps & { captain: CaptainProfile }) {
  const crew = useCaptainCrewLifecycle(captain, threadRef);
  const { coordinatorWork, onStopCoordinator } = background;
  const crewRows = [...crew.activeWorkers, ...crew.liveBlockers];
  const tasks = background.tasks.filter((task) => {
    if (task.needsUserAction || task.kind !== "subagent") return true;
    const desc = task.description?.trim().toLowerCase();
    return !crewRows.some(
      (row) =>
        (task.childThreadId && row.threadId === task.childThreadId) ||
        row.threadId === task.taskId ||
        row.remoteChild?.threadId === task.taskId ||
        (desc !== undefined && desc.length > 0 && row.title.trim().toLowerCase() === desc),
    );
  });
  const hasActivity =
    tasks.length ||
    crew.activeWorkers.length ||
    crew.liveBlockers.length ||
    crew.activeWaveFailures.length;
  const notes = captain.localNotes.trim();
  if (!notes && !coordinatorWork && !hasActivity) return null;
  return (
    <div data-captains="" className="t3-captains-stack">
      {notes ? (
        <div className="t3-captains-notes">
          <div>{notes}</div>
          <button
            type="button"
            aria-label="Dismiss status"
            title="Dismiss status"
            onClick={() => useCaptainStore.getState().setCaptainLocalNotes(captain.id, "")}
          >
            <WorkspaceGlyph mark="add" className="rotate-45" />
          </button>
        </div>
      ) : null}
      {coordinatorWork && threadRef ? (
        <Collapsible key={coordinatorWork.itemId} className="t3-captains-dock">
          <div className="t3-captains-summary">
            <CollapsibleTrigger
              className="t3-captains-disclosure t3-captains-row"
              title={coordinatorWork.label}
            >
              <CaptainIndicator status="working" />
              <span className="t3-captains-title">{coordinatorWork.label}</span>
              {coordinatorWork.startedAt ? (
                <AgentElapsed
                  environmentId={threadRef.environmentId}
                  agent={{
                    status: "running",
                    startedAt: coordinatorWork.startedAt,
                    completedAt: null,
                  }}
                />
              ) : null}
              <WorkspaceGlyph mark="next" />
            </CollapsibleTrigger>
            {onStopCoordinator ? (
              <div className="t3-captains-actions">
                <button
                  type="button"
                  title="Stop Captain"
                  aria-label="Stop Captain"
                  onClick={() => void onStopCoordinator()}
                >
                  <WorkspaceGlyph mark="stop" />
                </button>
              </div>
            ) : null}
          </div>
          <CollapsiblePanel>
            {coordinatorWork.command !== undefined ? (
              <CommandDetails
                environmentId={threadRef.environmentId}
                threadId={coordinatorWork.sourceThreadId ?? threadRef.threadId}
                itemId={coordinatorWork.itemId}
                command={coordinatorWork.command}
              />
            ) : (
              <div className="px-6 py-1 select-text wrap-anywhere">
                {coordinatorWork.toolName || coordinatorWork.label}
              </div>
            )}
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
      {hasActivity ? (
        <Activity
          {...background}
          tasks={tasks}
          captainId={captain.id}
          threadRef={threadRef}
          crew={crew}
        />
      ) : null}
    </div>
  );
}

function Activity({
  captainId,
  threadRef,
  crew,
  tasks,
  turnItems,
  onStopBackgroundWork,
}: BackgroundWork & {
  readonly captainId: string;
  readonly threadRef: ScopedThreadRef | null;
  readonly crew: CaptainCrewLifecycle;
}) {
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { liveBlockers, activeWorkers, activeWaveFailures, historyRows } = crew;
  const [stopping, setStopping] = useState(false);
  const runningCount = activeWorkers.length + tasks.length;
  const commands = tasks.map((task) => {
    const key = task.nativeItemId ?? task.taskId;
    const item = turnItems.findLast((candidate) =>
      task.itemId === undefined
        ? candidate.id === key || candidate.nativeItemRef?.nativeId === key
        : candidate.id === task.itemId,
    );
    const input = task.command ?? (item?.type === "command_execution" ? item.input : undefined);
    const command = input ? commandDisplayText(input).trim() : undefined;
    const label = task.description?.trim() || command || task.kind.replaceAll("_", " ");
    const line = (
      <>
        <CaptainIndicator status={task.needsUserAction ? "action" : "working"} />
        <span className="t3-captains-title">{label}</span>
        <span className="t3-captains-meta">
          <span className="t3-captains-model truncate">
            {task.needsUserAction ? "Needs your action" : "Background"}
          </span>
        </span>
        {threadRef && item?.startedAt ? (
          <AgentElapsed
            compact
            environmentId={threadRef.environmentId}
            agent={{
              status: "running",
              startedAt: DateTime.formatIso(item.startedAt),
              completedAt: null,
            }}
          />
        ) : null}
      </>
    );
    return { task, item, command, label, line };
  });
  const actionCount = tasks.filter((task) => task.needsUserAction).length;
  const issueCount = activeWaveFailures.length;
  const direct = expanded
    ? null
    : (liveBlockers[0] ?? (runningCount === 1 ? activeWorkers[0] : null));
  const single = runningCount === 1 && !liveBlockers.length ? commands[0] : undefined;
  const directCommand = expanded ? undefined : single;
  const showCount = runningCount > 0 && !directCommand && (!direct || liveBlockers.length > 0);
  const collapsedMultiSummary = !expanded && !directCommand && !direct;
  const activeMachines = (() => {
    const grouped = new Map<
      string,
      { key: string; label: string; kind: CaptainInternalThreadRow["kind"]; count: number }
    >();
    for (const row of activeWorkers) {
      if (!row.machineLabel) continue;
      const key = `${row.kind}:${row.machineLabel}`;
      const existing = grouped.get(key);
      if (existing) existing.count += 1;
      else grouped.set(key, { key, label: row.machineLabel, kind: row.kind, count: 1 });
    }
    return [...grouped.values()].slice(0, 3);
  })();
  const issues = issueCount === 1 ? "1 worker issue" : `${issueCount} worker issues`;
  const summary = [
    liveBlockers.length && `${liveBlockers.length} awaiting your response`,
    actionCount && `${actionCount} need action`,
    runningCount && `${runningCount} running`,
    issueCount && issues,
  ]
    .filter(Boolean)
    .join(", ");
  const renderRow = (row: CaptainInternalThreadRow) => (
    <Worker key={row.key} captainId={captainId} row={row} threadRef={threadRef} />
  );
  return (
    <section
      className="t3-captains-dock"
      aria-label="Thread activity"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !expanded) return;
        event.stopPropagation();
        setExpanded(false);
        trigger.current?.focus();
      }}
    >
      <Collapsible open={expanded} onOpenChange={setExpanded}>
        <div className="t3-captains-summary">
          {direct ? <WorkerLink row={direct} threadRef={threadRef} /> : null}
          <CollapsibleTrigger
            ref={trigger}
            className={
              directCommand ? "t3-captains-disclosure t3-captains-row" : "t3-captains-disclosure"
            }
            title={directCommand?.label}
            aria-label={`${expanded ? "Collapse" : "Expand"} thread activity, ${directCommand?.label ?? summary}`}
          >
            {expanded ? (
              <>
                <span className="t3-captains-heading">Thread activity</span>
                {showCount ? <span>{`${runningCount} running`}</span> : null}
                {issueCount > 0 && !liveBlockers.length ? (
                  <span className={runningCount ? "t3-captains-secondary" : undefined}>
                    {issues}
                  </span>
                ) : null}
              </>
            ) : directCommand ? (
              directCommand.line
            ) : collapsedMultiSummary ? (
              <>
                <span className="t3-captains-summary-lead">
                  {runningCount > 0 ? (
                    <CaptainIndicator status={actionCount ? "action" : "working"} />
                  ) : null}
                  {showCount ? <span>{`${runningCount} running`}</span> : null}
                  {issueCount > 0 && !liveBlockers.length ? (
                    <span className={runningCount ? "t3-captains-secondary" : undefined}>
                      {issues}
                    </span>
                  ) : null}
                </span>
                {activeMachines.length > 0 ? (
                  <span className="t3-captains-summary-machines">
                    {activeMachines.map((machine) => (
                      <span
                        key={machine.key}
                        className="t3-captains-machine"
                        title={
                          machine.count > 1
                            ? `${machine.label} (${machine.count})`
                            : machine.label
                        }
                      >
                        {machine.kind === "remote" ? (
                          <ServerIcon size={12} aria-hidden />
                        ) : (
                          <LaptopIcon size={12} aria-hidden />
                        )}
                        <span className="truncate">{machine.label}</span>
                        {machine.count > 1 ? (
                          <span className="t3-captains-machine-count">{machine.count}</span>
                        ) : null}
                      </span>
                    ))}
                  </span>
                ) : null}
              </>
            ) : (
              <>
                {showCount ? <span>{`${runningCount} running`}</span> : null}
                {issueCount > 0 && !liveBlockers.length ? (
                  <span className={runningCount ? "t3-captains-secondary" : undefined}>
                    {issues}
                  </span>
                ) : null}
              </>
            )}
            <WorkspaceGlyph mark="next" />
          </CollapsibleTrigger>
          {commands.length > 0 && onStopBackgroundWork ? (
            <div className="t3-captains-actions">
              <button
                type="button"
                title="Stop all background work"
                aria-label="Stop all background work"
                disabled={stopping}
                onClick={() => {
                  setStopping(true);
                  void onStopBackgroundWork().finally(() => setStopping(false));
                }}
              >
                <WorkspaceGlyph mark="stop" />
              </button>
            </div>
          ) : null}
        </div>
        <CollapsiblePanel>
          <div className="t3-captains-list">
            {liveBlockers.map(renderRow)}
            {activeWaveFailures.map(renderRow)}
            {commands.map(({ task, item, command, label, line }) => (
              <Collapsible key={task.taskId} defaultOpen={!!single}>
                <CollapsibleTrigger
                  className="t3-captains-task t3-captains-row w-full"
                  title={label}
                >
                  {line}
                  <WorkspaceGlyph mark="next" />
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  {threadRef && item?.type === "command_execution" && item.status === "running" ? (
                    <CommandDetails
                      environmentId={threadRef.environmentId}
                      threadId={task.sourceThreadId ?? item.threadId ?? threadRef.threadId}
                      itemId={item.id}
                      command={command}
                    />
                  ) : command ? (
                    <ShellCommandBlock command={command}>{null}</ShellCommandBlock>
                  ) : (
                    <div className="px-6 py-1 select-text wrap-anywhere">{label}</div>
                  )}
                </CollapsiblePanel>
              </Collapsible>
            ))}
            {activeWorkers.map(renderRow)}
            {historyRows.length ? (
              <Collapsible>
                <CollapsibleTrigger className="t3-captains-disclosure">
                  History {historyRows.length}
                  <WorkspaceGlyph mark="next" />
                </CollapsibleTrigger>
                <CollapsiblePanel>{historyRows.map(renderRow)}</CollapsiblePanel>
              </Collapsible>
            ) : null}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}

function CommandDetails({
  environmentId,
  threadId,
  itemId,
  command,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: ThreadStructure["turnItems"][number]["id"];
  readonly command: string | undefined;
}) {
  const streams = useCommandOutputStreaming(environmentId);
  return (
    <ShellCommandBlock command={command}>
      {streams ? (
        <CommandOutputPanel
          environmentId={environmentId}
          threadId={threadId}
          itemId={itemId}
          resizable="compact"
        />
      ) : null}
    </ShellCommandBlock>
  );
}

function WorkerLink({
  row,
  threadRef,
}: {
  readonly row: CaptainInternalThreadRow;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const environmentId = EnvironmentId.make(row.environmentId);
  const blocker = isLiveHumanBlockerRow(row);
  const waiting =
    row.active &&
    row.needsAttention &&
    (row.attentionLabel === "Waiting" || row.attentionLabel === "Waiting on worker");
  const signal = blocker || waiting ? row.attentionLabel : null;
  const showElapsed =
    row.startedAtMs !== null && (row.completedAtMs !== null || (row.active && !row.needsAttention));
  return (
    <button
      data-open={row.isOpenInRightPanel}
      aria-current={row.isOpenInRightPanel || undefined}
      type="button"
      className="t3-captains-row"
      title={[row.title, row.modelLabel, row.machineLabel, signal, "Open in right pane"]
        .filter(Boolean)
        .join("\n")}
      aria-label={`Open in right pane: ${row.title}, ${signal || row.status}`}
      disabled={!threadRef}
      onClick={() => threadRef && openCaptainInternalThread(threadRef, row)}
    >
      <CaptainThreadStatus row={row} />
      {signal ? (
        <span className="t3-captains-signal" data-blocker={blocker}>
          {signal}
        </span>
      ) : null}
      <span className="t3-captains-title min-w-0 truncate">{row.title}</span>
      {row.modelLabel || row.machineLabel || showElapsed ? (
        <span className="t3-captains-meta">
          {row.modelLabel ? (
            <span className="t3-captains-model truncate">{row.modelLabel}</span>
          ) : null}
          {row.machineLabel ? (
            <span className="t3-captains-machine" title={row.machineLabel}>
              {row.kind === "remote" ? (
                <ServerIcon size={12} aria-hidden />
              ) : (
                <LaptopIcon size={12} aria-hidden />
              )}
              <span className="truncate">{row.machineLabel}</span>
            </span>
          ) : null}
          {showElapsed ? (
            <AgentElapsed
              compact
              environmentId={environmentId}
              agent={{
                status: row.completedAtMs === null ? "running" : "completed",
                startedAt: new Date(row.startedAtMs).toISOString(),
                completedAt:
                  row.completedAtMs === null ? null : new Date(row.completedAtMs).toISOString(),
              }}
            />
          ) : null}
        </span>
      ) : null}
    </button>
  );
}

function Worker({
  captainId,
  row,
  threadRef,
}: {
  readonly captainId: string;
  readonly row: CaptainInternalThreadRow;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const environmentId = EnvironmentId.make(row.environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn);
  const [stopping, setStopping] = useState(false);
  const action = row.isOpenInRightPanel ? "Close tab" : "Open in right pane";
  const toggleTab = () => {
    if (!threadRef) return;
    if (row.isOpenInRightPanel) closeCaptainInternalThreadTab(threadRef, row);
    else openCaptainInternalThread(threadRef, row);
  };
  async function stop() {
    setStopping(true);
    try {
      await interrupt({ environmentId, input: { threadId: ThreadId.make(row.threadId) } });
    } catch {
      toastManager.add({ type: "error", title: "Could not stop " + row.title });
    } finally {
      setStopping(false);
    }
  }
  return (
    <div className="t3-captains-worker" data-open={row.isOpenInRightPanel}>
      <WorkerLink row={row} threadRef={threadRef} />
      <div className="t3-captains-actions">
        <button
          type="button"
          title={action}
          aria-label={action + " " + row.title}
          disabled={!threadRef}
          onClick={toggleTab}
        >
          {row.isOpenInRightPanel ? (
            <WorkspaceGlyph mark="add" className="rotate-45" />
          ) : (
            <WorkspaceGlyph mark="right" />
          )}
        </button>
        {row.active && row.kind === "local" && canOperate ? (
          <button
            type="button"
            disabled={stopping}
            title="Stop"
            aria-label={`Stop ${row.title}`}
            onClick={() => void stop()}
          >
            <WorkspaceGlyph mark="stop" />
          </button>
        ) : null}
        <button
          type="button"
          title="Move to Threads"
          aria-label={`Move ${row.title} to Threads`}
          onClick={() => detachInternalThread(captainId, row.threadId)}
        >
          <WorkspaceGlyph mark="jump" />
        </button>
      </div>
    </div>
  );
}

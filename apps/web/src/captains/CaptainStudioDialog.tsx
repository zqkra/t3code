import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  createModelSelection,
  modelSelectionsEqual,
  pickModelSelection,
} from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { FileIcon, FolderIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { resolveComposerDraftKey, useComposerDraftStore } from "../composerDraftStore";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "../components/chat/ComposerModelEffort";
import { ProviderModelPicker } from "../components/chat/ProviderModelPicker";
import type { TraitsSelectionInput } from "../components/chat/TraitsPicker";
import { useApplyThreadModelPick } from "../components/chat/useApplyThreadModelPick";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { toastManager } from "../components/ui/toast";
import { WorkspaceGlyph } from "../components/ui/WorkspaceGlyph";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";
import { useMergedSettings } from "../hooks/useSettings";
import { randomUUID } from "../lib/utils";
import { getCustomModelOptionsByInstance } from "../modelSelection";
import {
  isProviderInstancePickerReady,
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../providerInstances";

import { readProjects, readThreadShell, readThreadShells, useProject } from "../state/entities";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { useEnvironmentsWithScope } from "../state/session";
import { EMPTY_SERVER_PROVIDERS } from "../state/server";
import { buildThreadRouteParams } from "../threadRoutes";
import { CaptainProjectFlow, CaptainProjectIcon } from "./CaptainProjectFlow";
import {
  closeStudioDialog,
  pickNextCompanionIdentity,
  useCaptain,
  useCaptainStore,
  useCaptainStudioDialog,
} from "./captainStore";
import {
  CAPTAIN_PAINT_COUNT,
  type CaptainAppearance,
  type CaptainProfile,
  type CaptainProfileInput,
} from "./captainTypes";
import {
  randomCaptainAppearance,
  resolveCaptainColor,
  CAPTAIN_PAINT_NAMES,
  CAPTAIN_PAINTS,
  CompanionAvatar,
} from "./companionAvatars";

const collisionAvoidance = { side: "flip", align: "shift", fallbackAxisSide: "none" } as const;
const row =
  "flex h-10 w-full items-center gap-2 rounded-[9px] px-2.5 text-sm hover:bg-accent focus-visible:bg-accent outline-none motion-safe:transition-colors motion-safe:duration-100";

function machineFor(profile: CaptainProfile | null, primary: EnvironmentId | null) {
  if (profile?.environmentId) return EnvironmentId.make(profile.environmentId);
  if (!profile?.coordinatorThreadId) return primary;
  const threadId = profile.coordinatorThreadId;
  return (
    Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey).find(
      (draft) => draft.threadId === threadId,
    )?.environmentId ??
    readThreadShells().find((shell) => shell.id === threadId)?.environmentId ??
    readProjects().find((project) => project.id === profile.projectId)?.environmentId ??
    primary
  );
}

function coordinatorSelection(profile: CaptainProfile | null, environmentId: EnvironmentId | null) {
  if (!profile?.coordinatorThreadId || !environmentId) return profile?.defaultModelSelection;
  const ref = scopeThreadRef(environmentId, ThreadId.make(profile.coordinatorThreadId));
  const drafts = useComposerDraftStore.getState();
  const key = resolveComposerDraftKey(drafts, ref);
  const draft = key ? drafts.draftsByThreadKey[key] : null;
  const shell = readThreadShell(ref);
  if (draft?.activeProvider && (draft.modelSelectionExplicit || !shell)) {
    return draft.modelSelectionByProvider[draft.activeProvider] ?? profile.defaultModelSelection;
  }
  return shell?.modelSelection ?? profile.defaultModelSelection;
}

export function useOpenCaptain() {
  const navigate = useNavigate();
  const primary = usePrimaryEnvironmentId();
  const { openScratchProject } = useScratchProject();
  const newThread = useNewThreadHandler();
  const applyThreadModelPick = useApplyThreadModelPick();

  return async (profile: CaptainProfile | null, changes?: CaptainProfileInput) => {
    const environmentId = changes?.environmentId
      ? EnvironmentId.make(changes.environmentId)
      : machineFor(profile, primary);
    if (!environmentId) throw new Error("Connect a machine to open this Captain.");
    const projectId = changes?.projectId ?? profile?.projectId ?? "";
    const store = useCaptainStore.getState();
    const coordinator =
      profile?.coordinatorThreadId &&
      projectId === profile.projectId &&
      environmentId === machineFor(profile, primary)
        ? scopeThreadRef(environmentId, ThreadId.make(profile.coordinatorThreadId))
        : null;
    const shell = coordinator && readThreadShell(coordinator);
    if (
      profile &&
      projectId === profile.projectId &&
      !shell &&
      projectId &&
      !readProjects().some((item) => item.environmentId === environmentId && item.id === projectId)
    ) {
      if (!changes) {
        store.openEditCaptainDialog(profile.id);
        return;
      }
      throw new Error("This project is no longer available. Choose another project or Scratch.");
    }
    const currentDrafts = useComposerDraftStore.getState();
    const draftId = coordinator && !shell ? currentDrafts.getDraftIdByRef(coordinator) : null;
    const activeDraft =
      draftId && !currentDrafts.getPromotedDraftRedirect(draftId) ? draftId : null;
    if (profile && coordinator && (shell || activeDraft || projectId)) {
      const ref = coordinator;
      const drafts = currentDrafts;
      const draft = activeDraft ? drafts.draftsByThreadKey[activeDraft] : null;
      const restoreDefault = activeDraft && !draft?.activeProvider;
      const selection =
        changes?.defaultModelSelection ?? (restoreDefault ? profile.defaultModelSelection : null);
      const current = restoreDefault ? null : coordinatorSelection(profile, environmentId);
      if (changes) store.updateCaptain(profile.id, changes);
      if (selection && (!current || !modelSelectionsEqual(current, selection))) {
        drafts.setModelSelection(activeDraft ?? ref, selection, {
          explicit: true,
          replaceOptions: true,
        });
        if (!activeDraft) await applyThreadModelPick(ref);
      }
      if (activeDraft) {
        await navigate({ to: "/draft/$draftId", params: { draftId: activeDraft } });
      } else {
        await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
      }
      return;
    }

    const project = projectId
      ? ProjectId.make(projectId)
      : (await openScratchProject(environmentId))?.id;
    if (!project) throw new Error("Scratch is unavailable on this machine.");
    const name = changes?.name ?? profile?.name ?? "Captain";
    const isolatedKey = `captain:${randomUUID()}`;
    const opening = newThread(scopeProjectRef(environmentId, project), { isolatedKey });
    // T3 registers the draft synchronously before navigation. Bind it in the same
    // turn and include both ids in the initial POST so a late response cannot erase them.
    const drafts = useComposerDraftStore.getState();
    const opened = drafts.getDraftSessionByLogicalProjectKey(isolatedKey) ?? (await opening);
    if (!opened) throw new Error("Could not open a coordinator draft.");
    drafts.setDraftThreadContext(opened.draftId, { environmentSelection: "manual" });
    const selection =
      changes?.defaultModelSelection === undefined
        ? profile?.defaultModelSelection
        : changes.defaultModelSelection;
    if (selection) {
      drafts.setModelSelection(opened.draftId, selection, { explicit: true, replaceOptions: true });
    }
    const binding = {
      ...changes,
      name,
      projectId,
      environmentId,
      draftId: opened.draftId,
      coordinatorThreadId: opened.threadId,
    };
    if (profile) {
      const previous = [profile.coordinatorThreadId, profile.draftId].filter(Boolean);
      const latest = useCaptainStore.getState().profiles.find((item) => item.id === profile.id);
      store.updateCaptain(profile.id, {
        ...binding,
        internalThreadIds: [...(latest ?? profile).internalThreadIds, ...previous],
      });
    } else {
      store.createCaptain(binding);
    }
    // A failed route change must not turn a retry into a second Captain.
    await opening.catch(() => {
      toastManager.add({ type: "error", title: "Captain saved. Open it again from the sidebar." });
    });
  };
}

// Each column moves from a tint to a deeper shade, with neutrals at the end.
const PALETTE_ORDER = [
  8, 9, 10, 11, 12, 13, 14, 15, 6, 25, 2, 4, 19, 1, 3, 0, 5, 7, 16, 17, 18, 20, 21, 22, 23, 24,
] as const;

function AppearancePicker({
  look,
  onChange,
}: {
  look: CaptainAppearance;
  onChange: (look: CaptainAppearance) => void;
}) {
  const groupName = useId();
  const color = resolveCaptainColor(look, look.mark);
  const [preview, setPreview] = useState<string | null>(null);
  const custom = !CAPTAIN_PAINTS.some((value) => value === color);
  return (
    <div className="flex flex-col items-center gap-3">
      <CompanionAvatar
        face={look.mark}
        appearance={{ ...look, color: preview ?? color }}
        size={48}
        className="t3-captains-preview"
      />
      <div role="group" aria-label="Captain color" className="t3-captains-colors">
        {PALETTE_ORDER.map((paint) => {
          const value = CAPTAIN_PAINTS[paint];
          return (
            <label
              key={value}
              title={CAPTAIN_PAINT_NAMES[paint]}
              onPointerEnter={(event) => {
                if (event.pointerType === "mouse") setPreview(value);
              }}
              onPointerLeave={() => setPreview(null)}
              onFocus={() => setPreview(null)}
            >
              <input
                type="radio"
                name={groupName}
                aria-label={CAPTAIN_PAINT_NAMES[paint]}
                checked={value === color}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  event.currentTarget.click();
                }}
                onChange={() => {
                  setPreview(null);
                  onChange({ ...look, color: value, paint: paint % CAPTAIN_PAINT_COUNT });
                }}
              />
              <CompanionAvatar face={paint} size={20} />
            </label>
          );
        })}
        <label title="Custom color" data-custom={custom}>
          <input
            aria-label="Custom color"
            type="color"
            value={color}
            onChange={(event) => onChange({ ...look, color: event.target.value })}
          />
          <WorkspaceGlyph mark="add" />
        </label>
      </div>
    </div>
  );
}

function Studio({ profile }: { profile: CaptainProfile | null }) {
  const primary = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const writable = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const machines = new Map<EnvironmentId, string>();
  for (const item of environments) {
    if (
      item.connection.phase === "connected" &&
      item.serverConfig &&
      writable.has(item.environmentId)
    ) {
      machines.set(item.environmentId, item.label.trim() || "Local machine");
    }
  }

  const [name, setName] = useState(profile?.name ?? "");
  const [look, setLook] = useState<CaptainAppearance>(() => {
    if (profile)
      return {
        ...profile.appearance,
        color: resolveCaptainColor(profile.appearance, profile.face),
      };
    const { profiles } = useCaptainStore.getState();
    return randomCaptainAppearance(pickNextCompanionIdentity(profiles).appearance, profiles);
  });
  const [machine, setMachine] = useState(() => machineFor(profile, primary));
  const environmentId = machine ?? primary;
  const machineAvailable = environmentId !== null && machines.has(environmentId);
  const canChooseMachine = machines.size > (machineAvailable ? 1 : 0);
  const [project, setProject] = useState(() =>
    profile?.projectId
      ? {
          id: profile.projectId,
          title: profile.projectTitle.trim(),
        }
      : null,
  );
  const [picked, setPicked] = useState(() => coordinatorSelection(profile, environmentId));
  const messages = useMessages();
  const config = machineAvailable
    ? environments.find((item) => item.environmentId === environmentId)?.serverConfig
    : null;
  const catalogs = useEnvironmentProvidersIgnoringCheckedAt();
  const providers =
    (environmentId && config ? catalogs.get(environmentId) : null) ?? EMPTY_SERVER_PROVIDERS;
  const settings = useMergedSettings(config?.settings ?? DEFAULT_SERVER_SETTINGS);
  const projectId = project ? ProjectId.make(project.id) : null;
  const selectedProject = useProject(
    environmentId && projectId ? scopeProjectRef(environmentId, projectId) : null,
  );
  const projectTitle = selectedProject?.title.trim() || project?.title.trim() || "";
  const projectSettings = resolveProjectSettings(settings, projectId, selectedProject).settings;
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const models = getCustomModelOptionsByInstance(settings, providers);
  const available = entries.filter(
    (entry) =>
      isProviderInstancePickerReady(entry) &&
      models.get(entry.instanceId)?.some((model) => !model.isUnavailable),
  );
  function valid(candidate: ModelSelection | null | undefined) {
    return candidate &&
      available.some((entry) => entry.instanceId === candidate.instanceId) &&
      models
        .get(candidate.instanceId)
        ?.some((option) => option.slug === candidate.model && !option.isUnavailable)
      ? candidate
      : null;
  }
  const first = available[0];
  const options = first
    ? models.get(first.instanceId)?.filter((model) => !model.isUnavailable)
    : null;
  const fallback = options?.find((model) => model.isDefault) ?? options?.[0];
  const selection =
    valid(picked) ??
    valid(projectSettings.defaultModelSelection) ??
    valid(resolveProjectDefaultProviderModelSelection(providers, settings, projectId)) ??
    (first && fallback ? createModelSelection(first.instanceId, fallback.slug) : null);
  const active = available.find((entry) => entry.instanceId === selection?.instanceId);
  const traits: TraitsSelectionInput | null =
    active && selection
      ? {
          provider: active.driverKind,
          instanceId: active.instanceId,
          models: active.models,
          model: selection.model,
          modelOptions: selection.options,
          allowPromptInjectedEffort: false,
          onModelOptionsChange: (options) =>
            setPicked(createModelSelection(active.instanceId, selection.model, options)),
        }
      : null;
  const effort = describeComposerEffort(traits, settings.effortDisplay, "sm", messages);
  const [choosing, setChoosing] = useState(false);
  const [machineOpen, setMachineOpen] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const cancelDeleteButton = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const projectButton = useRef<HTMLButtonElement>(null);
  const openCaptain = useOpenCaptain();

  function back() {
    setChoosing(false);
    requestAnimationFrame(() => projectButton.current?.focus());
  }

  function cancelDelete() {
    setConfirmingDelete(false);
    requestAnimationFrame(() => deleteButton.current?.focus());
  }

  async function save() {
    if (busy || !name.trim() || !machineAvailable) return;
    setBusy(true);
    setError("");
    try {
      await openCaptain(profile, {
        name: name.trim(),
        face: look.mark,
        ...(selection || environmentId !== machineFor(profile, primary)
          ? { defaultModelSelection: selection }
          : {}),
        appearance: look,
        environmentId,
        projectId: project?.id ?? "",
        projectTitle,
      });
      closeStudioDialog();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open this Captain.");
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open || busy) return;
        if (confirmingDelete && details.reason === "escape-key") {
          details.cancel();
          cancelDelete();
        } else if (choosing && details.reason === "escape-key") {
          details.cancel();
          back();
        } else closeStudioDialog();
      }}
    >
      <DialogPopup
        data-captains=""
        className="t3-captains-studio max-w-[26rem] motion-reduce:transition-none"
        initialFocus={nameInput}
        showCloseButton={!choosing && !busy}
      >
        {profile && confirmingDelete ? (
          <>
            <DialogHeader className="px-5 py-4">
              <DialogTitle className="pe-6 text-[15px] font-[590] tracking-[-0.015em] wrap-anywhere">
                Delete <bdi>{profile.name}</bdi>?
              </DialogTitle>
              <DialogDescription>
                This Captain’s threads will return to Threads. The local folder and all its files
                will stay on disk.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter variant="bare" className="px-4">
              <Button ref={cancelDeleteButton} variant="ghost" size="sm" onClick={cancelDelete}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="sm"
                onClick={() => {
                  closeStudioDialog();
                  useCaptainStore.getState().deleteCaptain(profile.id);
                }}
              >
                Delete Captain
              </Button>
            </DialogFooter>
          </>
        ) : choosing && environmentId ? (
          <CaptainProjectFlow
            environmentId={environmentId}
            projectId={project?.id ?? ""}
            onBack={back}
            onSelect={(next) => {
              setError("");
              setProject(next);
              back();
            }}
          />
        ) : (
          <>
            <DialogHeader className="px-5 py-4">
              <DialogTitle className="text-[15px] font-[590] tracking-[-0.015em]">
                {profile ? "Edit Captain" : "New Captain"}
              </DialogTitle>
            </DialogHeader>
            <DialogPanel className="px-3">
              <fieldset disabled={busy} className="min-w-0 space-y-4">
                <div className="space-y-3 px-2">
                  <AppearancePicker look={look} onChange={setLook} />
                  <input
                    ref={nameInput}
                    aria-label="Captain name"
                    dir="auto"
                    required
                    placeholder="Captain name"
                    maxLength={80}
                    className="h-9 w-full rounded-[9px] bg-muted px-3 text-center text-base font-medium outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    value={name}
                    onChange={(event) => {
                      setName(event.target.value);
                      setError("");
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing) void save();
                    }}
                  />
                </div>
                <div>
                  <Popover modal={false} open={machineOpen} onOpenChange={setMachineOpen}>
                    <PopoverTrigger className={row} disabled={!canChooseMachine}>
                      Machine
                      <span className="ms-auto truncate text-muted-foreground">
                        {environmentId
                          ? (machines.get(environmentId) ?? "Unavailable")
                          : "Connecting…"}
                      </span>
                      {canChooseMachine && <WorkspaceGlyph mark="down" className="shrink-0" />}
                    </PopoverTrigger>
                    <PopoverPopup
                      data-captains=""
                      className="t3-captains-studio motion-reduce:transition-none"
                      align="end"
                      padding="none"
                      collisionAvoidance={collisionAvoidance}
                    >
                      <div
                        className="max-h-[min(45dvh,var(--available-height))] w-52 max-w-[calc(100dvw-2rem)] overflow-y-auto overscroll-contain p-1"
                        onKeyDown={(event) => {
                          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                          event.preventDefault();
                          const buttons = Array.from(
                            event.currentTarget.querySelectorAll("button"),
                          );
                          const current = buttons.findIndex((button) => button === event.target);
                          const step = event.key === "ArrowDown" ? 1 : -1;
                          buttons[(current + step + buttons.length) % buttons.length]?.focus();
                        }}
                      >
                        {Array.from(machines, ([id, label]) => (
                          <button
                            key={id}
                            type="button"
                            aria-pressed={id === environmentId}
                            className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-sm outline-none hover:bg-accent focus-visible:bg-accent"
                            onClick={() => {
                              if (id !== environmentId) {
                                setProject(null);
                                setError("");
                              }
                              setMachine(id);
                              setMachineOpen(false);
                            }}
                          >
                            <span className="truncate">{label}</span>
                            {id === environmentId && (
                              <WorkspaceGlyph mark="check" className="ms-auto shrink-0" />
                            )}
                          </button>
                        ))}
                      </div>
                    </PopoverPopup>
                  </Popover>
                  <button
                    ref={projectButton}
                    type="button"
                    className={row}
                    disabled={!machineAvailable}
                    onClick={() => setChoosing(true)}
                  >
                    Project
                    <span className="ms-auto flex min-w-0 items-center gap-2 text-muted-foreground">
                      {selectedProject && !selectedProject.isScratch ? (
                        <CaptainProjectIcon project={selectedProject} />
                      ) : project && !selectedProject ? (
                        <FolderIcon className="size-4 shrink-0" />
                      ) : (
                        <FileIcon className="size-4 shrink-0" />
                      )}
                      <span className="truncate" dir="auto" title={projectTitle || undefined}>
                        {selectedProject?.isScratch || !project
                          ? "Scratch"
                          : projectTitle || "Project"}
                      </span>
                    </span>
                    <WorkspaceGlyph mark="next" className="shrink-0 text-muted-foreground" />
                  </button>
                  <div className="flex h-10 min-w-0 items-center justify-between gap-3 ps-2.5 text-sm">
                    Model
                    {selection ? (
                      <ProviderModelPicker
                        key={environmentId}
                        disabled={busy}
                        environmentId={environmentId}
                        activeInstanceId={selection.instanceId}
                        model={selection.model}
                        lockedProvider={null}
                        instanceEntries={entries}
                        modelOptionsByInstance={models}
                        popupAlign="end"
                        triggerClassName="group/model-trigger h-9 max-w-full rounded-[9px] px-2.5 font-normal text-muted-foreground data-popup-open:bg-accent sm:max-w-full [&_[data-chat-provider-model-picker-label]]:flex-initial"
                        triggerDetail={effort.detail}
                        triggerSuffix={
                          <>
                            {effort.suffix}
                            <WorkspaceGlyph mark="down" className="shrink-0" />
                          </>
                        }
                        effortColumn={<ComposerEffortColumn traits={traits} />}
                        footer={
                          // Permissions belong to the project. Only expose model options here.
                          <ComposerPickerFooter
                            traits={traits}
                            runtimeMode={projectSettings.defaultRuntimeMode}
                            runtimeModeOptions={[]}
                            onRuntimeModeChange={() => undefined}
                          />
                        }
                        onInstanceModelChange={(instanceId, model) =>
                          setPicked(pickModelSelection(selection, instanceId, model))
                        }
                      />
                    ) : (
                      <span role="status" className="truncate pe-2.5 text-muted-foreground">
                        {config
                          ? "No models available"
                          : environmentId
                            ? "Unavailable"
                            : "Connecting…"}
                      </span>
                    )}
                  </div>
                </div>
              </fieldset>
              {error && (
                <p role="alert" className="mt-2 px-2 text-sm wrap-anywhere text-error-foreground">
                  {error}
                </p>
              )}
            </DialogPanel>
            <DialogFooter variant="bare" className="px-4">
              {profile && (
                <Button
                  ref={deleteButton}
                  variant="ghost-destructive"
                  size="sm"
                  className="sm:me-auto"
                  disabled={busy}
                  onClick={() => {
                    setConfirmingDelete(true);
                    requestAnimationFrame(() => cancelDeleteButton.current?.focus());
                  }}
                >
                  Delete Captain
                </Button>
              )}
              <Button variant="ghost" size="sm" disabled={busy} onClick={closeStudioDialog}>
                Cancel
              </Button>
              <Button
                size="sm"
                disabled={busy || !name.trim() || !machineAvailable}
                onClick={() => void save()}
              >
                <span className="grid">
                  <span
                    className="col-start-1 row-start-1 aria-[hidden=true]:invisible"
                    aria-hidden={busy}
                  >
                    {profile ? "Save" : "Create Captain"}
                  </span>
                  <span
                    className="col-start-1 row-start-1 aria-[hidden=true]:invisible"
                    aria-hidden={!busy}
                  >
                    Saving…
                  </span>
                </span>
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}

export function CaptainStudioDialog() {
  const dialog = useCaptainStudioDialog();
  const profile = useCaptain(dialog.captainId);
  if (!dialog.open || (dialog.mode === "edit" && !profile)) return null;
  return <Studio key={dialog.captainId ?? "new"} profile={profile} />;
}

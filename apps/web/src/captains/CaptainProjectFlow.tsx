import {
  getCloneDirectoryName,
  getCloneDestinationPath,
} from "@t3tools/client-runtime/operations/projects";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import {
  findProjectByPath,
  inferProjectTitleFromPath,
  isScratchProject,
} from "@t3tools/client-runtime/state/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { cloneUrlProtocol } from "@t3tools/shared/cloneUrl";
import { FileIcon, FolderGit2Icon, FolderPlusIcon, LinkIcon } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { ProjectFavicon } from "../components/ProjectFavicon";
import { Button } from "../components/ui/button";
import { DialogHeader, DialogPanel, DialogTitle } from "../components/ui/dialog";
import { WorkspaceGlyph } from "../components/ui/WorkspaceGlyph";
import { useScratchProject } from "../hooks/useScratchProject";
import { useClientSettings } from "../hooks/useSettings";
import { cn, newProjectId } from "../lib/utils";
import { readLocalApi } from "../localApi";
import { useProjects } from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { projectEnvironment, useProjectIconFallbacks } from "../state/projects";
import { sourceControlEnvironment } from "../state/sourceControl";
import { useAtomCommand } from "../state/use-atom-command";

function parentDirectoryOf(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  if (trimmed.length === 0) return "";
  const separator = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (separator < 0) return "";
  if (separator === 0) return "/";
  const parent = trimmed.slice(0, separator);
  return /^[a-zA-Z]:$/.test(parent) ? `${parent}\\` : parent;
}

function commonProjectsParent(projects: ReadonlyArray<{ readonly workspaceRoot: string }>): string {
  const parents = projects
    .map((project) => parentDirectoryOf(project.workspaceRoot))
    .filter((parent) => parent.length > 0);
  if (parents.length === 0) return "";
  const first = parents[0]!.replace(/\\/g, "/");
  let parts = first.split("/");
  for (const parent of parents.slice(1)) {
    const other = parent.replace(/\\/g, "/").split("/");
    let shared = 0;
    while (shared < parts.length && shared < other.length && parts[shared] === other[shared]) {
      shared += 1;
    }
    parts = parts.slice(0, shared);
  }
  const joined = parts.join("/");
  return joined.length === 0 ? "" : joined;
}

type Step = "search" | "clone" | "create";
type Project = { id: string; title: string };
type Choice = {
  key: string;
  label: string;
  path?: string;
  hint?: string;
  icon: ReactNode;
  choose: () => void;
};

const iconSize = "size-4 shrink-0";

export function CaptainProjectIcon({
  project,
  defer = false,
}: {
  project: EnvironmentProject;
  defer?: boolean;
}) {
  const grouping = useClientSettings(selectProjectGroupingSettings);
  const fallbacks = useProjectIconFallbacks(project, grouping);
  return (
    <ProjectFavicon
      project={project}
      fallbackProjects={fallbacks}
      className={iconSize}
      defer={defer}
    />
  );
}

export function CaptainProjectFlow({
  environmentId,
  projectId,
  onSelect,
  onBack,
}: {
  environmentId: EnvironmentId;
  projectId: string;
  onSelect: (project: Project | null) => void;
  onBack: () => void;
}) {
  const primary = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const local = environmentId === primary;
  const { scratchWorkspaceRootFor } = useScratchProject();
  const scratch = scratchWorkspaceRootFor(environmentId);
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId &&
      !project.archivedAt &&
      !isScratchProject(project, scratch),
  );
  const root =
    environments.find((item) => item.environmentId === environmentId)?.serverConfig
      ?.newProjectsRoot ?? commonProjectsParent(projects);
  const create = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const clone = useAtomCommand(sourceControlEnvironment.startProjectClone, {
    reportFailure: false,
  });
  const [step, setStep] = useState<Step>("search");
  const [query, setQuery] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [index, setIndex] = useState<number | null>(null);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  function changeStep(next: Step) {
    setStep(next);
    setError("");
    setValue("");
    input.current?.focus();
  }

  function back() {
    if (busy) return;
    if (step === "search") onBack();
    else changeStep("search");
  }

  async function add(action: "open" | "clone" | "create") {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const text = value.trim();
      let path: string;
      if (action === "open") {
        const api = readLocalApi();
        if (!api || !window.desktopBridge)
          throw new Error("Open the desktop app to choose a folder.");
        const picked = await api.dialogs.pickFolder(root ? { initialPath: root } : undefined);
        if (!picked || !input.current) return;
        path = picked;
      } else {
        if (!root) throw new Error("Connect this machine to choose a project folder.");
        if (action === "clone" && !cloneUrlProtocol(text)) {
          throw new Error("Enter an HTTPS or SSH repository URL.");
        }
        const name = action === "clone" ? getCloneDirectoryName(text) : text;
        if (!name || name === "." || name === ".." || /[/\\:]/.test(name)) {
          throw new Error("Enter a single folder name.");
        }
        path = getCloneDestinationPath(root, name);
      }
      const existing = findProjectByPath(projects, path);
      if (existing) {
        if (action !== "open")
          throw new Error("This project already exists. Choose it from the list.");
        onSelect(existing);
        return;
      }
      const id = newProjectId();
      const title = inferProjectTitleFromPath(path);
      if (action === "clone") {
        const result = await clone({
          environmentId,
          input: {
            projectId: id,
            title,
            createdAt: new Date().toISOString(),
            remoteUrl: text,
            destinationPath: path,
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        if (input.current) onSelect({ id: result.value.projectId, title });
      } else {
        const result = await create({
          environmentId,
          input: {
            projectId: id,
            title,
            workspaceRoot: path,
            createWorkspaceRootIfMissing: action === "create",
            defaultModelSelection: null,
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        if (input.current) onSelect({ id, title });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not add the project.");
    } finally {
      setBusy(false);
    }
  }

  const filter = query.trim().toLowerCase();
  const options: Choice[] = [
    {
      key: "scratch",
      label: "Scratch",
      icon: <FileIcon className={iconSize} />,
      choose: () => onSelect(null),
    },
    ...projects.map((project): Choice => ({
      key: "project-" + project.id,
      label: project.title,
      path: project.workspaceRoot,
      icon: <CaptainProjectIcon project={project} defer />,
      choose: () => onSelect(project),
    })),
  ];
  const choices = options.filter((item) =>
    (item.label + " " + (item.path ?? "")).toLowerCase().includes(filter),
  );
  const projectCount = choices.length;
  if (local)
    choices.push({
      key: "open",
      label: "Local folder",
      hint: "Open folder",
      icon: <FolderPlusIcon className={iconSize} />,
      choose: () => void add("open"),
    });
  choices.push(
    {
      key: "clone",
      label: "Git URL",
      hint: "Clone repository",
      icon: <LinkIcon className={iconSize} />,
      choose: () => changeStep("clone"),
    },
    {
      key: "create",
      label: "New project",
      icon: <FolderGit2Icon className={iconSize} />,
      choose: () => changeStep("create"),
    },
  );
  const selectedKey = projectId ? "project-" + projectId : "scratch";
  const selectedIndex = choices.findIndex((item) => item.key === selectedKey);
  const active = Math.min(index ?? Math.max(0, selectedIndex), choices.length - 1);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reveal the current selection when the list mounts or returns from a subpage.
  useLayoutEffect(() => {
    if (step === "search" && list.current) {
      list.current.querySelector("[data-active]")?.scrollIntoView({ block: "nearest" });
    }
  }, [step]);
  const searching = step === "search";
  const title = searching
    ? "Choose project"
    : step === "clone"
      ? "Clone Git repository"
      : "Create new project";
  const placeholder = searching
    ? "Search projects"
    : step === "clone"
      ? "Repository URL"
      : "Project name";

  return (
    <div
      className="flex min-h-0 flex-col"
      onKeyDownCapture={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        back();
      }}
    >
      <DialogHeader className="flex-row items-center gap-1 px-3 py-2">
        <Button size="icon-sm" variant="ghost" aria-label="Back" disabled={busy} onClick={back}>
          <WorkspaceGlyph mark="back" />
        </Button>
        <DialogTitle className="text-[15px] font-[590]">{title}</DialogTitle>
      </DialogHeader>
      <div className="mx-3 mb-2 flex h-9 shrink-0 items-center gap-2 rounded-[9px] bg-muted px-2.5 focus-within:ring-2 focus-within:ring-ring">
        {searching && <WorkspaceGlyph mark="search" className="shrink-0 text-muted-foreground" />}
        <input
          ref={input}
          autoFocus
          readOnly={busy}
          autoComplete="off"
          spellCheck={false}
          role={searching ? "combobox" : undefined}
          aria-label={placeholder}
          aria-expanded={searching || undefined}
          aria-controls={searching ? listId : undefined}
          aria-activedescendant={searching ? listId + "-" + active : undefined}
          placeholder={placeholder}
          className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          value={searching ? query : value}
          onChange={(event) => {
            setError("");
            if (!searching) return setValue(event.target.value);
            setQuery(event.target.value);
            setIndex(0);
            list.current?.scrollTo(0, 0);
          }}
          onKeyDown={(event) => {
            if (busy || event.nativeEvent.isComposing) return;
            if (event.key === "Enter") {
              event.preventDefault();
              if (step === "search") choices[active]?.choose();
              else if (value.trim()) void add(step);
            } else if (searching && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
              event.preventDefault();
              const next =
                (active + (event.key === "ArrowUp" ? -1 : 1) + choices.length) % choices.length;
              setIndex(next);
              list.current?.children[next]?.scrollIntoView({ block: "nearest" });
            }
          }}
        />
      </div>
      <DialogPanel className="space-y-2 px-3 pb-3">
        {searching ? (
          <>
            {projectCount === 0 && (
              <p role="status" className="px-2.5 py-1 text-sm text-muted-foreground">
                No matching projects
              </p>
            )}
            <div
              ref={list}
              id={listId}
              role="listbox"
              aria-label="Projects"
              className="max-h-[min(42dvh,20rem)] overflow-y-auto overscroll-contain"
            >
              {choices.map((item, i) => {
                const selected = item.key === selectedKey;
                const parts = item.path?.split(/[/\\]/);
                return (
                  <button
                    key={item.key}
                    id={listId + "-" + i}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    data-active={i === active ? "" : undefined}
                    aria-selected={selected}
                    disabled={busy}
                    title={item.path}
                    onPointerMove={(event) => {
                      if (event.pointerType === "mouse") setIndex(i);
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={item.choose}
                    className={cn(
                      "flex h-9 w-full items-center gap-2.5 rounded-[9px] px-2.5 text-sm",
                      i === active && "bg-accent text-accent-foreground",
                      i === projectCount && i > 0 && "mt-2",
                    )}
                  >
                    {item.icon}
                    <span className="min-w-0 flex-1 truncate text-start" dir="auto">
                      {item.label}
                    </span>
                    {item.hint && (
                      <span className="max-w-[45%] truncate text-xs text-muted-foreground">
                        {item.hint}
                      </span>
                    )}
                    {parts && (
                      <span className="max-w-[45%] truncate text-xs text-muted-foreground">
                        {parts.length > 3 ? "…/" + parts.slice(-2).join("/") : item.path}
                      </span>
                    )}
                    {selected && <WorkspaceGlyph mark="check" className="shrink-0" />}
                  </button>
                );
              })}
            </div>
          </>
        ) : (
          <div className="flex items-center justify-between gap-3 px-1">
            <span className="truncate text-xs text-muted-foreground" title={root ?? undefined}>
              {root}
            </span>
            <Button size="sm" disabled={busy || !value.trim()} onClick={() => void add(step)}>
              {step === "clone" ? (busy ? "Cloning…" : "Clone") : busy ? "Creating…" : "Create"}
            </Button>
          </div>
        )}
        {error && (
          <p role="alert" className="px-2 text-sm wrap-anywhere text-error-foreground">
            {error}
          </p>
        )}
      </DialogPanel>
    </div>
  );
}

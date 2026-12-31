import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeFsPromises from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";

import { buildBotAgentsMd } from "./botPrompts.ts";
import type { Captain, LearnedLesson, LearnedLessonKind } from "./captainTypes.ts";
import {
  T3_VISUAL_EXPLAINER_SKILL_MD,
  T3_VISUAL_EXPLAINER_SKILL_RELATIVE_PATH,
} from "./defaultSkills.ts";

const DEFAULT_CREW_MD = `# Crew Standing Rules

These standing rules apply to every internal worker thread this Captain spawns.

- Give concise proof of the work: the exact tests run and their result, or a screenshot or video path for visual changes.
- Say which checks were not run when something is unverified.
- Never dump raw diffs or full file contents in your final message.
- Put any question for the user in your final message so the Captain can answer or relay it.
- End with \`[no_reply_needed]\` when nothing about the work needs a user update.
- Never use em dashes.
`;

export interface BotFolderOptions {
  readonly stateDir?: string;
  readonly botsRoot?: string;
  readonly now?: () => Date;
}

const trimNonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
};

export function resolveBotsRoot(stateDir: string, options: BotFolderOptions = {}): string {
  const explicit = trimNonEmpty(options.botsRoot);
  if (explicit !== undefined) return NodePath.resolve(explicit);
  const envRoot = trimNonEmpty(process.env.T3_CAPTAINS_BOTS_DIR);
  if (envRoot !== undefined) return NodePath.resolve(envRoot);
  const base = trimNonEmpty(stateDir) ?? NodePath.join(NodeOs.homedir(), ".t3", "userdata");
  return NodePath.join(base, "captains-bots");
}

export function resolveBotFolder(
  bot: Pick<Captain, "id" | "folderPath">,
  options: BotFolderOptions = {},
): string {
  const explicitRoot = trimNonEmpty(options.botsRoot);
  if (explicitRoot !== undefined) return NodePath.join(NodePath.resolve(explicitRoot), bot.id);
  if (trimNonEmpty(bot.folderPath) !== undefined) return bot.folderPath;
  return NodePath.join(resolveBotsRoot(options.stateDir ?? "", options), bot.id);
}

const safeGitName = (value: string): string =>
  value.replaceAll(/[\r\n"\\]/g, " ").trim() || "Captain";
const safeGitEmail = (bot: Pick<Captain, "id">): string =>
  `${bot.id.replaceAll(/[^a-zA-Z0-9._-]/g, "-") || "captain"}@captains.local`;

const gitNullPath = process.platform === "win32" ? "NUL" : "/dev/null";

const gitIsolationArgs = (bot: Pick<Captain, "id" | "name">): ReadonlyArray<string> => [
  "-c",
  `core.hooksPath=${gitNullPath}`,
  "-c",
  `core.excludesFile=${gitNullPath}`,
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  `user.name=${safeGitName(bot.name)}`,
  "-c",
  `user.email=${safeGitEmail(bot)}`,
];

interface GitResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

function runGit(
  folder: string,
  bot: Pick<Captain, "id" | "name">,
  args: ReadonlyArray<string>,
  options: { readonly input?: string } = {},
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("git", [...gitIsolationArgs(bot), ...args], {
      cwd: folder,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "true",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
    if (options.input !== undefined) {
      child.stdin.end(options.input);
    } else {
      child.stdin.end();
    }
  });
}

async function runGitChecked(
  folder: string,
  bot: Pick<Captain, "id" | "name">,
  args: ReadonlyArray<string>,
  options: { readonly input?: string } = {},
): Promise<GitResult> {
  const result = await runGit(folder, bot, args, options);
  if (result.exitCode !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`git ${args.join(" ")} failed in ${folder}: ${detail}`);
  }
  return result;
}

const folderLocks = new Map<string, Promise<void>>();

async function withFolderLock<T>(folder: string, operation: () => Promise<T>): Promise<T> {
  const previous = folderLocks.get(folder) ?? Promise.resolve();
  let release: (() => void) | undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  folderLocks.set(folder, queued);
  await previous;
  try {
    return await operation();
  } finally {
    release?.();
    if (folderLocks.get(folder) === queued) folderLocks.delete(folder);
  }
}

async function exists(candidate: string): Promise<boolean> {
  try {
    await NodeFsPromises.lstat(candidate);
    return true;
  } catch {
    return false;
  }
}

async function isNonEmptyFile(candidate: string): Promise<boolean> {
  try {
    const stat = await NodeFsPromises.stat(candidate);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

async function ensureAgentsFile(folder: string, bot: Captain): Promise<void> {
  const agentsPath = NodePath.join(folder, "AGENTS.md");
  if (await isNonEmptyFile(agentsPath)) return;
  await NodeFsPromises.writeFile(
    agentsPath,
    buildBotAgentsMd({ ...bot, folderPath: folder }),
    "utf8",
  );
}

async function ensureCrewFile(folder: string): Promise<boolean> {
  const crewPath = NodePath.join(folder, "CREW.md");
  if (await isNonEmptyFile(crewPath)) return false;
  await NodeFsPromises.writeFile(crewPath, DEFAULT_CREW_MD, "utf8");
  return true;
}

async function ensureClaudeFile(folder: string): Promise<void> {
  const claudePath = NodePath.join(folder, "CLAUDE.md");
  if (await exists(claudePath)) return;
  await NodeFsPromises.writeFile(claudePath, "@AGENTS.md\n", "utf8");
}

async function ensureGitignore(folder: string): Promise<void> {
  const gitignorePath = NodePath.join(folder, ".gitignore");
  const current = (await NodeFsPromises.readFile(gitignorePath, "utf8").catch(() => "")).trim();
  if (current.split(/\r?\n/).some((line) => line.trim() === "/CLAUDE.md")) return;
  const next = current.length === 0 ? "/CLAUDE.md\n" : `${current}\n/CLAUDE.md\n`;
  await NodeFsPromises.writeFile(gitignorePath, next, "utf8");
}

async function ensureDefaultVisualExplainerSkill(folder: string): Promise<boolean> {
  const skillPath = NodePath.join(folder, T3_VISUAL_EXPLAINER_SKILL_RELATIVE_PATH);
  if (await isNonEmptyFile(skillPath)) return false;
  await NodeFsPromises.mkdir(NodePath.dirname(skillPath), { recursive: true });
  await NodeFsPromises.writeFile(skillPath, T3_VISUAL_EXPLAINER_SKILL_MD, "utf8");
  return true;
}

async function ensureAgentSkillsSymlink(folder: string): Promise<void> {
  const agentsDir = NodePath.join(folder, ".agents");
  const linkPath = NodePath.join(agentsDir, "skills");
  const skillsDir = NodePath.join(folder, ".claude", "skills");
  await NodeFsPromises.mkdir(agentsDir, { recursive: true });
  if (await exists(linkPath)) return;
  try {
    if (process.platform === "win32") {
      await NodeFsPromises.symlink(skillsDir, linkPath, "junction");
    } else {
      await NodeFsPromises.symlink("../.claude/skills", linkPath, "dir");
    }
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return;
    if (
      process.platform === "win32" &&
      (code === "EPERM" || code === "EACCES" || code === "ENOTSUP")
    ) {
      await NodeFsPromises.mkdir(linkPath, { recursive: true });
      return;
    }
    throw cause;
  }
}

async function ensureInitialCommit(folder: string, bot: Captain): Promise<void> {
  const gitDir = NodePath.join(folder, ".git");
  if (!(await exists(gitDir))) {
    await runGitChecked(folder, bot, ["init", "-b", "main"]);
  }
  const head = await runGit(folder, bot, ["rev-parse", "--verify", "HEAD"]);
  if (head.exitCode === 0) return;
  await runGitChecked(folder, bot, ["add", "-A"]);
  const staged = await runGitChecked(folder, bot, ["diff", "--cached", "--name-only"]);
  if (staged.stdout.trim().length === 0) return;
  await runGitChecked(folder, bot, ["commit", "-m", "Initial commit"]);
}

async function commitSeededSystemFiles(
  folder: string,
  bot: Captain,
  relativePaths: ReadonlyArray<string>,
): Promise<void> {
  if (relativePaths.length === 0) return;
  const head = await runGit(folder, bot, ["rev-parse", "--verify", "HEAD"]);
  if (head.exitCode !== 0) return;
  await runGitChecked(folder, bot, ["add", "--", ...relativePaths]);
  const staged = await runGitChecked(folder, bot, [
    "diff",
    "--cached",
    "--name-only",
    "--",
    ...relativePaths,
  ]);
  if (staged.stdout.trim().length === 0) return;
  const message =
    relativePaths.length === 1 && relativePaths[0] === T3_VISUAL_EXPLAINER_SKILL_RELATIVE_PATH
      ? "Seed built-in t3-visual-explainer skill"
      : "Seed built-in Captain system files";
  await runGitChecked(folder, bot, ["commit", "-m", message, "--", ...relativePaths]);
}

export async function prepareBotFolder(
  bot: Pick<Captain, "id" | "name" | "folderPath">,
  options: BotFolderOptions = {},
): Promise<string> {
  const folder = resolveBotFolder(bot, options);
  const fullBot = { ...bot, folderPath: folder } as Captain;

  await NodeFsPromises.mkdir(folder, { recursive: true });
  await Promise.all([
    NodeFsPromises.mkdir(NodePath.join(folder, "memory"), { recursive: true }),
    NodeFsPromises.mkdir(NodePath.join(folder, "docs"), { recursive: true }),
    NodeFsPromises.mkdir(NodePath.join(folder, ".claude", "skills"), { recursive: true }),
  ]);

  await ensureAgentsFile(folder, fullBot);
  await ensureClaudeFile(folder);
  await ensureGitignore(folder);
  await ensureAgentSkillsSymlink(folder);
  await withFolderLock(folder, async () => {
    const seededPaths: Array<string> = [];
    if (await ensureCrewFile(folder)) seededPaths.push("CREW.md");
    if (await ensureDefaultVisualExplainerSkill(folder)) {
      seededPaths.push(T3_VISUAL_EXPLAINER_SKILL_RELATIVE_PATH);
    }
    await ensureInitialCommit(folder, fullBot);
    await commitSeededSystemFiles(folder, fullBot, seededPaths);
  });

  return folder;
}

export async function updateBotAgentsName(
  folderPath: string,
  oldName: string,
  newName: string,
): Promise<void> {
  const trimmedOld = oldName.trim();
  const trimmedNew = newName.trim();
  if (trimmedOld.length === 0 || trimmedNew.length === 0 || trimmedOld === trimmedNew) return;
  const folder = NodePath.resolve(folderPath);
  const agentsPath = NodePath.join(folder, "AGENTS.md");
  const oldHeading = `# Your name is ${trimmedOld}`;
  const newHeading = `# Your name is ${trimmedNew}`;
  const bot: Pick<Captain, "id" | "name"> = {
    id: NodePath.basename(folder) || "captain",
    name: trimmedNew,
  };

  await withFolderLock(folder, async () => {
    const current = await NodeFsPromises.readFile(agentsPath, "utf8").catch(() => undefined);
    if (current === undefined) return;
    const eol = current.includes("\r\n") ? "\r\n" : "\n";
    const lines = current.split(/\r?\n/);
    const headingIndex = lines.findIndex((line) => line.trim() === oldHeading);
    if (headingIndex < 0) return;
    lines[headingIndex] = newHeading;
    const next = lines.join(eol);
    if (next === current) return;
    await NodeFsPromises.writeFile(agentsPath, next, "utf8");
    if (!(await exists(NodePath.join(folder, ".git")))) return;
    await runGitChecked(folder, bot, ["add", "--", "AGENTS.md"]);
    const staged = await runGitChecked(folder, bot, [
      "diff",
      "--cached",
      "--name-only",
      "--",
      "AGENTS.md",
    ]);
    if (staged.stdout.trim().length === 0) return;
    await runGitChecked(folder, bot, [
      "commit",
      "-m",
      `Rename captain: ${trimmedOld} -> ${trimmedNew}`,
      "--",
      "AGENTS.md",
    ]);
  });
}

const normalizeRelativePath = (raw: string): string =>
  raw.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");

export function assertSafeLessonPath(lessonPath: string): string {
  const normalized = normalizeRelativePath(lessonPath.trim());
  if (normalized.length === 0) throw new Error("Lesson path is required.");
  if (normalized.includes("\0")) throw new Error("Lesson path is invalid.");
  if (NodePath.posix.isAbsolute(normalized)) throw new Error("Lesson path must be relative.");
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === ".." || segment === "")) {
    throw new Error("Lesson path escapes the bot folder.");
  }
  if (
    normalized !== "AGENTS.md" &&
    normalized !== "CREW.md" &&
    !normalized.startsWith("memory/") &&
    !normalized.startsWith(".claude/skills/")
  ) {
    throw new Error("Lesson path is outside the learned lesson locations.");
  }
  return normalized;
}

const assertSafeCommit = (commit: string): string => {
  const trimmed = commit.trim();
  if (!/^[0-9a-fA-F]{4,64}$/.test(trimmed)) throw new Error("Commit hash is invalid.");
  return trimmed;
};

const parseFrontmatterField = (content: string, field: string): string | undefined => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return undefined;
  const escaped = field.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const value = new RegExp(`^${escaped}:\\s*(.+)$`, "im").exec(match[1] ?? "")?.[1];
  return trimNonEmpty(value);
};

const parseFrontmatterDescription = (content: string): string | undefined =>
  parseFrontmatterField(content, "description");

const firstMeaningfulLine = (content: string): string | undefined => {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (
      trimmed.length === 0 ||
      trimmed === "---" ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("description:") ||
      trimmed.startsWith("name:")
    ) {
      continue;
    }
    return trimmed;
  }
  return undefined;
};

export interface CaptainContextSnapshot {
  readonly folderPath: string;
  readonly agentsMd: string;
  readonly crewMd: string;
  readonly memoryIndex: ReadonlyArray<{ readonly file: string; readonly description: string }>;
  readonly skillsIndex: ReadonlyArray<{ readonly name: string; readonly description: string }>;
}

const MAX_CONTEXT_AGENTS_MD_CHARS = 16_000;
const MAX_CONTEXT_CREW_MD_CHARS = 8_000;
const MAX_CONTEXT_INDEX_ENTRIES = 40;
const MAX_CONTEXT_DESCRIPTION_CHARS = 240;
const MAX_FRONTMATTER_READ_BYTES = 4096;
const TRUNCATION_MARKER = "\n[...truncated...]";

const readUtf8FileSync = (path: string): string => {
  try {
    return NodeFs.readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

const readUtf8PrefixSync = (path: string, maxBytes: number): string => {
  let fd: number | undefined;
  try {
    fd = NodeFs.openSync(path, "r");
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = NodeFs.readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        NodeFs.closeSync(fd);
      } catch {
        // Ignore close failure after a bounded read.
      }
    }
  }
};

const readDirectoryEntriesSorted = (path: string) => {
  try {
    return NodeFs.readdirSync(path, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
  } catch {
    return [];
  }
};

const capContextText = (value: string, maxChars: number): string => {
  if (value.length <= maxChars) return value;
  let end = Math.max(0, maxChars - TRUNCATION_MARKER.length);
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}${TRUNCATION_MARKER}`;
};

const capDescription = (value: string): string =>
  value.length <= MAX_CONTEXT_DESCRIPTION_CHARS
    ? value
    : value.slice(0, MAX_CONTEXT_DESCRIPTION_CHARS);

export function readCaptainContextSnapshot(folderPath: string): CaptainContextSnapshot {
  const agentsMd = capContextText(
    readUtf8FileSync(NodePath.join(folderPath, "AGENTS.md")),
    MAX_CONTEXT_AGENTS_MD_CHARS,
  );
  const crewMd = capContextText(
    readUtf8FileSync(NodePath.join(folderPath, "CREW.md")),
    MAX_CONTEXT_CREW_MD_CHARS,
  );

  const memoryDir = NodePath.join(folderPath, "memory");
  const memoryIndex: Array<{ readonly file: string; readonly description: string }> = [];
  const memoryEntries = readDirectoryEntriesSorted(memoryDir).sort((left, right) =>
    right.name.localeCompare(left.name),
  );
  for (const entry of memoryEntries) {
    if (memoryIndex.length >= MAX_CONTEXT_INDEX_ENTRIES) break;
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
    const content = readUtf8PrefixSync(
      NodePath.join(memoryDir, entry.name),
      MAX_FRONTMATTER_READ_BYTES,
    );
    const description = capDescription(
      parseFrontmatterDescription(content) ?? firstMeaningfulLine(content) ?? "",
    );
    memoryIndex.push({ file: entry.name, description });
  }

  const skillsDir = NodePath.join(folderPath, ".claude", "skills");
  const skillsIndex: Array<{ readonly name: string; readonly description: string }> = [];
  for (const entry of readDirectoryEntriesSorted(skillsDir)) {
    if (skillsIndex.length >= MAX_CONTEXT_INDEX_ENTRIES) break;
    if (!entry.isDirectory()) continue;
    const skillPath = NodePath.join(skillsDir, entry.name, "SKILL.md");
    if (!NodeFs.existsSync(skillPath)) continue;
    const content = readUtf8PrefixSync(skillPath, MAX_FRONTMATTER_READ_BYTES);
    const name = parseFrontmatterField(content, "name") ?? entry.name;
    const description = capDescription(
      parseFrontmatterDescription(content) ?? firstMeaningfulLine(content) ?? "",
    );
    skillsIndex.push({ name, description });
  }

  return {
    folderPath,
    agentsMd,
    crewMd,
    memoryIndex,
    skillsIndex,
  };
}

const truncateSummary = (value: string, max = 180): string => {
  const flattened = value.replaceAll(/\s+/g, " ").trim();
  return flattened.length <= max ? flattened : `${flattened.slice(0, max - 1)}…`;
};

async function firstAddedLine(
  folder: string,
  bot: Captain,
  commit: string,
  path: string,
): Promise<string | undefined> {
  const result = await runGit(folder, bot, [
    "show",
    "--format=",
    "--unified=0",
    commit,
    "--",
    path,
  ]);
  if (result.exitCode !== 0) return undefined;
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const added = line.slice(1).trim();
    if (
      added.length === 0 ||
      added === "---" ||
      added.startsWith("#") ||
      added.startsWith("description:") ||
      added.startsWith("name:")
    ) {
      continue;
    }
    return added;
  }
  return undefined;
}

async function summarizeLesson(
  folder: string,
  bot: Captain,
  commit: string,
  kind: LearnedLessonKind,
  lessonPath: string,
  changedFile: string,
): Promise<string> {
  if (kind === "skill") {
    const skillFile = NodePath.join(folder, lessonPath, "SKILL.md");
    const content = await NodeFsPromises.readFile(skillFile, "utf8").catch(() => "");
    const fromFile = parseFrontmatterDescription(content) ?? firstMeaningfulLine(content);
    if (fromFile !== undefined) return truncateSummary(fromFile);
    const added = await firstAddedLine(folder, bot, commit, changedFile);
    return truncateSummary(added ?? `Updated skill ${lessonPath}`);
  }
  if (kind === "memory") {
    const content = await NodeFsPromises.readFile(NodePath.join(folder, lessonPath), "utf8").catch(
      () => "",
    );
    const fromFile = parseFrontmatterDescription(content) ?? firstMeaningfulLine(content);
    if (fromFile !== undefined) return truncateSummary(fromFile);
    const added = await firstAddedLine(folder, bot, commit, lessonPath);
    return truncateSummary(added ?? `Saved memory ${NodePath.posix.basename(lessonPath)}`);
  }
  const added = await firstAddedLine(folder, bot, commit, lessonPath);
  const fallback =
    lessonPath === "CREW.md"
      ? "Updated crew standing rules in CREW.md"
      : "Updated standing rules in AGENTS.md";
  return truncateSummary(added ?? fallback);
}

interface LessonCandidate {
  readonly kind: LearnedLessonKind;
  readonly path: string;
  readonly changedFile: string;
}

export function lessonCandidateForChangedFile(rawPath: string): LessonCandidate | undefined {
  const path = normalizeRelativePath(rawPath);
  if (path === "AGENTS.md" || path === "CREW.md") {
    return { kind: "rule", path, changedFile: path };
  }
  if (path.startsWith("memory/") && path.length > "memory/".length) {
    if (path.endsWith("/")) return undefined;
    return { kind: "memory", path, changedFile: path };
  }
  if (path.startsWith(".claude/skills/")) {
    const rest = path.slice(".claude/skills/".length);
    const skillName = rest.split("/", 1)[0];
    if (!skillName) return undefined;
    return {
      kind: "skill",
      path: `.claude/skills/${skillName}`,
      changedFile: path,
    };
  }
  return undefined;
}

export async function commitBotTurn(
  bot: Pick<Captain, "id" | "name" | "folderPath">,
  options: BotFolderOptions = {},
): Promise<ReadonlyArray<LearnedLesson>> {
  const folder = resolveBotFolder(bot, options);
  const fullBot = { ...bot, folderPath: folder } as Captain;

  return withFolderLock(folder, async () => {
    await runGitChecked(folder, fullBot, ["add", "-A"]);
    const stagedNames = await runGitChecked(folder, fullBot, [
      "diff",
      "--cached",
      "--name-only",
      "-z",
    ]);
    const changedFiles = stagedNames.stdout
      .split("\0")
      .map((entry) => normalizeRelativePath(entry))
      .filter((entry) => entry.length > 0);
    if (changedFiles.length === 0) return [];

    const now = options.now?.() ?? new Date();
    await runGitChecked(folder, fullBot, ["commit", "-m", `Turn update: ${now.toISOString()}`]);
    const commit = (await runGitChecked(folder, fullBot, ["rev-parse", "HEAD"])).stdout.trim();

    const grouped = new Map<string, LessonCandidate>();
    for (const changedFile of changedFiles) {
      const candidate = lessonCandidateForChangedFile(changedFile);
      if (!candidate) continue;
      const existing = grouped.get(candidate.path);
      if (existing === undefined) {
        grouped.set(candidate.path, candidate);
      } else if (candidate.kind === "skill") {
        // A skill folder counts as one lesson. Prefer SKILL.md as the summary source when present.
        if (candidate.changedFile.endsWith("/SKILL.md")) grouped.set(candidate.path, candidate);
      }
    }

    const lessons: LearnedLesson[] = [];
    for (const candidate of [...grouped.values()].sort((a, b) => a.path.localeCompare(b.path))) {
      const summary = await summarizeLesson(
        folder,
        fullBot,
        commit,
        candidate.kind,
        candidate.path,
        candidate.changedFile,
      );
      lessons.push({
        id: `${commit}:${candidate.path}`,
        commit,
        kind: candidate.kind,
        path: candidate.path,
        summary,
        createdAt: now.toISOString(),
        undone: false,
      });
    }
    return lessons;
  });
}

export async function readLessonDiff(
  bot: Pick<Captain, "id" | "name" | "folderPath">,
  commit: string,
  lessonPath: string,
  options: BotFolderOptions = {},
): Promise<string> {
  const folder = resolveBotFolder(bot, options);
  const fullBot = { ...bot, folderPath: folder } as Captain;
  const safeCommit = assertSafeCommit(commit);
  const safePath = assertSafeLessonPath(lessonPath);
  const parent = await runGit(folder, fullBot, ["rev-parse", "--verify", `${safeCommit}^`]);
  if (parent.exitCode === 0) {
    const result = await runGitChecked(folder, fullBot, [
      "diff",
      `${safeCommit}^`,
      safeCommit,
      "--",
      safePath,
    ]);
    return result.stdout;
  }
  const result = await runGitChecked(folder, fullBot, [
    "show",
    "--format=",
    "--patch",
    safeCommit,
    "--",
    safePath,
  ]);
  return result.stdout;
}

export async function undoLesson(
  bot: Pick<Captain, "id" | "name" | "folderPath">,
  commit: string,
  lessonPath: string,
  options: BotFolderOptions = {},
): Promise<{ readonly undone: true; readonly commit: string | null }> {
  const folder = resolveBotFolder(bot, options);
  const fullBot = { ...bot, folderPath: folder } as Captain;
  const safeCommit = assertSafeCommit(commit);
  const safePath = assertSafeLessonPath(lessonPath);

  return withFolderLock(folder, async () => {
    const reverseDiff = await runGitChecked(folder, fullBot, [
      "diff",
      safeCommit,
      `${safeCommit}^`,
      "--",
      safePath,
    ]);
    if (reverseDiff.stdout.trim().length === 0) {
      return { undone: true as const, commit: null };
    }
    let applied = await runGit(folder, fullBot, ["apply", "--whitespace=nowarn", "-"], {
      input: reverseDiff.stdout,
    });
    if (applied.exitCode !== 0) {
      applied = await runGit(folder, fullBot, ["apply", "--3way", "--whitespace=nowarn", "-"], {
        input: reverseDiff.stdout,
      });
    }
    if (applied.exitCode !== 0) {
      const detail = [applied.stdout, applied.stderr].filter(Boolean).join("\n").trim();
      await runGit(folder, fullBot, ["reset", "--", safePath]);
      const restored = await runGit(folder, fullBot, ["checkout", "HEAD", "--", safePath]);
      if (restored.exitCode !== 0) {
        await NodeFsPromises.rm(NodePath.join(folder, safePath), {
          recursive: true,
          force: true,
        }).catch(() => undefined);
      }
      throw new Error(`Could not apply reverse patch for ${safePath}: ${detail}`);
    }
    await runGitChecked(folder, fullBot, ["add", "-A", "--", safePath]);
    const staged = await runGitChecked(folder, fullBot, [
      "diff",
      "--cached",
      "--name-only",
      "--",
      safePath,
    ]);
    if (staged.stdout.trim().length === 0) return { undone: true as const, commit: null };
    const message = `Undone by the user: ${safePath}`;
    const commitResult = await runGitChecked(folder, fullBot, [
      "commit",
      "-m",
      message,
      "--",
      safePath,
    ]);
    const head = await runGit(folder, fullBot, ["rev-parse", "HEAD"]);
    if (commitResult.exitCode !== 0 || head.exitCode !== 0) {
      return { undone: true as const, commit: null };
    }
    return { undone: true as const, commit: head.stdout.trim() };
  });
}

export function lessonIdFor(commit: string, lessonPath: string): string {
  return `${commit}:${normalizeRelativePath(lessonPath)}`;
}

export function hashBotContent(content: string): string {
  return NodeCrypto.createHash("sha256").update(content, "utf8").digest("hex");
}

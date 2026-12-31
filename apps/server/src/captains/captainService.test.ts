import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  commitBotTurn,
  prepareBotFolder,
  readCaptainContextSnapshot,
  readLessonDiff,
  resolveBotsRoot,
  undoLesson,
} from "./botFolder.ts";
import {
  buildBotAgentsMd,
  buildCaptainTurn1Charter,
  buildKickoffPrompt,
  buildWorkerAddendum,
} from "./botPrompts.ts";
import {
  T3_VISUAL_EXPLAINER_SKILL_MD,
  T3_VISUAL_EXPLAINER_SKILL_RELATIVE_PATH,
} from "./defaultSkills.ts";
import {
  CaptainReactor,
  MAX_SEEN_HASHES,
  MAX_SEEN_KEYS,
  MAX_WAKE_RETRIES,
  NUDGE_RETRY_MS,
  STALL_MS,
  WAKE_RETRY_BASE_MS,
} from "./captainReactor.ts";
import {
  CaptainRegistry,
  CaptainValidationError,
  resetCaptainRegistryCache,
  type CaptainRegistryChangeEvent,
} from "./captainService.ts";
import type { Captain, CaptainReportBatch } from "./captainTypes.ts";

const tempDirs: Array<string> = [];
const originalBotsDir = process.env.T3_CAPTAINS_BOTS_DIR;

function makeTempDir(prefix: string): string {
  const dir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const flushMicrotasks = async (): Promise<void> => {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
};

function makeCaptain(folderPath: string, overrides: Partial<Captain> = {}): Captain {
  const now = new Date().toISOString();
  return {
    id: "ada",
    name: "Ada",
    appearance: {},
    project: null,
    projectId: null,
    model: null,
    coordinatorThreadId: null,
    internalThreadIds: [],
    order: 0,
    folderPath,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

afterEach(() => {
  resetCaptainRegistryCache();
  if (originalBotsDir === undefined) {
    delete process.env.T3_CAPTAINS_BOTS_DIR;
  } else {
    process.env.T3_CAPTAINS_BOTS_DIR = originalBotsDir;
  }
  for (const dir of tempDirs.splice(0)) {
    NodeFs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("bot prompts", () => {
  it("builds a native T3 Code charter without em dashes", () => {
    const charter = buildBotAgentsMd({ name: "Ada", folderPath: "/tmp/ada" });
    expect(charter).toContain("# Your name is Ada");
    expect(charter).toContain("[no_reply_needed]");
    expect(charter).toContain("delegate_task");
    expect(charter).toContain("orchestrator_capabilities");
    expect(charter).toContain("t3_environment_links");
    expect(charter).toContain("CREW.md");
    expect(charter.toLowerCase()).not.toContain("deepseek");
    expect(charter.toLowerCase()).not.toContain("claude-");
    expect(charter.toLowerCase()).not.toContain("gpt-");
    expect(charter.toLowerCase()).not.toContain("gemini-");
    expect(charter).not.toContain("\u2014");

    const kickoff = buildKickoffPrompt({ name: "Ada" }, ["Alpha", "Beta"]);
    expect(kickoff).toContain("Ada");
    expect(kickoff).toContain("Alpha, Beta");
    expect(kickoff).not.toContain("interactive");

    const addendum = buildWorkerAddendum({ name: "Ada" });
    expect(addendum).toContain("Ada");
    expect(addendum).toContain("[no_reply_needed]");
    expect(addendum).not.toContain("\u2014");

    expect(charter).toContain("t3_thread_send");
    expect(charter).toContain("isolation");
    expect(charter).toContain("disjoint file ownership");
    expect(charter).toContain("Proactive Self-Healing");
    expect(charter).toContain("Undone by the user");
    expect(charter.length).toBeLessThanOrEqual(7_000);
    expect(charter).toContain("what counts as done");
    expect(charter).toContain("out of scope");
    expect(charter).toContain("disjoint file ownership");
    expect(charter).toContain("t3-visual-explainer/SKILL.md");
    expect(charter).toContain("html_preview");
    expect(charter).toContain("html_render");
    expect(charter).toContain("Mermaid");
    expect(charter).toContain("strongest connected model");
    expect(charter).toContain("controlled concurrent waves");
    expect(charter).toContain("429");
    expect(charter).toContain("/tmp/ada/docs/");
    expect(charter).toContain("orchestrator_capabilities");
    expect(charter).toMatch(/orchestrator_capabilities.*with \`search\`/s);
    expect(charter.toLowerCase()).not.toMatch(/(deepseek|astra|ib-\d+|gemini|grok-\d|gpt-\d)/);

    const turn1 = buildCaptainTurn1Charter(
      { name: "Ada", folderPath: "/tmp/ada" },
      {
        folderPath: "/tmp/ada",
        agentsMd: "",
        memoryIndex: [{ file: "2026-01-01-billing.md", description: "Billing lives in payments" }],
        skillsIndex: [{ name: "deploy", description: "Deploy the web app" }],
      },
    );
    expect(turn1).toContain("/tmp/ada");
    expect(turn1).toContain("# Your name is Ada");
    expect(turn1).toContain("memory/2026-01-01-billing.md: Billing lives in payments");
    expect(turn1).toContain("- deploy: Deploy the web app");
    expect(turn1).toContain("raw user text");
    expect(turn1).not.toContain("\u2014");
  });

  it("bounds the Captain charter and forbids coordinator foreground polling loops", () => {
    const charter = buildBotAgentsMd({ name: "Ada", folderPath: "/tmp/ada" });
    expect(charter.length).toBeLessThanOrEqual(7_000);
    expect(charter).not.toContain("\u2014");
    expect(charter).toContain(
      "no `sleep`, `time.sleep`, `while`/`until` polling loops, `watch`, `tail -f`",
    );
    expect(charter).toContain("keep foreground commands <=30s");
    expect(charter).toContain("over 30 seconds");
    expect(charter).toContain(">30s");
    expect(charter).toContain(
      "builds, test suites, Docker pushes, remote polling, or any >30s wait/monitoring job",
    );
    expect(charter).toContain(
      "ALWAYS delegate to an async `delegate_task` worker and end the coordinator turn immediately",
    );
  });
});

describe("bot folder", () => {
  it("resolves a portable bots root from env or the state dir", () => {
    const stateDir = makeTempDir("captains-portable-");
    const previous = process.env.T3_CAPTAINS_BOTS_DIR;
    try {
      delete process.env.T3_CAPTAINS_BOTS_DIR;
      expect(resolveBotsRoot(stateDir)).toBe(NodePath.join(stateDir, "captains-bots"));
      const custom = NodePath.join(stateDir, "custom-bots");
      process.env.T3_CAPTAINS_BOTS_DIR = ` ${custom} `;
      expect(resolveBotsRoot(stateDir)).toBe(NodePath.resolve(custom));
    } finally {
      if (previous === undefined) delete process.env.T3_CAPTAINS_BOTS_DIR;
      else process.env.T3_CAPTAINS_BOTS_DIR = previous;
    }
  });

  it("prepares the folder, links skills and preserves AGENTS.md edits", async () => {
    const botsRoot = makeTempDir("captains-bots-");
    const folderPath = NodePath.join(botsRoot, "ada");
    const captain = makeCaptain(folderPath, { name: "Ada" });

    const prepared = await prepareBotFolder(captain, { botsRoot });
    expect(prepared).toBe(folderPath);
    expect(NodeFs.readFileSync(NodePath.join(folderPath, "AGENTS.md"), "utf8")).toContain(
      "# Your name is Ada",
    );
    expect(NodeFs.readFileSync(NodePath.join(folderPath, "CLAUDE.md"), "utf8")).toBe(
      "@AGENTS.md\n",
    );
    expect(NodeFs.readFileSync(NodePath.join(folderPath, ".gitignore"), "utf8")).toContain(
      "/CLAUDE.md",
    );
    expect(NodeFs.statSync(NodePath.join(folderPath, "memory")).isDirectory()).toBe(true);
    expect(NodeFs.statSync(NodePath.join(folderPath, "docs")).isDirectory()).toBe(true);
    expect(NodeFs.statSync(NodePath.join(folderPath, ".claude", "skills")).isDirectory()).toBe(
      true,
    );
    expect(NodeFs.readlinkSync(NodePath.join(folderPath, ".agents", "skills"))).toBe(
      "../.claude/skills",
    );
    const log = NodeChildProcess.execFileSync("git", ["log", "--format=%s"], {
      cwd: folderPath,
      encoding: "utf8",
    });
    expect(log.trim()).toBe("Initial commit");

    NodeFs.writeFileSync(NodePath.join(folderPath, "AGENTS.md"), "Custom rules\n", "utf8");
    await prepareBotFolder(captain, { botsRoot });
    expect(NodeFs.readFileSync(NodePath.join(folderPath, "AGENTS.md"), "utf8")).toBe(
      "Custom rules\n",
    );
  });

  it("seeds the t3-visual-explainer skill in the initial commit and exposes it in context", async () => {
    const botsRoot = makeTempDir("captains-visual-seed-");
    const folderPath = NodePath.join(botsRoot, "ada");
    const captain = makeCaptain(folderPath, { name: "Ada" });

    await prepareBotFolder(captain, { botsRoot });

    const skillPath = NodePath.join(
      folderPath,
      ".claude",
      "skills",
      "t3-visual-explainer",
      "SKILL.md",
    );
    const linkedSkillPath = NodePath.join(
      folderPath,
      ".agents",
      "skills",
      "t3-visual-explainer",
      "SKILL.md",
    );
    expect(NodeFs.readFileSync(skillPath, "utf8")).toBe(T3_VISUAL_EXPLAINER_SKILL_MD);
    expect(NodeFs.readFileSync(linkedSkillPath, "utf8")).toBe(T3_VISUAL_EXPLAINER_SKILL_MD);
    expect(T3_VISUAL_EXPLAINER_SKILL_MD).not.toContain("\u2014");
    expect(T3_VISUAL_EXPLAINER_SKILL_MD).toContain("name: t3-visual-explainer");

    const status = NodeChildProcess.execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: folderPath,
      encoding: "utf8",
    });
    expect(status).toBe("");
    const log = NodeChildProcess.execFileSync("git", ["log", "--format=%s"], {
      cwd: folderPath,
      encoding: "utf8",
    });
    expect(log.trim()).toBe("Initial commit");
    const committedFiles = NodeChildProcess.execFileSync(
      "git",
      ["show", "--name-only", "--format=", "HEAD"],
      { cwd: folderPath, encoding: "utf8" },
    )
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(committedFiles).toContain(T3_VISUAL_EXPLAINER_SKILL_RELATIVE_PATH);

    const snapshot = readCaptainContextSnapshot(folderPath);
    expect(snapshot.skillsIndex).toContainEqual({
      name: "t3-visual-explainer",
      description:
        "Create crisp, T3-native explanatory diagrams, interactive HTML/SVG visuals, high-DPI PNGs, and short code-driven motion clips instead of walls of text.",
    });
  });

  it("preserves custom edits to the built-in t3-visual-explainer skill", async () => {
    const botsRoot = makeTempDir("captains-visual-upgrade-");
    const folderPath = NodePath.join(botsRoot, "ada");
    const captain = makeCaptain(folderPath, { name: "Ada" });
    await prepareBotFolder(captain, { botsRoot });

    const skillPath = NodePath.join(
      folderPath,
      ".claude",
      "skills",
      "t3-visual-explainer",
      "SKILL.md",
    );
    const customContent =
      "---\nname: t3-visual-explainer\ndescription: Custom skill\n---\n\nMy edits.\n";
    NodeFs.writeFileSync(skillPath, customContent, "utf8");

    await prepareBotFolder(captain, { botsRoot });

    expect(NodeFs.readFileSync(skillPath, "utf8")).toBe(customContent);
  });

  it("seeds and commits the skill into an already initialized folder without touching other files", async () => {
    const botsRoot = makeTempDir("captains-visual-existing-");
    const folderPath = NodePath.join(botsRoot, "ada");
    const captain = makeCaptain(folderPath, { name: "Ada" });
    await prepareBotFolder(captain, { botsRoot });

    const skillDir = NodePath.join(folderPath, ".claude", "skills", "t3-visual-explainer");
    NodeFs.rmSync(skillDir, { recursive: true, force: true });
    NodeChildProcess.execFileSync("git", ["add", "-A"], { cwd: folderPath });
    NodeChildProcess.execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Remove skill"],
      { cwd: folderPath },
    );
    const agentsBefore = NodeFs.readFileSync(NodePath.join(folderPath, "AGENTS.md"), "utf8");
    const crewBefore = NodeFs.readFileSync(NodePath.join(folderPath, "CREW.md"), "utf8");

    await prepareBotFolder(captain, { botsRoot });

    expect(
      NodeFs.readFileSync(
        NodePath.join(folderPath, T3_VISUAL_EXPLAINER_SKILL_RELATIVE_PATH),
        "utf8",
      ),
    ).toBe(T3_VISUAL_EXPLAINER_SKILL_MD);
    expect(NodeFs.readFileSync(NodePath.join(folderPath, "AGENTS.md"), "utf8")).toBe(agentsBefore);
    expect(NodeFs.readFileSync(NodePath.join(folderPath, "CREW.md"), "utf8")).toBe(crewBefore);
    const status = NodeChildProcess.execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: folderPath,
      encoding: "utf8",
    });
    expect(status).toBe("");
    const lastMessage = NodeChildProcess.execFileSync("git", ["log", "-1", "--format=%s"], {
      cwd: folderPath,
      encoding: "utf8",
    }).trim();
    expect(lastMessage).toBe("Seed built-in t3-visual-explainer skill");
    const committedFiles = NodeChildProcess.execFileSync(
      "git",
      ["show", "--name-only", "--format=", "HEAD"],
      { cwd: folderPath, encoding: "utf8" },
    )
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(committedFiles).toEqual([T3_VISUAL_EXPLAINER_SKILL_RELATIVE_PATH]);
  });

  it("commits lessons, summarizes them and undoes a rule safely", async () => {
    const botsRoot = makeTempDir("captains-bots-");
    const folderPath = NodePath.join(botsRoot, "ada");
    const captain = makeCaptain(folderPath, { name: "Ada" });
    await prepareBotFolder(captain, { botsRoot });

    const agentsPath = NodePath.join(folderPath, "AGENTS.md");
    NodeFs.appendFileSync(agentsPath, "\n- Always run the focused test before pushing.\n");
    NodeFs.writeFileSync(
      NodePath.join(folderPath, "memory", "2026-01-01-billing.md"),
      "---\ndescription: Billing code lives in the payments repo\n---\n\nBilling API lives there.\n",
      "utf8",
    );
    const skillDir = NodePath.join(folderPath, ".claude", "skills", "deploy");
    NodeFs.mkdirSync(skillDir, { recursive: true });
    NodeFs.writeFileSync(
      NodePath.join(skillDir, "SKILL.md"),
      "---\nname: deploy\ndescription: Deploy the web app to staging\n---\n\nRun the deploy script.\n",
      "utf8",
    );
    NodeFs.writeFileSync(NodePath.join(skillDir, "deploy.sh"), "#!/bin/sh\necho ok\n", "utf8");

    const lessons = await commitBotTurn(captain, { botsRoot });
    expect(lessons.map((lesson) => lesson.kind).sort()).toEqual(["memory", "rule", "skill"]);
    const rule = lessons.find((lesson) => lesson.kind === "rule");
    const memory = lessons.find((lesson) => lesson.kind === "memory");
    const skill = lessons.find((lesson) => lesson.kind === "skill");
    expect(rule?.summary).toContain("Always run the focused test");
    expect(memory?.summary).toBe("Billing code lives in the payments repo");
    expect(skill?.path).toBe(".claude/skills/deploy");
    expect(skill?.summary).toBe("Deploy the web app to staging");
    expect(lessons.every((lesson) => lesson.undone === false)).toBe(true);

    expect(await commitBotTurn(captain, { botsRoot })).toEqual([]);

    const diff = await readLessonDiff(captain, rule!.commit, rule!.path, { botsRoot });
    expect(diff).toContain("Always run the focused test");

    const undone = await undoLesson(captain, rule!.commit, rule!.path, { botsRoot });
    expect(undone.undone).toBe(true);
    expect(NodeFs.readFileSync(agentsPath, "utf8")).not.toContain("Always run the focused test");
    const lastCommitMessage = NodeChildProcess.execFileSync("git", ["log", "-1", "--format=%s"], {
      cwd: folderPath,
      encoding: "utf8",
    }).trim();
    expect(lastCommitMessage).toBe("Undone by the user: AGENTS.md");
  });

  it("undoes a lesson without staging or committing unrelated dirty files", async () => {
    const botsRoot = makeTempDir("captains-undo-scope-");
    const folderPath = NodePath.join(botsRoot, "ada");
    const captain = makeCaptain(folderPath, { name: "Ada" });
    await prepareBotFolder(captain, { botsRoot });
    const agentsPath = NodePath.join(folderPath, "AGENTS.md");
    NodeFs.appendFileSync(agentsPath, "\n- Keep undo commits scoped to one lesson.\n");
    const lessons = await commitBotTurn(captain, { botsRoot });
    const rule = lessons.find((lesson) => lesson.kind === "rule");
    expect(rule).toBeDefined();

    const crewPath = NodePath.join(folderPath, "CREW.md");
    NodeFs.appendFileSync(crewPath, "\n- Unrelated dirty tracked edit.\n");
    const dirtyFile = NodePath.join(folderPath, "memory", "2026-04-04-dirty.md");
    NodeFs.writeFileSync(dirtyFile, "Unrelated uncommitted memory.\n", "utf8");

    const undone = await undoLesson(captain, rule!.commit, rule!.path, { botsRoot });
    expect(undone.undone).toBe(true);
    expect(undone.commit).not.toBeNull();

    const committedFiles = NodeChildProcess.execFileSync(
      "git",
      ["show", "--name-only", "--format=", "HEAD"],
      { cwd: folderPath, encoding: "utf8" },
    )
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(committedFiles).toEqual(["AGENTS.md"]);
    const status = NodeChildProcess.execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: folderPath,
      encoding: "utf8",
    });
    expect(status).toContain(" M CREW.md");
    expect(status).toContain("?? memory/2026-04-04-dirty.md");
    expect(NodeFs.readFileSync(dirtyFile, "utf8")).toBe("Unrelated uncommitted memory.\n");
  });
});

describe("captain context snapshot", () => {
  it("reads AGENTS.md, memory frontmatter and skill frontmatter with safe caps", () => {
    const folderPath = makeTempDir("captain-context-");
    NodeFs.mkdirSync(NodePath.join(folderPath, "memory"), { recursive: true });
    NodeFs.writeFileSync(NodePath.join(folderPath, "AGENTS.md"), "A".repeat(20_000), "utf8");
    for (let index = 0; index < 45; index += 1) {
      const id = String(index).padStart(2, "0");
      NodeFs.writeFileSync(
        NodePath.join(folderPath, "memory", `2026-01-${id}-fact.md`),
        `---\ndescription: Remembered fact ${id}\n---\n\nBody ${id}.\n`,
        "utf8",
      );
      const skillDir = NodePath.join(folderPath, ".claude", "skills", `skill-${id}`);
      NodeFs.mkdirSync(skillDir, { recursive: true });
      NodeFs.writeFileSync(
        NodePath.join(skillDir, "SKILL.md"),
        `---\nname: Skill ${id}\ndescription: Repeatable procedure ${id}\n---\n\nSteps.\n`,
        "utf8",
      );
    }

    const snapshot = readCaptainContextSnapshot(folderPath);
    expect(snapshot.folderPath).toBe(folderPath);
    expect(snapshot.agentsMd.length).toBe(16_000);
    expect(snapshot.memoryIndex.length).toBe(40);
    expect(snapshot.memoryIndex[0]).toEqual({
      file: "2026-01-44-fact.md",
      description: "Remembered fact 44",
    });
    expect(snapshot.skillsIndex.length).toBe(40);
    expect(snapshot.skillsIndex[0]).toEqual({
      name: "Skill 00",
      description: "Repeatable procedure 00",
    });
  });
});

describe("captain reactor", () => {
  it("classifies P0, P1 and P2 and coalesces batches", async () => {
    const wakes: Array<CaptainReportBatch> = [];
    const reactor = new CaptainReactor({
      quietWindowMs: 35,
      hardCapMs: 200,
      onWake: (_captainId, batch) => {
        wakes.push(batch);
      },
    });
    try {
      const failed = reactor.ingestReport("cap-1", {
        workerThreadId: "w-1",
        runId: "r-1",
        kind: "failed",
        summary: "Tests failed in checkout",
        tests: ["vp test run"],
      });
      expect(failed.action).toBe("wake");
      expect(failed.batch?.payload).toContain("[Captain internal report]");
      expect(failed.batch?.payload).not.toContain("\u2014");
      expect(reactor.hopCount("cap-1")).toBe(1);
      expect(wakes.length).toBe(1);

      const duplicateKey = reactor.ingestReport("cap-1", {
        workerThreadId: "w-1",
        runId: "r-1",
        kind: "failed",
        summary: "Tests failed in checkout",
      });
      expect(duplicateKey.action).toBe("ignored");
      expect(duplicateKey.reason).toBe("duplicate_report");

      const duplicateContent = reactor.ingestReport("cap-1", {
        workerThreadId: "w-1",
        runId: "r-1",
        kind: "attention",
        summary: "Tests failed in checkout",
      });
      expect(duplicateContent.action).toBe("ignored");
      expect(duplicateContent.reason).toBe("duplicate_content");

      const silent = reactor.ingestReport("cap-1", {
        workerThreadId: "w-3",
        runId: "r-3",
        kind: "completed",
        summary: "[no_reply_needed]",
      });
      expect(silent.action).toBe("ignored");
      expect(silent.reason).toBe("empty_or_silent");

      const firstP1 = reactor.ingestReport("cap-1", {
        workerThreadId: "w-4",
        runId: "r-4",
        kind: "completed",
        summary: "Added the export button and tests pass",
      });
      expect(firstP1.action).toBe("coalescing");
      const secondP1 = reactor.ingestReport("cap-1", {
        workerThreadId: "w-5",
        runId: "r-5",
        kind: "completed",
        summary: "Fixed spacing on the settings card",
      });
      expect(secondP1.action).toBe("coalescing");
      expect(reactor.pendingCount("cap-1")).toBe(2);
      expect(wakes.length).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(wakes.length).toBe(2);
      expect(wakes[1]?.reports.length).toBe(2);
      expect(wakes[1]?.payload).toContain("Added the export button");
      expect(wakes[1]?.payload).toContain("Fixed spacing");
      expect(reactor.hopCount("cap-1")).toBe(2);
    } finally {
      reactor.dispose();
    }
  });

  it("flushes a p1 batch on the hard cap and offloads pending work to user turns", async () => {
    const wakes: Array<CaptainReportBatch> = [];
    const reactor = new CaptainReactor({
      quietWindowMs: 5_000,
      hardCapMs: 30,
      onWake: (_captainId, batch) => {
        wakes.push(batch);
      },
    });
    try {
      const result = reactor.ingestReport("cap-2", {
        workerThreadId: "w-1",
        runId: "r-1",
        kind: "completed",
        summary: "Long running migration finished",
      });
      expect(result.action).toBe("coalescing");
      await new Promise((resolve) => setTimeout(resolve, 70));
      expect(wakes.length).toBe(1);
      expect(wakes[0]?.reports.length).toBe(1);

      const queued = reactor.ingestReport("cap-2", {
        workerThreadId: "w-2",
        runId: "r-2",
        kind: "completed",
        summary: "Another batch waiting for the user turn",
      });
      expect(queued.action).toBe("coalescing");
      const piggyback = reactor.resetUserTurn("cap-2");
      expect(piggyback).toContain("Another batch waiting for the user turn");
      expect(reactor.hopCount("cap-2")).toBe(0);
      expect(reactor.pendingCount("cap-2")).toBe(0);
    } finally {
      reactor.dispose();
    }
  });

  it("peeks pending piggyback updates until the turn commits them", () => {
    const wakes: Array<CaptainReportBatch> = [];
    const reactor = new CaptainReactor({
      quietWindowMs: 5_000,
      hardCapMs: 5_000,
      onWake: (_captainId, batch) => {
        wakes.push(batch);
      },
    });
    try {
      const result = reactor.ingestReport("cap-peek", {
        workerThreadId: "worker-peek",
        runId: "run-peek",
        kind: "completed",
        summary: "Pending updates survive until commit",
      });
      expect(result.action).toBe("coalescing");
      const firstPeek = reactor.peekUserTurnPiggyback("cap-peek");
      expect(firstPeek?.payload).toContain("Pending updates survive until commit");
      expect(reactor.pendingCount("cap-peek")).toBe(1);
      expect(reactor.peekUserTurnPiggyback("cap-peek")?.payload).toContain(
        "Pending updates survive until commit",
      );
      expect(reactor.pendingCount("cap-peek")).toBe(1);
      reactor.commitUserTurnPiggyback("cap-peek");
      expect(reactor.pendingCount("cap-peek")).toBe(0);
      expect(reactor.peekUserTurnPiggyback("cap-peek")).toBeNull();
      expect(reactor.hopCount("cap-peek")).toBe(0);
      expect(wakes).toEqual([]);
    } finally {
      reactor.dispose();
    }
  });

  it("keeps reports arriving between peek and commit and only clears delivered keys", () => {
    const reactor = new CaptainReactor({
      quietWindowMs: 5_000,
      hardCapMs: 5_000,
      onWake: () => {},
    });
    try {
      reactor.ingestReport("cap-race", {
        workerThreadId: "worker-first",
        runId: "run-first",
        kind: "completed",
        summary: "First pending update",
      });
      const peeked = reactor.peekUserTurnPiggyback("cap-race");
      expect(peeked?.payload).toContain("First pending update");
      expect(peeked?.keys).toEqual(["worker-first:run-first:completed"]);

      reactor.ingestReport("cap-race", {
        workerThreadId: "worker-second",
        runId: "run-second",
        kind: "completed",
        summary: "Second pending update",
      });
      expect(reactor.pendingCount("cap-race")).toBe(2);

      reactor.commitUserTurnPiggyback("cap-race", peeked?.keys ?? []);
      expect(reactor.pendingCount("cap-race")).toBe(1);
      const remaining = reactor.peekUserTurnPiggyback("cap-race");
      expect(remaining?.payload).toContain("Second pending update");
      expect(remaining?.payload).not.toContain("First pending update");
      expect(remaining?.keys).toEqual(["worker-second:run-second:completed"]);

      reactor.commitUserTurnPiggyback("cap-race", []);
      expect(reactor.pendingCount("cap-race")).toBe(1);
      expect(reactor.peekUserTurnPiggyback("cap-race")?.payload).toContain("Second pending update");
    } finally {
      reactor.dispose();
    }
  });

  it("wakes both distinct workers when they report identical content", () => {
    const wakes: Array<CaptainReportBatch> = [];
    const reactor = new CaptainReactor({
      onWake: (_captainId, batch) => {
        wakes.push(batch);
      },
    });
    try {
      const first = reactor.ingestReport("cap-distinct", {
        workerThreadId: "worker-a",
        runId: "run-a",
        kind: "attention",
        summary: "Done",
      });
      expect(first.action).toBe("wake");
      const second = reactor.ingestReport("cap-distinct", {
        workerThreadId: "worker-b",
        runId: "run-b",
        kind: "attention",
        summary: "Done",
      });
      expect(second.action).toBe("wake");
      expect(wakes).toHaveLength(2);
      expect(wakes[0]?.reports[0]?.content).toBe("Done");
      expect(wakes[1]?.reports[0]?.content).toBe("Done");
    } finally {
      reactor.dispose();
    }
  });

  it("records seen keys only after a report is accepted", () => {
    const reactor = new CaptainReactor({
      quietWindowMs: 5_000,
      hardCapMs: 5_000,
      onWake: () => {},
    });
    try {
      const silent = reactor.ingestReport("cap-seen", {
        workerThreadId: "worker-seen",
        runId: "run-seen",
        kind: "completed",
        summary: "[no_reply_needed]",
      });
      expect(silent.action).toBe("ignored");
      expect(silent.reason).toBe("empty_or_silent");
      const accepted = reactor.ingestReport("cap-seen", {
        workerThreadId: "worker-seen",
        runId: "run-seen",
        kind: "completed",
        summary: "Real update after a silent ignore",
      });
      expect(accepted.action).toBe("coalescing");
      expect(reactor.hasSeenReport("cap-seen", "worker-seen", "run-seen", "completed")).toBe(true);
      expect(reactor.pendingCount("cap-seen")).toBe(1);
    } finally {
      reactor.dispose();
    }
  });

  it("preserves hops when committing a piggyback without resetting hops", () => {
    const reactor = new CaptainReactor({
      quietWindowMs: 5_000,
      hardCapMs: 5_000,
      onWake: () => {},
    });
    try {
      const wake = reactor.ingestReport("cap-no-reset", {
        workerThreadId: "worker-p0",
        runId: "run-p0",
        kind: "failed",
        summary: "A failure already consumed a hop",
      });
      expect(wake.action).toBe("wake");
      expect(reactor.hopCount("cap-no-reset")).toBe(1);
      const pending = reactor.ingestReport("cap-no-reset", {
        workerThreadId: "worker-pending",
        runId: "run-pending",
        kind: "completed",
        summary: "Pending update delivered alongside a turn",
      });
      expect(pending.action).toBe("coalescing");
      const peeked = reactor.peekUserTurnPiggyback("cap-no-reset");
      reactor.commitUserTurnPiggyback("cap-no-reset", peeked?.keys ?? [], {
        resetHops: false,
      });
      expect(reactor.pendingCount("cap-no-reset")).toBe(0);
      expect(reactor.hopCount("cap-no-reset")).toBe(1);

      reactor.ingestReport("cap-no-reset", {
        workerThreadId: "worker-pending-2",
        runId: "run-pending-2",
        kind: "completed",
        summary: "Pending update after another report",
      });
      const defaultPeek = reactor.peekUserTurnPiggyback("cap-no-reset");
      reactor.commitUserTurnPiggyback("cap-no-reset", defaultPeek?.keys ?? []);
      expect(reactor.hopCount("cap-no-reset")).toBe(0);
    } finally {
      reactor.dispose();
    }
  });

  it("persists async in-flight wakes to disk and redelivers them after reload", async () => {
    const statePath = NodePath.join(makeTempDir("captains-inflight-"), "reactor.json");
    let resolveWake: (() => void) | undefined;
    const pendingWake = new Promise<void>((resolve) => {
      resolveWake = resolve;
    });
    const firstReactor = new CaptainReactor({
      statePath,
      onWake: () => pendingWake,
    });
    try {
      const result = firstReactor.ingestReport("cap-inflight", {
        workerThreadId: "worker-inflight",
        runId: "run-inflight",
        kind: "failed",
        summary: "In-flight report survives reload",
      });
      expect(result.action).toBe("wake");

      const persisted = JSON.parse(NodeFs.readFileSync(statePath, "utf8")) as {
        captains: Record<string, { pending?: { reports: Array<{ idempotencyKey: string }> } }>;
      };
      expect(
        persisted.captains["cap-inflight"]?.pending?.reports.map((report) => report.idempotencyKey),
      ).toContain("worker-inflight:run-inflight:failed");

      const scheduled: Array<() => void> = [];
      const redelivered: Array<CaptainReportBatch> = [];
      const reloaded = new CaptainReactor({
        statePath,
        schedule: (fn) => {
          scheduled.push(fn);
          return () => {};
        },
        onWake: (_captainId, batch) => {
          redelivered.push(batch);
        },
      });
      try {
        expect(reloaded.pendingCount("cap-inflight")).toBe(1);
        for (const fn of scheduled) fn();
        expect(redelivered).toHaveLength(1);
        expect(redelivered[0]?.reports[0]?.content).toContain("In-flight report survives reload");
        expect(reloaded.pendingCount("cap-inflight")).toBe(0);
      } finally {
        reloaded.dispose();
      }

      resolveWake?.();
      await pendingWake;
      for (let index = 0; index < 3; index += 1) await Promise.resolve();
      const cleaned = JSON.parse(NodeFs.readFileSync(statePath, "utf8")) as {
        captains: Record<string, { pending?: unknown }>;
      };
      expect(cleaned.captains["cap-inflight"]?.pending).toBeUndefined();
    } finally {
      firstReactor.dispose();
    }
  });

  it("keeps pending reports when no wake handler is installed", () => {
    const scheduled: Array<() => void> = [];
    const reactor = new CaptainReactor({
      quietWindowMs: 10,
      hardCapMs: 50,
      schedule: (fn) => {
        scheduled.push(fn);
        return () => {};
      },
    });
    try {
      const result = reactor.ingestReport("cap-no-wake", {
        workerThreadId: "worker-no-wake",
        runId: "run-no-wake",
        kind: "completed",
        summary: "Pending while no wake handler is installed",
      });
      expect(result.action).toBe("coalescing");
      for (const fn of scheduled) fn();
      expect(reactor.pendingCount("cap-no-wake")).toBe(1);
      expect(reactor.hopCount("cap-no-wake")).toBe(0);
      expect(reactor.flush("cap-no-wake")).toBeUndefined();
      expect(reactor.pendingCount("cap-no-wake")).toBe(1);
      expect(reactor.peekUserTurnPiggyback("cap-no-wake")?.payload).toContain(
        "Pending while no wake handler is installed",
      );
    } finally {
      reactor.dispose();
    }
  });

  it("stops autonomous ping pong at four hops until the user speaks", () => {
    const reactor = new CaptainReactor({ maxHops: 4 });
    try {
      for (let index = 0; index < 4; index += 1) {
        const result = reactor.ingestReport("cap-3", {
          workerThreadId: `w-${index}`,
          runId: `r-${index}`,
          kind: "attention",
          summary: `Needs attention ${index}`,
        });
        expect(result.action).toBe("wake");
      }
      expect(reactor.hopCount("cap-3")).toBe(4);
      const blocked = reactor.ingestReport("cap-3", {
        workerThreadId: "w-5",
        runId: "r-5",
        kind: "failed",
        summary: "One more autonomous failure",
      });
      expect(blocked.action).toBe("ignored");
      expect(blocked.reason).toBe("hop_limit");
      reactor.resetUserTurn("cap-3");
      expect(reactor.hopCount("cap-3")).toBe(0);
      const allowed = reactor.ingestReport("cap-3", {
        workerThreadId: "w-6",
        runId: "r-6",
        kind: "failed",
        summary: "New failure after user message",
      });
      expect(allowed.action).toBe("wake");
    } finally {
      reactor.dispose();
    }
  });

  it("retries transient wake failures with exponential backoff up to the retry limit", async () => {
    let nowMs = 1_000_000;
    const timers: Array<{ readonly fn: () => void; readonly at: number; cancelled: boolean }> = [];
    const schedule = (fn: () => void, ms: number) => {
      const timer = { fn, at: nowMs + Math.max(0, ms), cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    };
    const attempts: Array<number> = [];
    const reactor = new CaptainReactor({
      now: () => nowMs,
      schedule,
      quietWindowMs: 100,
      hardCapMs: 100,
      wakeRetryBaseMs: 1_000,
      wakeRetryMaxMs: 5_000,
      onWake: () => {
        attempts.push(nowMs);
        return Promise.reject(new Error("transient wake failure"));
      },
    });
    try {
      const result = reactor.ingestReport("cap-backoff", {
        workerThreadId: "worker-backoff",
        runId: "run-backoff",
        kind: "failed",
        summary: "Retry with backoff",
      });
      expect(result.action).toBe("wake");
      await flushMicrotasks();
      expect(attempts).toEqual([1_000_000]);
      expect(reactor.pendingCount("cap-backoff")).toBe(1);

      const activeTimers = () => timers.filter((timer) => !timer.cancelled);
      for (let retry = 1; retry <= MAX_WAKE_RETRIES; retry += 1) {
        const due = activeTimers().sort((left, right) => left.at - right.at)[0];
        expect(due).toBeDefined();
        if (due === undefined) return;
        nowMs = due.at;
        due.cancelled = true;
        due.fn();
        await flushMicrotasks();
      }
      expect(attempts).toEqual([
        1_000_000,
        1_001_000,
        1_003_000,
        1_007_000,
        1_012_000,
        1_017_000,
      ]);
      expect(reactor.pendingCount("cap-backoff")).toBe(1);
      expect(activeTimers()).toHaveLength(0);
      expect(reactor.sweepPendingWakes(nowMs + 1_000_000)).toBe(0);
    } finally {
      reactor.dispose();
    }
  });

  it("persists nextRetryAt across reload and respects backoff until sweep", async () => {
    const statePath = NodePath.join(makeTempDir("captains-retry-persist-"), "reactor.json");
    let nowMs = 1_000_000;
    const first = new CaptainReactor({
      statePath,
      now: () => nowMs,
      schedule: () => () => {},
      onWake: () => Promise.reject(new Error("transient")),
    });
    try {
      const result = first.ingestReport("cap-retry-persist", {
        workerThreadId: "worker-rp",
        runId: "run-rp",
        kind: "failed",
        summary: "Persist retry deadline",
      });
      expect(result.action).toBe("wake");
      await flushMicrotasks();
      expect(first.pendingCount("cap-retry-persist")).toBe(1);
    } finally {
      first.dispose();
    }
    const persisted = JSON.parse(NodeFs.readFileSync(statePath, "utf8")) as {
      captains: Record<string, { pending?: { failures?: number; nextRetryAt?: number } }>;
    };
    expect(persisted.captains["cap-retry-persist"]?.pending?.failures).toBe(1);
    expect(persisted.captains["cap-retry-persist"]?.pending?.nextRetryAt).toBe(
      1_000_000 + WAKE_RETRY_BASE_MS,
    );

    nowMs = 1_000_000 + WAKE_RETRY_BASE_MS - 1;
    const wakes: Array<CaptainReportBatch> = [];
    const reloaded = new CaptainReactor({
      statePath,
      now: () => nowMs,
      schedule: () => () => {},
      onWake: (_captainId, batch) => {
        wakes.push(batch);
      },
    });
    try {
      expect(reloaded.pendingCount("cap-retry-persist")).toBe(1);
      expect(reloaded.sweepPendingWakes()).toBe(0);
      expect(wakes).toHaveLength(0);
      nowMs = 1_000_000 + WAKE_RETRY_BASE_MS;
      expect(reloaded.sweepPendingWakes()).toBe(1);
      expect(wakes).toHaveLength(1);
      expect(reloaded.pendingCount("cap-retry-persist")).toBe(0);
      expect(reloaded.hopCount("cap-retry-persist")).toBe(1);
    } finally {
      reloaded.dispose();
    }
  });

  it("does not count deferred wakes as failures and sweeps them once unblocked", async () => {
    const statePath = NodePath.join(makeTempDir("captains-deferred-"), "reactor.json");
    let nowMs = 1_000_000;
    let blocked = true;
    const timers: Array<{ readonly fn: () => void; readonly at: number; cancelled: boolean }> = [];
    const schedule = (fn: () => void, ms: number) => {
      const timer = { fn, at: nowMs + Math.max(0, ms), cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    };
    const wakes: Array<CaptainReportBatch> = [];
    const reactor = new CaptainReactor({
      statePath,
      now: () => nowMs,
      schedule,
      quietWindowMs: 100,
      hardCapMs: 500,
      onWake: (_captainId, batch) => {
        if (blocked) return Promise.reject(new Error("captain_wake_deferred_queued_run"));
        wakes.push(batch);
      },
    });
    try {
      const result = reactor.ingestReport("cap-deferred", {
        workerThreadId: "worker-def",
        runId: "run-def",
        kind: "completed",
        summary: "Deferred behind queued run",
      });
      expect(result.action).toBe("coalescing");
      const due = timers.filter((timer) => !timer.cancelled).sort((a, b) => a.at - b.at)[0];
      expect(due).toBeDefined();
      if (due === undefined) return;
      nowMs = due.at;
      due.cancelled = true;
      due.fn();
      await flushMicrotasks();
      expect(reactor.pendingCount("cap-deferred")).toBe(1);
      expect(reactor.hopCount("cap-deferred")).toBe(0);
      const persisted = JSON.parse(NodeFs.readFileSync(statePath, "utf8")) as {
        captains: Record<string, { pending?: { failures?: number; nextRetryAt?: number } }>;
      };
      expect(persisted.captains["cap-deferred"]?.pending?.failures ?? 0).toBe(0);
      expect(persisted.captains["cap-deferred"]?.pending?.nextRetryAt).toBeUndefined();

      blocked = false;
      nowMs = 1_000_000 + 500;
      expect(reactor.sweepPendingWakes()).toBe(1);
      expect(wakes).toHaveLength(1);
      expect(reactor.pendingCount("cap-deferred")).toBe(0);
      expect(reactor.hopCount("cap-deferred")).toBe(1);
    } finally {
      reactor.dispose();
    }
  });
});

describe("stall watchdog", () => {
  it("wakes once for a stalled worker and dedupes nudge marks across reloads", () => {
    const stateDir = makeTempDir("captains-stall-state-");
    const statePath = NodePath.join(stateDir, "captains-reactor.json");
    const now = 1_000_000;
    const worker = {
      threadId: "worker-1",
      status: "running",
      updatedAtMs: now - 15_000,
      preview: "Still running the focused test suite",
    };
    const wakes: Array<CaptainReportBatch> = [];
    const stallMs = 10_000;
    const reactor = new CaptainReactor({
      statePath,
      stallMs,
      nudgeRetryMs: NUDGE_RETRY_MS,
      onWake: (_captainId, batch) => {
        wakes.push(batch);
      },
    });
    try {
      const first = reactor.evaluateStalls("cap-stall", [worker], now);
      expect(first.action).toBe("wake");
      expect(first.nudgedIds).toEqual(["worker-1"]);
      expect(first.batch?.payload).toContain("Still running the focused test suite");
      expect(wakes.length).toBe(1);

      const duplicate = reactor.evaluateStalls("cap-stall", [worker], now + 10_000);
      expect(duplicate.action).toBe("none");
      expect(duplicate.nudgedIds).toEqual([]);

      const persisted = JSON.parse(NodeFs.readFileSync(statePath, "utf8")) as {
        nudgeMarks?: Record<string, number>;
      };
      expect(Object.keys(persisted.nudgeMarks ?? {}).length).toBe(1);
    } finally {
      reactor.dispose();
    }

    const reloaded = new CaptainReactor({
      statePath,
      stallMs,
      nudgeRetryMs: NUDGE_RETRY_MS,
    });
    try {
      const afterReload = reloaded.evaluateStalls("cap-stall", [worker], now + 20_000);
      expect(afterReload.action).toBe("none");
      expect(afterReload.nudgedIds).toEqual([]);
    } finally {
      reloaded.dispose();
    }
  });

  it("skips workers waiting on their own children", () => {
    const reactor = new CaptainReactor({ stallMs: 10_000 });
    try {
      const now = 2_000_000;
      const result = reactor.evaluateStalls(
        "cap-children",
        [
          {
            threadId: "parent-1",
            status: "waiting",
            updatedAtMs: now - 11_000,
            hasPendingChildren: true,
            preview: "Waiting for two subagents",
          },
        ],
        now,
      );
      expect(result.action).toBe("none");
      expect(result.userAttentionIds).toEqual([]);
      expect(result.nudgedIds).toEqual([]);
    } finally {
      reactor.dispose();
    }
  });

  it("does not wake a healthy worker that has only been running for four minutes", () => {
    const wakes: Array<CaptainReportBatch> = [];
    expect(STALL_MS).toBe(600_000);
    expect(NUDGE_RETRY_MS).toBeGreaterThanOrEqual(600_000);
    const reactor = new CaptainReactor({
      stallMs: STALL_MS,
      onWake: (_captainId, batch) => {
        wakes.push(batch);
      },
    });
    try {
      const now = 2_500_000;
      const result = reactor.evaluateStalls(
        "cap-healthy",
        [
          {
            threadId: "worker-healthy",
            runId: "run-healthy",
            status: "running",
            updatedAtMs: now - 240_000,
            preview: "Rendering a four minute video audit",
          },
        ],
        now,
      );
      expect(result.action).toBe("none");
      expect(result.nudgedIds).toEqual([]);
      expect(result.userAttentionIds).toEqual([]);
      expect(wakes).toHaveLength(0);
    } finally {
      reactor.dispose();
    }
  });

  it("wakes at most once for the same stalled worker across 30 second sweeps and keeps stable report run ids", () => {
    const wakes: Array<CaptainReportBatch> = [];
    const reactor = new CaptainReactor({
      stallMs: 10_000,
      nudgeRetryMs: NUDGE_RETRY_MS,
      onWake: (_captainId, batch) => {
        wakes.push(batch);
      },
    });
    try {
      const now = 2_800_000;
      const firstWorker = {
        threadId: "worker-stall",
        runId: "run-stable",
        status: "running",
        updatedAtMs: now - 20_000,
        preview: "Still running a long tool call",
      };
      const first = reactor.evaluateStalls("cap-spam", [firstWorker], now);
      expect(first.action).toBe("wake");
      expect(first.batch?.reports[0]?.runId).toBe("stall:run-stable");
      expect(wakes).toHaveLength(1);

      const second = reactor.evaluateStalls(
        "cap-spam",
        [{ ...firstWorker, updatedAtMs: now + 10_000 }],
        now + 30_000,
      );
      expect(second.action).toBe("none");
      expect(second.nudgedIds).toEqual([]);
      expect(wakes).toHaveLength(1);

      const noRunWorker = {
        threadId: "worker-no-run",
        status: "running",
        updatedAtMs: now - 20_000,
        preview: "Still running a long tool call",
      };
      const fallback = reactor.evaluateStalls("cap-stable-id", [noRunWorker], now);
      expect(fallback.action).toBe("wake");
      expect(fallback.batch?.reports[0]?.runId).toBe(`stall:worker-no-run:${now - 20_000}`);

      // Regression: failed workers without runId and moving updatedAtMs must wake AT MOST ONCE forever.
      const firstFailed = reactor.evaluateStalls(
        "cap-failed-once",
        [
          {
            threadId: "mcp:launch:dead-worker",
            status: "failed",
            updatedAtMs: now,
            preview: "429 rate_limit_error",
          },
        ],
        now,
      );
      expect(firstFailed.action).toBe("wake");
      expect(firstFailed.nudgedIds).toEqual(["mcp:launch:dead-worker"]);

      const repeatAt30s = reactor.evaluateStalls(
        "cap-failed-once",
        [
          {
            threadId: "mcp:launch:dead-worker",
            status: "failed",
            updatedAtMs: now + 30_000,
            preview: "429 rate_limit_error",
          },
        ],
        now + 30_000,
      );
      expect(repeatAt30s.action).toBe("none");
      expect(repeatAt30s.nudgedIds).toEqual([]);

      const repeatAt20m = reactor.evaluateStalls(
        "cap-failed-once",
        [
          {
            threadId: "mcp:launch:dead-worker",
            status: "failed",
            updatedAtMs: now + 20 * 60_000,
            preview: "429 rate_limit_error",
          },
        ],
        now + 20 * 60_000,
      );
      expect(repeatAt20m.action).toBe("none");
      expect(repeatAt20m.nudgedIds).toEqual([]);
    } finally {
      reactor.dispose();
    }
  });

  it("stops stall wakes when the hop cap is reached", () => {
    const wakes: Array<CaptainReportBatch> = [];
    const reactor = new CaptainReactor({
      maxHops: 2,
      stallMs: 5_000,
      nudgeRetryMs: 10_000,
      onWake: (_captainId, batch) => {
        wakes.push(batch);
      },
    });
    try {
      const now = 4_000_000;
      for (let index = 0; index < 2; index += 1) {
        const result = reactor.evaluateStalls(
          "cap-hop-cap",
          [
            {
              threadId: `worker-cap-${index}`,
              status: "running",
              updatedAtMs: now - 6_000,
              preview: "Still running the focused test suite",
            },
          ],
          now + index * 1_000,
        );
        expect(result.action).toBe("wake");
      }
      expect(reactor.hopCount("cap-hop-cap")).toBe(2);
      expect(wakes).toHaveLength(2);
      const blocked = reactor.evaluateStalls(
        "cap-hop-cap",
        [
          {
            threadId: "worker-cap-blocked",
            status: "running",
            updatedAtMs: now - 6_000,
            preview: "Still running the focused test suite",
          },
        ],
        now + 3_000,
      );
      expect(blocked.action).toBe("none");
      expect(blocked.nudgedIds).toEqual([]);
      expect(blocked.batch).toBeUndefined();
      expect(wakes).toHaveLength(2);
      reactor.resetUserTurn("cap-hop-cap");
      const allowed = reactor.evaluateStalls(
        "cap-hop-cap",
        [
          {
            threadId: "worker-cap-after",
            status: "running",
            updatedAtMs: now - 6_000,
            preview: "Still running the focused test suite",
          },
        ],
        now + 4_000,
      );
      expect(allowed.action).toBe("wake");
      expect(wakes).toHaveLength(3);
    } finally {
      reactor.dispose();
    }
  });

  it("parks at the circuit breaker after 5 autonomous wakes and resets on user turn", () => {
    const retryMs = 10_000;
    const reactor = new CaptainReactor({
      maxHops: 10,
      stallMs: 5_000,
      nudgeRetryMs: retryMs,
    });
    try {
      const now = 3_000_000;
      const worker = {
        threadId: "worker-loop",
        status: "running",
        updatedAtMs: now - 6_000,
        preview: "No new output",
      };
      for (let index = 0; index < 5; index += 1) {
        const result = reactor.evaluateStalls(
          "cap-breaker",
          [worker],
          now + index * (retryMs + 1_000),
        );
        expect(result.action).toBe("wake");
      }
      const parked = reactor.evaluateStalls("cap-breaker", [worker], now + 5 * (retryMs + 1_000));
      expect(parked.action).toBe("none");
      expect(parked.userAttentionIds).toContain("worker-loop");
      expect(parked.nudgedIds).toEqual([]);

      reactor.resetUserTurn("cap-breaker");
      const recovered = reactor.evaluateStalls(
        "cap-breaker",
        [worker],
        now + 6 * (retryMs + 1_000),
      );
      expect(recovered.action).toBe("wake");
      expect(recovered.nudgedIds).toEqual(["worker-loop"]);
    } finally {
      reactor.dispose();
    }
  });

  it("preserves rich report fields up to 2,000 characters", () => {
    const reactor = new CaptainReactor();
    try {
      const longSummary = "s".repeat(2_500);
      const longPreview = "p".repeat(2_500);
      const result = reactor.ingestReport("cap-rich", {
        workerThreadId: "worker-rich",
        runId: "run-rich",
        kind: "failed",
        summary: longSummary,
        preview: longPreview,
        message: "m".repeat(2_200),
        body: "b".repeat(2_200),
      });
      expect(result.action).toBe("wake");
      const report = result.batch?.reports[0];
      expect(report?.summary?.length).toBe(2_000);
      expect(report?.message?.length).toBe(2_000);
      expect(report?.body?.length).toBe(2_000);
      expect((report as { preview?: string } | undefined)?.preview?.length).toBe(2_000);
      expect(result.batch?.payload).toContain("s".repeat(1_900));
      expect(result.batch?.payload).toContain("p".repeat(1_400));
    } finally {
      reactor.dispose();
    }
  });

  it("keeps seen keys and hashes bounded across high report volume and reload", () => {
    const stateDir = makeTempDir("captains-bounded-");
    const statePath = NodePath.join(stateDir, "captains-reactor.json");
    const reactor = new CaptainReactor({
      statePath,
      schedule: () => () => {},
      onWake: () => {},
    });
    try {
      for (let index = 0; index < 1_200; index += 1) {
        const result = reactor.ingestReport("cap-bounded", {
          workerThreadId: `worker-${index}`,
          runId: `run-${index}`,
          kind: "completed",
          summary: `Unique report number ${index}`,
        });
        expect(result.action).toBe("coalescing");
      }
      const persisted = JSON.parse(NodeFs.readFileSync(statePath, "utf8")) as {
        captains?: Record<string, { seenKeys?: Array<string>; seenHashes?: Array<string> }>;
      };
      expect(persisted.captains?.["cap-bounded"]?.seenKeys).toHaveLength(MAX_SEEN_KEYS);
      expect(persisted.captains?.["cap-bounded"]?.seenHashes).toHaveLength(MAX_SEEN_HASHES);
      expect(reactor.hasSeenReport("cap-bounded", "worker-1199", "run-1199", "completed")).toBe(
        true,
      );
      expect(reactor.hasSeenReport("cap-bounded", "worker-0", "run-0", "completed")).toBe(false);
    } finally {
      reactor.dispose();
    }

    const oversizedState = {
      version: 1,
      captains: {
        "cap-loaded": {
          seenKeys: Array.from({ length: 1_200 }, (_, index) => `w:${index}:run:completed`),
          seenHashes: Array.from({ length: 700 }, (_, index) => `hash-${index}`),
          hops: 0,
        },
      },
    };
    NodeFs.writeFileSync(statePath, JSON.stringify(oversizedState), "utf8");
    const reloaded = new CaptainReactor({ statePath, schedule: () => () => {} });
    try {
      expect(reloaded.hasSeenReport("cap-loaded", "w:1199", "run", "completed")).toBe(true);
      expect(reloaded.hasSeenReport("cap-loaded", "w:0", "run", "completed")).toBe(false);
      reloaded.ingestReport("cap-loaded", {
        workerThreadId: "trigger",
        runId: "trigger",
        kind: "completed",
        summary: "Persist bounded state",
      });
      const persisted = JSON.parse(NodeFs.readFileSync(statePath, "utf8")) as {
        captains?: Record<string, { seenKeys?: Array<string>; seenHashes?: Array<string> }>;
      };
      expect(persisted.captains?.["cap-loaded"]?.seenKeys).toHaveLength(MAX_SEEN_KEYS);
      expect(persisted.captains?.["cap-loaded"]?.seenHashes).toHaveLength(MAX_SEEN_HASHES);
    } finally {
      reloaded.dispose();
    }
  });

  it("requeues a batch and restores hops when onWake rejects", async () => {
    const stateDir = makeTempDir("captains-wake-fail-");
    let attempts = 0;
    const reactor = new CaptainReactor({
      statePath: NodePath.join(stateDir, "captains-reactor.json"),
      schedule: () => () => {},
      onWake: () => {
        attempts += 1;
        return Promise.reject(new Error("wake transport down"));
      },
    });
    try {
      const result = reactor.ingestReport("cap-fail", {
        workerThreadId: "worker-fail",
        runId: "run-fail",
        kind: "failed",
        summary: "Worker failed",
      });
      expect(result.action).toBe("wake");
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(attempts).toBe(1);
      expect(reactor.pendingCount("cap-fail")).toBe(1);
      expect(reactor.hopCount("cap-fail")).toBe(0);
    } finally {
      reactor.dispose();
    }
  });
});

describe("captain registry", () => {
  it("persists captains atomically and supports report, commit and user turn flows", async () => {
    const stateDir = makeTempDir("captains-state-");
    const botsRoot = makeTempDir("captains-bots-");
    const registry = new CaptainRegistry({ stateDir, botsRoot });

    const created = await registry.create({
      name: "Ada",
      appearance: { color: "#336699" },
      model: "gpt-6.3-astra",
    });
    expect(created.name).toBe("Ada");
    expect(created.appearance.color).toBe("#336699");
    expect(NodeFs.existsSync(NodePath.join(created.folderPath, "AGENTS.md"))).toBe(true);
    expect(NodeFs.existsSync(PathRegistry(stateDir))).toBe(true);
    const tempFiles = NodeFs.readdirSync(stateDir).filter((name) => name.endsWith(".tmp"));
    expect(tempFiles).toEqual([]);

    const updated = await registry.update(created.id, {
      name: "Ada Lovelace",
      appearance: { color: "#000000", emoji: "engine" },
      project: "project-1",
      model: { providerInstanceId: "pi", model: "opencode-go/deepseek-v4.1-flash" },
      coordinatorThreadId: "thread-coordinator",
      internalThreadIds: ["thread-worker-1", "thread-worker-1", "thread-worker-2"],
      order: 7,
    });
    expect(updated.name).toBe("Ada Lovelace");
    expect(updated.appearance.color).toBe("#000000");
    expect(updated.appearance.emoji).toBe("engine");
    expect(updated.project).toBe("project-1");
    expect(updated.projectId).toBe("project-1");
    expect(updated.internalThreadIds).toEqual(["thread-worker-1", "thread-worker-2"]);
    expect(updated.order).toBe(7);

    const reloaded = new CaptainRegistry({ stateDir, botsRoot });
    expect(reloaded.get(created.id)?.name).toBe("Ada Lovelace");
    expect(reloaded.get(created.id)?.appearance).toMatchObject({
      color: "#000000",
      emoji: "engine",
    });
    expect(reloaded.list().length).toBe(1);
    const invalidColor = await reloaded.update(created.id, {
      appearance: { color: "not-a-hex-color" },
    });
    expect(invalidColor.appearance.color).toBeUndefined();
    const restoredColor = await reloaded.update(created.id, {
      appearance: { color: "#123abc" },
    });
    expect(restoredColor.appearance.color).toBe("#123abc");
    expect(new CaptainRegistry({ stateDir, botsRoot }).get(created.id)?.appearance.color).toBe(
      "#123abc",
    );

    const renameDeadline = Date.now() + 2_000;
    while (Date.now() < renameDeadline) {
      const latestCommit = NodeChildProcess.execFileSync("git", ["log", "-1", "--format=%s"], {
        cwd: created.folderPath,
        encoding: "utf8",
      }).trim();
      if (latestCommit.startsWith("Rename captain:")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    NodeFs.appendFileSync(
      NodePath.join(created.folderPath, "AGENTS.md"),
      "\n- Keep reports short.\n",
      "utf8",
    );
    const lessons = await reloaded.commitBot(created.id);
    expect(lessons.length).toBe(1);
    expect(lessons[0]?.kind).toBe("rule");

    NodeFs.writeFileSync(
      NodePath.join(created.folderPath, "memory", "2026-02-02-style.md"),
      "---\ndescription: Prefer small focused diffs\n---\n\nKeep changes small.\n",
      "utf8",
    );
    const skillDir = NodePath.join(created.folderPath, ".claude", "skills", "ship");
    NodeFs.mkdirSync(skillDir, { recursive: true });
    NodeFs.writeFileSync(
      NodePath.join(skillDir, "SKILL.md"),
      "---\nname: ship\ndescription: Ship a verified change\n---\n\nRun tests.\n",
      "utf8",
    );
    const context = reloaded.getContext(created.id);
    expect(context.folderPath).toBe(created.folderPath);
    expect(context.agentsMd).toContain("Keep reports short.");
    expect(context.memoryIndex).toContainEqual({
      file: "2026-02-02-style.md",
      description: "Prefer small focused diffs",
    });
    expect(context.skillsIndex).toContainEqual({
      name: "ship",
      description: "Ship a verified change",
    });
    expect(context.charter).toContain(created.folderPath);
    expect(context.charter).toContain("Keep reports short.");
    expect(context.charter).toContain("raw user text");

    const report = reloaded.ingestReport(created.id, {
      workerThreadId: "worker-a",
      runId: "run-a",
      kind: "completed",
      summary: "Built the settings page",
    });
    expect(report.action).toBe("coalescing");
    const turn = reloaded.userTurn(created.id);
    expect(turn.piggyback).toContain("Built the settings page");

    const removed = reloaded.remove(created.id);
    expect(removed.deleted).toBe(true);
    expect(reloaded.list()).toEqual([]);
  });

  it("peeks and commits user-turn piggyback updates through the registry", async () => {
    const stateDir = makeTempDir("captains-peek-state-");
    const botsRoot = makeTempDir("captains-peek-bots-");
    const registry = new CaptainRegistry({ stateDir, botsRoot });
    try {
      const captain = await registry.create({ id: "ada", name: "Ada" });
      registry.ingestReport(captain.id, {
        workerThreadId: "worker-registry-peek",
        runId: "run-registry-peek",
        kind: "completed",
        summary: "Registry pending update stays until commit",
      });
      expect(registry.peekUserTurnPiggyback(captain.id)?.payload).toContain(
        "Registry pending update stays until commit",
      );
      expect(registry.reactor.pendingCount(captain.id)).toBe(1);
      registry.commitUserTurnPiggyback(captain.id);
      expect(registry.reactor.pendingCount(captain.id)).toBe(0);
      expect(registry.peekUserTurnPiggyback(captain.id)).toBeNull();
    } finally {
      registry.reactor.dispose();
    }
  });

  it("keeps a captain's own coordinator and draft ids valid on update while rejecting duplicates elsewhere", async () => {
    const stateDir = makeTempDir("captains-state-");
    const botsRoot = makeTempDir("captains-bots-");
    const registry = new CaptainRegistry({ stateDir, botsRoot });
    const first = await registry.create({
      id: "first",
      name: "First",
      appearance: { family: 2, mark: 3, paint: 4, color: "#112233" },
      coordinatorThreadId: "coord-self",
      draftId: "draft-self",
    });
    const updated = await registry.update(first.id, {
      name: "First Updated",
      appearance: { color: "#445566" },
      coordinatorThreadId: "coord-self",
      draftId: "draft-self",
      projectId: "project-self",
      projectTitle: "Project Self",
      environmentId: "env-self",
      defaultModelSelection: { providerInstanceId: "pi", model: "test-model" },
      internalThreadIds: ["worker-internal"],
      detachedThreadIds: ["worker-detached"],
      order: 4,
      localNotes: "Local note",
      reactions: [{ targetId: "msg-1", emoji: "check", userId: "me", createdAt: 1 }],
    });
    expect(updated.name).toBe("First Updated");
    expect(updated.coordinatorThreadId).toBe("coord-self");
    expect(updated.draftId).toBe("draft-self");
    expect(updated.appearance).toMatchObject({
      family: 2,
      mark: 3,
      paint: 4,
      color: "#445566",
    });
    expect(updated.projectId).toBe("project-self");
    expect(updated.projectTitle).toBe("Project Self");
    expect(updated.environmentId).toBe("env-self");
    expect(updated.defaultModelSelection).toEqual({
      providerInstanceId: "pi",
      model: "test-model",
    });
    expect(updated.internalThreadIds).toEqual(["worker-internal"]);
    expect(updated.detachedThreadIds).toEqual(["worker-detached"]);
    expect(updated.order).toBe(4);
    expect(updated.localNotes).toBe("Local note");
    expect(updated.reactions).toHaveLength(1);

    await expect(
      registry.create({
        id: "second",
        name: "Second",
        coordinatorThreadId: "coord-self",
      }),
    ).rejects.toThrow(CaptainValidationError);
    await expect(
      registry.create({
        id: "third",
        name: "Third",
        draftId: "draft-self",
      }),
    ).rejects.toThrow(CaptainValidationError);
    registry.remove(first.id);
    expect(registry.list()).toEqual([]);
  });

  it("persists committed lessons across restart and marks undone lessons", async () => {
    const stateDir = makeTempDir("captains-lessons-state-");
    const botsRoot = makeTempDir("captains-lessons-bots-");
    const registry = new CaptainRegistry({ stateDir, botsRoot });
    const events: Array<CaptainRegistryChangeEvent> = [];
    const unsubscribe = registry.subscribe((event) => events.push(event));
    try {
      const captain = await registry.create({ id: "ada", name: "Ada" });
      NodeFs.appendFileSync(
        NodePath.join(captain.folderPath, "AGENTS.md"),
        "\n- Always verify the focused test.\n",
        "utf8",
      );
      const firstLessons = await registry.commitTurn(captain.id);
      expect(firstLessons).toHaveLength(1);
      expect(registry.get(captain.id)?.learnedLessons).toEqual(firstLessons);
      expect(events.at(-1)?.type).toBe("lessons");

      NodeFs.writeFileSync(
        NodePath.join(captain.folderPath, "memory", "2026-03-03-fact.md"),
        "---\ndescription: Newest fact first\n---\n\nBody.\n",
        "utf8",
      );
      const secondLessons = await registry.commitTurn(captain.id);
      const combined = registry.get(captain.id)?.learnedLessons ?? [];
      expect(combined.map((lesson) => lesson.id)).toEqual([
        ...secondLessons.map((lesson) => lesson.id),
        ...firstLessons.map((lesson) => lesson.id),
      ]);

      const reloaded = new CaptainRegistry({ stateDir, botsRoot });
      expect(reloaded.get(captain.id)?.learnedLessons?.map((lesson) => lesson.id)).toEqual(
        combined.map((lesson) => lesson.id),
      );

      const target = firstLessons[0]!;
      await reloaded.undoLesson(captain.id, target.commit, target.path);
      const marked = reloaded
        .get(captain.id)
        ?.learnedLessons?.find((lesson) => lesson.id === target.id);
      expect(marked?.undone).toBe(true);
      const restarted = new CaptainRegistry({ stateDir, botsRoot });
      expect(
        restarted.get(captain.id)?.learnedLessons?.find((lesson) => lesson.id === target.id)
          ?.undone,
      ).toBe(true);
      expect(events.map((event) => event.type)).toContain("upsert");
    } finally {
      unsubscribe();
      registry.reactor.dispose();
    }
  });

  it("archives old coordinator chats and excludes them from worker ownership", async () => {
    const stateDir = makeTempDir("captains-archive-state-");
    const botsRoot = makeTempDir("captains-archive-bots-");
    const registry = new CaptainRegistry({ stateDir, botsRoot });
    try {
      const captain = await registry.create({
        id: "ada",
        name: "Ada",
        coordinatorThreadId: "coord-old",
        internalThreadIds: ["worker-1"],
      });
      const updated = await registry.update(captain.id, { coordinatorThreadId: "coord-new" });
      expect(updated.archivedCoordinatorIds).toEqual(["coord-old"]);
      expect(updated.internalThreadIds).toEqual(["worker-1"]);
      expect([...registry.hiddenThreadIds()].sort()).toEqual([
        "coord-new",
        "coord-old",
        "worker-1",
      ]);
      expect(registry.findOwnerOfWorkerThread("coord-old")).toBeNull();
      expect(registry.findOwnerOfWorkerThread("orphan", ["coord-old"])).toBeNull();
      expect(registry.findOwnerOfWorkerThread("orphan", ["worker-1"])?.id).toBe(captain.id);
      expect(registry.findOwnerOfWorkerThread("orphan", ["coord-new"])?.id).toBe(captain.id);
      registry.recordAutoAdoptedWorker(captain.id, "coord-old");
      expect(registry.get(captain.id)?.internalThreadIds).toEqual(["worker-1"]);
      const reloaded = new CaptainRegistry({ stateDir, botsRoot });
      expect(reloaded.get(captain.id)?.archivedCoordinatorIds).toEqual(["coord-old"]);
      expect(reloaded.hiddenThreadIds().has("coord-old")).toBe(true);
      expect(reloaded.findOwnerOfWorkerThread("coord-old")).toBeNull();
    } finally {
      registry.reactor.dispose();
    }
  });
  it("tracks coordinatorBoundAt epochs across create, rebind and restart", async () => {
    const stateDir = makeTempDir("captains-bound-state-");
    const botsRoot = makeTempDir("captains-bound-bots-");
    const registry = new CaptainRegistry({ stateDir, botsRoot });
    try {
      const created = await registry.create({
        id: "ada",
        name: "Ada",
        coordinatorThreadId: "coord-1",
      });
      expect(created.coordinatorBoundAt).toBeDefined();
      expect(Number.isFinite(Date.parse(created.coordinatorBoundAt ?? ""))).toBe(true);
      const rebound = await registry.update(created.id, { coordinatorThreadId: "coord-2" });
      expect(rebound.coordinatorBoundAt).toBeDefined();
      expect(rebound.coordinatorBoundAt).not.toBe(created.coordinatorBoundAt);
      expect(Date.parse(rebound.coordinatorBoundAt ?? "")).toBeGreaterThanOrEqual(
        Date.parse(created.coordinatorBoundAt ?? ""),
      );
      const unchanged = await registry.update(created.id, { role: "Captain" });
      expect(unchanged.coordinatorBoundAt).toBe(rebound.coordinatorBoundAt);
      const reloaded = new CaptainRegistry({ stateDir, botsRoot });
      expect(reloaded.get(created.id)?.coordinatorBoundAt).toBe(rebound.coordinatorBoundAt);
      const unbound = await registry.update(created.id, { coordinatorThreadId: null });
      expect(unbound.coordinatorBoundAt).toBeUndefined();
    } finally {
      registry.reactor.dispose();
    }
  });

  it("rearms persisted pending reports when a wake handler attaches after startup", async () => {
    const stateDir = makeTempDir("captains-startup-race-");
    const statePath = NodePath.join(stateDir, "captains-reactor.json");
    let nowMs = 1_000_000;
    const first = new CaptainReactor({
      statePath,
      now: () => nowMs,
      quietWindowMs: 100,
      hardCapMs: 500,
      schedule: () => () => {},
      onWake: () => {},
    });
    try {
      const result = first.ingestReport("cap-startup", {
        workerThreadId: "worker-startup",
        runId: "run-startup",
        kind: "completed",
        summary: "Persisted before wake handler attaches",
      });
      expect(result.action).toBe("coalescing");
    } finally {
      first.dispose();
    }
    nowMs = 1_010_000;
    const timers: Array<{ readonly fn: () => void; readonly at: number; cancelled: boolean }> = [];
    const registry = new CaptainRegistry({
      stateDir,
      now: () => nowMs,
      schedule: (fn, ms) => {
        const timer = { fn, at: nowMs + Math.max(0, ms), cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
    });
    try {
      expect(registry.reactor.pendingCount("cap-startup")).toBe(1);
      for (const timer of [...timers]) {
        if (timer.cancelled) continue;
        timer.cancelled = true;
        timer.fn();
      }
      await flushMicrotasks();
      expect(registry.reactor.pendingCount("cap-startup")).toBe(1);
      const wakes: Array<CaptainReportBatch> = [];
      registry.setWakeHandler((_captainId, batch) => {
        wakes.push(batch);
      });
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.reports[0]?.content).toContain("Persisted before wake handler attaches");
      expect(registry.reactor.pendingCount("cap-startup")).toBe(0);
    } finally {
      registry.reactor.dispose();
    }
  });

  it("exposes seen report checks through the registry", async () => {
    const stateDir = makeTempDir("captains-seen-registry-");
    const botsRoot = makeTempDir("captains-seen-bots-");
    const registry = new CaptainRegistry({
      stateDir,
      botsRoot,
      schedule: () => () => {},
    });
    try {
      const created = await registry.create({ name: "Ada" });
      const result = registry.ingestReport(created.id, {
        workerThreadId: "worker-reg",
        runId: "run-reg",
        kind: "completed",
        summary: "Registry seen check",
      });
      expect(result.action).toBe("coalescing");
      expect(registry.hasSeenReport(created.id, "worker-reg", "run-reg", "completed")).toBe(true);
      expect(registry.hasSeenReport(created.id, "worker-other", "run-other", "completed")).toBe(
        false,
      );
    } finally {
      registry.reactor.dispose();
    }
  });

  it("persists captain sidebar group and reorder across restarts and clears group on null", async () => {
    const stateDir = makeTempDir("captains-group-order-");
    const botsRoot = makeTempDir("captains-group-order-bots-");
    const first = new CaptainRegistry({ stateDir, botsRoot, schedule: () => () => {} });
    try {
      const alpha = await first.create({ name: "Alpha", group: "  Product  ", order: 2 });
      const beta = await first.create({ name: "Beta", order: 1 });
      expect(alpha.group).toBe("Product");
      expect(beta.group).toBeUndefined();
      expect(first.list().map((c) => c.name)).toEqual(["Beta", "Alpha"]);

      await first.update(alpha.id, { order: 0, group: "Core" });
      await first.update(beta.id, { order: 1, group: "Core" });
      expect(first.list().map((c) => `${c.name}:${c.group}:${c.order}`)).toEqual([
        "Alpha:Core:0",
        "Beta:Core:1",
      ]);

      const cleared = await first.update(beta.id, { group: null });
      expect(cleared.group).toBeUndefined();
    } finally {
      first.reactor.dispose();
    }

    const reloaded = new CaptainRegistry({ stateDir, botsRoot, schedule: () => () => {} });
    try {
      expect(reloaded.list().map((c) => `${c.name}:${c.group ?? "none"}:${c.order}`)).toEqual([
        "Alpha:Core:0",
        "Beta:none:1",
      ]);
    } finally {
      reloaded.reactor.dispose();
    }
  });
});

function PathRegistry(stateDir: string): string {
  return NodePath.join(stateDir, "captains-registry.json");
}

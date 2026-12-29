import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerHttp from "../http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { layerCaptainsRoutes } from "./httpRoutes.ts";
import { getCaptainRegistry, resetCaptainRegistryCache } from "./captainService.ts";
import {
  commitBotTurn,
  prepareBotFolder,
  readCaptainContextSnapshot,
  undoLesson,
  updateBotAgentsName,
} from "./botFolder.ts";
import { buildBotAgentsMd } from "./botPrompts.ts";

const tempDirs: Array<string> = [];
const originalBotsRoot = process.env.T3_CAPTAINS_BOTS_DIR;

function makeTempDir(prefix: string): string {
  const dir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetCaptainRegistryCache();
  if (originalBotsRoot === undefined) {
    delete process.env.T3_CAPTAINS_BOTS_DIR;
  } else {
    process.env.T3_CAPTAINS_BOTS_DIR = originalBotsRoot;
  }
  for (const dir of tempDirs.splice(0)) {
    NodeFs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeCaptainsAuthLayer(baseDir: string, devUrl?: string) {
  const baseConfig = ServerConfig.layerTest(process.cwd(), baseDir);
  const configLayer =
    devUrl === undefined
      ? baseConfig
      : Layer.effect(
          ServerConfig.ServerConfig,
          Effect.map(ServerConfig.ServerConfig, (config) => ({
            ...config,
            devUrl: new URL(devUrl),
          })),
        ).pipe(Layer.provide(baseConfig));
  return EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provideMerge(
      configLayer.pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
  );
}

function makeCaptainsServerLayer(baseDir: string) {
  const authLayer = makeCaptainsAuthLayer(baseDir);
  return HttpRouter.serve(layerCaptainsRoutes, {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(Layer.provideMerge(authLayer), Layer.provideMerge(NodeHttpServer.layerTest));
}

const runScoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(effect));

type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

function sendJson(
  client: HttpClient.HttpClient,
  method: HttpMethod,
  path: string,
  options: { readonly token?: string; readonly body?: unknown } = {},
) {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  const text = options.body === undefined ? undefined : JSON.stringify(options.body);
  if (text !== undefined) headers["content-type"] = "application/json";
  const body = text === undefined ? undefined : HttpBody.text(text, "application/json");
  const request =
    method === "GET"
      ? HttpClientRequest.get(path, { headers })
      : method === "POST"
        ? HttpClientRequest.post(path, { headers, ...(body === undefined ? {} : { body }) })
        : method === "PATCH"
          ? HttpClientRequest.patch(path, { headers, ...(body === undefined ? {} : { body }) })
          : HttpClientRequest.delete(path, { headers });
  return client.execute(request);
}

const readJson = <A>(response: HttpClientResponse.HttpClientResponse) =>
  Effect.map(response.json, (value) => value as A);

interface ServerHandles {
  readonly client: HttpClient.HttpClient;
  readonly auth: EnvironmentAuth.EnvironmentAuth["Service"];
}

const withServer = <A, E>(
  baseDir: string,
  body: (handles: ServerHandles) => Effect.Effect<A, E, Scope.Scope>,
): Promise<A> =>
  runScoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(makeCaptainsServerLayer(baseDir));
      const client = Context.get(context, HttpClient.HttpClient);
      const auth = Context.get(context, EnvironmentAuth.EnvironmentAuth);
      return yield* body({ client, auth });
    }),
  );

describe("captains HTTP routes", () => {
  it("enforces auth, creates a real bot folder, persists CRUD and color across a restart", async () => {
    const baseDir = makeTempDir("captains-http-crud-");
    const botsRoot = NodePath.join(baseDir, "bots");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;
    const stateDir = NodePath.join(baseDir, "userdata");

    const createdCaptain = await withServer(baseDir, (handles) =>
      Effect.gen(function* () {
        const unauthenticated = yield* sendJson(handles.client, "GET", "/api/captains");
        expect(unauthenticated.status).toBe(401);

        const readSession = yield* handles.auth.issueSession({
          scopes: [AuthOrchestrationReadScope],
        });
        const operateSession = yield* handles.auth.issueSession({
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        });

        const emptyList = yield* sendJson(handles.client, "GET", "/api/captains", {
          token: readSession.token,
        });
        expect(emptyList.status).toBe(200);
        expect(yield* readJson<{ captains: Array<unknown> }>(emptyList)).toEqual({
          captains: [],
        });

        const forbiddenCreate = yield* sendJson(handles.client, "POST", "/api/captains", {
          token: readSession.token,
          body: { id: "should-not-exist", name: "Nope" },
        });
        expect(forbiddenCreate.status).toBe(403);

        const createResponse = yield* sendJson(handles.client, "POST", "/api/captains", {
          token: operateSession.token,
          body: {
            id: "ada",
            name: "Ada",
            appearance: { color: "#336699" },
            defaultModelSelection: {
              providerInstanceId: "pi",
              model: "opencode-go/deepseek-v4.1-flash",
            },
            environmentId: "env-1",
            projectId: "project-1",
            projectTitle: "Project One",
            coordinatorThreadId: "thread-coordinator",
            draftId: "draft-1",
          },
        });
        expect(createResponse.status).toBe(200);
        const created = yield* readJson<{
          captain: {
            id: string;
            name: string;
            appearance: { color?: string };
            defaultModelSelection?: unknown;
            environmentId?: string;
            projectId?: string | null;
            coordinatorThreadId?: string | null;
            draftId?: string;
            folderPath: string;
            internalThreadIds: Array<string>;
          };
        }>(createResponse);
        const captain = created.captain;
        expect(captain.id).toBe("ada");
        expect(captain.name).toBe("Ada");
        expect(captain.appearance.color).toBe("#336699");
        expect(captain.defaultModelSelection).toEqual({
          providerInstanceId: "pi",
          model: "opencode-go/deepseek-v4.1-flash",
        });
        expect(captain.environmentId).toBe("env-1");
        expect(captain.projectId).toBe("project-1");
        expect(captain.coordinatorThreadId).toBe("thread-coordinator");
        expect(captain.draftId).toBe("draft-1");
        expect(captain.internalThreadIds).toEqual([]);
        expect(captain.folderPath).toBe(NodePath.join(botsRoot, "ada"));

        const folderPath = captain.folderPath;
        expect(NodeFs.statSync(folderPath).isDirectory()).toBe(true);
        expect(NodeFs.readFileSync(NodePath.join(folderPath, "AGENTS.md"), "utf8")).toContain(
          "# Your name is Ada",
        );
        expect(NodeFs.readFileSync(NodePath.join(folderPath, "CREW.md"), "utf8")).toContain(
          "# Crew Standing Rules",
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
        expect(
          NodeFs.readFileSync(
            NodePath.join(
              folderPath,
              ".claude",
              "skills",
              "t3-visual-explainer",
              "SKILL.md",
            ),
            "utf8",
          ),
        ).toContain("name: t3-visual-explainer");
        expect(
          NodeChildProcess.execFileSync("git", ["status", "--porcelain", "-uall"], {
            cwd: folderPath,
            encoding: "utf8",
          }),
        ).toBe("");
        expect(NodeFs.readlinkSync(NodePath.join(folderPath, ".agents", "skills"))).toBe(
          "../.claude/skills",
        );
        expect(NodeFs.statSync(NodePath.join(folderPath, ".git")).isDirectory()).toBe(true);
        const remotes = NodeChildProcess.execFileSync("git", ["remote"], {
          cwd: folderPath,
          encoding: "utf8",
        }).trim();
        expect(remotes).toBe("");
        const initialCommit = NodeChildProcess.execFileSync("git", ["log", "-1", "--format=%s"], {
          cwd: folderPath,
          encoding: "utf8",
        }).trim();
        expect(initialCommit).toBe("Initial commit");
        expect(NodeFs.existsSync(NodePath.join(stateDir, "captains-registry.json"))).toBe(true);

        const updateResponse = yield* sendJson(handles.client, "PATCH", "/api/captains/ada", {
          token: operateSession.token,
          body: {
            name: "Ada Lovelace",
            appearance: { color: "#abcdef", emoji: "engine" },
            internalThreadIds: ["thread-worker-1", "thread-worker-2"],
          },
        });
        expect(updateResponse.status).toBe(200);
        const updated = yield* readJson<{
          captain: {
            name: string;
            appearance: { color?: string; emoji?: string };
            internalThreadIds: Array<string>;
          };
        }>(updateResponse);
        expect(updated.captain.name).toBe("Ada Lovelace");
        expect(updated.captain.appearance).toMatchObject({
          color: "#abcdef",
          emoji: "engine",
        });
        expect(updated.captain.internalThreadIds).toEqual(["thread-worker-1", "thread-worker-2"]);

        return captain;
      }),
    );

    expect(createdCaptain.id).toBe("ada");
    resetCaptainRegistryCache(stateDir);

    const reloaded = await withServer(baseDir, (handles) =>
      Effect.gen(function* () {
        const readSession = yield* handles.auth.issueSession({
          scopes: [AuthOrchestrationReadScope],
        });
        const listResponse = yield* sendJson(handles.client, "GET", "/api/captains", {
          token: readSession.token,
        });
        expect(listResponse.status).toBe(200);
        return yield* readJson<{
          captains: Array<{
            id: string;
            name: string;
            appearance: { color?: string; emoji?: string };
            defaultModelSelection?: unknown;
            environmentId?: string;
            projectId?: string | null;
            coordinatorThreadId?: string | null;
            draftId?: string;
            internalThreadIds: Array<string>;
          }>;
        }>(listResponse);
      }),
    );

    expect(reloaded.captains).toHaveLength(1);
    expect(reloaded.captains[0]).toMatchObject({
      id: "ada",
      name: "Ada Lovelace",
      appearance: { color: "#abcdef", emoji: "engine" },
      defaultModelSelection: {
        providerInstanceId: "pi",
        model: "opencode-go/deepseek-v4.1-flash",
      },
      environmentId: "env-1",
      projectId: "project-1",
      coordinatorThreadId: "thread-coordinator",
      draftId: "draft-1",
      internalThreadIds: ["thread-worker-1", "thread-worker-2"],
    });
  });

  it("serves context, commits and undoes lessons, handles reports, user turns, stall checks and delete", async () => {
    const baseDir = makeTempDir("captains-http-flow-");
    const botsRoot = NodePath.join(baseDir, "bots");
    process.env.T3_CAPTAINS_BOTS_DIR = botsRoot;

    await withServer(baseDir, (handles) =>
      Effect.gen(function* () {
        const readSession = yield* handles.auth.issueSession({
          scopes: [AuthOrchestrationReadScope],
        });
        const operateSession = yield* handles.auth.issueSession({
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        });

        const createResponse = yield* sendJson(handles.client, "POST", "/api/captains", {
          token: operateSession.token,
          body: {
            id: "grace",
            name: "Grace",
            appearance: { color: "#112233" },
            projectId: "project-2",
            projectTitle: "Project Two",
            coordinatorThreadId: "thread-coordinator-2",
          },
        });
        expect(createResponse.status).toBe(200);
        const created = yield* readJson<{
          captain: { id: string; folderPath: string };
        }>(createResponse);
        const captainId = created.captain.id;
        const folderPath = created.captain.folderPath;

        NodeFs.writeFileSync(
          NodePath.join(folderPath, "memory", "2026-12-28-deploy-rule.md"),
          "---\ndescription: Deploy rule for staging\n---\n\nDeploy only after the focused tests pass.\n",
          "utf8",
        );
        const skillDir = NodePath.join(folderPath, ".claude", "skills", "lint-check");
        NodeFs.mkdirSync(skillDir, { recursive: true });
        NodeFs.writeFileSync(
          NodePath.join(skillDir, "SKILL.md"),
          "---\nname: lint-check\ndescription: Run lint before push\n---\n\nRun the lint check.\n",
          "utf8",
        );

        const contextResponse = yield* sendJson(
          handles.client,
          "GET",
          `/api/captains/${captainId}/context`,
          { token: readSession.token },
        );
        expect(contextResponse.status).toBe(200);
        const contextBody = yield* readJson<{
          context: {
            agentsMd: string;
            crewMd: string;
            memoryIndex: Array<{ file: string; description: string }>;
            skillsIndex: Array<{ name: string; description: string }>;
            charter: string;
          };
        }>(contextResponse);
        const context = contextBody.context;
        expect(context.agentsMd).toContain("# Your name is Grace");
        expect(context.agentsMd.toLowerCase()).not.toContain("deepseek");
        expect(context.agentsMd.toLowerCase()).not.toContain("claude-");
        expect(context.agentsMd.toLowerCase()).not.toContain("gpt-");
        expect(context.agentsMd).not.toContain("\u2014");
        expect(context.crewMd).toContain("# Crew Standing Rules");
        expect(context.crewMd).not.toContain("\u2014");
        expect(context.memoryIndex).toContainEqual({
          file: "2026-12-28-deploy-rule.md",
          description: "Deploy rule for staging",
        });
        expect(context.skillsIndex).toContainEqual({
          name: "t3-visual-explainer",
          description:
            "Create crisp, T3-native explanatory diagrams, interactive HTML/SVG visuals, high-DPI PNGs, and short code-driven motion clips instead of walls of text.",
        });
        expect(context.skillsIndex).toContainEqual({
          name: "lint-check",
          description: "Run lint before push",
        });
        expect(context.charter).toContain(folderPath);
        expect(context.charter).toContain("# Turn 1 briefing for Grace");
        expect(context.charter).toContain("memory/2026-12-28-deploy-rule.md");
        expect(context.charter).toContain("- lint-check: Run lint before push");
        expect(context.charter).toContain("- t3-visual-explainer: Create crisp");
        expect(context.charter).not.toContain("\u2014");

        const agentsPath = NodePath.join(folderPath, "AGENTS.md");
        const crewPath = NodePath.join(folderPath, "CREW.md");
        const originalAgents = NodeFs.readFileSync(agentsPath, "utf8");
        const originalCrew = NodeFs.readFileSync(crewPath, "utf8");
        NodeFs.appendFileSync(agentsPath, "\n- Always run focused tests before pushing.\n", "utf8");
        NodeFs.appendFileSync(crewPath, "\n- Workers report the exact checks they ran.\n", "utf8");

        const commitResponse = yield* sendJson(
          handles.client,
          "POST",
          `/api/captains/${captainId}/commit`,
          { token: operateSession.token },
        );
        expect(commitResponse.status).toBe(200);
        const commitBody = yield* readJson<{
          lessons: Array<{
            id: string;
            commit: string;
            kind: string;
            path: string;
            summary: string;
            createdAt: string;
            undone: boolean;
          }>;
        }>(commitResponse);
        const lessons = commitBody.lessons;
        expect(lessons).toHaveLength(4);
        expect(lessons.map((lesson) => lesson.kind)).toEqual(["skill", "rule", "rule", "memory"]);
        expect(lessons.map((lesson) => lesson.path)).toEqual([
          ".claude/skills/lint-check",
          "AGENTS.md",
          "CREW.md",
          "memory/2026-12-28-deploy-rule.md",
        ]);
        const commitHashes = new Set(lessons.map((lesson) => lesson.commit));
        expect(commitHashes.size).toBe(1);
        for (const lesson of lessons) {
          expect(lesson.commit).toMatch(/^[0-9a-f]{7,64}$/);
          expect(lesson.id).toBe(`${lesson.commit}:${lesson.path}`);
          expect(lesson.undone).toBe(false);
          expect(Number.isFinite(Date.parse(lesson.createdAt))).toBe(true);
        }
        const skillLesson = lessons.find((lesson) => lesson.kind === "skill");
        const memoryLesson = lessons.find((lesson) => lesson.kind === "memory");
        expect(skillLesson?.summary).toBe("Run lint before push");
        expect(memoryLesson?.summary).toBe("Deploy rule for staging");
        const agentsLesson = lessons.find((lesson) => lesson.path === "AGENTS.md");
        expect(agentsLesson?.summary).toContain("Always run focused tests before pushing.");

        const undoResponse = yield* sendJson(
          handles.client,
          "POST",
          `/api/captains/${captainId}/undo-lesson`,
          {
            token: operateSession.token,
            body: { commit: agentsLesson?.commit, path: agentsLesson?.path },
          },
        );
        expect(undoResponse.status).toBe(200);
        expect(yield* readJson<{ undone: boolean }>(undoResponse)).toEqual({ undone: true });
        expect(NodeFs.readFileSync(agentsPath, "utf8")).toBe(originalAgents);
        expect(NodeFs.readFileSync(crewPath, "utf8")).toBe(
          `${originalCrew}\n- Workers report the exact checks they ran.\n`,
        );
        const undoCommitMessage = NodeChildProcess.execFileSync(
          "git",
          ["log", "-1", "--format=%s"],
          { cwd: folderPath, encoding: "utf8" },
        ).trim();
        expect(undoCommitMessage).toBe("Undone by the user: AGENTS.md");
        const undoCommitHash = NodeChildProcess.execFileSync("git", ["log", "-1", "--format=%H"], {
          cwd: folderPath,
          encoding: "utf8",
        }).trim();
        expect(undoCommitHash).not.toBe(agentsLesson?.commit);

        const p1Response = yield* sendJson(
          handles.client,
          "POST",
          `/api/captains/${captainId}/report`,
          {
            token: operateSession.token,
            body: {
              workerThreadId: "worker-p1",
              runId: "run-p1",
              kind: "completed",
              summary: "P1 worker finished the migration",
            },
          },
        );
        expect(p1Response.status).toBe(200);
        const p1Body = yield* readJson<{ action: string; retryAt?: number }>(p1Response);
        expect(p1Body.action).toBe("coalescing");
        expect(typeof p1Body.retryAt).toBe("number");

        const p0Response = yield* sendJson(
          handles.client,
          "POST",
          `/api/captains/${captainId}/report`,
          {
            token: operateSession.token,
            body: {
              workerThreadId: "worker-p0",
              runId: "run-p0",
              kind: "failed",
              summary: "P0 build failed in checkout",
            },
          },
        );
        expect(p0Response.status).toBe(200);
        const p0Body = yield* readJson<{
          action: string;
          batch?: {
            reports: Array<{ workerThreadId: string; priority: string }>;
            payload: string;
          };
        }>(p0Response);
        expect(p0Body.action).toBe("wake");
        expect(p0Body.batch?.reports).toHaveLength(2);
        expect(p0Body.batch?.reports.map((report) => report.workerThreadId)).toEqual([
          "worker-p1",
          "worker-p0",
        ]);
        expect(p0Body.batch?.reports.map((report) => report.priority)).toEqual(["P1", "P0"]);
        expect(p0Body.batch?.payload).toContain("P1 worker finished the migration");
        expect(p0Body.batch?.payload).toContain("P0 build failed in checkout");

        const pendingP1 = yield* sendJson(
          handles.client,
          "POST",
          `/api/captains/${captainId}/report`,
          {
            token: operateSession.token,
            body: {
              workerThreadId: "worker-pending",
              runId: "run-pending",
              kind: "completed",
              summary: "Pending update for the next user turn",
            },
          },
        );
        expect((yield* readJson<{ action: string }>(pendingP1)).action).toBe("coalescing");

        const userTurnResponse = yield* sendJson(
          handles.client,
          "POST",
          `/api/captains/${captainId}/user-turn`,
          { token: operateSession.token, body: {} },
        );
        expect(userTurnResponse.status).toBe(200);
        const userTurnBody = yield* readJson<{
          piggyback: string | null;
          hopsReset: boolean;
        }>(userTurnResponse);
        expect(userTurnBody.hopsReset).toBe(true);
        expect(userTurnBody.piggyback).toContain("Pending update for the next user turn");

        const stalledWorker = {
          threadId: "worker-stalled",
          status: "running",
          updatedAtMs: Date.now() - 630_000,
          preview: "Stuck running the focused test suite",
        };
        const stallResponse = yield* sendJson(
          handles.client,
          "POST",
          `/api/captains/${captainId}/stall-check`,
          { token: operateSession.token, body: { workers: [stalledWorker] } },
        );
        expect(stallResponse.status).toBe(200);
        const stallBody = yield* readJson<{
          action: string;
          nudgedIds: Array<string>;
          userAttentionIds: Array<string>;
          batch?: { payload: string };
        }>(stallResponse);
        expect(stallBody.action).toBe("wake");
        expect(stallBody.nudgedIds).toEqual(["worker-stalled"]);
        expect(stallBody.userAttentionIds).toEqual([]);
        expect(stallBody.batch?.payload).toContain("worker-stalled");

        const duplicateStallResponse = yield* sendJson(
          handles.client,
          "POST",
          `/api/captains/${captainId}/stall-check`,
          { token: operateSession.token, body: { workers: [stalledWorker] } },
        );
        expect(duplicateStallResponse.status).toBe(200);
        const duplicateStallBody = yield* readJson<{
          action: string;
          nudgedIds: Array<string>;
        }>(duplicateStallResponse);
        expect(duplicateStallBody.action).toBe("none");
        expect(duplicateStallBody.nudgedIds).toEqual([]);

        const deleteResponse = yield* sendJson(
          handles.client,
          "DELETE",
          `/api/captains/${captainId}`,
          { token: operateSession.token },
        );
        expect(deleteResponse.status).toBe(200);
        expect(yield* readJson<{ deleted: boolean }>(deleteResponse)).toEqual({ deleted: true });

        const listAfterDelete = yield* sendJson(handles.client, "GET", "/api/captains", {
          token: readSession.token,
        });
        expect(listAfterDelete.status).toBe(200);
        expect(yield* readJson<{ captains: Array<unknown> }>(listAfterDelete)).toEqual({
          captains: [],
        });

        const contextAfterDelete = yield* sendJson(
          handles.client,
          "GET",
          `/api/captains/${captainId}/context`,
          { token: readSession.token },
        );
        expect(contextAfterDelete.status).toBe(404);
        expect(yield* readJson<{ error: string }>(contextAfterDelete)).toMatchObject({
          error: "captain_not_found",
        });

        expect(NodeFs.existsSync(folderPath)).toBe(true);
        expect(NodeFs.readFileSync(agentsPath, "utf8")).toBe(originalAgents);
      }),
    );
  });

  it("streams authenticated captain snapshots and live mutation events over SSE", async () => {
    const baseDir = makeTempDir("captains-http-events-");
    process.env.T3_CAPTAINS_BOTS_DIR = NodePath.join(baseDir, "bots");
    const stateDir = NodePath.join(baseDir, "userdata");

    await withServer(baseDir, (handles) =>
      Effect.gen(function* () {
        const unauthenticated = yield* sendJson(handles.client, "GET", "/api/captains/events");
        expect(unauthenticated.status).toBe(401);

        const readSession = yield* handles.auth.issueSession({
          scopes: [AuthOrchestrationReadScope],
        });
        const response = yield* handles.client.execute(
          HttpClientRequest.get("/api/captains/events", {
            headers: { authorization: `Bearer ${readSession.token}` },
          }),
        );
        expect(response.status).toBe(200);
        expect(response.headers["content-type"]).toContain("text/event-stream");

        const images = yield* response.stream.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.filter((line) => line.startsWith("event: ") || line.startsWith("data: ")),
          Stream.toQueue({ capacity: "unbounded" }),
        );
        const readEvent = Effect.gen(function* () {
          const eventLine = yield* Queue.take(images);
          expect(eventLine.startsWith("event: ")).toBe(true);
          const dataLine = yield* Queue.take(images);
          expect(dataLine.startsWith("data: ")).toBe(true);
          return {
            event: eventLine.slice("event: ".length),
            data: JSON.parse(dataLine.slice("data: ".length)) as Record<string, unknown>,
          };
        });

        const snapshot = yield* readEvent;
        expect(snapshot.event).toBe("snapshot");
        expect(snapshot.data).toEqual({ captains: [] });

        const registry = getCaptainRegistry(stateDir);
        yield* Effect.promise(() => registry.create({ id: "ada", name: "Ada" }));
        const created = yield* readEvent;
        expect(created.event).toBe("change");
        expect(created.data.type).toBe("upsert");
        expect(created.data.captainId).toBe("ada");
        expect((created.data.captain as { name?: string }).name).toBe("Ada");
        expect(created.data.captains).toHaveLength(1);

        yield* Effect.promise(() => registry.update("ada", { name: "Ada Lovelace" }));
        const updated = yield* readEvent;
        expect(updated.data.type).toBe("upsert");
        expect((updated.data.captain as { name?: string }).name).toBe("Ada Lovelace");

        yield* Effect.promise(() => Promise.resolve(registry.remove("ada")));
        const removed = yield* readEvent;
        expect(removed.data.type).toBe("delete");
        expect(removed.data.captainId).toBe("ada");
        expect(removed.data.captains).toEqual([]);
      }),
    );
  });

  it("allows CORS preflight for PATCH and DELETE from the dev web origin", async () => {
    const baseDir = makeTempDir("captains-http-cors-");
    const layerApp = Layer.merge(layerCaptainsRoutes, ServerHttp.layerBrowserApiCors).pipe(
      Layer.provideMerge(makeCaptainsAuthLayer(baseDir, "http://127.0.0.1:5733")),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(layerApp, { disableLogger: true });
    try {
      for (const method of ["DELETE", "PATCH"] as const) {
        const response = await handler(
          new Request("http://127.0.0.1:4000/api/captains/ada", {
            method: "OPTIONS",
            headers: {
              origin: "http://127.0.0.1:5733",
              "access-control-request-method": method,
              "access-control-request-headers": "authorization, content-type",
            },
          }),
        );
        expect(response.status).toBe(204);
        expect(response.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5733");
        expect(response.headers.get("access-control-allow-credentials")).toBe("true");
        const allowedMethods = (response.headers.get("access-control-allow-methods") ?? "")
          .split(",")
          .map((value) => value.trim().toUpperCase());
        expect(allowedMethods).toContain("DELETE");
        expect(allowedMethods).toContain("PATCH");
        expect(allowedMethods).toContain(method);
      }
    } finally {
      await dispose();
    }
  });

  it("updates a captain with its own coordinator thread and draft ids without a validation error", async () => {
    const baseDir = makeTempDir("captains-http-patch-self-");
    process.env.T3_CAPTAINS_BOTS_DIR = NodePath.join(baseDir, "bots");
    await withServer(baseDir, (handles) =>
      Effect.gen(function* () {
        const operateSession = yield* handles.auth.issueSession({
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        });
        const createResponse = yield* sendJson(handles.client, "POST", "/api/captains", {
          token: operateSession.token,
          body: {
            id: "linus",
            name: "Linus",
            appearance: { family: 2, mark: 3, paint: 4, color: "#123456" },
            coordinatorThreadId: "thread-coordinator-linus",
            draftId: "draft-linus",
          },
        });
        expect(createResponse.status).toBe(200);

        const patchResponse = yield* sendJson(handles.client, "PATCH", "/api/captains/linus", {
          token: operateSession.token,
          body: {
            name: "Linus Torvalds",
            appearance: { color: "#abcdef" },
            coordinatorThreadId: "thread-coordinator-linus",
            draftId: "draft-linus",
            projectId: "project-linux",
            projectTitle: "Linux",
            environmentId: "env-linux",
            defaultModelSelection: { providerInstanceId: "pi", model: "test-model" },
            internalThreadIds: ["worker-1"],
            detachedThreadIds: ["worker-2"],
            localNotes: "Keep it simple",
            reactions: [{ targetId: "m1", emoji: "check", userId: "me", createdAt: 1 }],
            order: 3,
          },
        });
        expect(patchResponse.status).toBe(200);
        const patched = yield* readJson<{
          captain: {
            name: string;
            appearance: { color?: string; family?: number; mark?: number; paint?: number };
            projectId: string | null;
            projectTitle: string;
            environmentId: string;
            defaultModelSelection: unknown;
            internalThreadIds: Array<string>;
            detachedThreadIds: Array<string>;
            localNotes: string;
            reactions: Array<unknown>;
            order: number;
          };
        }>(patchResponse);
        expect(patched.captain).toMatchObject({
          name: "Linus Torvalds",
          appearance: { color: "#abcdef" },
          projectId: "project-linux",
          projectTitle: "Linux",
          environmentId: "env-linux",
          defaultModelSelection: { providerInstanceId: "pi", model: "test-model" },
          internalThreadIds: ["worker-1"],
          detachedThreadIds: ["worker-2"],
          localNotes: "Keep it simple",
          order: 3,
        });
        expect(patched.captain.appearance).toMatchObject({
          family: 2,
          mark: 3,
          paint: 4,
          color: "#abcdef",
        });
        expect(patched.captain.reactions).toHaveLength(1);
      }),
    );
  });
});

describe("captain bot prompt and folder invariants", () => {
  it("keeps the charter bounded with explicit delegation and user-reply rules", () => {
    const charter = buildBotAgentsMd({ name: "Ada", folderPath: "/tmp/ada" });
    expect(charter.length).toBeLessThanOrEqual(7_000);
    expect(charter).not.toContain("internalThreadIds");
    expect(charter).toContain("MUST delegate multi-step work through `delegate_task`");
    expect(charter).toContain("do NOT use native provider subagent tools (`Agent`, `spawn_agent`)");
    expect(charter).toMatch(
      /Never output `\[no_reply_needed\]` in response to a direct message from the user; always reply directly to the user\./,
    );
    expect(charter).not.toContain("\u2014");
  });

  it("keeps the newest 40 memory files and marks truncated context", () => {
    const folderPath = makeTempDir("captains-memory-order-");
    NodeFs.mkdirSync(NodePath.join(folderPath, "memory"), { recursive: true });
    NodeFs.writeFileSync(NodePath.join(folderPath, "AGENTS.md"), "A".repeat(20_000), "utf8");
    for (let index = 0; index < 45; index += 1) {
      const id = String(index).padStart(2, "0");
      NodeFs.writeFileSync(
        NodePath.join(folderPath, "memory", `2026-01-${id}-fact.md`),
        `---\ndescription: Remembered fact ${id}\n---\n\nBody ${id}.\n`,
        "utf8",
      );
    }

    const snapshot = readCaptainContextSnapshot(folderPath);
    expect(snapshot.memoryIndex).toHaveLength(40);
    expect(snapshot.memoryIndex[0]).toEqual({
      file: "2026-01-44-fact.md",
      description: "Remembered fact 44",
    });
    expect(snapshot.memoryIndex[39]?.file).toBe("2026-01-05-fact.md");
    expect(snapshot.memoryIndex.some((entry) => entry.file === "2026-01-00-fact.md")).toBe(false);
    expect(snapshot.agentsMd.length).toBe(16_000);
    expect(snapshot.agentsMd.endsWith("\n[...truncated...]")).toBe(true);
  });

  it("caps memory descriptions read from frontmatter", () => {
    const folderPath = makeTempDir("captains-memory-cap-");
    NodeFs.mkdirSync(NodePath.join(folderPath, "memory"), { recursive: true });
    NodeFs.writeFileSync(
      NodePath.join(folderPath, "memory", "2026-05-01-long-description.md"),
      `---\ndescription: ${"word ".repeat(100)}\n---\n\nBody.\n`,
      "utf8",
    );

    const snapshot = readCaptainContextSnapshot(folderPath);
    expect(snapshot.memoryIndex).toHaveLength(1);
    expect(snapshot.memoryIndex[0]?.description.length).toBe(240);
  });

  it("renames the AGENTS.md heading without touching custom rules", async () => {
    const botsRoot = makeTempDir("captains-rename-");
    const folderPath = NodePath.join(botsRoot, "ada");
    const captain = { id: "ada", name: "Ada", folderPath };
    await prepareBotFolder(captain, { botsRoot });
    const agentsPath = NodePath.join(folderPath, "AGENTS.md");
    NodeFs.appendFileSync(agentsPath, "\n- Always keep the checklist green.\n", "utf8");
    await commitBotTurn(captain, { botsRoot });

    await updateBotAgentsName(folderPath, "Ada", "Ada Lovelace");

    const updated = NodeFs.readFileSync(agentsPath, "utf8");
    expect(updated).toContain("# Your name is Ada Lovelace");
    expect(updated).not.toContain("# Your name is Ada\n");
    expect(updated).toContain("- Always keep the checklist green.");
    const status = NodeChildProcess.execFileSync("git", ["status", "--porcelain"], {
      cwd: folderPath,
      encoding: "utf8",
    }).trim();
    expect(status).toBe("");
    const lastCommit = NodeChildProcess.execFileSync("git", ["log", "-1", "--format=%s"], {
      cwd: folderPath,
      encoding: "utf8",
    }).trim();
    expect(lastCommit).toBe("Rename captain: Ada -> Ada Lovelace");
  });

  it("leaves a clean worktree when undoing a conflicted lesson fails", async () => {
    const botsRoot = makeTempDir("captains-undo-conflict-");
    const folderPath = NodePath.join(botsRoot, "ada");
    const captain = { id: "ada", name: "Ada", folderPath };
    await prepareBotFolder(captain, { botsRoot });
    const agentsPath = NodePath.join(folderPath, "AGENTS.md");
    NodeFs.appendFileSync(agentsPath, "\n- Always run the focused test before pushing.\n", "utf8");
    const lessons = await commitBotTurn(captain, { botsRoot });
    const rule = lessons.find((lesson) => lesson.path === "AGENTS.md");
    expect(rule).toBeDefined();

    const updatedAgents = NodeFs.readFileSync(agentsPath, "utf8").replace(
      "before pushing.",
      "before merging.",
    );
    NodeFs.writeFileSync(agentsPath, updatedAgents, "utf8");
    await commitBotTurn(captain, { botsRoot });

    await expect(undoLesson(captain, rule!.commit, rule!.path, { botsRoot })).rejects.toThrow();

    const content = NodeFs.readFileSync(agentsPath, "utf8");
    expect(content).not.toContain("<<<<<<<");
    expect(content).not.toContain("=======");
    expect(content).not.toContain(">>>>>>>");
    expect(content).toContain("- Always run the focused test before merging.");
    const status = NodeChildProcess.execFileSync("git", ["status", "--porcelain"], {
      cwd: folderPath,
      encoding: "utf8",
    }).trim();
    expect(status).toBe("");
  });
});

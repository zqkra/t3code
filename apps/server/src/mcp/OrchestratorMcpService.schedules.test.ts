import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const environment = descriptorOf("schedule-test", "Schedule test");

const layerCore = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-schedules-test-",
  name: "mcp-schedules-test",
  environmentDescriptor: environment,
});

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const projectId = ProjectId.make("project");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test" };

const layerWithProject = Mcp.layer.pipe(
  Layer.provide(
    Layer.effect(
      GitVcsDriver.GitVcsDriver,
      Effect.map(GitVcsDriver.GitVcsDriver, (real) =>
        GitVcsDriver.GitVcsDriver.of({
          ...real,
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed("main"),
          resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
        }),
      ),
    ),
  ),
  Layer.provide(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          getById: (id) =>
            id === projectId
              ? Effect.succeedSome({
                  id: projectId,
                  title: "Project",
                  workspaceRoot: "/repo/project",
                  defaultModelSelection: modelSelection,
                  scripts: [],
                  createdAt: "2026-10-18T00:00:00.000Z",
                  updatedAt: "2026-10-18T00:00:00.000Z",
                  deletedAt: null,
                })
              : Effect.succeedNone,
        }),
      ),
    ),
  ),
);

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId,
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = Schedules.ScheduledTaskService.of({
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    });
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layerCore)),
);

it.effect("schedule_task stores and returns gateScript on create and list", () =>
  Effect.gen(function* () {
    const mcp = yield* Mcp.OrchestratorMcpService;
    const created = yield* mcp.scheduleTask(client, {
      projectId,
      prompt: "Check the job",
      schedule: { type: "interval", everyMs: 60_000 },
      gateScript: "test -f ready",
    });
    expect(created.gateScript).toBe("test -f ready");
    const { tasks } = yield* mcp.listScheduledTasks(client, { projectId });
    expect(tasks.find((task) => task.scheduledTaskId === created.scheduledTaskId)?.gateScript).toBe(
      "test -f ready",
    );
  }).pipe(Effect.provide(layerWithProject), Effect.provide(layerCore)),
);

it.effect("update_scheduled_task keeps, changes, and clears gateScript", () =>
  Effect.gen(function* () {
    const mcp = yield* Mcp.OrchestratorMcpService;
    const created = yield* mcp.scheduleTask(client, {
      projectId,
      prompt: "Check the job",
      schedule: { type: "interval", everyMs: 60_000 },
      gateScript: "test -f ready",
    });

    const preserved = yield* mcp.updateScheduledTask(client, {
      scheduledTaskId: created.scheduledTaskId,
      title: "Renamed",
    });
    expect(preserved.gateScript).toBe("test -f ready");

    const changed = yield* mcp.updateScheduledTask(client, {
      scheduledTaskId: created.scheduledTaskId,
      gateScript: "test -f done",
    });
    expect(changed.gateScript).toBe("test -f done");

    const cleared = yield* mcp.updateScheduledTask(client, {
      scheduledTaskId: created.scheduledTaskId,
      gateScript: null,
    });
    expect(cleared.gateScript).toBeUndefined();

    const { tasks } = yield* mcp.listScheduledTasks(client, {
      projectId,
      scheduledTaskId: created.scheduledTaskId,
    });
    expect(tasks[0]?.gateScript).toBeUndefined();
  }).pipe(Effect.provide(layerWithProject), Effect.provide(layerCore)),
);

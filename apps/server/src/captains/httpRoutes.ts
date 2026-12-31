import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  CaptainNotFoundError,
  CaptainValidationError,
  getCaptainRegistry,
} from "./captainService.ts";
import type { CaptainStallWorkerInput } from "./captainReactor.ts";

const CAPTAINS_ROUTE_PREFIX = "/api/captains";

const AUTH_ERROR_TAGS = {
  EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
  EnvironmentInternalError: HttpServerRespondable.toResponse,
  EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
};

const authenticateRawRouteWithScope =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (
    scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
      Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
        failEnvironmentAuthInvalid(
          EnvironmentAuth.serverAuthCredentialReason(error),
          EnvironmentAuth.serverAuthDpopFailureReason(error),
          EnvironmentAuth.serverAuthCredentialFailureReason(error),
        ),
      ),
      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
        failEnvironmentInternal("internal_error", error),
      ),
    );
    if (!session.scopes.includes(scope)) {
      return yield* failEnvironmentScopeRequired(scope);
    }
  });

const NO_STORE = { "cache-control": "no-store" };

const jsonResponse = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: NO_STORE });

const SSE_KEEPALIVE_INTERVAL = Duration.seconds(25);
const sseEvent = (event: string, data: unknown): string =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const errorResponse = (error: unknown) => {
  if (error instanceof CaptainNotFoundError) {
    return jsonResponse(
      { error: "captain_not_found", message: error.message, captainId: error.captainId },
      404,
    );
  }
  if (error instanceof CaptainValidationError) {
    return jsonResponse({ error: "captain_invalid", message: error.message }, 400);
  }
  const message = error instanceof Error ? error.message : "Captain operation failed.";
  return jsonResponse({ error: "captain_error", message }, 500);
};

const settle = <A>(effect: Effect.Effect<A, unknown>) =>
  effect.pipe(
    Effect.match({
      onSuccess: (value) => jsonResponse(value),
      onFailure: (error) => errorResponse(error),
    }),
  );

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(typeof cause === "string" ? cause : "Captain operation failed.");

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return undefined;
  }
  return body as Record<string, unknown>;
});

const requireCaptainId = Effect.gen(function* () {
  const params = yield* HttpRouter.params;
  const raw = params.id;
  if (raw === undefined) return "";
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw.trim();
  }
});

const registryForRequest = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  return getCaptainRegistry(config.stateDir);
});

const listCaptainsRoute = HttpRouter.add(
  "GET",
  CAPTAINS_ROUTE_PREFIX,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const registry = yield* registryForRequest;
    return jsonResponse({ captains: registry.list() });
  }).pipe(Effect.catchTags(AUTH_ERROR_TAGS)),
);

const captainEventsRoute = HttpRouter.add(
  "GET",
  `${CAPTAINS_ROUTE_PREFIX}/events`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const registry = yield* registryForRequest;
    const events = Stream.callback<string>(
      (queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const unsubscribe = registry.subscribe((event) => {
              Queue.offerUnsafe(
                queue,
                sseEvent("change", {
                  type: event.type,
                  ...(event.captainId === undefined ? {} : { captainId: event.captainId }),
                  ...(event.captain === undefined ? {} : { captain: event.captain }),
                  captains: registry.list(),
                  timestamp: event.timestamp,
                }),
              );
            });
            Queue.offerUnsafe(queue, sseEvent("snapshot", { captains: registry.list() }));
            return unsubscribe;
          }),
          (unsubscribe) => Effect.sync(unsubscribe),
        ),
      { bufferSize: 256, strategy: "sliding" },
    );
    const keepalive = Stream.tick(SSE_KEEPALIVE_INTERVAL).pipe(
      Stream.map(() => ": keepalive\n\n"),
    );
    return HttpServerResponse.stream(
      events.pipe(
        Stream.merge(keepalive, { haltStrategy: "left" }),
        Stream.encodeText,
      ),
      {
        contentType: "text/event-stream",
        headers: {
          "cache-control": "no-store, no-transform",
          "x-accel-buffering": "no",
          connection: "keep-alive",
        },
      },
    );
  }).pipe(Effect.catchTags(AUTH_ERROR_TAGS)),
);

const createCaptainRoute = HttpRouter.add(
  "POST",
  CAPTAINS_ROUTE_PREFIX,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const body = yield* readJsonBody;
    if (body === undefined) {
      return jsonResponse({ error: "invalid_json", message: "Expected a JSON object body." }, 400);
    }
    const registry = yield* registryForRequest;
    return yield* settle(
      Effect.tryPromise({
        try: () => registry.create(body as never),
        catch: toError,
      }).pipe(Effect.map((captain) => ({ captain }))),
    );
  }).pipe(Effect.catchTags(AUTH_ERROR_TAGS)),
);

const updateCaptainRoute = HttpRouter.add(
  "PATCH",
  `${CAPTAINS_ROUTE_PREFIX}/:id`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const captainId = yield* requireCaptainId;
    if (captainId.length === 0) {
      return jsonResponse({ error: "invalid_request", message: "Captain id is required." }, 400);
    }
    const body = yield* readJsonBody;
    if (body === undefined) {
      return jsonResponse({ error: "invalid_json", message: "Expected a JSON object body." }, 400);
    }
    const registry = yield* registryForRequest;
    return yield* settle(
      Effect.tryPromise({
        try: () => registry.update(captainId, body),
        catch: toError,
      }).pipe(Effect.map((captain) => ({ captain }))),
    );
  }).pipe(Effect.catchTags(AUTH_ERROR_TAGS)),
);

const deleteCaptainRoute = HttpRouter.add(
  "DELETE",
  `${CAPTAINS_ROUTE_PREFIX}/:id`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const captainId = yield* requireCaptainId;
    if (captainId.length === 0) {
      return jsonResponse({ error: "invalid_request", message: "Captain id is required." }, 400);
    }
    const registry = yield* registryForRequest;
    return yield* settle(
      Effect.try({
        try: () => registry.remove(captainId),
        catch: toError,
      }),
    );
  }).pipe(Effect.catchTags(AUTH_ERROR_TAGS)),
);

const commitCaptainRoute = HttpRouter.add(
  "POST",
  `${CAPTAINS_ROUTE_PREFIX}/:id/commit`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const captainId = yield* requireCaptainId;
    if (captainId.length === 0) {
      return jsonResponse({ error: "invalid_request", message: "Captain id is required." }, 400);
    }
    const registry = yield* registryForRequest;
    return yield* settle(
      Effect.tryPromise({
        try: () => registry.commitTurn(captainId),
        catch: toError,
      }).pipe(Effect.map((lessons) => ({ lessons }))),
    );
  }).pipe(Effect.catchTags(AUTH_ERROR_TAGS)),
);

const parseLessonLocator = (body: Record<string, unknown> | undefined, lessonIdParam?: string) => {
  let commit =
    typeof body?.commit === "string"
      ? body.commit
      : typeof body?.commitHash === "string"
        ? body.commitHash
        : "";
  let lessonPath =
    typeof body?.path === "string"
      ? body.path
      : typeof body?.lessonPath === "string"
        ? body.lessonPath
        : "";
  const lessonId =
    lessonIdParam ??
    (typeof body?.lessonId === "string"
      ? body.lessonId
      : typeof body?.id === "string"
        ? body.id
        : "");
  if ((commit.length === 0 || lessonPath.length === 0) && lessonId.length > 0) {
    const separator = lessonId.indexOf(":");
    if (separator > 0) {
      commit = lessonId.slice(0, separator);
      lessonPath = lessonId.slice(separator + 1);
    }
  }
  return { commit, lessonPath };
};

const undoLessonRoute = HttpRouter.add(
  "POST",
  `${CAPTAINS_ROUTE_PREFIX}/:id/undo-lesson`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const captainId = yield* requireCaptainId;
    if (captainId.length === 0) {
      return jsonResponse({ error: "invalid_request", message: "Captain id is required." }, 400);
    }
    const body = yield* readJsonBody;
    const { commit, lessonPath } = parseLessonLocator(body);
    if (commit.length === 0 || lessonPath.length === 0) {
      return jsonResponse(
        { error: "invalid_request", message: "commit and path are required." },
        400,
      );
    }
    const registry = yield* registryForRequest;
    return yield* settle(
      Effect.tryPromise({
        try: () => registry.undoLesson(captainId, commit, lessonPath),
        catch: toError,
      }).pipe(Effect.map(() => ({ undone: true as const }))),
    );
  }).pipe(Effect.catchTags(AUTH_ERROR_TAGS)),
);

const undoLessonByIdRoute = HttpRouter.add(
  "POST",
  `${CAPTAINS_ROUTE_PREFIX}/:id/lessons/:lessonId/undo`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const captainId = yield* requireCaptainId;
    const params = yield* HttpRouter.params;
    let lessonIdParam = params.lessonId ?? "";
    try {
      lessonIdParam = decodeURIComponent(lessonIdParam);
    } catch {
      // Keep the raw route parameter when it is not percent encoded.
    }
    if (captainId.length === 0 || lessonIdParam.length === 0) {
      return jsonResponse({ error: "invalid_request", message: "Captain id and lesson id are required." }, 400);
    }
    const body = yield* readJsonBody;
    const { commit, lessonPath } = parseLessonLocator(body, lessonIdParam);
    if (commit.length === 0 || lessonPath.length === 0) {
      return jsonResponse(
        { error: "invalid_request", message: "Lesson id must include commit and path." },
        400,
      );
    }
    const registry = yield* registryForRequest;
    return yield* settle(
      Effect.tryPromise({
        try: () => registry.undoLesson(captainId, commit, lessonPath),
        catch: toError,
      }).pipe(Effect.map(() => ({ undone: true as const }))),
    );
  }).pipe(Effect.catchTags(AUTH_ERROR_TAGS)),
);

const reportRoute = HttpRouter.add(
  "POST",
  `${CAPTAINS_ROUTE_PREFIX}/:id/report`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const captainId = yield* requireCaptainId;
    if (captainId.length === 0) {
      return jsonResponse({ error: "invalid_request", message: "Captain id is required." }, 400);
    }
    const body = yield* readJsonBody;
    if (body === undefined) {
      return jsonResponse({ error: "invalid_json", message: "Expected a JSON object body." }, 400);
    }
    const registry = yield* registryForRequest;
    return yield* settle(
      Effect.try({
        try: () => registry.ingestReport(captainId, body),
        catch: toError,
      }),
    );
  }).pipe(Effect.catchTags(AUTH_ERROR_TAGS)),
);

const userTurnRoute = HttpRouter.add(
  "POST",
  `${CAPTAINS_ROUTE_PREFIX}/:id/user-turn`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const captainId = yield* requireCaptainId;
    if (captainId.length === 0) {
      return jsonResponse({ error: "invalid_request", message: "Captain id is required." }, 400);
    }
    const registry = yield* registryForRequest;
    return yield* settle(
      Effect.try({
        try: () => registry.userTurn(captainId),
        catch: toError,
      }),
    );
  }).pipe(Effect.catchTags(AUTH_ERROR_TAGS)),
);

const captainContextRoute = HttpRouter.add(
  "GET",
  `${CAPTAINS_ROUTE_PREFIX}/:id/context`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const captainId = yield* requireCaptainId;
    if (captainId.length === 0) {
      return jsonResponse({ error: "invalid_request", message: "Captain id is required." }, 400);
    }
    const registry = yield* registryForRequest;
    return yield* settle(
      Effect.try({
        try: () => ({ context: registry.getContext(captainId) }),
        catch: toError,
      }),
    );
  }).pipe(Effect.catchTags(AUTH_ERROR_TAGS)),
);

const stallCheckRoute = HttpRouter.add(
  "POST",
  `${CAPTAINS_ROUTE_PREFIX}/:id/stall-check`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const captainId = yield* requireCaptainId;
    if (captainId.length === 0) {
      return jsonResponse({ error: "invalid_request", message: "Captain id is required." }, 400);
    }
    const body = yield* readJsonBody;
    if (body === undefined) {
      return jsonResponse({ error: "invalid_json", message: "Expected a JSON object body." }, 400);
    }
    const workers = body.workers;
    if (!Array.isArray(workers)) {
      return jsonResponse(
        { error: "invalid_request", message: "workers must be an array." },
        400,
      );
    }
    const registry = yield* registryForRequest;
    return yield* settle(
      Effect.try({
        try: () =>
          registry.evaluateStalls(captainId, workers as ReadonlyArray<CaptainStallWorkerInput>),
        catch: toError,
      }),
    );
  }).pipe(Effect.catchTags(AUTH_ERROR_TAGS)),
);

export const layerCaptainsRoutes = Layer.mergeAll(
  listCaptainsRoute,
  captainEventsRoute,
  createCaptainRoute,
  updateCaptainRoute,
  deleteCaptainRoute,
  commitCaptainRoute,
  undoLessonRoute,
  undoLessonByIdRoute,
  reportRoute,
  userTurnRoute,
  captainContextRoute,
  stallCheckRoute,
);

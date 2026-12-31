# Captains

Captains are persistent, proactive coordinator bots built natively on T3 Code's v2 orchestration engine. A Captain owns one long-lived coordinator thread, a private local git folder for durable rules, memory, and skills, and a crew of hidden delegated worker threads that run asynchronously in the background.

## Architecture

### 1. Per-Captain git folder (`apps/server/src/captains/botFolder.ts`)

Each Captain owns a local git repository under `T3_CAPTAINS_BOTS_DIR` (or `<stateDir>/captains-bots/<id>`):

- `AGENTS.md`: identity and standing rules loaded at session start (universal and model-agnostic by default; synced on rename).
- `CREW.md`: standing rules injected into every worker thread the Captain spawns.
- `CLAUDE.md`: imports `@AGENTS.md` (gitignored).
- `memory/`: dated notes (`YYYY-MM-DD-...`) indexed newest-first with bounded frontmatter reads.
- `docs/`: checklists and plans for wave-paced swarms.
- `.claude/skills/` (with `.agents/skills` symlink/junction): progressive-disclosure skills indexed by name and one-line description (~40 tokens per entry) and read on demand. Includes the built-in `t3-visual-explainer` skill for code-first T3 visuals (`html_preview` / `html_render`, Mermaid, 2x Playwright PNG, deterministic FFmpeg clips).

The owning Captain's `folderPath` is merged into `resolvedRuntimePolicy.workspace.extraRoots` (`captains:hook:bot-folder-extra-root`) in `ProviderTurnStartService`, so Claude Code (`additionalDirectories`), Codex (`writableRoots`), Antigravity (`allowedRoots`), and OpenCode can read and update the bot's own files without prompting or polluting the user's project git worktree.

After every terminal coordinator run (`completed`, `failed`, `interrupted`, `cancelled`), `commitBotTurn` commits changes cleanly in the bot's folder and broadcasts lesson updates over SSE.

### 2. Server-side proactive reactor (`captainReactor.ts`, `CaptainOrchestrationReactor.ts`)

The server is the single authority for proactive Captain wakes:

- Subscribes to `engine.streamReactorEvents("lifecycle")` inside a bounded exponential-backoff reconnect loop.
- Coalesces P1 worker completions across a quiet window and wakes promptly on P0 events (approvals, user input requests, failures).
- Persists pending and async `inFlight` outbox state atomically to disk so crashes mid-wake redeliver without duplicating or dropping reports.
- Deduplicates by `(workerThreadId, runId, kind)` idempotency key and per-worker/run content hash, bounded FIFO (`1,000` keys / `500` hashes).
- Separates report-streak and worker-stall circuit breakers, resets hops only on human-origin turns (`createdBy === "user" && creationSource !== "server"`), and defers wakes cleanly when a coordinator run is queued without exhausting retry budgets.
- Handles both `startTurn` (`ProviderTurnStartService`) and live `steer` (`ProviderTurnControlService`) with keyed `peekUserTurnPiggyback` -> post-delivery `commitUserTurnPiggyback(id, deliveredKeys, { resetHops })` so reports arriving mid-flight are never dropped.
- Preserves delegated worker crews when a user clicks Stop on a Captain coordinator (`captains:hook:stop-preserves-crew` in `Orchestrator.ts`): Stop ends only the Captain's own turn.

### 3. Authenticated HTTP + live SSE sync (`httpRoutes.ts`, `captainApi.ts`, `captainStore.ts`)

- REST CRUD, context inspection, turn commit, and lesson undo under `/api/captains/*`, enforced by T3's standard environment auth.
- Live authenticated SSE stream (`GET /api/captains/events`) with initial snapshot, live mutations, 25s keepalives, and bounded replay buffer so multiple windows stay synchronized.

### 4. Zero-leak UI and native T3 integration (`apps/web/src/captains/`)

All upstream touchpoints are tagged with `captains:hook:*`:

- **Zero-leak thread hiding**: internal workers, drafts, archived coordinators, and descendants are filtered out of Sidebar, Command Palette (`Cmd+K`), Recent Thread Switcher, Thread Link Picker, Thread Notifications, Background Thread Announcer, server Thread Search, auto-settlement, and auto-title regeneration. Coordinator threads remain searchable in `Cmd+K` and Recent Switcher.
- **Native right-pane worker inspection**: clicking any worker in `Thread activity`, any native inline `ThreadContextChip`, or a deep-link URL opens the worker directly in the Captain's right pane without leaving the Captain chat.
- **Calm composer UX**: `CaptainRunningDock` (`Thread activity`) sits above the composer only while work or live blockers exist, unifies non-subagent background commands with active subagent workers, keeps active-wave failures calm and muted, and retires handled failures to collapsed History.
- **Conversational bot chat**: hides raw tool chatter, internal `[Captain internal report]` wakes, and streaming/completed `[no_reply_needed]` turns before timeline virtualization (zero blank gaps), while keeping ordinary threads and right-pane worker tabs 100% untouched.

## Known boundaries and follow-ups

- Registry and reactor persistence currently live in JSON files under the primary server's `stateDir` (`captains-registry.json`, `captains-reactor.json`) rather than SQLite + typed RPC contracts routed per remote `environmentId`.
- `apps/mobile` and `apps/mobile-nitro` do not yet subscribe to Captain hidden-thread filtering.

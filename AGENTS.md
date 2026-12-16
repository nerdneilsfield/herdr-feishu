# AGENTS.md

Guidance for coding agents working in this repository. `CLAUDE.md` points here; keep project guidance in this file only.

## What this project is

herdr-feishu lets one Feishu/Lark user drive the coding agents running in [herdr](https://herdr.dev) (a terminal multiplexer for coding agents) from a private chat: pick a workspace and a terminal, send prompts, watch the reply, answer permission prompts by key presses, get told when a turn ends, and run shell commands on the host.

It is a standalone Node process that runs on the same machine as a herdr server (`herdr server`, or a TUI session that keeps running after detach) and controls it through the `herdr` CLI. Only terminals exist; herdr has no hosted Chat sessions, so the Orca Chat mode was removed.

It was ported from paseo-feishu to Orca, then from Orca to herdr. The herdr design and the verified facts about the herdr CLI are in `docs/plans/2026-12-03-herdr-port.md`; the Orca plans in `docs/plans/` are history.

## Requirements from the owner

- Keep the existing architecture and the chat interaction (commands, cards, the session → workspace → terminal picker, message queue, live reply card, notifications, `/shell`). Do not redesign the Feishu side.
- Managing several workspaces and several terminals from chat must be convenient.
- herdr can do less than Orca in places (no transcript, no tool info, no Chat), and the owner accepts that. Say what is missing in user-facing text and docs; do not fake it.
- Use a mature, maintained library for anything one exists for. Check its current API (context7 or its source) before using it. Hand-write only when no library fits, and say why. Dependencies may be added or removed freely.
- Reach herdr through the `herdr` CLI. Replies and `/history` come from the terminal screen only (owner's decision, 2026-12-03).

## Commands

```bash
npm install
npm run typecheck                         # tsc --noEmit
npm test                                  # vitest run
npm run build                             # tsup: bundle the CLI into dist/cli.js (the published bin)
npm run dev                               # tsx cli.ts, run from source
npx vitest run test/session.test.ts       # one file
npx vitest run test/session.test.ts -t "queue"   # one test by name
```

There is no linter.

herdr is on PATH (`herdr --version`). herdr-feishu drives every running herdr session at once and passes `--session` on every call, so `HERDR_SESSION` does not matter to it; while the bridge runs it also sees your test sessions. Do experiments in a named session, never in the owner's default one: a `--session <name> server` started for the test, stopped with `herdr --session <name> server stop` afterwards. Useful when working on the adapter:

```bash
herdr --session <name> api snapshot           # workspaces, tabs, panes and agents in one call
herdr api schema --json                        # the API schema of the installed version
herdr --skill                                  # the CLI guide for the installed version
```

## Architecture

One Node process holds a long-lived Feishu WebSocket and translates between chat and herdr's terminals. The layers, outermost first:

- `index.server.ts` is the entry point. It reads configuration from the environment, builds every component, and shuts them down on SIGINT/SIGTERM.
- `server/channel.ts` owns Feishu: the `@larksuite/channel` connection, owner allowlist, private-chat-only check, card action validation, and the 3-second card callback deadline. It knows nothing about the host.
- `server/session.ts` is the orchestrator. It routes text and card actions, owns the binding (which target the chat is talking to), the picker, the message queue, `/shell`, and every command. It is plain async code with no serial executor: each handler runs on its own, and old picker, navigation and history cards keep working. The only card guards are the owner/chat check, the `/shell` confirmation, and the key-press "prompt changed" check. The binding follows its terminal across workspaces. It talks to the host only through the port type in `server/contracts.ts`.
- `server/cards.ts` builds Feishu card JSON (schema 2.0). Pure functions; no I/O.
- `server/live-replies.ts` decides busy/idle and turn start/end for the bound terminal and keeps one reply card per turn updated, at most once a second. The final text is the screen tail. A starting agent (`launch_pending`) opens no card, its messages queue, and becoming ready is not a turn end.
- `server/notifications.ts` subscribes to the port's `onChange` (a row changed) and `onPoll` (a successful poll): bound-terminal changes go to live-replies, other terminals get a short card; each poll runs `startup`, live-replies' poll and the queue pump.
- `server/history.ts` serves `/history`.
- `server/store.ts` persists state (binding, dedup table, queue, shell jobs) with a temp-file-plus-rename write. `server/shell.ts` runs detached host shell commands and guards dangerous ones behind a confirmation card. `server/log.ts` redacts secrets.
- The herdr adapter (`server/herdr.ts`) is the only file that runs the CLI or knows its JSON.

`server/contracts.ts` is the seam: the port interface, persisted state shape, card action union and card builder signatures. A change to the port or to `PersistedState` touches several files; change the contract first.

How herdr shapes the port:

- One machine can run several herdr sessions, and their `workspace_id`s, `terminal_id`s and `pane_id`s collide (each session starts at `w1`). Each poll runs `herdr session list --json`, then `herdr --session <name> api snapshot` for every running session. The adapter rewrites `workspace_id` and `terminal_id` to `<session>/<id>` as soon as it parses a snapshot; every id outside the adapter has that form, and `splitKey` turns it back into `--session <name>` plus the raw id. A session listed as running whose snapshot fails fails the whole poll, so its terminals are not reported as closed.

- The chat binds to a terminal. Its key (`paneKey`) and its `handle` are both the session-scoped `terminal_id`, which survives moving the pane to another workspace. Never store a `pane_id`: the adapter looks the current one up in the snapshot by `terminal_id` for every operation (send, key and close take a side-effect-free `peek()` first: one `api snapshot` of that session that does not touch the poll state or fire `onChange`/`onPoll`, so the session's "sent, not yet observed" record and its poll count are not disturbed). After a full herdr restart the old `terminal_id` is gone and the binding is dropped; `pane_id`s are reused then.
- The adapter polls `herdr api snapshot` and turns differences between snapshots into status events. Events (`events.subscribe`) are not used: they carry no `completion_seq`.
- Agent state is `idle`, `working`, `blocked`, `done` or `unknown`, with no timestamps. The adapter maps idle/done to done and unknown to working, and sets `stateStartedAt` to local time whenever the mapped state or `completion_seq` changes (for blocked/working: `state_change_seq`). Viewing a finished agent turns `done` into `idle` without a new `completion_seq`, which must not count as a turn end.
- `lastAssistantMessage` and `tool` are always null; there is no transcript API.
- `send(ref, text, as)`: the caller decides from intent. `"agent"` gets `agent prompt` (refuses with `agent_blocked` before typing when a prompt is up); `"shell"` gets `pane run`. If the peek no longer matches the intent (agent exited: `not_found`; an agent appeared: `rejected`), the message is not sent. Answers to prompts are key presses with `pane send-keys`; the caller passes the `stateStartedAt` its click verified, and they are sent only while the adapter's recorded prompt still has that start time and the peek still shows that `blocked` prompt (otherwise `rejected`, "prompt changed"). The Esc used to interrupt a working agent passes `{ kind: "interrupt" }` and skips that check.
- herdr's guide tells agents never to drive another agent's pane. That rule is for agents. This project relays the owner's own input from their phone, which is the case the guide leaves to a person.

## Tests

Tests are vitest, in `test/`, one file per server module, against hand-written fakes of the channel and the host port. `test/fake-shell.ts` is a helper, not a test. No test touches Feishu or a real host.

## Gotchas

- Feishu card callbacks must be answered within 3 seconds. Anything slow runs after the callback returns and updates the card afterwards.
- Only the configured owner's private chat is served. Do not loosen `channel.ts` checks to make something work.
- `/shell` runs arbitrary commands as the user. The dangerous-command confirmation in `server/shell.ts` is a real guard, not ceremony.
- `.cw/` and `package-lock.json` are git-ignored on purpose.
- `herdr pane run` and `pane send-keys` print nothing on success (exit 0); `agent *`, `pane close` and most others print `{"id","result"}`. Errors are JSON on stderr with exit 1; usage errors exit 2. `pane read` prints plain text.
- `herdr worktree create --workspace <id>` on a workspace without git info resolves the repo from a pane's current directory and can create a worktree and branch in an unrelated repository. The adapter only calls it for workspaces whose snapshot has `worktree`.
- While `agent start` waits, the agent row is `unknown` with `launch_pending`. The adapter lists it as busy and reports its first ready state as a new row, or the first `idle` would look like a finished turn.

## Counterweight

Coding implementation and modification tasks follow these rules:

1. Do not add an abstraction, dependency, config knob, fallback, retry, cache,
   or compatibility layer without a current requirement, a reachable caller, or
   an observed failure.
2. Do not write a plan, design document, or task list for work whose correct
   diff is already apparent.
3. Do not add a permanent test unless the behavior deserves future protection
   and its expected result comes from outside the implementation.
4. Do not put throwaway scripts, reproducers, or fixtures in the project's test
   tree. Use /tmp or an uncommitted scratch path.
5. Do not drop a security, accessibility, data-loss, or trust-boundary guard in
   pursuit of a smaller diff.

These rules yield to an explicit user request for more process. Language and
framework skills may be combined with them freely. Do not enable a general
planning or orchestration workflow by default.

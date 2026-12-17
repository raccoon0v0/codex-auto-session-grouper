---
name: codex-auto-session-grouper
description: Inspect and manage the local topic groups for Codex conversations maintained by the Codex Automatic Session Grouping plugin. Use when the user asks which groups exist, where a past Codex conversation was grouped, to list grouped or ungrouped sessions, to move or ungroup a session, or to create/rename a group. Automatic classification happens through the plugin's Stop hook using the user's configured Codex model (including OpenAI GPT models).
---

# Codex Automatic Session Grouping

This plugin keeps a local, topic-oriented index of Codex conversations and mirrors those groups into Codex's native sidebar **Thread Sections** through the official app-server `threadSection/*` and `thread/section/move` RPCs. It is not a remote service and does not rewrite rollout messages.

## Commands

Resolve `<plugin-root>` as the plugin directory containing `bin/grouper.mjs` (normally two levels above this `SKILL.md`). On Windows run the PowerShell launcher; it finds Codex's bundled Node runtime automatically:

```powershell
& "<plugin-root>\bin\grouper.cmd" status
```

On macOS/Linux with Node.js 22+ on PATH:

```bash
node "<plugin-root>/bin/grouper.mjs" status
```

Useful subcommands:

| Goal | Command |
| --- | --- |
| Current language, counters, groups | `status` (add `--json` for structured output) |
| List groups and conversation counts | `groups` |
| List sessions with id, group, status and title | `sessions` |
| Filter sessions by group | `sessions --group "<group name>"` |
| Inspect or change persisted language | `language` / `language ja` |
| Initialize / backfill now | `init` or `backfill` |
| Re-sync native Codex sidebar sections | `sync-native` |
| Classify one session immediately | `classify <session-id-prefix>` |
| Move a session manually | `move <session-id-prefix> "<group name or id>"` |
| Protect a session from automatic grouping | `ungroup <session-id-prefix>` |
| Create / rename a group | `new "<name>"` / `rename "<old name>" "<new name>"` |

## Behavior to rely on

- After a new Codex session's first completed turn, the `Stop` hook queues it and a detached worker classifies it. The worker invokes `codex exec --ephemeral` as the **same user and Codex profile**, so the user's configured provider, login/API key, base URL, and selected model are reused. For an OpenAI GPT setup this is simply the user's Codex GPT connection. The plugin stores no provider credentials.
- New conversations reuse a fitting existing group first and create a group only for a new topic. Existing history is backfilled once on first activation; afterwards a reconciliation sweep runs every 15 new conversations. A failed model call falls back to deterministic localized topic rules instead of losing the session.
- After classification the worker creates/reuses same-name native Thread Sections, updates their icon/color, and moves grouped threads into them via Codex's own app-server. A native sidebar move made by the user is detected on the next sync and protected as `method: native-manual`. Codex Desktop caches its sidebar; if the newly synced sections are not visible yet, ask the user to restart/reopen Codex once. `sync-native` is idempotent.
- Codex Desktop currently renders custom native sections only for a ChatGPT-authenticated profile. With `titlePrefixes: "auto"` (the default), an unauthenticated or custom-provider profile additionally gets a reversible native title prefix such as `【技术开发与插件】 原标题` via `thread/name/set`; local state stores the original title. Manual ungrouping restores it and logging in restores it on the next sync. In that profile the grouping is visible in the normal Recents list through these prefixes, while the persisted native section rows remain ready for an authenticated profile.
- Only human prompts and final assistant answers enter the classifier digest. Reasoning, tool calls/results, developer/environment injections and commentary are excluded.
- `move` and `ungroup` record a protected manual choice. Later automatic sweeps do not move those sessions back. Do not undo a user's manual choice unless they ask.
- Supported plugin languages: `zh`, `en`, `fr`, `de`, `ja`; unsupported first-run locales map to English. Language also controls fallback group names and status text.
- State is metadata-only: `state.json`, `state.json.bak`, and `events.ndjson` under the state directory (`D:\dsh-home\data\codex-auto-session-grouper` on this machine when that layout exists, otherwise `$CODEX_HOME/auto-session-grouper`). Native section/thread IDs and the last sync status are also metadata.

## Agent workflow

1. For questions such as “我的会话分到哪里了？”, run `status`, then `groups` or `sessions` and answer from their output. Include the group name and the session title; `status` also reports `lastNativeSync`, `authenticated`, `titlePrefixes`, `titlesPrefixed`, and whether native sections are synced. On a local/unauthenticated profile, the prefix `【组名】` in the native title is the expected visible fallback; on an authenticated profile real native sections are shown instead.
2. For “把这个会话移到 X” or “取消这个会话的自动分组”, identify the session id prefix from `sessions`, then run `move` or `ungroup`. Confirm the resulting group in the command output.
3. Never invent groups or claim a session is classified without reading command output. `status --json` gives exact counters when needed.
4. If automatic running has not happened yet, the user can run `init` or `backfill`. If native sections are missing or Codex's window shows stale “最近” rows, run `sync-native`; if the Desktop window still caches the old sidebar, ask the user to restart/reopen Codex once. Do not create a separate API client or ask for a separate OpenAI API key: classification is designed to go through Codex's own configured model route.

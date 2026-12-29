# MeoW Notifications (dsh-meow-notify)

> **Platform scope**: This plugin targets the **MeoW app on HarmonyOS phones (鸿蒙手机)** and addresses the pain of missing DSH notifications on your phone while away from the computer. It is not a general-purpose push solution: MeoW versions on other platforms are not verified and are not supported targets.

A DeepSeek Harness (DSH) plugin with a Host notification service and a Web plugin settings client, for the MeoW app on HarmonyOS phones that pushes **approval requests, pending questions, and long-running task completions** to your phone through MeoW. By default action approvals and pending questions (`remoteDecisions` and their reply rules are on by default) plus `/meow test` accept phone replies; task completion, goal completion, and model notifications are push-only unless enabled per kind in settings. Models can also send notifications through the `meow_notify` tool. Configure it in **Plugins → MeoW notifications → Settings → Notification settings**; no key file has to be created by hand. Successful sends are listed in the **Notification history** tab of the same page.

Requires DSH `>=0.3.0-rc.5 <0.5.0-0`, Node `>=22`, and the **MeoW app on a HarmonyOS phone** (other-platform MeoW versions are unverified). Installation, screenshots, and release entry points are in the [README](../README.md).

## Features

- **Automatic reminders**: listens for `approval/request` (tool approvals) and `user-questions/request` (`ask_user_question`, plan review, and similar). A request waits `debounceMs` (default 8 seconds); if the desktop side handles it or the request is cancelled during that window, nothing is pushed.
- **Phone answers/approvals** (`remoteDecisions` and the matching `replyPolicy.approval` / `replyPolicy.question` all default to `true`):
  - An approval notification offers exactly one choice, “Allow once” (id `allow`): selecting it and sending allows the request once (`allowed-once`), optionally with extra text. Without selecting it, a reply whose text is exactly “拒绝”, “reject”, or “deny” (trimmed, case-insensitive, trailing simple punctuation allowed) and sent counts as rejection (`rejected`); any other text without a choice is only a supplementary comment and the request keeps waiting. Legacy explicit `reject` choices are still accepted; selecting both `allow` and `reject`, duplicate or unknown ids, or an empty choice with empty text are invalid. Plain text (not `agent_choice`) never grants or denies, and is only injected as a supplementary message.
  - Questions use their original options (at most 8; display labels are truncated to MeoW limits, but the selection maps back to the original option text without truncation).
  - When a single-choice question has custom text, DSH semantics return `selected: []` + `custom`; multi-select returns `selected: [matched labels]` + `custom: supplementary text`; a question without options or a plain-text answer maps to `custom`. The MeoW App option UI is always multi-select; choosing several options for a DSH single-choice question (with or without extra text) is treated as invalid and does not advance that question, and the notification body explicitly says “select only one option (multi-select is invalid)”.
  - Multiple questions in one request are pushed and collected one at a time; once all are answered, the original request is answered in one go.
  - If the phone answers first, its result is returned and the desktop wait is aborted. If the desktop answers first or the request is cancelled, late phone replies are ignored, the MeoW task is closed, and polling stops.
- **Observe only**: with “Allow phone answers/approvals” turned off (`remoteDecisions: false`) or with the rule for action approvals / pending questions disabled, the plugin only reminds. It does not open reply polling or accept phone text replies; the notification says “confirm/answer on your computer”, and the original DSH approval/question flow is unchanged.
- **Phone reply rules** (`replyPolicy`): five booleans, defaulting to `{approval:true, question:true, completion:false, goal:false, tool:false}`. Action approvals and pending questions additionally require `remoteDecisions: true`; task completion and goal completion use `completion` / `goal` to decide whether a reply may continue the session; `meow_notify` is governed by `tool` and still requires the model to set `expectReply:true`. Disabled kinds are push-only: no polling, no replies accepted, and history shows “no reply needed”. `/meow test` always allows test replies; the plugin settings panel “Send test notification” never accepts replies.
- **Notification title prefix** (`titlePrefix`): defaults to `【DSH】`. Every notification actually sent has its cleaned title prefixed: only when both prefix and title are non-empty is it rendered as `<prefix> <title>` with exactly one ASCII space between them, e.g. `MeoW 通知测试` becomes `【DSH】 MeoW 通知测试`. An empty, whitespace-only, or zero-width/invisible-format-only prefix adds nothing and returns the cleaned original title, leaving no leading space; an empty title never emits only the prefix. Saving from the plugin settings panel validates a string of at most 32 UTF-16 units with no control characters, while an invalid static config falls back to the default `【DSH】`. Applies to approval/question reminders, completion/goal notices, `meow_notify`, `/meow test`, and the plugin settings panel “Send test notification” (model notifications and both test kinds included). The prefix is combined after the final title cleanup and before the 200-UTF-16-unit/whole-payload byte-budget truncation, so truncation keeps the prefix first. Notification history stores the actual prefixed (and truncated) title that was sent.
- **Completion notifications**: sent on `turn/end` when `reason.kind === 'completed'` and the turn lasted at least `completionMinDurationSec` (default 600 seconds); Goal completion via `goal/changed` is also notified. The same session sends at most one completion notice per 60 seconds. Titles include a short session title (≤80 UTF-16 units), resolved from the DSH `sessionTitle` service first, then the latest `session/title` event, then the basename of `session.header.cwd`, e.g. `Task completed: <title>` / `Goal completed: <title>` (the title prefix above is then applied on delivery). By default it is reminder-only with no reply invitation; when the matching rule is enabled and an agent exists, “Reply to this notification to continue this session.” is appended.
- **`meow_notify` model tool**: `title` and `message` are required, `expectReply` defaults to true, and `options` is optional (at most 8 shortcuts). `replyPolicy.tool` defaults to false; even when the model sets `expectReply:true`, the push is sent normally with `replyEnabled:false` and no polling until the user enables it. Returns `{sent, replyEnabled, reason?, retryAfterSec?, status?}`; when a send is attempted, the call waits for the MeoW HTTP response (client request timeout about 15 seconds) before returning the tool result, but does not wait for a phone reply and does not poll. Calls made in an automation turn started by a DSH Schedule due reminder are exempt from foreground suppression even when a DSH client is focused; they still obey `enabled`, mute, rate limits/dedupe, the global send queue, and `replyPolicy`. See “Sending model notifications (`meow_notify`)” below for the full parameters, examples, and return values.
- **Phone replies**: only notifications that actually allowed replies are polled through `POST /agent/replies/pull`, at least 50 seconds apart (about 60 seconds by default). A phone reply is injected into the original session as a user message with source `meow-notify`: `steer` while the agent is running, `followup` when it is idle. Plain pushes (no replies allowed) create no remote task and enter no polling.
- **Reminder-only pushes**: kinds that do not allow replies send no `taskId` / `replyOptions` and no `Authorization` header (only the nickname path and JSON body). This aims to remove the reply entry point in the MeoW app; **whether the MeoW server actually hides it still needs real-device verification**. Even if the server still shows or returns reply headers, the plugin ignores them, does not poll or accept replies, and history shows “no reply needed”.
- **Foreground silence** (`suppressWhenFocused`, on by default): while any DSH client page is visible and its window focused, this Host suppresses ordinary-conversation `meow_notify` calls and approval/question/completion/goal system notices. Suppressed notifications are not sent, create no reply task or polling, write no history, and consume no model rate limit; they are not delivered later. `meow_notify` in a turn started by a DSH Schedule due reminder is exempt (still subject to rate limits, mute, settings, and reply rules); explicit tests (`/meow test`, plugin settings panel “Send test notification”) always send. See “Foreground suppression” below.
- **Notification history tab**: history is merged into **Plugins → MeoW notifications → Settings**, switched with the top “Notification settings / Notification history” tabs. It lists successful sends and later states, with filtering by kind/reply state, search, pagination, and expandable details; see “Notification history tab”.
- **Workspace exclusion**: the MeoW plugin settings panel offers the same multi-select workspace tree as Attention Light (titles and paths indented by path). Checking a parent workspace excludes its whole subtree, including child workspaces registered later. After saving, sessions in excluded workspaces send nothing and write no history.
- **Rate limits, dedupe, and mute**: see below.
- **Plugin settings panel and commands**: the plugin settings panel reads and writes the DSH credential record; `/meow status|test|mute [minutes]|unmute` commands remain available.

## Setup and configuration

1. Install the package from DSH plugin management: `dsh plugin --profile desktop add dsh-meow-notify` (the example profile is `desktop`), or install from a local source directory (`dsh plugin --profile desktop add /path/to/dsh-meow-notify`). There is no build step and no runtime npm dependency.
2. Reopen **Plugins → MeoW notifications → Settings** (or the configuration entry in plugin management) and fill in:
   - **Enable notifications** (`enabled`, on by default)
   - **MeoW nickname** (the recipient nickname, exactly as in MeoW)
   - **API key** (a MeoW Agent API key starting with `mw_`; the password field never echoes it; leave it empty when configured to keep it, or click “Clear API key”)
   - **Allow phone answers/approvals** (`remoteDecisions`, on by default; turning it off keeps reminders only)
   - **Phone reply rules** (`replyPolicy`, 5 switches: action approvals, pending questions, task completion, goal completion, model notifications; action approvals / pending questions additionally require the switch above and show as disabled while it is off)
   - **Do not push ordinary chat and system notifications while DSH is focused** (`suppressWhenFocused`, on by default)
   - **Notification title prefix** (`titlePrefix`, default `【DSH】`; customize it or leave it blank; blank adds no prefix and leaves no leading space; one space is inserted between prefix and title; at most 32 UTF-16 units with no control characters)
3. Click “Save”, then “Send test notification”.
4. View successful sends in **Plugins → MeoW notifications → Settings → Notification history** (messages from before this version was installed/enabled are not backfilled).

### Optional fallback configuration

The plugin settings panel is the primary method. The following only serve as fallback, with precedence **credential record > static config > environment variables/key file > defaults**:

- Environment variables: `MEOW_AGENT_NICKNAME`, `MEOW_AGENT_API_KEY`.
- Secret file: `$DSH_HOME/meow-notify.secret.json` (default `~/.dsh/meow-notify.secret.json`):

  ```json
  { "nickname": "your MeoW nickname", "apiKey": "mw_..." }
  ```

  Permissions `0600` are recommended; `config.secretsFile` can point elsewhere. Read or format failures never throw into the event chain; they log one warning without the key.
- Static plugin config `config.nickname` also works as a nickname fallback.

### Static configuration items (cordis.patch.yml)

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Global switch; when off, no automatic or tool notifications are sent (`/meow test` still works) |
| `remoteDecisions` | `true` | Allow the phone to decide approvals/questions directly; set to `false` for reminder-only |
| `suppressWhenFocused` | `true` | While any DSH client is foreground and focused, ordinary-chat `meow_notify` and approval/question/completion/goal system notices are not sent; `meow_notify` in a turn started by a DSH Schedule due reminder still sends (subject to rate limits, mute, settings, reply rules), explicit tests always send; static config may set `false` |
| `titlePrefix` | `【DSH】` | Prefix for all notification titles; the plugin settings panel can customize it or clear it (an explicit empty string means no prefix and overrides the default); at most 32 UTF-16 units, no control characters; exactly one ASCII space between prefix and title; invalid static values fall back to the default |
| `replyPolicy` | `{approval:true, question:true, completion:false, goal:false, tool:false}` | Which kinds may accept phone replies; static config may override known keys partially (record > config > defaults) |
| `nickname` | none | Nickname fallback (plugin settings panel/environment variables take precedence) |
| `debounceMs` | `8000` | Automatic reminder debounce |
| `completionMinDurationSec` | `600` | Minimum turn duration for a completion notice |
| `completionDedupeSec` | `60` | Per-session completion-notice dedupe window |
| `llmMinIntervalSec` | `90` | Minimum interval between `meow_notify` calls per session |
| `llmMaxPerHour` | `8` | Maximum `meow_notify` calls per session per hour |
| `dedupeWindowSec` | `600` | Same title+body dedupe window |
| `replyWaitMinutes` | `60` | How long to wait for a phone reply |
| `pollIntervalMs` | `60000` | Reply poll interval (production enforces at least 50000 ms) |
| `category` | `DSH 通知` | MeoW category |
| `baseUrl` / `manageBaseUrl` | the real MeoW endpoints | May point at a local mock service for testing |
| `secretsFile` | none | Override the optional secret-file path |
| `historyFile` | none | Override the history-file path (default `$DSH_HOME/meow-notify-history.json`) |
| `historyMaxEntries` | `500` | Maximum retained history entries (clamped 50–5000) |
| `excludedWorkspaces` | `[]` | Workspace ids excluded from notifications (maintained by the plugin settings panel tree multi-select; Host expands parent paths to all child workspaces and matches workspace registry membership first, then normalized `cwd`/workspace paths as a fallback) |

## Security: `remoteDecisions`

Default `true`: with both `remoteDecisions` and the “Action approvals” / “Pending questions” reply rules on (all default to `true`), the plugin lets the phone answer/approve those two kinds and opens reply polling. When set to `false` (or when “Allow phone answers/approvals” is turned off in Settings), the plugin only observes and reminds; it opens no reply polling, accepts no phone text replies, **never** rewrites `req.signal`, and **never** returns its own approval/question result.

When “Allow phone answers/approvals” is enabled, and the matching “Action approvals” or “Pending questions” phone reply rule is also on:

- A device that receives the notification can select “Allow once”, or leave it unselected and reply “拒绝”/“reject”/“deny” to reject, and can answer questions; only that one request is allowed and no persistent approval policy changes.
- Anyone who can access that MeoW device or notification channel can answer/approve on your behalf; enable this only when you trust that device and channel.
- Plain-text replies never count as approval. Only in decide mode (`remoteDecisions` and the matching rule both on) are they injected as text messages (an `agent_choice` exact reject word without a selection is handled as a rejection and not re-injected as a comment); observe mode accepts no phone reply. Timeouts, send failures, and network errors never affect the host's original approval/question outcome.
- The plugin settings panel shows a prominent security warning; the desktop profile may set a default in the profile patch's `config.remoteDecisions`, but the credential record saved by the plugin settings panel takes precedence.

The API key is stored only in the local DSH credential store; plugin logs never print the key or full message bodies. The notification history file stays local and contains sent message bodies and phone replies (no API key/nickname/headers); treat it as personal data.

## `/meow` commands

| Command | Effect |
| --- | --- |
| `/meow status` | Shows enabled state, `remoteDecisions`, configuration source (plugin settings panel / environment variable / key file / config file / none), nickname, whether an API key is stored, current-session mute state, and active reply task count; **never shows the key** |
| `/meow test` | Sends a test notification with the currently **saved** settings; always allows a test reply, ignores `replyPolicy`, and is not affected by foreground silence (explicit tests always send); if MeoW enables replies, polling starts and the phone reply is injected into the current session before polling stops; returns an error message when unconfigured |
| `/meow mute [minutes]` | Mutes only the current session; default 60, range 1–10080 minutes |
| `/meow unmute` | Clears the current-session mute |

Mute only blocks new notifications for that session (automatic reminders, completion notices, `meow_notify`); other sessions are unaffected.

## Sending model notifications (`meow_notify`)

`meow_notify` is the model tool this plugin registers for the **main Agent**, for proactive phone notifications at moments when the user may be away from the computer. You can also ask the model directly in a conversation, for example: “After this finishes, notify me with meow_notify.” Subagent calls are rejected (`subagent_unsupported`). Questions that need an immediate answer inside DSH should still use `ask_user_question` (the plugin reminds for it automatically according to settings and can allow phone answers where configured).

### Parameters and examples

| Parameter | Required | Meaning |
| --- | --- | --- |
| `title` | yes | Notification title (the title prefix is applied on delivery) |
| `message` | yes | Notification body |
| `expectReply` | no | Whether to expect a phone reply; defaults to `true` |
| `options` | no | Array of shortcut option strings, at most 8 (extras ignored); included only when `expectReply=true` and the “Model notifications (meow_notify)” reply rule is enabled in settings (`replyPolicy.tool=true`); otherwise omitted |

An empty `title` or `message` after trimming returns `sent:false, reason:'invalid_arguments'` and sends nothing.

Push only, no reply expected:

```json
{"title":"Weekly report is ready","message":"This week's report has been generated. Take a look when you can.","expectReply":false}
```

Wait for a phone reply with shortcuts:

```json
{
  "title": "Weekly report is ready",
  "message": "This week's report has been generated. What next?",
  "expectReply": true,
  "options": ["View now", "Remind me later"]
}
```

`options` are sent only when `expectReply` is true (or omitted, which defaults to true) and the “Model notifications (meow_notify)” reply rule is enabled in settings (`replyPolicy.tool=true`); otherwise the notification is a plain push and the options are dropped, not attached. At most 8 are kept, display labels may be truncated to MeoW limits, but the phone selection maps back to the original label. On the phone, options may come back multi-select just like question options, and the plugin injects what was returned unchanged. A phone text reply returns to the original session as a user message with source `meow-notify` (`steer` while the agent is running, `followup` when idle).

### Enabling phone replies

**To receive a phone reply, first open Plugins → MeoW notifications → Settings → Phone reply rules, enable “Model notifications (meow_notify)”, and save.** This kind is off by default (`replyPolicy.tool=false`); even if the model passes `expectReply:true`, by default the plugin only sends a plain push, returns `replyEnabled:false`, and does not poll. Once enabled, phone options or text replies come back to the original session as user messages; the model still has to set `expectReply:true` (or omit it).

### Return value

Success returns `{sent:true, replyEnabled}`; a skipped or failed call returns `sent:false` and may include `reason`, `retryAfterSec`, and `status`. Fields:

| Field | Meaning |
| --- | --- |
| `sent` | `true` means the notification was handed to MeoW; `false` means it was not sent. |
| `replyEnabled` | In a successful send's return: `true` means this notification will wait for a phone reply (requires `expectReply` true, the “Model notifications” reply rule enabled in settings, and a successful send); `false` means no reply will be awaited. Failed/skipped calls usually omit this field. |
| `reason` | Reason code when `sent:false`: `foreground` (skipped by foreground silence), `excluded_workspace` (workspace excluded), `rate_limited` / `duplicate` (rate limit or duplicate), `disabled` (globally disabled), `muted` (current session muted), `not_configured` (nickname/API key missing), `invalid_arguments` (empty title or message), `subagent_unsupported` (called from a subagent), `no_agent`, `network`, `error`, and similar. |
| `retryAfterSec` | Suggested retry delay in seconds when rate-limited. |
| `status` | MeoW HTTP status when available (for example 429/413 on a failed response). |

`sent:true` only means the notice was handed to MeoW, not that the phone is guaranteed to display it; only `replyEnabled:true` means this call enters the phone-reply flow. When a send is attempted, the call waits for the MeoW HTTP response (about 15 seconds at most) before returning the tool result, but does not wait for a phone reply and does not poll.

### Foreground suppression, tests, and the scheduled exemption

- **On by default**: in an ordinary conversation, while any DSH client page is visible and its window focused, `meow_notify` is skipped and returns `{sent:false, reason:'foreground'}`; no MeoW call, no reply, no notification history, and no catch-up after leaving the foreground. See “Foreground suppression” for the exact decision.
- To verify or use it: the plugin settings panel “Send test notification” and the `/meow test` session command are explicit tests and still send (`/meow test` always allows test replies; the plugin-page test never accepts replies); you can also temporarily disable “Do not push ordinary chat and system notifications while DSH is focused” in **Plugins → MeoW notifications → Settings**.
- **DSH Schedule due-reminder exemption**: only `meow_notify` in a real DSH Schedule due-reminder turn (`source.kind === 'schedule'` and body starting with `[SCHEDULE REMINDER]` or `[SCHEDULE REMINDER BATCH]`) is sent even when DSH is focused. The exemption never reads model-supplied arguments and does not apply to `[SCHEDULE CHANGE]`, goal, session-auto-resume, or other sources; the call still obeys `enabled`, mute, rate limits/dedupe, the global send queue, workspace exclusions, and `replyPolicy`, and successful sends write history. See “Foreground suppression” for the complete decision and fail-closed rules.

### Rate limits, dedupe, and history

Per session, calls must be at least about 90 seconds apart and at most 8 per hour; identical title+body is not repeated within 10 minutes (over-limit returns `sent:false`, `reason:'rate_limited' | 'duplicate'`, and `retryAfterSec`). The global send queue has stricter limits (see “Rate limits and deduplication”). Do not use it to spam progress. Successful model notifications appear in **Plugins → MeoW notifications → Settings → Notification history** as the “Model notification” kind.

## Rate limits and deduplication

- **Model tool (per session)**: at least 90 seconds apart; at most 8 per hour; identical title+body not repeated within 10 minutes; over-limit returns `sent:false`, `reason: 'rate_limited' | 'duplicate'`, and `retryAfterSec`. A send attempt that passes rate checks consumes quota even if the send later fails, so it is never retried without bound.
- **Automatic reminders**: do not consume model-tool quota, but each request is pushed at most once after debounce; they share the global send queue.
- **Global MeoW protection**: shared send queue with a minimum interval of 3 seconds, 15 per minute, 60 per hour, and 1000 per day (sliding windows). A `429` cools down according to `Retry-After`; automatic reminders retry at most 2 times, the model tool returns `retryAfterSec` truthfully.
- **MeoW message limits**: titles at most 200 UTF-16 units (including the title prefix) and bodies at most 2000 units (further tightened by byte budget), never splitting surrogate pairs; `replyOptions` at most 8 entries, each label at most 160 UTF-16 units, serialized at most 1024 UTF-8 bytes; the whole push JSON is kept under 4000 bytes to avoid 413.

## Plugin settings panel

- **Tabs**: on the MeoW notifications plugin detail page, the settings panel has two tabs, “Notification settings” and “Notification history”; history keeps its own inner list scrolling.
- **Excluded workspaces**: an independent card in “Notification settings”; its dropdown comes from the current DSH workspaces and indents titles and paths using the same “nearest registered ancestor directory” rule as the left workspace tree. It supports multi-select, removing single items, and “Clear”. Checking a parent excludes its whole subtree: children show as checked and cannot be unchecked individually; unchecking the parent restores the subtree, folds previously individually checked children into the parent choice, and preserves unrelated selections. Like other settings it takes effect after “Save”. The exclusion list is stored in the MeoW settings record (`excludedWorkspaces`, an array of workspace ids, default `[]`).
- The plugin page supplies the title and description; the settings panel starts with the “Notification settings / Notification history” tabs. The first “Notifications” card contains the enable switch, the “Do not push ordinary chat and system notifications while DSH is focused” switch, the **notification title prefix** field (default `【DSH】`; its hint explains the default, that blank adds no prefix, the automatic single space, and the 32-UTF-16-unit limit), the MeoW nickname, the API key (short configuration status/clear), and “Save” / “Send test notification”. The second “Phone answers and replies” card contains “Allow phone answers/approvals”, a short security note shown only when it is on, and the five compact switches under “Phone reply rules” plus the note “When off, notifications are push-only and accept no replies.”
- When `remoteDecisions` is off, the action-approval and pending-question rows are disabled with reduced opacity; next to the rules a short condition reads “Action approvals and pending questions require ‘Allow phone answers/approvals’ first.” and is linked to those two switches with `aria-describedby`. The note disappears when the switch is on; the other three kinds remain editable. Loading/saving/testing results are shown as short one-shot status. Detailed instructions, commands, and configuration sources stay in this document and `/meow status` instead of cluttering the plugin settings panel.
- Dark/light appearance uses DSH paired theme tokens: primary button `button-primary-fill` + `label-primary-foreground` (hover `button-primary-hover`); switches, inputs, dropdowns, warnings, and status badges use tokens that actually exist in the current theme. It no longer references nonexistent or mismatched tokens such as `brand-primary`, `label-on-brand`, `label-error/success`, or `bg-layer-0`.

## Foreground suppression

- **On by default**: `suppressWhenFocused` defaults to `true`; the “Notifications” card has the switch “Do not push ordinary chat and system notifications while DSH is focused”. Old settings records or static configs without the field also treat it as on. Static config may explicitly set `false` to turn it off.
- **Decision**: while any DSH client is page-visible and window-focused (`document.visibilityState === 'visible' && document.hasFocus() === true`), all automatic notifications from this Host (approval / question / completion / goal) and ordinary-conversation model `meow_notify` calls are silently not sent; the only exception is the scheduled-automation exemption (`meow_notify` in a turn started by a DSH Schedule due reminder; see below). When all clients are unfocused, hidden, or absent, sending proceeds normally. Multiple tabs/clients are supported: **any one** focused client silences everything.
- **Scheduled-automation exemption (only DSH Schedule due reminder → `meow_notify`)**: only `meow_notify` in an automation turn started by a truly due DSH Schedule delivery is exempt from foreground suppression, and sends even when a client is focused. The decision looks only at `user/message` events in the current turn of the session log (after the last `turn/start`, stopping at `turn/end`; a finished turn does not count): exempt only when `source.kind === 'schedule'` and the body, after leading whitespace is removed, starts with the scheduler's fixed prefix `[SCHEDULE REMINDER]` or `[SCHEDULE REMINDER BATCH]`. A `source.kind === 'schedule'` message starting with `[SCHEDULE CHANGE]` (a change notice that can be injected into an ordinary turn without starting a new one), an ordinary/legacy message with `source.kind === 'user'` or no source, and new turns started by other sources such as `goal` or `session-auto-resume` are not exempt, and do not inherit a previous turn's due reminder. Later messages in the same automation turn such as `runtime-context`, `skill-catalog`, `time-context`, `retry`, or `[SCHEDULE CHANGE]` do not cancel an earlier due reminder. Without `turn/start`, with no due reminder in the turn, with a missing/unreadable `snapshotEvents`, or with malformed messages (neither a string nor a chunk array containing a `text` field), the call is treated as ordinary (fail-closed). The exemption never reads model-authored tool arguments, session title, or workspace name. Multiple `meow_notify` calls in the same automation turn are all exempt, but still subject to normal `meow_notify` rate limits/dedupe, the global send queue, `enabled`, mute, MeoW configuration, the `suppressWhenFocused` master switch, and `replyPolicy`; successful sends write history normally. Approval/question reminders and completion/goal automatic notices do not get this exemption, even inside a scheduled turn.
- **Client reporting**: `client.js` **generates a new `clientId` on every page load** (UUID/random; refresh or duplicate tab gets a new id, the old one is cleaned by `focused:false` or Host TTL) and sends `{clientId, focused}` to the same-origin `POST /dsh-meow-notify/presence` (`credentials:'same-origin'`, using the DSH webServer's default owner auth). The initial state is reported immediately; it listens to `focus` / `blur` / `visibilitychange` / `pageshow` / `pagehide`; while focused it heartbeats about every **10 seconds** (`PRESENCE_HEARTBEAT_MS=10_000`); on `pagehide` and cleanup it best-effort sends `focused:false`.
- **Host TTL**: `lib/presence.js` keeps only clients that last reported `focused:true`, with a **30 second** TTL (`PRESENCE_TTL_MS=30_000`), lazily cleaned without timers. A blur report removes immediately; after a crash, network loss, or host restart there may be a short window until the next heartbeat or TTL (after a Host restart the map is empty; at worst a few notices can still go out until the client's next heartbeat).
- **Skipped while silenced**: ordinary-chat `meow_notify` and automatic notifications that are silenced are not sent, do not call MeoW, create no reply task/polling, write no history (no new record), and consume no model rate limit/LLM quota or global queue slot. The decision happens only at send time; there is **no catch-up** after leaving the foreground. An ordinary-chat `meow_notify` returns `{sent:false, reason:'foreground'}` and opens no reply; this differs from `replyEnabled:false` (sent, but the kind accepts no reply).
- **Explicit-test bypass**: `/meow test` and the plugin settings panel “Send test notification” always send regardless of foreground silence (an explicit user exception); other automatic notifications and ordinary-conversation model `meow_notify` are silenced as above (except the scheduled-automation exemption). The `suppressWhenFocused` switch on the Notifications card can turn silence off.

## Notification history tab

- Open **Plugins → MeoW notifications → Settings → Notification history**. **20 entries per page**; filter by message kind (action approval / pending question / task completion / goal completion / model notification / session test / plugin-page test) and reply state (replied / not replied / no reply needed), and search by title, body, workspace, session title/id, or reply text. “Previous / Next / page number” pagination sits below the table with “Page X / Y”; with many pages numbers are elided, the current page has `aria-current="page"`, and when `total ≤ 20` (a single page) no pagination bar appears. Filtering, searching, or resetting returns to page 1; refreshing keeps the current page; when data shrinks and the page is out of range it is corrected to the last page and the data is requested again. The history page stays within the visible height of the settings panel: filters, stats, and pagination remain visible; only the **list area scrolls vertically** (sticky header; horizontal scrolling is also confined to the table container), so the whole settings panel/content panel never scrolls, and reaching the end of the list does not chain-scroll the outer panel.
- The page stays compact: the toolbar has search, kind, reply state, and refresh, and a “N entries” summary sits above the table (plus “Reset” when filters are active); reply badges for no-reply notifications read “No reply needed”, and expanded details keep all fields.
- Expanding a record shows the full message, restored option labels and text replies, workspace path, session title, session id, Agent id, task id, question id, send/first-reply/close times, state, close reason, category, and `replyEnabled` / `expectReply`.
- Only **successfully sent** notifications are recorded; failures, unconfigured sends, muted sends, and rate-limit/dedupe blocks are not recorded. Messages from before this version was installed/enabled are not backfilled (history becomes active automatically when this version of the plugin is enabled; there is no separate history switch).
- Each record stores the actually sent, truncated title/body (the title includes the prefix in effect at send time, default `【DSH】 `), kind, whether replies were enabled/expected, send time, workspace and session info, reply content, state (`sent` / `replied` / `expired` / `closed` / `replaced` / `cancelled`), and `closeReason`.
- Storage: `$DSH_HOME/meow-notify-history.json` (default `~/.dsh/meow-notify-history.json`, overridable with `config.historyFile`); format `{version:1, entries:[...]}`, newest first. Writes are debounced about 200 ms, serialized, atomic (temp file + rename), and the new file tries `0600`; the plugin flushes on unload. Replies are deeply sanitized to `{at,text,selectionLabels}`, text capped at 4096 UTF-16 units, at most the latest 50 replies kept per record.
- **Several plugin instances share one file**: before writing, under the file lock `<historyFile>.lock` (`open('wx')` mutual exclusion with retry/timeout and stale-lock clearing), the plugin re-reads valid history from disk and merges by `taskId` before an atomic write — different `taskId`s are all kept; replies, first-reply time, close time/reason, and replied state for the same `taskId` merge monotonically (`replied` OR, deduplicated merged replies, earliest repliedAt, replied wins), so later writes do not overwrite earlier ones. Lock/read/write failures warn once and keep in-memory data; later flushes may retry without blocking notification sends. Limits: stale locks are judged by file mtime (default 10 s), so an extremely long write could lose its lock to another instance; relies on local filesystem atomic rename/exclusive create (network or special filesystems are not guaranteed); `list` shows this instance's latest merged snapshot, and writes from other instances appear only after this instance's next write or reload.
- The page's “Refresh” button only requests the Host's current in-memory snapshot and **does not re-read the history file**; other instances' new writes appear only after this instance's next write (which re-reads and merges), a restart, or a plugin reload.
- Default retention is 500 entries (`config.historyMaxEntries`, clamped 50–5000), dropping the oldest. A corrupt or unreadable file starts from empty history, warns once, and does not delete the original file.
- To clear history: stop/uninstall the plugin and delete the file; old messages never return, and new successful sends recreate the file.
- Query route `GET /dsh-meow-notify/history?limit=&offset=&type=&reply=&q=`: `limit` defaults to 100 and is at most 500, `offset` defaults to 0, `type` may be comma-separated kinds, `reply` is `replied` / `unreplied` / `no-reply`; the client pages with fixed `limit=20` and `offset=(page-1)*20`, and the server computes pages from the filtered `total`. It uses the webServer's default owner auth, is read-only, and returns no API key.

## Workspace-exclusion rules

- Workspace ids selected on the plugin settings panel are stored in the MeoW credential settings record; the Host reads the latest settings before each send and resolves the DSH workspace registry, so changes take effect immediately after saving, without a restart.
- Workspace hierarchy is derived from normalized DSH workspace paths: each workspace belongs to the nearest registered ancestor directory. On each match the Host expands saved parent workspace ids to the current whole subtree, so child workspaces registered later under a checked parent are excluded automatically; paths with similar name prefixes outside the parent directory are not mistakenly excluded.
- Matching order matches Attention Light: workspace membership first (`workspace.sessionIds` contains the session), then normalized session `cwd` against session/workspace paths; if the workspace registry is unavailable, exclusion has no effect (fail-open, without affecting other notification rules).
- All send paths filter alike: approval/question reminders, completion/goal notices, the `meow_notify` tool, and the `/meow test` session command. Excluded sends return `reason:'excluded_workspace'`, do not call MeoW, open no reply polling, consume no rate-limit/queue slot, and write no history.
- The plugin settings panel “Send test notification” has no session or workspace context and always sends under test rules; existing history is not re-filtered or deleted.

## Limits and boundaries (v1)

- **Target platform**: only the MeoW app on HarmonyOS phones; MeoW versions on other platforms are not verified and are not supported targets, and this is not a general-purpose push solution.
- Reply polling is not restored across DSH restarts; phone replies sent while the process is down are not guaranteed to arrive.
- **Only main Agents notify**: only ordinary root sessions are accepted. Approval/question requests from subagents, subagent `session/event` (running/completed), `goal/changed`, `meow_notify` tool calls, and `/meow test` commands are all ignored: nothing is sent, no reply task is opened, no history is written; the tool/command returns `subagent_unsupported`.
- At most one reply-waiting notification per session at a time; a new notification closes the old MeoW task and best-effort calls close. When the user sends a new message in DSH themselves (only real user input with `source.kind === 'user'`), the pending reply task for that session is cancelled (messages injected by this plugin excluded); sources such as goal, schedule, subagent-settled, or session-auto-resume do not cancel it.
- Phone text never completes the original approval/question; approvals take effect only through an explicit “Allow once” or (without a selection) the exact reject word in `agent_choice`; other plain text is only supplementary.
- The MeoW reply-options UI is always multi-select (the app shows “Please select, multiple allowed”); the public protocol has no single-choice switch. Approval notifications now offer only “Allow once”: selecting it and sending allows once (optional comment); without a selection, an `agent_choice` `choice.text` that after trim, case-folding, and stripping trailing simple punctuation is exactly “拒绝”, “reject”, or “deny” means reject, and that word is not injected as a comment. Without a selection, other text is only supplementary and the request keeps waiting. Recognition applies only to `agent_choice` `choice.text`; plain-text messages (no choice) remain supplementary only. Legacy explicit `selectedOptionIds:['reject']` is still compatible; selecting `allow`+`reject`, duplicate/unknown options, or empty selection plus empty text are invalid and keep waiting; DSH single-choice questions likewise reject multiple selections, while multi-select questions remain multi-select.
- The MeoW app's “send a replyable notification when done” checkbox returns `notifyOnCompletion`; this plugin **does not use it**, so checking it triggers no extra completion notice. Completion notices remain controlled by DSH `turn/end` conditions and “Phone reply rules → Task completion”.
- `meow_notify` `options` are also multi-select on the MeoW phone app and may return several `selectionLabels` at once, which the plugin injects unchanged; the tool schema is unchanged.
- The plugin settings panel “Send test notification” only verifies delivery: it uses saved settings (unsaved input is not used), always sends a plain push (no `taskId` / `replyOptions` / `Authorization`), does not poll, accepts no phone reply, and no longer calls `closeTask` (no remote reply task exists); **it sends even when a DSH client is foreground-focused** (explicit test bypass). To test phone replies use `/meow test` in a session; it always allows replies, starts polling, injects the phone reply into the current session, then stops polling, also unaffected by foreground silence.
- Notifications initiated after turning reply rules off are plain pushes only; whether the MeoW phone app still shows a reply entry depends on the server and **still needs real-device verification**. Even if it still shows or returns reply headers, the plugin neither polls nor accepts replies, and history shows “no reply needed”.
- If reply rules change while a notification is being sent, that notification may still complete under the previous rule (the phone may receive the old choice/reply prompt and may even still answer that one); later notifications use the latest settings.
- With `enabled=false`, phone answers/reminders stop; when configuration is missing the plugin settings panel still works.
- Settings writes depend on the DSH `credentials` service and settings routes depend on the `webServer` service; when missing, notifications can still use fallback configuration, but saving reports “credential service unavailable”.
- Completion notices are not sent when `turn/end` is error/aborted etc.
- Desktop card withdrawal relies on `req.signal` being replaceable with a merged signal; if the request object is not writable, it still races but cannot actively withdraw the card.
- History keeps only the latest `historyMaxEntries`; cleared records are not recovered across reinstall/file deletion, and the page offers no delete/export/resend (v1 is read-only). History never blocks sends: recording or write failures only warn and do not affect notification results.

## Troubleshooting

- `/meow status` shows the configuration source and whether it is configured; `unconfigured` → fill nickname and API key on the plugin settings panel and save.
- 401: invalid API key; 403: nickname/key mismatch or no permission; 413: content too long, shorten title/body/options; 429: wait `retryAfterSec` and retry.
- Phone receives nothing: confirm the MeoW nickname matches exactly, the key is a MeoW Agent key, then use “Send test notification”.
- Plugin settings panel does not open: confirm the current profile has `webServer` and the plugin settings route is registered (default owner auth; unauthenticated/non-owner requests are rejected).
- Logs show only failure categories and HTTP statuses, never the API key; the plugin does not print full message bodies.

## Development and testing

```sh
node --test test/*.test.mjs
node --check index.js client.js lib/*.js
```

Tests use local `node:http` mock MeoW servers and fake ctx / fake credentials; they never call real MeoW. At runtime only Node built-ins are used (`engines.node >=22`); `@deepseek-ai/dsh-tools` `defineTool` and `@deepseek-ai/dsh-llm` `createUserMessage` are resolved from the installed DSH at runtime, with an equivalent raw ToolDefinition and a local message factory as fallback when they cannot be resolved.

## MeoW API reference

Implemented against the design-time MeoW Agent assistant (for the MeoW app on HarmonyOS phones; other-platform versions are unverified):

- Push (replies allowed): `POST {baseUrl}/{encodeURIComponent(nickname)}`, Bearer API key, JSON fields `title, msg, category, taskId, replyOptions?`.
- Plain push (replies not allowed): same path without `Authorization`, JSON only `title, msg, category`, no `taskId` / `replyOptions`; `buildPushPayload` omits those two fields when no non-empty `taskId` is supplied.
- Pull replies: `POST {manageBaseUrl}/agent/replies/pull`, body `{taskId, nickname}`; `200` body `{messageId, text, expiresAt}`, `204` empty, `410` closed, `429` with `Retry-After`.
- Close task: `POST {manageBaseUrl}/agent/tasks/close`, body `{taskId, nickname}`.
- Reply headers: `X-MeoW-Reply-Enabled`, `X-MeoW-Reply-Question-Id` (case-insensitive); parsed only when this send has `allowReply:true`; plain pushes ignore them even if present.
- Choice replies use `agent_choice` JSON: `{kind, questionId, selectedOptionIds, text, notifyOnCompletion}`, strictly validated before treating as a structured choice; otherwise treated as text.
- HTTP requests time out after 15 seconds with `redirect: 'manual'`; redirects are not followed so `Authorization` is never carried to another origin.

Default push endpoint `https://api.chuckfang.com`; management endpoint `https://api.chuckfang.com:12500`.

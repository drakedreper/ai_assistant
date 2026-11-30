# Privacy specification

Status: draft specification for review; the mockup shows the data-flow map, audit log and Guest mode in Settings on fixture data only. Date: 2026-10-31. Updated 2026-11-01 with rows and rules for her character memory, the embedded terminal and the stage connection, which now exist in the daemon (sections 3, 9, 10 and 13).

This document says what leaves the PC, under whose terms, and what the product does to minimise and record it. It is not legal advice. Items marked "unverified" came from research that could not reach primary sources; items marked "proposed" are design choices.

Related: [ADR 0005](adr/0005-privacy-tiers-and-autonomy.md), [ARCHITECTURE.md](ARCHITECTURE.md) section 10, [PERSONA.md](PERSONA.md), [research/integrations.md](research/integrations.md), [research/critic.md](research/critic.md).

## 1. Principles

1. Local first. Data stays on the PC unless a Claude call or a named integration needs it.
2. Aggregates by default. Raw bodies and raw transactions only on demand.
3. Label, then redact, in the adapter, before anything reaches a prompt.
4. Record what was sent. The audit log is the user's view of egress.
5. Forgetting is real: it covers derived data, git history and backups, with stated limits.
6. The user is never surprised: the Settings privacy map and each integration's `dataLeaves` line say what leaves.

## 2. Terms that apply to data sent to Claude

| Auth mode | Terms (verified that both exist) | Notes |
|---|---|---|
| `api-key` (default) | Anthropic Commercial Terms | The Agent SDK is governed by them |
| `local-login` | Consumer Terms for Free, Pro, Max and Ultra plans | Whether chat data may be used for model training differs between the two sets of terms. The difference is from memory and unverified: check it before email, finance and companion conversations flow through a subscription |

Retention and handling of data on Anthropic's side are governed by those terms and are not verified here. See [ADR 0001](adr/0001-claude-auth-modes.md).

## 3. Data-flow map: what leaves the PC

| Source | Leaves the PC? | Goes to | What exactly | Default policy |
|---|---|---|---|---|
| Chat text (typed, or voice transcript) | Yes | Anthropic (Claude API) | The messages of the current conversation | Sent; stored locally in the ops database and in Claude's own session transcript. With the subscription login (the default when your `claude` program is installed, 2026-11-29) this runs under your claude.ai plan and terms; with an API key, under the API terms |
| IBKR through the claude.ai connector (built, 2026-11-29) | Yes, when switched on | Anthropic, then IBKR's MCP server, through your claude.ai account | What she asks IBKR (symbols, account reads, alert or watchlist changes you approve) and what IBKR answers, which enters the Claude conversation | Off until you switch it on in Settings, Claude connection (subscription login only). Reads run without asking; changes need an approval card; placing or cancelling orders is locked and hidden; every call is audited (sensitive for account reads) |
| Connector discovery | No message | Your own claude program asks claude.ai for the list of connectors on your account | No prompt is sent to the model | Only when you press "Find my connectors" |
| App password and passkeys | No | Stay local | A scrypt hash of the password and the public keys of passkeys, in `secrets.json` | Never logged or audited in clear; a forgotten password is reset from the command line |
| Anthropic API key typed into Settings | Only to Anthropic, when the key mode is in use | Windows Credential Manager on this PC | The key | Write-only in the app: never shown again, never in a file, log, snapshot or audit entry |
| Tool results | Yes | Anthropic | Whatever a tool returns into context: note snippets, calendar items, mail snippets, finance aggregates by default (positions only on demand, see Finance) | Narrow read tools return snippets with a cap; each call is audited |
| Vault notes | Only as retrieved snippets | Anthropic | The few chunks `brain_search` returns, not the vault | Notes marked `sensitive` never enter cloud context (`brain_read` and `brain_today` refuse them; `brain_propose` against one answers exactly like a missing note, so it cannot be used to guess its text); `private` only on demand. Vault paths must use the real names (an 8.3 short name such as `_QUARA~1` for an existing entry is refused after a realpath check; a real long name like `Meeting~2.md` is fine), so the quarantine cannot be read as trusted text |
| Journal and memory | Short excerpts on demand | Anthropic | Entries the assistant reads for a question or a job | Entries tagged intimate are excluded from cloud context by default |
| Email (to Claude; planned, phase 6) | Yes, minimal | Anthropic | Snippets by default; full bodies only on demand and logged; read by the Reader lane, not the Secretary. Only while the owner switches on "Claude reads mail and calendar" (default off); while off, no Claude call carries mail or calendar data, the situation line included (it never carries a headline or any other outside text either). The Secretary sees sender addresses, never display names; the Reader reads one batch per sender. Switching it off, or signing out while it is on, ends the Secretary's Claude conversation without the recent-chat seed (`startFresh()`, as Forget does: her recent replies may quote gists). `contacts_find` shows addresses only. Reader sessions run one after another, and one stopped early (timeout, tool attempt, a broken stream) is charged its cap. A reply draft goes only to the address shown on the approval card (Outlook: the recipients are set explicitly and checked; any other recipient deletes the draft) | Sensitive senders labelled; `data-sensitive` in the UI; private threads get no gist, summary or draft |
| Calendar | Yes | Anthropic | Event titles and times; attendee emails stay local | Read-only first |
| Contacts | Rarely | Anthropic | Only the people the user asks about | Names stay local otherwise |
| Finance (Atlas) | Yes, minimal | Anthropic | Nothing until Money is switched on. Then aggregates by default (balances, category totals, upcoming bills, net worth); raw transactions on demand through a redaction layer; investment positions (symbol, name, quantity, value, gain) only on demand through `finance_holdings` (T1, audited) | Every raw and holdings read is audited; money movement does not exist |
| Webcam frames | Only on an explicit press | Anthropic | One downscaled JPEG per "look at this" | Off by default; never persisted by us (see section 6) |
| Voice audio | No | Stays on the PC | Speech-to-text runs locally (the speaches server, faster-whisper on this PC's GPU in Docker, reached only on 127.0.0.1:8770); only the transcript is sent, as a chat message (so it is kept like typed chat, row above); audio is not kept and transcripts are never logged | Local by default |
| Spoken replies (TTS) | No by default | Local Kokoro; optionally ElevenLabs | With ElevenLabs each reply sentence is sent to the provider | ElevenLabs is off by default |
| News feeds (built, 2026-11-29) | Nothing about you | The feed hosts: Hacker News's public API (`hn.algolia.com`) and each RSS or Atom address the user added | Plain GET requests from the daemon with a generic User-Agent (`Mira-daemon/0.1`), no cookies, no account. Each host sees the PC's IP address. Interest words are matched on the PC and never sent. Feed addresses on this machine (localhost, 127.x, ::1) are refused. Today nothing goes to Anthropic: when the Reader lane exists, it gets headlines and short snippets only and never the user's notes | Off until the user turns news on in Settings, Integrations; every change is audited |
| Weather (built, 2026-11-29) | City name, then coordinates | Open-Meteo (`geocoding-api.open-meteo.com`, `api.open-meteo.com`) | The text typed into the city search goes to the place search; after a place is picked, only its coordinates and time zone go to the forecast service, every 30 minutes while the daemon runs | Off until the user picks a city; data licensed CC BY 4.0 (attribution shown on the card) |
| Gmail and Google Calendar (built, 2026-11-29) | Fetched to the PC; a reply draft goes back | Google, directly (`gmail.googleapis.com`, `www.googleapis.com/calendar`, `oauth2.googleapis.com`), with the user's own OAuth client (a "Desktop app" registration, [ACCOUNTS-SETUP.md](ACCOUNTS-SETUP.md)) | Down: inbox thread headers and snippets (30 days, up to 40 threads) every 5 minutes, a whole thread when the user opens it, the primary calendar (yesterday to +14 days) every 15 minutes. Up: the text of a reply the user saves as a draft. Nothing goes to Anthropic today (the assistant's mail and calendar tools are still samples) | Off until the user registers a client and signs in (Settings, Integrations). Refresh token and client secret in Windows Credential Manager, access token in memory; the thread list and events (subjects, senders, snippets, attendee addresses) cached in `kv` (`comms.cache`), bodies never stored; nothing is ever sent, deleted or changed in the mailbox. Sign-in, sign-out and each draft are audited, the draft without its text. Sign out forgets the token, revokes it at Google and removes the cached mail and events |
| Outlook.com mail and calendar (built, 2026-11-29) | Fetched to the PC; a reply draft goes back | Microsoft, directly (`graph.microsoft.com`, `login.microsoftonline.com/consumers`), with the user's own public-client app registration | Down: the latest 50 inbox and 25 sent messages (headers and preview) every 5 minutes, a whole conversation when the user opens it, the calendar (yesterday to +14 days) every 15 minutes. Up: the text of a reply saved as a draft. Nothing goes to Anthropic today | As for Google; Microsoft rotates the refresh token, and the newest one replaces the old in Windows Credential Manager. Sign out forgets the token and the cached data (Microsoft has no revoke call for this flow: remove the consent at account.live.com/consent/Manage) |
| Google Contacts | Not built | | | |
| Hook payloads and transcripts | No | Stay local | Claude Code session data observed by the monitor; plaintext, may include secrets and file contents | Redacted before persisting; receiver bound to loopback |
| Her character memory (stage) | Only a short digest | Anthropic (Secretary lane), only with the real Claude backend (`CLAUDE_BACKEND=sdk`); nothing leaves with the fake backend | A digest of at most about 900 characters of what she wrote down with `character_remember`: relationship facts, preferences and recent moments, each quoted as data. Only items labelled `normal` are included; text that looks like a secret is refused when written; private and sensitive items are never added to the digest. The text she passed to the tool is also in the Claude conversation that wrote it. Conversations are short-lived by default (a new one each local day and after a restart, carried by this digest and a short seed of recent chat; `CLAUDE_CONVERSATION=resume` keeps one for ever), and Forget ends the current one at once. The SDK's transcript of the ended conversation stays on this PC (section 9) | Visible and deletable in Settings, Stage ("What she remembers"); every deletion is audited without the text |
| Embedded terminal | Not through this app | Whatever program you run in it | Keystrokes and output pass between your browser, the daemon and the PTY on this PC. They are never logged, never written to disk (the scrollback lives in memory) and never given to any Claude lane or tool. A `claude` you start there talks to Anthropic under its own login and terms | Off until you switch it on in Settings; every open and close is audited, keystrokes never |
| Stage connection (engine or simulator) | No | A process on this PC, over loopback | Character, wardrobe, scene and mood state, speech audio and face frames, and for the cerebral space the titles and paths of your notes (not their bodies) the titles and status of your Claude sessions (so the constellation and the orbit can be labelled), and the text of every sentence she speaks (for the voice and the face) | One stage at a time, with its own token. Titles of `sensitive` notes are included today (open item 6 in section 13) |
| Telemetry | Avoid | Google (MediaPipe), others | MediaPipe Tasks send usage metrics to Google by default; Claude Code OTel attributes include `user.email`; claude-view official builds send anonymous telemetry | Self-host MediaPipe assets and check egress; OTel off; do not run claude-view builds with telemetry on |

The mockup's `PrivacyFlow` list (10 rows) and each `IntegrationStatus.dataLeaves` string are the UI form of this table; keep them in sync.

## 4. Sensitivity labels and redaction

| Label | Meaning | Cloud-bound context |
|---|---|---|
| `normal` | Everyday content (chat, calendar titles, headlines) | Allowed |
| `private` | Notes, mail, contacts | Only the snippets needed; full text on demand and logged |
| `sensitive` | Finance, intimate memory, health or relationship notes, webcam | Excluded by default; aggregates or redacted forms only; shown with `data-sensitive` |

Where labels come from: notes carry `sensitivity` in frontmatter; adapters label mail (by sender and keywords), finance (always `sensitive`) and calendar. Where redaction happens: in the adapter or tool layer, before tool output enters a prompt (account numbers, full addresses, attendee emails), and in logging (no email bodies or finance figures in logs). Hook payloads, `tool_input` and transcripts are redacted before the ops database stores them.

## 5. Audit log

- Append-only, in the ops database: time, actor (`you`, `mira`, `agent`, `job`), action, target, outcome (`approved`, `denied`, `auto`, `blocked`), and for anything sent to the cloud a short description of what was sent ("three note snippets, 1.2 KB") but not the content.
- Records blocked attempts (an agent trying to read `.env`, a request to move money) and distinguishes revealing raw data on screen from sending it to the cloud.
- Sensitive entries carry `data-sensitive` and are blurred in Guest mode.
- The log is the basis for the trust ladder's approval and rejection counts.
- Retention: proposed to keep it as long as the vault; erasing content leaves a tombstone (hash of the path, time, actor), not the content.
- Known deviation from the first bullet: today an entry's `target` is the tool name plus the first 140 characters of the tool call's input, with secrets masked, for every tool except those flagged `privateInput` (only `character_remember` so far: its entries name the tool and its kind, never the text, and its approval card keeps the text only while you decide). For a tool whose input is your own text (a mail draft, a journal entry, a note) that is a copy of the content in a log that outlives it. Nothing live uses such a tool yet (the mail, journal and note tools are mock). Flag each one `privateInput` and record identifiers instead of text when its real integration lands (open item 8 in section 13).

## 6. Webcam rules

1. Off by default. Turning it on is an explicit toggle, per session. An always-visible in-app indicator (top bar) is shown in addition to the camera LED. `webcam.retention` is `none` in the settings schema.
2. No persistence by us: frames live in memory and are never written to disk, the ops database, the vault or logs.
3. Frames reach Claude only on an explicit "look at this" press: one frame, downscaled (about 768 px maximum, JPEG; roughly 400 to 800 visual tokens). The UI says at that moment that the frame goes to Anthropic. No continuous streaming of frames to the API.
4. Open question that affects rule 2: images sent in a Claude turn are re-sent as base64 on every later turn of that session unless the Files API is used, and may be stored in the session transcript under `~\.claude\projects` (unverified). Proposed: run vision calls in a throwaway session (TypeScript `persistSession: false`) and verify that nothing image-sized lands in the transcripts. If it does, purge those sessions.
5. Local presence and gaze later: MediaPipe Face Landmarker with self-hosted WASM and model files. MediaPipe sends performance and usage metrics to Google by default, so check network egress before enabling it. It outputs landmarks and blendshape scores, not emotion labels. Any "mood" is a soft hint, never stored as a fact about the user and never used for a consequential decision.
6. No face recognition or identification. Face landmarks are biometric-adjacent data.
7. The camera can capture other people. Proposed: Guest mode turns the camera off. Handle "camera in use" gracefully when Teams or Zoom holds it.

## 7. Voice rules

- Push-to-talk first. The microphone has an always-visible indicator. Audio is transcribed locally and discarded; only the transcript is sent and stored.
- Hands-free listening (VAD) arrives later and starts with headphones, because speaker echo can feed her own voice back as input.
- Spoken replies use local Kokoro by default. A cloud voice is an explicit opt-in whose `dataLeaves` line says the sentences are sent to the provider.
- Guest mode: she does not read sensitive content aloud.

## 8. Google OAuth notes

The daemon calls Google's APIs itself with the user's own OAuth client (desktop client, authorization code with PKCE S256, loopback redirect on `127.0.0.1` with a random free port, `access_type=offline`).

- Consent screen in "Testing": authorisations and offline refresh tokens expire after 7 days and the test-user list is capped at 100. For one personal user the fix is to publish the app to "In production" without submitting it for verification: the user clicks through the "Google hasn't verified this app" warning once. The cap on new users of unverified apps is irrelevant for one user. A forum report says to re-consent after publishing and not to reuse tokens minted in Testing. Source of these points: search excerpts of Google help pages and a Google forum advisor; the primary pages were unreachable (re-check once before building).
- Tokens can still die: about 6 months unused, user revocation, more than 100 refresh tokens per account per client, and (secondary source) a password change for Gmail scopes. The UI needs a visible "reconnect Google" state; `invalid_grant` triggers it.
- Scopes. Gmail `gmail.readonly`, `gmail.modify`, `gmail.compose`, `gmail.insert` and `https://mail.google.com/` are restricted (verification plus an annual third-party security assessment, CASA, if the app is distributed); `gmail.send` is reportedly only sensitive (unconfirmed). Calendar and Contacts tiers conflict across third-party sources and are unconfirmed. Plan (least privilege): `calendar.readonly` first, `gmail.readonly` plus `gmail.compose` (drafts only, never `gmail.send` at first), `contacts.readonly`.
- Consequence: the app is a personal tool. It can never be shared without paying for verification and CASA, so "drafts only" is a safety choice, not a verification saving.
- Google's API Services User Data Policy "Limited Use" rules on passing Google user data to third-party AI services are from memory and unverified. They are moot for purely personal use and decisive if the app is ever shared. Re-check on developers.google.com.
- Tokens live in Windows Credential Manager through `@napi-rs/keyring` (small secrets only). The daemon never stores Claude or claude.ai credentials.
- Workspace accounts can use an "Internal" app, which avoids both the 7-day expiry and the 100-user cap; the account type is an open question.

## 9. At rest and on the PC

- The vault and the ops database are unencrypted by default; rely on BitLocker. Secrets sit in the keychain. Logs are redacted. An encrypted-at-rest option is a later question.
- Claude Code transcripts under `~\.claude\projects` are plaintext, include tool output and anything a command prints (secrets included), and are retained 30 days by default (`cleanupPeriodDays`). The Secretary session persists so it can resume, so its transcript holds chat and tool results (note and mail snippets). Treat that folder as a sensitive store.
- Her character memory sits in the ops database (table `stage_memory`) in plaintext like the rest of it. The database runs with `secure_delete` on, so a deleted row is overwritten in the file instead of only being unlinked, and forgetting a memory also truncates the write-ahead log (both tested, each with a control that shows the text lingers without it).
- The daemon's `secrets.json` (the hook token and the stage token, among others) is created owner-only (mode 0600) on POSIX systems (tested on Linux). On Windows the permission bits do nothing and it relies on the default access rules of the user's profile folder (`%APPDATA%`). Not verified on the PC yet.
- The loopback-only daemon and its token protect against other websites; they do not protect against other software running as the same user.

## 10. "Forget" semantics

A git-versioned vault makes "delete" misleading: deleting a note leaves it in history, in derived data, and in backups. Proposed three levels, with "retire" as the default button and "erase" a separate, explicit action.

| Level | What happens | What remains |
|---|---|---|
| Forget a learned fact (`forgetFact`) | The fact is removed from the learned list and from retrieval; if a note was derived from it, an edit is proposed | History of the source note |
| Retire a note | Status set to `superseded` or `archived`; excluded from retrieval and context; the file and history stay | Everything in git and backups |
| Erase | Delete the file; remove its FTS rows, links, chunks and embeddings; rewrite git history to remove every blob of it (for example with `git filter-repo`); find and review derived artifacts that quoted it (dream reports, digests, weekly notes); delete matching Claude session transcripts that contain it (file deletion; the format is internal); leave a tombstone in the audit log | Offsite backups until the snapshots rotate or are pruned (for example `restic forget` and `prune`); copies in other tools such as Obsidian sync; anything already sent to Anthropic or another third party, which this product cannot recall |
| Backups the app makes (the pre-migration one in `DATA_DIR/backups`; later the daily one) | Nothing to forget: a backup never contains her memory (`stage_memory` is copied empty), the mail cache (kv `comms.cache`) or the preview of a private approval (`store/backup.ts`, `BACKUP_EXCLUSIONS`), so Forget does not need to reach them. A restore cannot bring her memory back, and no backup or restore keeps the kv `lane.*.backendSessionId` (dropped when the backup is written and again on restore, so older backups are covered), so a restore never resumes a conversation Forget ended (`lane_sessions` keeps the ids only for hook de-duplication; nothing resumes from it) | Chat, audit, tasks and the other approvals as they were when the backup was taken. Pre-migration backups are not rotated yet: they stay until deleted by hand |

Details
- Embeddings are derived data. Erasing means deleting vector rows; rebuilding the index from files restores consistency.
- Rewriting history breaks any clone or remote. The vault has no remote by default; if one is added, erase requires a coordinated force-push.
- `raw/` and the journal are immutable by policy. Erase is a deliberate exception that needs a typed confirmation in the UI and an audit tombstone.
- Secondbrain items are a read-only mirror; forgetting the source happens in that app.
- Her character memory: Settings, Stage, "What she remembers" lists every item with its kind and privacy label (the stricter of what was stored and what the text reads as, like the digest) and forgets one item or all of it, also while the stage is switched off. What is removed: the row (deleted in one statement for "everything", overwritten in the database file by `secure_delete`, and the write-ahead log truncated so the older page images go too); the item leaves the summary that is put into her prompt whenever a conversation with Claude is opened; and the Claude conversation in which she wrote it is ended, so the next one starts from the stored memory alone, without the usual seed of recent chat (the lane's `startFresh`). What never held a copy: the approval card keeps the sentence only while you decide (a card orphaned by a crash is closed, with the sentence dropped, at the next start), and the audit log records the tool and its kind, never the text. The only other places the card's sentence passes through are transient: the live event that announced it (in the daemon's in-memory replay buffer until it rolls off or the daemon restarts) and the browser's memory. The audit entry of the deletion says what kind went, not what it said. What is NOT removed, because it is outside this app's reach: Claude Code's own transcript of the ended conversation under `~\.claude\projects`, your own chat history in the app (the sentence you typed: later conversations are seeded from the last few messages again, so a message of yours that contains it can carry it until it is out of the last eight), the other memory store (Settings, Memory), and anything the drive itself retains. Backups the app makes never contain her memory (see the table row above), so Forget does not need to reach them. With `CLAUDE_CONVERSATION=resume` the stored conversation is resumed instead, and forgetting still ends it, but a daemon restart can no longer be relied on to start fresh. Deleting it from the app is not the same as erasing every copy.
- A "forget" of intimate or companion memory follows the same levels and defaults to excluding it from all cloud-bound context immediately.

## 11. Guest mode

- The shell blurs every element carrying `data-sensitive`. In the mockup this is a visual blur only.
- Proposed daemon enforcement: sensitive tools return "hidden in guest mode", sensitive content is not read aloud, and the camera turns off. See [PERSONA.md](PERSONA.md) section 7.

## 12. GDPR: a question to settle, not an assumption

Research flagged a possible EU or Nordic context from indirect hints; it is not confirmed. The questions to settle:

1. Where does the user live? If in the EU or EEA, which GDPR duties apply to a personal tool?
2. The household or personal exemption probably covers a purely personal tool, but that is a question, not a conclusion.
3. Webcam frames can include other people; contacts' personal data would be sent to a US-based API; face landmarks are biometric-adjacent.
4. If the app is ever shared with others, the exemption no longer applies and a proper review is needed (together with the Gmail verification question in section 8).

## 13. Open items for the user

1. Privacy appetite: may raw email bodies and raw transactions go to Claude, or snippets and aggregates only? (Defaults here assume the latter.)
2. Subscription terms: after the ToS email, confirm what the Consumer Terms imply for email, finance and companion content.
3. Residence and GDPR position (section 12).
4. Whether the vault may ever have a remote, which complicates "erase".
5. Backup destination and rotation period, which sets how long forgotten data persists offsite.
6. Note titles on the stage: the knowledge constellation sends the title and path of every note, `sensitive` ones included, to the stage process on this PC (the notes are sample notes today). Proposed default once the real vault exists: leave `sensitive` notes out of the constructs. A third-party engine plugin is the realistic risk, because the stage process is the one component that may be someone else's code.
7. Two memories: Settings, Memory (what she has learned about you) and Settings, Stage ("What she remembers", her character memory) are separate stores today. Decide whether they merge when the real vault exists, so there is one place to inspect and forget.
8. Audit entries that hold your text: today every tool except `character_remember` records the first 140 characters of its input in the audit log (section 5). Before the mail, journal and note tools are real, flag them `privateInput` and log identifiers (a path, a thread id) instead of text.
9. Decided (2026-11-01, "store memory to save tokens"): conversations with Claude are short-lived by default and Forget ends the current one (the cost is her conversational thread, which the stored memory and a short seed of recent chat now carry). Open: should a forget also draw a line the recent-chat seed never crosses, so your own chat history cannot carry a forgotten sentence into later conversations?

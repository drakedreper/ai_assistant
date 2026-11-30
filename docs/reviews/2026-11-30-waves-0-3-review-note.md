# Waves 0 to 3: review note (2026-11-30)

For the owner. This covers plan phases 3 to 6 as built in Waves 0 to 3 (branch base 4177802, merged head 11c70d5). Everything is off by default and switched on in Settings. The security review is in [2026-11-30-wave3-security.md](2026-11-30-wave3-security.md).

## What changed

**Wave 0 (seams).** Shared contracts for money, voice, brain and jobs. Daemon and web feature seams (`src/features.ts`, `state/slices`, `state/handlers`), one shared Claude backend, a no-op Money feature. Phase builders work only in their own feature folders.

**Phase 3, Money (Atlas sidecar).** The daemon starts Atlas as a loopback sidecar (`src/money`), reads it with a GET-only client, maps it to the finance contract and keeps a refresh history. Hand-back stops it. Money tab on Atlas data, Markets from holdings, a Settings Money section, Start and Hand back in the banner. Atlas secrets are masked by value. IBKR errors show as four fixed lines. Finance stays read-only. ADR 0013.

**Phase 4, voice, room, Athena.** `/ws/voice` door, ZONOS3 text-to-speech over loopback, speaches speech-to-text, push-to-talk mic worklet, live Voice settings. A transcript becomes a voice chat message. VRM avatar, browser audio out, browser stage. Cookie-guarded `/api/content` (manifest, streamed files, ETag, path jail), Athena outfit import, room optimiser, Unity room export (`MiraRoomExport`). The room GLB loads from the content route in a lazy chunk, with a diorama fallback. Camera and Athena fitted to the real living room.

**Phase 5, second brain.** Vault service (jail, policy, frontmatter, git history, FTS5 search, watcher), live routes, real brain tools, proposals the user approves, capture, journal. Brain tab parts, notifications and Brain, Memory and Proactive settings in the web app. Windows device names, 8.3 aliases and forbidden characters are refused. Inbox notes are untrusted.

**Phase 6, one brain, Reader, briefing, jobs.** A tool-less Reader lane and live mail, calendar, contacts and news tools behind one switch (`claudeReads`, off by default). Job runner (fake-clock tested: DST, catch-up, single-flight), notifications (P0, P1, P2, quiet hours, urgent senders), a situation line per turn, the morning briefing job (rules by default, Reader only when Claude may read).

**Platform.** Request log, `LOG_FORMAT=json`, opt-in rotating `LOG_FILE`, `BACKUPS=daily` (keep 7), restore, pre-migration backup retention. ESLint flat config (warnings), `.nvmrc`, CI gating on Linux and Windows, lint and web unit steps in `verify.sh`.

**Wave 3 security review.** Five reviews: 0 high, 7 medium, 14 low. All fixed with mutation-checked tests, then rechecked; the rechecks found 9 more problems, also fixed.

## Test report

| Suite | Result |
|---|---|
| Unit, total | 4,914 passed: shared 106, agent-core 575, stage-core 1,405, daemon 2,604, web 224 |
| C# stage client | 165 passed |
| smoke | 26 |
| e2e-daemon | 40 |
| e2e-stage | 38 |
| e2e-voice | 27 |
| e2e-brain | 31 |
| e2e-terminal | 39 passed, 2 failed. The same 2 failures known since the Windows runner; not diagnosed |
| migrate test | skipped on this PC (no `pwsh`) |

## Verified on the owner's PC, 2026-11-30

- **Money, on a copy of `atlas.db`.** The sidecar was live in 7 s. The one-time Open Atlas link was refused on reuse. Hand-back stopped it. No token appeared in any output. The copy holds no accounts, transactions or IBKR connection yet.
- **Voice, with the real ZONOS3 and the real speaches speech-to-text.** Push-to-talk with a ZONOS3-spoken phrase became a voice chat message and her reply was spoken. First audio came 0.6 s after release warm and 3.6 s cold. The Claude side was the fake backend.
- **Room.** The living room exported from NeuMoon by `MiraRoomExport`: 316 meshes, 74 MB cut to 12.4 MB. It renders textured at 60 fps on the RTX 5070 Ti after the CSP `blob:` fix (72328ba). Athena was placed and the camera fitted (11c70d5).

## Not verified

- Real Atlas data (accounts, transactions) and IBKR Flex.
- Real Claude reading mail with `claudeReads` on.
- Real Microsoft (Outlook.com) sign-in. (Gmail and Google Calendar were signed in for real on 2026-11-29, commit 353bd9a: 40 threads, 13 events.)
- Background jobs with real Claude, including the morning briefing.
- Hands-free voice and barge-in with real audio.
- A real Windows Hello passkey.
- The 2 e2e-terminal failures.
- Unity itself, as before.

## Review checklist (what to click and look at)

1. Settings, Money: switch it on. Check the banner says running, Start and Hand back work, and the tab shows your data once Atlas has any. Look for any secret on screen.
2. Settings, Voice: switch it on, hold push-to-talk, speak. Check the text appears as a chat message and she answers aloud.
3. Room: open it. Check the living room is textured, Athena stands in it and the camera frames both.
4. Brain: point it at a vault folder (not OneDrive). Capture a note, read a journal day, approve or reject a proposal and read the diff first.
5. Settings, Proactive: leave `claudeReads` off, then turn it on once and ask about your inbox. Turn it off again and check the chat starts fresh.
6. Settings, Jobs and Notifications: check quiet hours and the morning briefing time look right.
7. Open `DATA_DIR\backups` and check a backup exists from before the schema 5 move.

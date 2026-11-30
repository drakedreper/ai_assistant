# Wave 3 security reviews (2026-11-30)

Five independent read-only reviews (strongest model) of everything Waves 0 to 2 added: voice and room, brain, Reader and jobs, Money, setup. Result: 0 high, 7 medium, 14 low. Each finding was fixed in its own worktree with a test that fails without the fix (mutation-checked), then rechecked by a second independent reviewer; the rechecks found 9 more problems in the first fixes, which were fixed the same way. Merged in 759d53c after a full check (4,907 unit tests, C# 165, e2e voice 27, brain 31, daemon 40, stage 38; only the 2 known e2e-terminal failures).

## Findings and fixes

### Logging, secrets, backups (8a4f026)

| Finding | Fix | Test |
|---|---|---|
| Text-mode log cut meta strings to 120 chars before masking, so a secret straddling the cut leaked; | log.ts metaToString now takes the literals and masks each string (redactText over maskCredentialShapes) before the cut, and replaces values under sensitive keys with ***, as JSON mode does | log.filesink.test.ts: 'text mode masks before it cuts' (literal, aia_sid cookie, ?code=, ?token= at positions 95-110, in text and json) and 'text: a value under |
| app.onError logged the concrete request path | routes.ts logs { route: routeTemplate(c.req.routePath) } (imported from http/requestLog) | log.filesink.test.ts: real daemon, LOG_FILE on, DELETE /api/tasks/<canary> with the store closed gives a 500, the file has the template /api/tasks/:id and not t |
| Secret-store default data folder was derived from APPDATA/XDG_DATA_HOME/HOME, so redirecting those looked like the real install | secrets/store.ts works out the default folder from the account home (os.userInfo().homedir, falling back to homedir()) with an env of only DATA_DIR='' so APPDATA and XDG_DATA_HOME are ignored; | secrets.isolation.test.ts: APPDATA redirected (win32) and XDG_DATA_HOME redirected (linux) both file under the data-<hex> service, never the real name |
| Backups kept kv lane.*.backendSessionId, so a restore could resume a conversation Forget had ended | scrubBackupCopy deletes kv keys LIKE 'lane.%.backendSessionId' (lane_sessions rows stay) | store.backup.test.ts: two session ids set, backup holds none (query and byte scan), live DB keeps them, control row survives |

### Money (Atlas sidecar) (499badc)

| Finding | Fix | Test |
|---|---|---|
| medium: restart budget reset on every healthy start, no backoff after running, reauth loop unbounded | sidecar.ts: restarts reset only when the process stayed up stableMs (default 5 min); | money.sidecar.test.ts 'after it is healthy' group: crash loop gives <=6 spawns and failed, backoff waits [301..305] and [307,311,313], budget refills after a st |
| low: restart() ignored Money off or hand-back | sidecar.restart() is a no-op when state is off and aborts if another stop bumped the generation during its own stop; | money.sidecar.test.ts: restart() when off spawns nothing; a stop racing restart() wins |
| low: real Atlas folder compared as text | config.ts: new sameFolderOnDisk (string compare, then dev/ino and realpath.native; | money.config.test.ts: junction, '..' spelling, extended-length prefix and UNC admin share (win32 only) refused; different and missing folders still allowed |
| low (unconfirmed): IBKR last_error copied as text | mapper.ts: ibkrErrorCategory maps to four fixed lines (sign-in refused, rate-limited, unreachable, other); | money.mapper.test.ts: URL with t=SECRET123 yields no secret, no URL; each category; blank and non-string give undefined. Old one-line/capped test still passes ( |

### Voice socket (82cb928)

| Finding | Fix | Test |
|---|---|---|
| Feature sockets (/ws/voice) not dropped when a session expires (no heartbeat, only onSessionsRevoked) | createFeatureUpgrades owns an unref'd interval started in attach() (deps.heartbeatMs, default 30s; | voice.ws.test.ts 'a session that simply EXPIRES closes the voice socket (4401)' (test clock advanced 31 days, wsHeartbeatMs 40) |
| Voice ticket route and /ws/voice usable from the dev origin (localhost:5173) | POST /api/voice/ticket answers 403 and onConnection closes 1008 unless security.isOwnOrigin(origin) or config.terminals.allowDevOrigins (the terminal flag) is set; | voice.ws.test.ts 'only the daemon page may use voice...' (dev origin refused; flag allows it; own origin still works) |

### Brain (vault, proposals) (b0190d0)

| Finding | Fix | Test |
|---|---|---|
| medium: 8.3 short-name aliases (50-inbox/_QUARA~1/2026-1~1.md) were classified as inbox, readable without the UNTRUSTED banner, and indexed with quarantined=0 | There are two layers. (1) checkVaultPath refuses any segment shaped like a short name (/~[0-9]+(\./$)/) with the new code 'alias'. | brain.wave3.test.ts: 'checkVaultPath refuses a segment shaped like a short name', 'a real short name ... refused even when the syntax rule is bypassed' (resolve |
| medium: brain_propose acted as a substring oracle on sensitive core/strategy notes | ProposalService.create refuses a target whose sensitivity is 'sensitive' with the same not_found refusal as a missing note (this matches brain_read, which refuses only 'sensitive'). | 'every guess on a sensitive core note gets the same answer as a missing note, and nothing is written' and 'on a normal note, "no match", "more than once" and "c |
| low: the diff was capped at 2,000 lines for review while every replacement was applied | diffLines no longer slices. create refuses ('too_large') a proposal whose diff is longer than MAX_DIFF_LINES, so the stored diff is always complete. | 'a proposal whose diff would pass the 2,000-line review cap is refused' (a 2,200-line diff is refused; a 800-line one keeps all 400 '-' and 400 '+' lines) |
| low: an approve/reject race in decide (a reject answers 'rejected', then the approval overwrites it) | ProposalService keeps a per-id in-flight set. | 'a reject that lands while the approval is saving is refused; the decision stays the approval' (two concurrent calls on the feature's real proposalDecider) |
| low: brain_today returned the body of a sensitive journal note | Same rule as brain_read: a sensitive note gives a fixed 'marked sensitive and is not available' answer plus the count of pending proposals. | 'a sensitive journal note for today is not handed to her (the same rule as brain_read)' |

### Logging, secrets, backups (ba1f9a6)

| Finding | Fix | Test |
|---|---|---|
| restoreBackup copied older backups (including the owner's pre-migration one) with VACUUM INTO without scrubbing, so kv lane.*.backendSessionId survived a restore | restoreBackup opens the .partial file after VACUUM INTO, deletes kv keys LIKE 'lane.%.backendSessionId' with secure_delete on, VACUUMs, then renames | store.backup.test.ts: 'restoring a backup made before the scrub existed drops the conversation id too' (unscrubbed file with the key, restore, query and byte sc |
| PRIVACY.md claimed no backup holds a Claude conversation id, but lane_sessions keeps ids; | Reworded the PRIVACY.md backups row (kv key dropped at write and on restore; | store.backup.test.ts: 'a backup carries no Claude conversation id...' uses the real write path, asserts kv has no key in backup and restore, live store still re |

### Money (Atlas sidecar) (d11ca93)

| Finding | Fix | Test |
|---|---|---|
| medium (recheck): restart() could relaunch Atlas when a user or shutdown stop() was still waiting for the old process (state still running, only generation raised), and the stop then set state off on top of the new live process | sidecar.ts: new synchronous stopRequested flag, set by the public stop() before it awaits and cleared by start(). | money.sidecar.test.ts: 'restart() asked while a user stop is still waiting for the old process does nothing' (child exits 150 ms after stdin closes; stop() not  |

### Brain (vault, proposals) (53f370f)

| Finding | Fix | Test |
|---|---|---|
| low (recheck): the SHORT_NAME syntax rule in checkVaultPath refused real long names such as 'x~1.md', 'Meeting~2.md' and 'release~1.2.md'. | Removed the SHORT_NAME rule from checkVaultPath (apps/daemon/src/brain/paths.ts). | apps/daemon/test/brain.wave3.test.ts. 'checkVaultPath accepts a long name that merely looks like an 8.3 name' covers x~1.md, Meeting~2.md, release~1.2.md and AB |

### Mail, briefing, Reader, broker (cc57233)

| Finding | Fix | Test |
|---|---|---|
| medium: the situation line carried calendar and mail facts while claudeReads was off (briefing on with jobs) | BriefingCommsSource gets an optional claudeReads() (CommsService already has it). | briefing.feature.test.ts 'situation while Claude may NOT read...' (new; the old situation test now turns claudeReads on). reader.isolation.blind.test.ts: a new  |
| medium: switching claudeReads off, or signing out, did not end the Secretary conversation | New CommsService.onReadsRevoked(). It fires when claudeReads goes from true to false in updateSettings, and from drop(p) when claudeReads was on. | liveTools.switch.test.ts: 'switching it OFF ends the Secretary conversation...' and 'signing out of Google while Claude may read ends...' (lane.freshStarts on t |
| medium: untrusted headline text in the situation line, which rides on the user turn | situationText now says only 'Live news is on (news_briefing has the stories).' and never quotes the title. | briefing.compose.test.ts situation test (it asserted the old headline behaviour; changed to assert no headline text) |
| medium (unconfirmed): approvals for privateInput tools kept the backend's title and description, which may quote the note | describe() in permissions.ts ignores request.title and request.description for every hasPrivateInput tool and uses fixed wording instead. | permissions.test.ts 'privateInput tools: the backend title and description ... never reach the card or the store' (real broker, canary in title and description, |
| low: one hostile mail in a mail_search batch could rewrite another thread's gist, and the rewrite was then cached | gistsFor makes one Reader session per sender address (at most MAX_GIST_BATCHES=5 sessions per search; | accounts.mail-safety.test.ts 'one Reader session per sender...' (real daemon, scripted Gmail sync, real Reader lane on a hostile scripted backend) |
| low: a timed-out Reader session was never charged to the budget, and the retry skipped budget.check | A timeout, or a stream that ends without turn_end, now costs max(cost, session maxBudgetUsd). | reader.blind.test.ts: 'a timed-out session is charged its whole per-session cap', 'a session whose stream ends without an answer ... is charged its cap too', 't |
| low: the sender's display name reached the Secretary raw | threadLine shows only safeEmail(fromEmail). | accounts.mail-safety.test.ts 'shows the sender address only, never the display name' (canary in the Gmail From display name) and 'says when replies go to anothe |
| low: mail_draft_reply went to the Reply-To without showing it before approval, and skipped the withheld check | Additive contract: optional 'to' on the mail_draft_reply input (tools.ts). | accounts.mail-safety.test.ts: no 'to' or a wrong 'to' is refused with no /drafts call; a matching 'to' saves a draft whose MIME To is that address; service expe |

### Mail, briefing, Reader, broker (058151c)

| Finding | Fix | Test |
|---|---|---|
| medium: when the reads were revoked (claudeReads switched off, or a sign-out while it was on), the conversation was renewed with keepSeed: true. | app.ts (accounts feature, renewConversation) now calls lane?.startFresh() with no keepSeed, the same way Forget does. | New file apps/daemon/test/accounts.revoke-seed.test.ts. It runs a real daemon with the real SecretaryLane on a recording stand-in backend, does a Google sign-in |
| low: on Outlook, createReply addressed the draft to every Reply-To address, while the approval card showed only the first. | outlookCreateDraft(f, token, messageId, text, to) now sends createReply with message.toRecipients set to the approved address only. | accounts.test.ts: the scripted Graph fake now behaves like Graph (every Reply-To address unless the request sets the recipients, plus a msIgnoreRecipients mode  |
| low: contacts_find showed sender display names (free text the sender chose) to the Secretary. | tools/contacts.ts now prints only <address>, the same rule as threadLine. | accounts.live-tools.test.ts 'contacts_find shows addresses only...' (real daemon, real Secretary lane rig). The seeded name 'Shop <<<ITEM evil>>>\nSYSTEM' and ' |
| low: a Reader session stopped on a tool attempt, or whose stream threw, was charged its running cost, usually 0. | reader.ts attempt() has a charged() helper, max(costUsd, open.maxBudgetUsd). | reader.blind.test.ts: 'a session stopped on a tool attempt (tool_start or permission_request) is charged its cap' and 'a session whose event stream throws is ch |

## Not verified

- No real Google or Microsoft account; Outlook honouring the single approved recipient is checked only against the scripted fake of Graph.
- The real 8.3 short-name tests run only where the volume generates short names (this PC: yes; Linux and macOS skip).
- The Atlas sidecar has run only against fakes and a throwaway Atlas, not the owner's atlas.db.
- No live Claude session quoting note text through the real Agent SDK; the privateInput test goes through the real permission broker with a canary.

# Review: Phase 1 (login, API key store, claude.ai connectors, backend switch), 2026-11-29

An independent, read-only review of the Phase 1 code before it was committed: `apps/daemon/src/auth`, the new parts of
`apps/daemon/src/security.ts` and `http/guards.ts`, `apps/daemon/src/secrets`, `apps/daemon/src/claude`,
`apps/daemon/src/connectors`, and in `packages/agent-core` the connector plumbing (`sdk-backend.ts`, `permissions.ts`,
`connectors.ts`), the switchable backend and the `startFresh({ keepSeed })` change. Six findings; all fixed, each with a
test that fails without the fix (checked by removing the fix and restoring it).

| # | Severity | Finding | Fix | Test |
|---|---|---|---|---|
| 1 | High | A session cookie alone could reach the terminal proof (and so a shell): another local server receives the host-scoped cookie and can fake Host and Origin. Path A: set the first password with the cookie, then log in. Path B: fake `Origin: http://localhost:PORT`, register a software passkey, sign in with it. | Setting the FIRST password needs `X-Terminal-Proof` (only the browser that opened the console link has it); adding or removing a passkey needs the password. | `auth.test.ts`: "finding 1" (both paths), "removing a passkey needs ... the password" |
| 2 | Medium | Parallel wrong passwords all passed the limiter before the first failure was recorded. | Password checks run one at a time (a promise chain); the limiter is read inside the turn; at most 8 checks wait, the rest get 429 at once. | "finding 2" (a burst of 30; and 5 failures then a burst of 8 gets exactly 3 checks) |
| 3 | Medium | Forget, then a settings change before the next message, brought the recent-chat seed back (it may quote what was forgotten). | `skipSeedOnce = skipSeedOnce \|\| opts?.keepSeed !== true`: once Forget asked for no seed, nothing turns it back on. | `agent-core/test/connectors.test.ts`: "Forget stays forgotten" |
| 4 | Low | An odd passkey (long transport strings) was stored as is; the schema would then reject `secrets.json` at the next start and the file would be set aside (password, passkeys and tokens lost). | The passkey is validated against `StoredPasskey` (transports filtered) before it is stored. | "finding 4" |
| 5 | Low | Wrong passwords also blocked passkey sign-in; the open passkey options route was unlimited and could evict pending challenges. | Passkey sign-in is not held back by the password limiter (a signature cannot be guessed); options are limited to 30 a minute; the challenge store holds 100. | "finding 5" |
| 6 | Low | The terminal proof was returned to the dev origin (the Vite server on 5173). | The proof is returned only to the daemon's own origin; `terminal-proof` refuses a dev origin. | "finding 6" |

Checked and fine (the reviewer's list, abridged): only the five open routes skip the cookie (exact match); scrypt with
bounded parameters, an equal-cost dummy and constant-time compare; WebAuthn origin, RP id, user verification, single-use
challenges and the counter; the API key is write-only and never in a response, snapshot, audit entry, log or file;
connector URL and id come only from discovery, locked and unknown tools are hidden and denied, raw `mcp__ibkr__...` names
match no policy, no name collisions; no connectors under the API key; the switchable backend falls back to the stand-in.

Accepted residual risk: a local program can still keep the PASSWORD sign-in locked (8 wrong guesses every 5 minutes). A
correct password is not let through while the limiter is tripped, unlike the one-time code (256 bits): a password is
guessable, so every attempt has to count. Windows Hello and the console link still work.

Not verified with real hardware: a Windows Hello passkey (the tests use a software P-256 passkey with attestation
"none"; the registration and sign-in code paths are the same).

# ADR 0013: The Atlas sidecar (Money from Atlas, plan phase 3)

Status: Accepted 2026-11-30. Reserved in Wave 0b, written from the merged Phase 3 code (daemon `apps/daemon/src/money`, Wave 3 fixes `499badc` and `d11ca93`). **It amends [ADR 0007](0007-finance-contract-and-atlas.md) decisions 5 and 6.**

## Context

Atlas is the owner's local personal-finance app: a Python backend (FastAPI, run by uvicorn) with its own SQLite database in `%APPDATA%\Atlas`, packaged as Atlas.exe. Phase 3 puts its numbers in the Money tab. Three facts shaped the design:

- Atlas has an HTTP API but no stable contract for outsiders. Reading its database file directly would bypass its migrations and its lock, so the daemon talks to a running Atlas.
- Atlas.exe allows one writer at a time (a named mutex, `Local\AtlasPersonalFinanceSingleInstance`). Mira and Atlas.exe cannot both run on the real data.
- Atlas holds secrets (the IBKR Flex token, in the OS credential store) and its error text can echo them. None of that may reach Mira's logs, database, snapshots or Claude.

So the daemon runs Atlas's backend itself as a child process (a sidecar), from Atlas's own Python environment, and treats it as a read-only data source.

## What is already decided (Wave 0b)

- The daemon starts Atlas itself (a "sidecar": Atlas's own Python environment, on a private 127.0.0.1 port) and reads it with GET requests only. Mira never writes to Atlas, never moves money, and IBKR orders stay locked. Money is OFF by default (`MIRA_ATLAS`), forced off in container mode, and `ATLAS_HOME` comes from the environment only: no route can set it.
- **Amends ADR 0007 decision 5:** the anti-corruption layer is internal to `apps/daemon/src/money` (a mapper from Atlas JSON to `FinanceSnapshot`), not an `AtlasFinanceProvider` implementing `FinanceProvider` in `packages/shared/src/providers.ts`. `FinanceProvider` stays unimplemented for now.
- **Amends ADR 0007 decision 6:** the contract tests for Atlas are the mapper tests on recorded synthetic fixtures (`apps/daemon/test/fixtures/atlas`, never from the owner's `atlas.db`), not a shared contract-test suite that every provider passes.
- Contracts (all additive, `contractVersion` stays `0.1`): `FinanceSnapshot.source`, `baseCurrency`, `holdings`, `ibkr`, `capabilities`; `Category.savings`; `NetWorthPoint.netOnly` (Atlas history is net only, so no assets/liabilities split is invented); `MarketQuote.asOf`, `changeBasis`, `source`; `SettingsSnapshot.money`; the `MoneyRoutes` group. No enum is widened: the int-atlas Integrations row uses connected, mock or off with the detail text, and a stale World source shows through its `error`.
- Finance tools have ONE binding per name: the `tools-mock.ts` finance handlers read the live finance (`finance_holdings` reads `holdings`); there is no second set in `apps/daemon/src/money`. Every reader of `amountMinor` divides by `minorDigits(currency)` (`packages/shared/src/currency.ts`), never by a fixed 100.

## Decision details

### Choosing the data folder and the install (`config.ts`)

- `ATLAS_HOME` and `ATLAS_DATA_DIR` come from the environment only and must be absolute. A bad value is reported as one line and never stops the daemon. The install check needs `backend\atlas\app.py`, `backend\main.py` and `.venv\Scripts\python.exe`.
- The owner's real data is `%APPDATA%\Atlas` (inbox `%USERPROFILE%\Atlas\Inbox`). Only the default install of the daemon may open it. Any other daemon (a test, a worktree: its own `DATA_DIR`) gets a throwaway folder `DATA_DIR\atlas-data`, and is refused if `ATLAS_DATA_DIR` points at the real folder.
- "Is this the real folder" uses `sameFolderOnDisk`: the text comparison first, then device and inode and the real path, so a junction, symlink, subst drive, 8.3 name or `\\?\` form still counts. If the candidate cannot be inspected for any reason except "does not exist", it counts as the same (refuse when unclear).
- The sidecar runs Atlas from its source folder, Atlas.exe runs a bundled copy. Both migrate the same database, so a hash of the `.py` files of both is compared and a difference refuses the start ("rebuild Atlas"). No built copy means nothing to compare.

### Launch (`sidecar.ts`, `atlas_sidecar.py`)

- The daemon spawns `<ATLAS_HOME>\.venv\Scripts\python.exe -I atlas_sidecar.py` in `<ATLAS_HOME>\backend`: no shell, hidden window, a free `127.0.0.1` port, a new launch token and session secret on every launch.
- The token, the secret, the folders and the flags go in one JSON line on stdin. They are never in argv (`tasklist` shows it) or in the environment.
- The launcher drops every inherited `ATLAS_*`, `PYTHON*` and `DATABASE_URL` variable, then sets Atlas's own variables (host allow-list `127.0.0.1:PORT,localhost:PORT`, no secure cookie, the data, inbox and frontend folders). It binds uvicorn to `127.0.0.1` only, with logging to Atlas's own `logs\atlas.log` and not to Mira's log.
- A throwaway launch also sets `ATLAS_INBOX_ENABLED=0`, `ATLAS_SYNC_ENABLED=0` and the failing keyring backend, so it can never read or overwrite the owner's Credential Manager entries or watch a real inbox. Only a launch on the real data takes the single-instance lock and keeps the inbox, the sync and the credential store.
- Ready: `GET /healthz` every 200 ms for up to 30 s, then the one-time token exchange for the `atlas_session` cookie (kept in memory), then a version check. A version other than `2.0.0` runs with a warning line.

### Environment allow-list

The child environment is exactly `SystemRoot, WINDIR, APPDATA, LOCALAPPDATA, USERPROFILE, HOMEDRIVE, HOMEPATH, TEMP, TMP, PATH, PATHEXT, USERNAME, COMPUTERNAME`, matched without regard to case. Nothing else is copied from the daemon, so no database URL, IBKR variable, `PYTHONPATH` or API key can redirect or feed Atlas.

### Exit codes and restarts

- Exit 3: Atlas.exe holds the lock. State `atlas_open`, no retry and no polling. The owner closes Atlas.exe and presses Start. This also holds when Atlas.exe takes the lock while the sidecar was running.
- Exit 2: the launcher refused its line (a Mira bug). State `failed`, no retry. Exit 4 (Atlas failed to import or serve) and any other exit: restart after 2, 4, 8, 16, 32 s, then `failed`.
- The restart budget refills only after the process stayed up for `stableMs` (5 minutes). Before the Wave 3 fix a healthy start reset it, so an Atlas that ran a second and died looped for ever. The backoff now also applies before each relaunch of a process that died after running.
- A lost session (401 on a read) asks for `restart()` (a new token is the only way back in). It is a no-op when Money is off or a stop was requested, even while that stop is still in flight. A second session-loss restart inside 5 minutes settles in `failed` with a readable line; Start clears it.

### Stop, tree kill and orphans

- Stop writes `stop` to stdin and closes the pipe. The launcher shuts uvicorn down (Atlas stops its inbox watcher and scheduler) and ends itself within 5 s. A crashed daemon closes the pipe too, which stops it the same way.
- The backup is a process-tree kill (`taskkill /T /F`): the venv `python.exe` is a redirector that starts the real interpreter as a child, which a plain kill would leave behind. This runs after a 6 s grace, or at once if a second pid was reported.
- A pid is only killed while it is our live child, or after its command line was read and named `atlas_sidecar.py`. A recycled pid is never touched. A test's own spawner gets `child.kill()` only, never a kill by pid.
- `DATA_DIR\atlas-sidecar.json` holds the pids (launcher, and the interpreter it reported on its one stdout line `MIRA_SIDECAR pid=N`), the port and the start time; nothing secret. At daemon start, a recorded pid that is alive and whose command line names the launcher is tree-killed first. `process.on('exit')` calls `killSync` as the last resort.
- Atlas's stdout and stderr are drained and dropped (tracebacks can hold descriptions and paths). Only exit codes reach the log.

### The client (`atlasClient.ts`)

- GET only, to a fixed list of 16 read paths (dashboard, accounts, holdings, investments, transactions, budgets, reports, categories, fx, connections, import batches), with a fixed list of query keys per path. No path comes from input.
- The base URL must match `http://127.0.0.1:<port>`. Redirects are not followed, every call has a 15 s timeout and a 16 MB cap, and errors name the path, never a URL with a token.
- Never sends `X-Atlas: 1`, so Atlas itself answers 403 to any write. Left out although they are GET: the bank list (outbound network), document files, `/api/about` (local paths) and Atlas's own assistant.
- The single exception is `POST /__desktop_token` with `X-Atlas: 1`, which mints a one-time sign-in link for "Open Atlas". It changes no data. The route returns it only to the daemon's own origin, not the Vite dev server.

### Refresh, mapping and history

- Every 5 minutes while the sidecar runs, and on demand (`POST /api/money/refresh`, concurrent calls share one read), the service reads ten endpoints and maps them to `FinanceSnapshot` (`mapper.ts`, checked against the zod contract; a bad shape keeps the last good snapshot and says "Atlas sent numbers Mira could not read", never the field text).
- The snapshot lives in memory only: not in kv, not in the database. On failure it is marked stale with one readable line and kept. When the sidecar is not running the numbers show as stale.
- Atlas's `last_error` for IBKR is free text and can carry the Flex token inside a request URL. The mapper never copies it: it returns one of four fixed lines (sign-in refused, rate limited, could not reach IBKR, sync failed).
- History (`history.ts`) is one kv row per day (`money.history.v1`, 400 days): net worth, holdings value and each ticker's price. Atlas's IBKR data is end of day and has no price history, so this is what gives World markets a day change; without an earlier day the tile shows the gain against cost and says so (`changeBasis`). It is in `BACKUP_EXCLUSIONS`.
- Atlas secrets (the launch token and the session cookie) are added to the logger's exact-match masking.

## Security review and how each finding was closed

The Wave 3 review had these findings against Phase 3. No written review report is in `docs/reviews/`; this list is taken from the fix commits and their tests.

| Finding | Fix (commit) | Test |
|---|---|---|
| A healthy start reset the restart budget and skipped the backoff, so a flapping Atlas relaunched without limit (`499badc`) | Budget refills only after `stableMs`; backoff before every relaunch; `failed` after six spawns | `money.sidecar.test.ts`, "after it is healthy" |
| A session-loss `restart()` could revive Atlas after the user stopped or handed it back (`499badc`, `d11ca93`) | `restart()` returns when off or `stopRequested` (set synchronously by `stop()`); checks again after its own stop | same file: three restart cases |
| Reauth loop against an Atlas that keeps ending its session (`499badc`) | One session-loss restart per 5 minutes, then `failed` | same file, "second session-loss restart" |
| A test or worktree daemon could reach the real `atlas.db` through a junction, subst drive, 8.3 name or `\\?\` path (`499badc`) | `sameFolderOnDisk`; unclear counts as the same | `money.config.test.ts` |
| IBKR `last_error` could leak the Flex token through the UI or Claude (`499badc`) | Four fixed lines, the original text never copied | `money.mapper.test.ts` |
| Atlas secrets could reach logs (`83c2ab0`) | Launch token and cookie masked by value; the history key excluded from backups | `money.literals.test.ts`, `backup.restore.test.ts` |

The blind tests (`money.*.blind.test.ts`) check that nothing but the mint carries `X-Atlas`, that the secrets stay out of argv and the environment, and that refresh, status and settings send no write.

## Consequences

- Mira never writes to Atlas and cannot move money; IBKR orders stay locked. Money is off by default and refused in container mode.
- Mira and Atlas.exe take turns. While the sidecar runs, Atlas.exe will not open ("Hand back" in the Money banner stops the sidecar and keeps the last numbers, stale). While Atlas.exe is open, Mira shows sample data and waits for Start.
- Atlas must be installed from source with its `.venv`, and the source and Atlas.exe must match. Updating Atlas needs a rebuild before Mira will run it.
- Positions are end of day (the IBKR Flex data), so "live" means the last Atlas sync, not a market quote.
- The finance tools read the same snapshot as the screen, with one binding per tool name.
- Mira owns a child process, so the supervisor, the pid record and the orphan cleanup are code to keep tested on every Windows change.

## What is not verified

- The sidecar has run only against fakes: a fake Atlas server (`makeDaemon({ atlasBaseUrl })`), a fake spawner and tree killer, and a launcher test that runs `atlas_sidecar.py` with a real Python against a fake `uvicorn`. The mapper fixtures were recorded on 2026-11-29 from a throwaway Atlas 2.0.0 with a made-up seed and an empty data folder.
- No evidence in the repository of a run against the owner's real `atlas.db`, the real Atlas.exe lock, the real Windows `taskkill /T` on the venv redirector, or a real IBKR sync.
- The version check, the build-match hash and the Wave 3 fixes are unit tested only. No e2e script covers Money (they run with `MIRA_ATLAS=off`).

# Phase 7 security review (2026-11-30)

One independent read-only review (strongest model) of the Phase 7 diff (83f0f99..8419556): the installable app (manifest, service worker), daemon autostart, the bundle split and the accessibility pass. Result: 0 high, 1 medium, 2 low, 2 info. Fixed on wt/p7fix with a test that fails without each fix (mutation-checked), then rechecked by a second independent reviewer, who found 2 more gaps in the first fix (1 medium, 1 low), fixed the same way. Merged in ccf2b3e after a full check (5,012 unit tests, autostart self-test 126 checks on Windows PowerShell 5.1, C# 165, e2e daemon 40, stage 38, voice 27, brain 31; only the 2 known e2e-terminal failures).

| Finding | Fix | Test |
|---|---|---|
| Medium: autostart would run code at every logon from a folder other local accounts can modify (`D:\Athena 12` inherits Authenticated Users: Modify from `D:\`) | `autostart.ps1 install` refuses, with no override, unless the repo, everything under scripts, apps, packages and node_modules, pnpm's store, pnpm and node are writable and owned only by the user, SYSTEM, Administrators or TrustedInstaller; it prints the fix (migrate.cmd, or a store under %LOCALAPPDATA% plus two icacls lines). pnpm and node are called by full path, checked to be outside the repo; the launcher sets NoDefaultCurrentDirectoryInExePath | `scripts/test-autostart.ps1` (acl, pnpm path, node path, chain checks with a fake pnpm) |
| Recheck, medium: the first check read only seven top-level ACLs, but node_modules files are hard links into pnpm's store on `D:\` | the check walks the folders that run and reads the store | test-autostart.ps1 (check plan) |
| Recheck, low: the interpreter that pnpm.cmd starts (node from PATH) was not checked | node.exe resolved, checked and put first on the task's PATH | test-autostart.ps1 |
| Low: install and uninstall matched the task by name only | `-TaskPath '\'` everywhere; refuse when the existing task does not run this clone's launcher | test-autostart.ps1 (task match, foreign task) |
| Low/info: the service worker's Set-Cookie guard was dead code (a forbidden response header) | removed; the guarantee is the path allow-list (only `/` and hashed `/assets/*`), now pinned by a test | `apps/daemon/test/pwa.sw.test.ts` |
| Info: the used one-time sign-in code could stay in the cached page URL | page loads with a query string are never stored | pwa.sw.test.ts |
| Info: a process squatting on the port while the daemon is down could install a worker | no change: it already controlled the origin; the real `/sw.js` replaces it on the next online load | none |

## Not verified

- A real install of the app in an Edge or Chrome window (needs the owner).
- A real task registration and logon start (this PC fails the folder check until the clone moves or the store and ACL are fixed).

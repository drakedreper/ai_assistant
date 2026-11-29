# Review: Phase 2 (Gmail, Google Calendar, Outlook.com, the Communication tab), 2026-11-29

An independent, read-only review of the Phase 2 code before it was committed: `apps/daemon/src/accounts` (OAuth with
PKCE, token storage and refresh, Gmail and Graph calls, text helpers, triage, sync, routes), the classification of the
two open callbacks in `http/guards.ts`, the accounts wiring in `app.ts` and `snapshot.ts`, the shared contract additions,
and the web side (`api/commsClient.ts`, `views/communication`, the accounts panel). Two medium and four low findings;
all fixed, each with a test that fails without the fix (checked by undoing each fix alone, running its test, and
restoring the file byte for byte: 10 of 10 mutations caught).

| # | Severity | Finding | Fix | Test (`apps/daemon/test/accounts.test.ts`) |
|---|---|---|---|---|
| 1 | Medium | Any email sender could freeze the daemon: `htmlToText` (`<(script\|style\|head)[\s\S]*?<\/\1>`, `<[^>]*>`) and `parseAddressList` backtracked with the square of the input (measured: 80,000 `<` took 4 s, an 80 KB header 6 s), blocking every route, socket and terminal. | Input cut first (256 KB of HTML, 8 KB per header, bodies and one-line text bounded); script/style/head removed by one forward `indexOf` scan; `<[^<>]*>`; addresses found by splitting on separators. | "mail text cannot freeze the daemon" (timings plus the old behaviour kept), "opening an HTML-only message full of "<" answers at once" (through the real route) |
| 2 | Medium | A Microsoft sign-out did not stick when a token refresh was on the wire: Microsoft returns a new refresh token every time, and the late reply wrote it back, so mail was cached again after "Tokens forgotten". | A generation per provider, bumped by every sign-out, revocation, client change and new sign-in; a refresh, a code redemption and a sync compare it before keeping anything (token, access token, cache, error). Sign-out forgets first and revokes after. | "a sign-out sticks even when a token refresh is on the wire" |
| 3 | Low | Any web page could navigate to the open callback and write audit rows, partly with its own text (`error`, 60 characters), without limit. | Only a sign-in this app started (its one-time state) is audited; the provider's error is recorded only as one of the codes OAuth defines. | "the open callback writes no audit row for a state this app never issued" |
| 4 | Low | `include_granted_scopes` let the Google grant carry every scope ever given to that client id (for example full mail). | Removed; the token's granted scopes must equal the requested set: fewer (a box left unticked) or more is refused, and the grant is revoked at Google. | "a grant with fewer or more scopes than asked is refused and revoked" |
| 5 | Low | The new secrets (refresh and access tokens, the Google client secret) were not in the log masker's literal list (defence in depth: no path logged them). | `OAuthManager.secretLiterals()` (every token and the client secret this run handled, last 32) joins the daemon's literals. | "the daemon log masks the Google and Microsoft tokens and the client secret" |
| 6 | Low | Signing in again as another account kept the first account's address (wrong "from me", triage, `authuser` links) and its threads. | A successful sign-in drops the provider's cached data (and bumps the generation). | "signing in again as another account keeps nothing of the first" |

From the reviewer's notes, also done: the done page sets its own CSP (`default-src 'none'; style-src 'unsafe-inline'`,
no script, no form, never framed) so its inline style applies; a saved draft says who it is addressed to (Gmail and
Outlook follow the sender's Reply-To, so a spoofed sender could steer it), shown in the reply pane; the `safeMailLink`
comment now says what the code checks (plain https; the daemon keeps mail links to the providers' own sites).

Tests added for properties the reviewer called unproven: two callbacks racing with the same state redeem the code once;
the callback refuses a foreign Origin and any method but GET; `requestJson` never follows a redirect and stops at the
timeout and at the size cap; CR/LF in References cannot add a header.

Checked and fine (the reviewer's list, abridged): the state is 256 bits, provider-bound, single use and deleted before
any await, 10 minutes, at most 6 pending; the PKCE verifier never leaves the daemon and `/connect` needs the cookie, so
no login CSRF or code injection; `returnTo` is never used for a redirect; draft headers (strict To, CR/LF stripped from
the subject, RFC 2047, filtered Message-IDs, base64 body); thread ids must match a cached id (no SSRF or path
injection), Graph ids are encoded and OData-quoted; `requestJson` has a timeout covering the body, a streamed size cap and
`redirect: 'error'`; no `dangerouslySetInnerHTML`, https-only links with noopener, the sign-in URL is prefix-checked;
the snapshot carries no token, secret or client id; contracts change additively; there is no send path (Outlook has no
`Mail.Send` scope; for Google, `gmail.compose` could send, so "never sends" rests on the code, which has no send call, and
on the assistant having no access to real mail: `toolGuard.ts`).

Not verified: a real Google or Microsoft sign-in (needs the owner's app registrations); the shapes of Google's and
Microsoft's answers come from their documentation and are exercised against a scripted fake.

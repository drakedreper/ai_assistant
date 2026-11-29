# Connect Gmail and Outlook.com

The Communication tab and the calendar read your own mailboxes through **your own app registrations**: one at Google, one at Microsoft. Nobody else's app sits in between, and the tokens never leave this PC. Each registration takes about 10 minutes and is done once.

What the app does with them:

| | Google (Gmail, Calendar) | Microsoft (Outlook.com mail, calendar) |
|---|---|---|
| Reads | Inbox threads of the last 30 days (up to 40), headers and a short snippet; a whole thread only when you open it; your primary calendar from yesterday to two weeks ahead | Inbox (latest 50) and sent mail (latest 25), grouped into conversations; a whole conversation only when you open it; your calendar from yesterday to two weeks ahead |
| Writes | A reply **draft** in your Gmail drafts, when you press "Save to Gmail drafts" | A reply **draft** in your Outlook drafts, when you press "Save to Outlook drafts" |
| Never | Sends, deletes, archives, labels or marks anything | Sends, deletes, moves, flags or marks anything |
| Permissions asked | `gmail.readonly`, `gmail.compose` (drafts), `calendar.readonly` | `User.Read`, `Mail.ReadWrite` (drafts), `Calendars.Read`, `offline_access` |
| Syncs | Mail every 5 minutes, calendar every 15 minutes, while the daemon runs; "Sync now" on the tab | Same |

`gmail.compose` and `Mail.ReadWrite` technically allow sending or changing mail; the daemon has no code that does either (`apps/daemon/src/accounts`), and the assistant has no tool for it.

## Before you start

- The daemon must be running and you must be signed in to the app.
- In the app: **Settings, Integrations, Mail and calendar accounts**. Each provider has a "How to get these" list and the address the sign-in returns to.

## Google: Gmail and Google Calendar

1. Open <https://console.cloud.google.com/> with the Google account whose mail you want, and create a project (top bar, project picker, **New project**; any name, for example `Mira`).
2. **APIs and services, Library**: search for and **Enable** the **Gmail API**, then the **Google Calendar API**.
3. **Google Auth Platform** (older consoles call it **OAuth consent screen**):
   - **Branding**: app name (for example `Mira`), your email as the support and developer contact. No logo, no domains.
   - **Audience**: user type **External**. Under test users, add your own Gmail address.
   - Then press **Publish app** so the status is **In production**. While an app is in "Testing", Google expires its sign-ins after 7 days and you would have to sign in again every week. An unverified app in production is fine for personal use: Google shows a warning on the consent screen (step 6) and allows up to 100 users.
   - The new Google Auth Platform (seen 2026-11-29) keeps **Publish app** greyed out until **Branding** has an app home page and a privacy policy link, both on an authorized domain you own (a GitHub Pages address such as `yourname.github.io` works). Without them, stay in Testing: everything works, you just sign in again every 7 days.
   - **Data access** (optional): you may add the three scopes above; the app asks for them at sign-in anyway.
4. **Clients** (older consoles: **Credentials, Create credentials, OAuth client ID**): **Create client**, application type **Desktop app**, any name. Copy the **Client ID** and the **Client secret** at once; newer consoles show the secret only when the client is created (download the JSON if offered, then delete the file once the secret is in the app).
   - A Desktop app client needs no redirect address: Google accepts the loopback address the app uses (`http://127.0.0.1:7421/oauth/google/callback`) without registration.
5. In the app, Google row: paste the client ID and the client secret, press **Save**, then **Sign in**. A Google window opens.
6. Pick your account. Google says it **hasn't verified this app**: press **Advanced**, then **Go to Mira (unsafe)**. That warning is about your own registration, which Google has not reviewed; it is expected. Tick **Read your email messages** (required); **Manage drafts** and **See your calendars** are optional (left unticked, drafts or the calendar simply stay off, and Settings says so). Press **Continue**.
7. The window says "Signed in" and can be closed. The Google row turns **Connected**, and the Communication tab fills within a few seconds.

The client secret of a Desktop app is not truly secret (Google says so for installed apps); the app still keeps it only in Windows Credential Manager, never in a file.

## Microsoft: Outlook.com mail and calendar

1. Open <https://entra.microsoft.com/> (or <https://portal.azure.com/>, **Microsoft Entra ID**) with your Microsoft account. If it says the account has no directory, create a free Azure account first: it gives you a "Default Directory" to register apps in. The registration itself costs nothing.
2. **App registrations, New registration**:
   - Name: any, for example `Mira`.
   - Supported account types: **Personal Microsoft accounts only**.
   - Redirect URI: platform **Public client/native (mobile and desktop)**, address `http://localhost/oauth/microsoft/callback` (no port: Microsoft ignores the port of a `localhost` redirect, so the app's port 7421 matches).
   - Press **Register**.
3. If you skipped the redirect: **Authentication, Add a platform, Mobile and desktop applications**, custom redirect URI `http://localhost/oauth/microsoft/callback`, **Configure**. Do not add a "Web" or "Single-page application" platform, and create no client secret: the app signs in as a public client with PKCE.
4. **API permissions, Add a permission, Microsoft Graph, Delegated permissions**: tick `Mail.ReadWrite`, `Calendars.Read` and `offline_access` (`User.Read` is there already), **Add permissions**. Personal accounts need no admin consent.
5. **Overview**: copy the **Application (client) ID**.
6. In the app, Microsoft row: paste the ID, **Save**, then **Sign in**. Sign in with the same Microsoft account and **Accept** the permissions.
7. The window says "Signed in"; the Microsoft row turns **Connected**.

## Where things are kept

| What | Where |
|---|---|
| Client IDs | The daemon's database (`kv`, `accounts.clients`). Not secret. |
| Google client secret, both refresh tokens | Windows Credential Manager (`@napi-rs/keyring`), never a file, log, snapshot or audit entry |
| Access tokens | Memory only, renewed when they expire |
| Thread list and calendar (subjects, senders, snippets, times, attendee addresses) | The daemon's database (`kv`, `comms.cache`), so the tab is filled at once after a restart. Message bodies are not stored: they are fetched when you open a thread |
| What goes to Claude | Nothing today: the assistant's mail and calendar tools are still samples. When they become real (plan phase 6), mail text goes only to a tool-less Reader lane, snippets by default |

## Signing out

**Sign out** on a provider's row forgets its refresh token, removes its synced mail and calendar from the database, and (Google) revokes the token at Google. To remove the app's access entirely, also delete the app registration (Google Cloud project or Azure app registration), or remove it under your account's third-party access page:

- Google: <https://myaccount.google.com/connections>
- Microsoft: <https://account.live.com/consent/Manage>

Changing the client ID in Settings forgets the old tokens too.

## When something goes wrong

| What you see | What it means |
|---|---|
| The Google window says `redirect_uri_mismatch` | The client is not a **Desktop app** client (a "Web application" client needs registered redirects). Create a Desktop app client. |
| The Microsoft window says the redirect URI does not match | The platform is not "Mobile and desktop applications", or the address is not exactly `http://localhost/oauth/microsoft/callback`. |
| Microsoft says the app is not available for personal accounts (`unauthorized_client`, `AADSTS50020`, or similar) | The registration's supported account types are not "Personal Microsoft accounts only" (or "any directory and personal accounts"). |
| `access_denied` / "Signing in did not finish" | The consent window was closed. Sign in again. |
| "Google did not let the app read your mail" | The box "Read your email messages" was left unticked. Sign in again and tick it (the app refuses a grant without it and revokes it at Google). |
| "Drafts off" or "Calendar off" on the Google row | Those boxes were left unticked at sign-in. Sign in again and tick them to turn them on. |
| "This Google sign-in carries more permissions than this app asks for" | This client id was given other permissions before (for example in another app). Remove the app at <https://myaccount.google.com/connections>, then sign in again. |
| The row says **Ready to sign in** again after about a week (Google) | The app is still in "Testing" at Google. Publish it (step 3) and sign in again. |
| "The Gmail API is not enabled in your Google Cloud project" | Step 2 was skipped for Gmail. Enable the Gmail API in the same project as the client, wait a minute, then press **Sync now** on the Communication tab. |
| "Calendar not synced: The Google Calendar API is not enabled ..." | Mail works; only the calendar is missing. Enable the Google Calendar API in the same project (step 2) and press **Sync now**, or leave it off if you only want mail. |
| **Sync problem** on the row | The last sync failed (network, Google or Microsoft down, a permission removed). The last good data stays; the next sync retries. If the provider withdrew the sign-in, the row asks you to sign in again. |
| The sign-in window does not open | The browser blocked the pop-up. Allow pop-ups for the app's address and press Sign in again. |

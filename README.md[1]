# NEON WAVE — Multiplayer + Accounts + Persistent Progress

This repository contains the complete browser game and its Node.js WebSocket server. Deploy it as a **Render Web Service** from the GitHub repository root.

## Included updates

- Time Trial rewards are `Math.floor(distance / 190)`. Any decimal remainder is discarded.
- The HUD calls the currency **COINS**, not Gems.
- Email account creation uses an eight-digit verification code, expires after five minutes, and allows at most five attempts per code. Verified email users then create a password. Passwords are stored as scrypt hashes, never as plain text.
- Email/password sign-in is supported for existing accounts.
- Google and Microsoft OAuth routes are included. They remain unavailable until their provider credentials are configured in Render.
- Account sessions use HttpOnly cookies for 30 days. Multiplayer WebSocket connections require a signed-in account (or a short-lived, one-use WebSocket ticket). On first sign-in on a browser, any still-present local Time Trial best, unlocked-level, and lives values are copied into the account.
- Coins, streaks, Time Trial best distance, unlocked level, and lives are stored by account ID on the server. Time Trial rewards are applied to the signed-in account as `Math.floor(distance / 190)`.
- Daily streak rule: first day +1 coin; consecutive day +11 coins. For `N` missed days, the balance changes by `-(2 × N)` coins and the streak resets. Coin balances may become negative.
- A missed-day penalty resets the visible streak to 0. Streak repair is offered only on the return day, costs 10 coins, permits the balance to become negative, and restores the previous streak plus the return day.
- Continue and Restart remain separate game actions; Restart is free.

## Render deployment and persistent data

1. Push the **contents** of this folder to the root of a GitHub repository.
2. In Render, create a Web Service connected to that repository and use `render.yaml`.
3. The Blueprint configures a persistent disk mounted at `/var/data`. The app writes `accounts.json` and `player_coins.json` there.
4. **Important:** Render persistent disks require a paid web service. The included Blueprint uses the smallest paid compute plan currently represented in the file. Check Render's current pricing before creating/upgrading the service; get a parent/guardian's approval before enabling a paid plan. A free Render web service has an ephemeral filesystem, so records can be lost after restarts/redeploys if no external persistent database is used.
5. Keep the disk attached to this same service. Do not delete or replace it if you want to keep player data.

## Required environment variables for email verification

Set these in Render → Service → Environment. Use an email provider's SMTP credentials; never commit them to GitHub or paste them into chat.

- `SMTP_HOST`
- `SMTP_PORT` (usually `587`)
- `SMTP_SECURE` (`true` only for implicit TLS, otherwise `false`)
- `SMTP_USER`
- `SMTP_PASS`
- `SMTP_FROM` (optional sender address)

If these are not set, the email sign-up screen will explain that email verification is not configured and will not pretend to send a code. `SMTP_FROM` is optional.

## Optional Google sign-in

Create OAuth credentials in Google Cloud and add the following Render environment variables:

- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`

Register this exact authorized redirect URI for the deployed host:

`https://YOUR-RENDER-SERVICE.onrender.com/api/auth/google/callback`

## Optional Microsoft sign-in

Create an app registration in Microsoft Entra and add:

- `MICROSOFT_CLIENT_ID`
- `MICROSOFT_CLIENT_SECRET`
- `MICROSOFT_TENANT_ID` (optional; defaults to `common`)

Register this exact redirect URI:

`https://YOUR-RENDER-SERVICE.onrender.com/api/auth/microsoft/callback`

Set `APP_BASE_URL` to the exact deployed origin (for example `https://YOUR-RENDER-SERVICE.onrender.com`) if the automatically detected host is not correct.

## Render commands

- Build: `npm install`
- Start: `npm start`
- Health check: `/healthz`

## Automated tests

The included `live-test.js` checks health, local email-code verification, registration, password login, Level 12 / record / lives persistence, Time Trial coin arithmetic, signed negative coin balances, streak repair, and (when the real `ws` dependency is installed) the authenticated multiplayer WebSocket handshake.

Use Node.js 22 or newer. In a first terminal, start a local-only test server:

```bash
npm install
AUTH_TEST_MODE=1 DATA_DIR=./test-data npm start
```

On Windows PowerShell:

```powershell
$env:AUTH_TEST_MODE = "1"
$env:DATA_DIR = "./test-data"
npm start
```

In a second terminal:

```bash
npm run test:live
```

The local test mode skips SMTP delivery and returns the one-time code only to loopback requests. **Never set `AUTH_TEST_MODE=1` on Render or any public server.** The production server never returns the email code in its API response; it sends it through the configured SMTP provider. Real SMTP and Google/Microsoft OAuth must be tested with their actual provider credentials. If the environment cannot run the WebSocket transport, `SKIP_WS_TEST=1 npm run test:live` skips only that handshake test; it does not count it as passed.

A quick streak-only unit test can run with `node live-test.js --unit-only`.

## Local development

```bash
npm install
npm start
```

Local accounts and progress are written to `./data/`. Email verification and OAuth require the same environment variables as production.

## Important notes

- Keep `.env`, `data/`, `accounts.json`, and `player_coins.json` out of GitHub. `.gitignore` already excludes them.
- Do not upload player database files into the public repository.
- A persistent disk belongs to one Render service instance; this project is configured for a single web-service instance.
- OAuth and email flows have been implemented in the project, but they must be configured with real provider/SMTP credentials before those buttons can complete sign-in.


## Gameplay fixes in this build
- Flight controls use stronger, smoother vertical acceleration and support keyboard and pointer controls.
- Crashing/falling does not deduct coins.
- Normal level completion awards exactly 20 coins, once per player per level (stored by the game server).
- Continue consumes one heart; restarting a run is free. When a level-mode crash occurs with zero hearts, campaign progress resets to Level 1.
- Existing Google/Microsoft OAuth, email verification/password accounts, guest mode, and account progress APIs are retained.

## Important authentication note
This project currently uses its existing server-side authentication system (Google/Microsoft OAuth plus email accounts) and Render persistent storage. It does not yet use the Firebase JavaScript SDK or Firestore. Firebase provider toggles alone do not connect Firebase to this project. Do not paste provider secrets into client-side files.

# HN Watcher (Cloudflare Workers + D1 + React 19 PWA)

Real-time Hacker News watcher for HN users, threads/comments, and keyword/domain watchlists with Firebase SSE streaming, Web Push notifications, quiet hours, and offline PWA support.

- **Staging URL:** https://hn-watcher.kinlan-test.workers.dev
- **Database:** Cloudflare D1 (`hn-watcher-db`, `e73e6e0a-f64b-42d6-b55c-60d7fd2cd663`)

## Features

- **Public Read-Only Mode:** Browse edge-cached (`/api/hn/:feed`, 60s TTL via `caches.default`) Top, New, Best, Ask, Show, and Jobs feeds without signing in.
- **Auth Options:**
  - **Cloudflare Access** (`CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` RS256 JWKS verification)
  - **GitHub OAuth** (`GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET`)
  - **Signed Magic Links & HMAC Session Cookies** (`OAUTH_STATE_ENCRYPTION_KEY`)
- **Watchlists:** Watch HN users, HN items/threads, and keyword/domain rules (`watched_keywords`) across HN Top/New/Best feeds.
- **Notifications & Quiet Hours:** Pure Web Crypto RFC 8292 VAPID + RFC 8291 `aes128gcm` Web Push, per-event-type muting, timezone-aware quiet hours, unread markers, and `dedup_key` idempotency.
- **PWA & A11Y:** `light-dark()` theme with `#ff6600` HN accents, live Firebase SSE (`aria-live="polite"`), Web Share Target (`/share`), offline shell service worker (`/sw.js`), and keyboard shortcuts (`j`, `k`, `/`, `r`).

## Commands

```bash
npm install
npm run dev          # Local Vite + Cloudflare Workers dev server
npm run typecheck    # TypeScript check
npm test             # Vitest unit tests
npm run build        # Production Worker + Client bundle
npm run deploy       # Build and deploy to Cloudflare Workers
```

Generate a signed owner/user Magic Link:

```bash
OAUTH_STATE_ENCRYPTION_KEY="..." npm run magic-link -- <userId> <username> https://hn-watcher.kinlan-test.workers.dev
```

## Secrets

Required secrets (configured via `wrangler secret put` / `wrangler secret bulk`):

- `ADMIN_USER_ID` — Admin user UUID (`users.id`)
- `OAUTH_STATE_ENCRYPTION_KEY` — HMAC-SHA256 signing secret for session cookies, OAuth state, and magic links
- `VAPID_SUBJECT` — Contact `mailto:` URI for Web Push VAPID claims
- `VAPID_KEYS` — JSON `{ "publicKey": <JWK>, "privateKey": <JWK> }` ECDSA P-256 keypair

Optional auth secrets:

- `GITHUB_CLIENT_ID` & `GITHUB_CLIENT_SECRET` — Enables GitHub OAuth (`/auth/github`)
- `CF_ACCESS_TEAM_DOMAIN` & `CF_ACCESS_AUD` — Enables Cloudflare Access JWT authentication

## Production Cutover Checklist

> **Do not enable Cloudflare Workers cron triggers while Val Town's `check-users.ts` interval is still active**, or users will receive duplicate Web Push alerts.

1. Verify staging at `https://hn-watcher.kinlan-test.workers.dev`:
   - Confirm `/` loads, `/manifest.webmanifest` & `/sw.js` return `200`, and `/api/hn/top` returns live stories.
   - Sign in as admin via Magic Link and run **Admin -> Run Dry-Run Poll** (`POST /api/admin/poll`) + **Test Push**.
2. Pause/disable the `check-users.ts` interval on Val Town (`paulkinlan/hn-watcher`).
3. Update `wrangler.jsonc` to enable the 5-minute cron trigger:
   ```jsonc
   "triggers": {
     "crons": ["*/5 * * * *"]
   }
   ```
4. Deploy with `npm run deploy`.
5. Confirm `cron_runs` records `status = 'ok'` in D1 after the first 5-minute tick.
6. Set HTTP redirect on `hn-push.val.run` -> `https://hn-watcher.kinlan-test.workers.dev` (or custom domain) once verified.
7. Remove temporary SQLite export backup once cutover is confirmed stable.

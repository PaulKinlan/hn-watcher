# HN Watcher

A real-time Hacker News monitoring PWA built on **Cloudflare Workers**, **Cloudflare D1**, and **React 19**. Track HN users, threads/comments, and keyword or domain watchlists with live Firebase SSE streaming, RFC 8291/8292 Web Push alerts, quiet hours, passkey authentication, and offline PWA support.

**Live:** [https://hn-watcher.dev](https://hn-watcher.dev)

## Features

- **Public Edge-Cached Feeds:** Browse Top, New, Best, Ask, Show, and Jobs Hacker News feeds without signing in, edge-cached for 60 seconds via `caches.default` (`/api/hn/:feed`).
- **Multi-Entity Watchlists:**
  - Watch up to **20 HN users** (submissions, comments, karma changes, bio updates).
  - Watch up to **30 HN items/threads** (new replies, descendant & score changes).
  - Watch up to **25 keyword or domain rules** matched across Top/New/Best stories.
- **Automated 5-Minute Polling & Live SSE:** Cloudflare Cron Triggers (`*/5 * * * *`) poll watched entities and record execution metrics in D1 (`cron_runs`), while the browser client also streams live updates over Firebase SSE.
- **Standards-Compliant Web Push & Quiet Hours:** Pure Web Crypto RFC 8292 VAPID JWT signing + RFC 8291 `aes128gcm` payload encryption, per-event-type muting, timezone-aware quiet hours, unread counters, and `dedup_key` idempotency.
- **Flexible Authentication:**
  - **WebAuthn Passkeys** (`@simplewebauthn/browser` + `@simplewebauthn/server`)
  - **Zero-Secret CLI Claim Links** (`npm run claim-link`) for one-time 15-minute account onboarding directly via Wrangler D1
  - **Signed Magic Links** (`npm run magic-link`) & HMAC-SHA256 session cookies
  - **GitHub OAuth** (`/auth/github`)
  - **Cloudflare Access** RS256 JWKS JWT verification
- **Installable PWA & Keyboard Navigation:** Offline shell service worker (`/sw.js`), Web App Manifest (`/manifest.webmanifest`), Web Share Target (`POST /api/share`), `light-dark()` theming, and keyboard shortcuts (`j`, `k`, `/`, `r`).

## Architecture & Cloudflare Bindings

HN Watcher pairs a React 19 + Vite SPA with a Hono Worker exporting both `fetch` and `scheduled` handlers.

| Resource | Binding | Configuration | Purpose |
| --- | --- | --- | --- |
| **Cloudflare D1** | `DB` | `hn-watcher-db` (`migrations/`) | Stores users, watchlists (`watched_users`, `watched_items`, `watched_keywords`), `activity_events`, `push_subscriptions`, `cron_runs`, `passkey_credentials`, `webauthn_challenges`, and `claim_tokens` |
| **Static Assets** | *(SPA)* | `not_found_handling: "single-page-application"`, `run_worker_first: ["/api/*", "/auth/*"]` | Serves Vite-built React PWA, manifest, icons, and service worker |
| **Cron Triggers** | `scheduled()` | `*/5 * * * *` | Polls HN APIs for watched entities every 5 minutes and dispatches Web Push notifications |
| **Custom Domain** | — | `hn-watcher.dev` (`custom_domain: true`) | Production domain routing |
| **Observability** | — | `observability.logs` | Worker invocation and polling logs |

### Project Structure

```text
├── migrations/
│   ├── 0001_modernization.sql  # Watchlists, cron_runs, quiet hours & dedup indexes
│   └── 0002_passkeys.sql       # WebAuthn passkeys, challenges & CLI claim tokens
├── public/                     # PWA manifest, SVG icons, offline service worker (sw.js)
├── scripts/
│   ├── claim-link.mjs          # Zero-secret CLI claim link generator (uses Wrangler D1)
│   └── generate-magic-link.mjs # HMAC-signed magic link generator
├── src/
│   ├── client/                 # React 19 PWA UI, Firebase SSE hook, passkey client
│   ├── shared/                 # HN API client, diffing, URL parser, keyword matcher, types
│   └── worker/                 # Hono API, auth, D1 queries, poller, WebAuthn, Web Push
└── tests/                      # Vitest suites (shared logic, passkeys, worker routes)
```

## API Reference

### Public Endpoints

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/api/health` | D1 connectivity health check (`{ ok, timestamp }`) |
| `GET` | `/api/vapid-public-key` | Returns base64url VAPID public key for browser PushManager subscription |
| `GET` | `/api/hn/:feed` | Edge-cached (60s) HN feed stories (`top`, `new`, `best`, `ask`, `show`, `job`; `?limit=30`, max 50) |
| `GET` | `/api/me` | Returns current authenticated user (or `null`) and enabled `authMethods` |

### Authentication & Passkeys

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/auth/login`, `/auth/github`, `/auth/github/callback` | Redirect & GitHub OAuth flow |
| `GET` | `/auth/magic?token=...` | Exchanges signed magic-link token for an HMAC session cookie |
| `GET` | `/auth/claim?token=...` | Redeems single-use CLI claim token and redirects to passkey setup |
| `GET`/`POST` | `/auth/logout` | Clears session cookie |
| `POST` | `/api/auth/passkey/register/options`, `/verify` | WebAuthn passkey registration challenge & verification |
| `POST` | `/api/auth/passkey/login/options`, `/verify` | WebAuthn passkey login challenge & verification |
| `GET`/`DELETE` | `/api/auth/passkeys`, `/api/auth/passkeys/:id` | List or revoke registered passkeys (auth required) |

### Watchlists, Events, Push & Admin (Auth Required)

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/api/watched` | Fetch all watched users, items, and keywords |
| `POST`/`DELETE` | `/api/watch/user`, `/api/watch/user/:username` | Add or remove a watched HN user |
| `POST`/`DELETE` | `/api/watch/item`, `/api/watch/item/:id` | Add or remove a watched HN story/comment |
| `POST`/`DELETE` | `/api/watch/keyword`, `/api/watch/keyword/:id` | Add or remove a keyword or domain rule |
| `GET`/`POST`/`DELETE` | `/api/events`, `/api/events/:id`, `/api/events/mark-read` | Query (`?limit=&type=&entityType=&q=`), ingest, mark read, or clear activity events |
| `GET`/`PUT` | `/api/settings/notifications` | Read or update `muted_event_types`, quiet hours, and timezone offset |
| `GET`/`PUT` | `/api/settings/muted-events` | Convenience endpoint for muted event types |
| `GET`/`POST`/`DELETE` | `/api/push/status`, `/api/subscribe` | Inspect, register, or remove browser Web Push subscriptions |
| `POST` | `/api/test-push` | Send a test Web Push notification to all active user subscriptions |
| `POST` | `/api/share` | Web Share Target parser (`{ title, text, url }`) to watch shared HN links |
| `GET` | `/api/admin/status` | Admin-only table counts, last `cron_runs` record, users list, and VAPID/auth status |
| `POST` | `/api/admin/invite-link` | Admin-only signed magic-link generator (`{ userId, username, ttlHours }`) |
| `POST` | `/api/admin/poll` | Admin-only manual watcher poll (`{ dryRun: true \| false }`) |

### Examples

```bash
# Check health
curl https://hn-watcher.dev/api/health

# Fetch top 10 Hacker News stories via edge cache
curl "https://hn-watcher.dev/api/hn/top?limit=10"

# Fetch VAPID public key
curl https://hn-watcher.dev/api/vapid-public-key
```

## CLI Scripts

### Zero-Secret Account Claim Link

Generate a single-use, 15-minute claim URL directly against remote D1 using your authenticated Wrangler session (no secret env vars required):

```bash
npm run claim-link -- <username> [baseUrl] [ttlMinutes]
# Example:
npm run claim-link -- paulkinlan https://hn-watcher.dev 15
```

### Signed Magic Link

Generate an HMAC-signed login URL:

```bash
OAUTH_STATE_ENCRYPTION_KEY="..." npm run magic-link -- <userId> [username] [baseUrl] [ttlHours]
# Example:
OAUTH_STATE_ENCRYPTION_KEY="..." npm run magic-link -- <uuid> paulkinlan https://hn-watcher.dev 24
```

## Configuration

### Worker Secrets

Set via `npx wrangler secret put <NAME>`:

| Secret | Required | Purpose |
| --- | --- | --- |
| `OAUTH_STATE_ENCRYPTION_KEY` | Yes | HMAC-SHA256 signing key for session cookies, OAuth state, and magic links |
| `ADMIN_USER_ID` | Recommended | UUID (`users.id`) granted admin access to `/api/admin/*` |
| `VAPID_KEYS` | Yes (for Push) | JSON `{ "publicKey": <JWK>, "privateKey": <JWK> }` ECDSA P-256 keypair |
| `VAPID_SUBJECT` | Yes (for Push) | `mailto:` or `https:` contact URI for VAPID JWT claims |
| `GITHUB_CLIENT_ID` | Optional | Enables GitHub OAuth sign-in (`/auth/github`) |
| `GITHUB_CLIENT_SECRET` | Optional | GitHub OAuth client secret |
| `CF_ACCESS_TEAM_DOMAIN` | Optional | Enables Cloudflare Access JWT authentication |
| `CF_ACCESS_AUD` | Optional | Cloudflare Access application AUD tag |

## Local Development, Testing & Deployment

```bash
npm install

# Apply D1 migrations locally
npx wrangler d1 migrations apply hn-watcher-db --local

# Local dev server (Vite + Cloudflare Workers)
npm run dev

# Verification
npm run typecheck    # TypeScript check
npm test             # Run Vitest unit & worker tests
npm run cf-typegen   # Regenerate worker-configuration.d.ts
```

### Deployment

```bash
# Apply remote D1 migrations
npx wrangler d1 migrations apply hn-watcher-db --remote

# Build and deploy Worker + static assets
npm run deploy
```

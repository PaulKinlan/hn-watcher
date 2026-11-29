import { Hono } from "hono";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import {
  addPushSubscription,
  addWatchedItem,
  addWatchedKeyword,
  addWatchedUser,
  clearAllActivityEvents,
  consumeClaimToken,
  consumeWebAuthnChallenge,
  createWebAuthnChallenge,
  deleteActivityEvent,
  deletePasskeyForUser,
  getLastCronRun,
  getPasskeyById,
  getPasskeysByUserId,
  getPushSubscriptions,
  getTableCounts,
  getUnreadEventCount,
  getUserById,
  getUserByUsername,
  getUserNotificationSettings,
  getWatchedItems,
  getWatchedKeywords,
  getWatchedUsers,
  insertPasskeyCredential,
  isStillWatchingItem,
  isStillWatchingUser,
  listUsersForAdmin,
  markAllEventsRead,
  removePushSubscription,
  removePushSubscriptionForUser,
  removeWatchedItem,
  removeWatchedKeyword,
  removeWatchedUser,
  updateItemSnapshot,
  updatePasskeyCounter,
  updateUserNotificationSettings,
  updateUserSnapshot,
  addActivityEvent,
} from "./db";
import {
  buildCookieHeader,
  clearCookieHeader,
  completeGitHubOAuthCallback,
  createGitHubAuthorizeRedirect,
  createMagicLinkToken,
  createSessionToken,
  getAuthCapabilities,
  getAuthUser,
  parseCookies,
  rowToAuthUser,
  sanitizeRedirectPath,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  sha256Hex,
  verifyMagicLinkToken,
  type AuthEnv,
} from "./auth";
import { runWatcherPoll, type PollerEnv } from "./poller";
import {
  encodeWebAuthnUserId,
  inferDeviceName,
  parseTransports,
  resolveWebAuthnContext,
  RP_NAME,
  USERNAME_PATTERN,
  WEBAUTHN_CHALLENGE_COOKIE_NAME,
  WEBAUTHN_CHALLENGE_TTL_SECONDS,
} from "./webauthn";
import { base64UrlToBytes, bytesToBase64Url, getVapidPublicKeyBase64Url, sendWebPush } from "./webpush";
import { isWithinQuietHours } from "../shared/diff";
import { fetchFeedStories, fetchItem, fetchUser, HN_FEED_ENDPOINTS, type HNFeedKey } from "../shared/hn-api";
import { parseHNShare } from "../shared/hn-url-parser";
import { inferMatchType, normalizeWatchPattern } from "../shared/keyword-matcher";
import {
  VALID_EVENT_TYPES,
  type AuthUser,
  type EventType,
  type KeywordMatchType,
} from "../shared/types";

export interface WorkerEnv extends AuthEnv, PollerEnv {
  DB: D1Database;
  VAPID_KEYS?: string;
  VAPID_SUBJECT?: string;
  ADMIN_USER_ID?: string;
  OAUTH_STATE_ENCRYPTION_KEY?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
}

const MAX_WATCHED_USERS = 20;
const MAX_WATCHED_ITEMS = 30;
const MAX_WATCHED_KEYWORDS = 25;
const MAX_EVENTS_LIMIT = 100;

const app = new Hono<{ Bindings: WorkerEnv; Variables: { user: AuthUser | null } }>();

function getDefaultCache(): Cache | null {
  try {
    if (typeof caches !== "undefined" && "default" in caches) {
      return (caches as unknown as { default: Cache }).default;
    }
  } catch {
    // Ignore in test environments without Cache API
  }
  return null;
}

// --- Public routes ---
app.get("/api/health", async (c) => {
  try {
    await c.env.DB.prepare("SELECT 1").first();
    return c.json({ ok: true, timestamp: new Date().toISOString() });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : "DB error" }, 500);
  }
});

app.get("/api/vapid-public-key", async (c) => {
  if (!c.env.VAPID_KEYS) {
    return c.json({ error: "VAPID keys not configured" }, 500);
  }
  try {
    const publicKey = await getVapidPublicKeyBase64Url(c.env.VAPID_KEYS);
    return c.json({ publicKey });
  } catch {
    return c.json({ error: "Invalid VAPID keys" }, 500);
  }
});

// Edge-cached HN feed endpoint (60s TTL via caches.default)
app.get("/api/hn/:feed", async (c) => {
  const feedParam = c.req.param("feed");
  if (!(feedParam in HN_FEED_ENDPOINTS)) {
    return c.json({ error: "Unknown feed type" }, 400);
  }
  const feed = feedParam as HNFeedKey;
  const limit = Math.min(Math.max(Number(c.req.query("limit") || 30), 1), 50);

  const cache = getDefaultCache();
  const cacheUrl = new URL(c.req.url);
  cacheUrl.search = `?limit=${limit}`;
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }

  try {
    const items = await fetchFeedStories(feed, limit);
    const body = JSON.stringify({ feed, items, fetchedAt: new Date().toISOString() });
    const response = new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60, s-maxage=60",
      },
    });
    if (cache) {
      c.executionCtx.waitUntil(cache.put(cacheKey, response.clone()));
    }
    return response;
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : "Failed to fetch HN stories" },
      502,
    );
  }
});

// --- Auth routes ---
app.get("/api/me", async (c) => {
  const user = await getAuthUser(c.req.raw, c.env);
  return c.json({
    user,
    authMethods: getAuthCapabilities(c.env),
  });
});

app.get("/auth/login", (c) => {
  const redirectTo = sanitizeRedirectPath(c.req.query("redirect"));
  const provider = c.req.query("provider");
  const caps = getAuthCapabilities(c.env);
  if (provider === "github" || (!caps.magicLink && caps.github)) {
    return c.redirect(`/auth/github?redirect=${encodeURIComponent(redirectTo)}`);
  }
  return c.redirect(`/?login=1&redirect=${encodeURIComponent(redirectTo)}`);
});

app.get("/auth/github", async (c) => {
  try {
    const redirectTo = sanitizeRedirectPath(c.req.query("redirect"));
    const { location, stateCookie } = await createGitHubAuthorizeRedirect(
      c.req.url,
      c.env,
      redirectTo,
    );
    return new Response(null, {
      status: 302,
      headers: {
        Location: location,
        "Set-Cookie": stateCookie,
      },
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "GitHub OAuth unavailable" }, 503);
  }
});

app.get("/auth/github/callback", async (c) => {
  try {
    const { sessionCookie, clearStateCookie, redirectTo } = await completeGitHubOAuthCallback(
      c.req.raw,
      c.env,
    );
    const headers = new Headers({ Location: redirectTo });
    headers.append("Set-Cookie", sessionCookie);
    headers.append("Set-Cookie", clearStateCookie);
    return new Response(null, { status: 302, headers });
  } catch (err) {
    return c.redirect(
      `/?authError=${encodeURIComponent(err instanceof Error ? err.message : "OAuth failed")}`,
    );
  }
});

app.get("/auth/magic", async (c) => {
  const token = c.req.query("token") || "";
  const redirectTo = sanitizeRedirectPath(c.req.query("redirect"));
  if (!c.env.OAUTH_STATE_ENCRYPTION_KEY) {
    return c.json({ error: "Magic link auth is not configured" }, 503);
  }

  const payload = await verifyMagicLinkToken(token, c.env.OAUTH_STATE_ENCRYPTION_KEY);
  if (!payload) {
    return c.redirect("/?authError=Invalid+or+expired+magic+link");
  }

  const existing = await c.env.DB.prepare("SELECT * FROM users WHERE id = ?")
    .bind(payload.uid)
    .first<{ id: string; username: string; avatar_url: string | null; is_admin: number }>();

  let username = existing?.username || payload.username || "watcher";
  let isAdmin = existing?.is_admin === 1 || (Boolean(c.env.ADMIN_USER_ID) && payload.uid === c.env.ADMIN_USER_ID);

  if (!existing) {
    await c.env.DB.prepare(
      "INSERT INTO users (id, username, is_admin) VALUES (?, ?, ?)",
    )
      .bind(payload.uid, username, isAdmin ? 1 : 0)
      .run();
  }

  const sessionToken = await createSessionToken(
    { id: payload.uid, username, auth_method: "magic-link" },
    c.env.OAUTH_STATE_ENCRYPTION_KEY,
  );
  const cookie = buildCookieHeader(SESSION_COOKIE_NAME, sessionToken, c.req.url, 30 * 24 * 3600);
  return new Response(null, {
    status: 302,
    headers: {
      Location: redirectTo,
      "Set-Cookie": cookie,
    },
  });
});

async function handleLogout(request: Request): Promise<Response> {
  const cookie = clearCookieHeader(SESSION_COOKIE_NAME, request.url);
  if (request.headers.get("Accept")?.includes("application/json")) {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": cookie,
      },
    });
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: "/",
      "Set-Cookie": cookie,
    },
  });
}

app.post("/auth/logout", (c) => handleLogout(c.req.raw));
app.get("/auth/logout", (c) => handleLogout(c.req.raw));

// --- Zero-secret CLI Claim link ---
app.get("/auth/claim", async (c) => {
  const token = c.req.query("token") || "";
  if (!token) {
    return c.redirect("/?authError=Invalid+or+expired+claim+link");
  }
  if (!c.env.OAUTH_STATE_ENCRYPTION_KEY) {
    return c.json({ error: "Session signing key not configured" }, 503);
  }

  const tokenHash = await sha256Hex(token);
  const claimed = await consumeClaimToken(c.env.DB, tokenHash);
  if (!claimed) {
    return c.redirect("/?authError=Invalid+or+expired+claim+link");
  }

  const userRow = await getUserById(c.env.DB, claimed.user_id);
  if (!userRow) {
    return c.redirect("/?authError=Account+not+found");
  }

  const sessionToken = await createSessionToken(
    { id: userRow.id, username: userRow.username, auth_method: "claim" },
    c.env.OAUTH_STATE_ENCRYPTION_KEY,
  );
  const cookie = buildCookieHeader(
    SESSION_COOKIE_NAME,
    sessionToken,
    c.req.url,
    SESSION_TTL_SECONDS,
  );
  const redirectTo = sanitizeRedirectPath(claimed.redirect_to || "/?setupPasskey=1");

  return new Response(null, {
    status: 302,
    headers: {
      Location: redirectTo,
      "Set-Cookie": cookie,
    },
  });
});

// --- Passkey (WebAuthn) routes ---
function extractChallengeId(request: Request, bodyChallengeId: unknown): string | null {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const cookieId = cookies[WEBAUTHN_CHALLENGE_COOKIE_NAME] || undefined;
  const bodyId =
    typeof bodyChallengeId === "string" && bodyChallengeId.trim()
      ? bodyChallengeId.trim()
      : undefined;
  if (cookieId && bodyId && cookieId !== bodyId) return null;
  return cookieId || bodyId || null;
}

app.post("/api/auth/passkey/register/options", async (c) => {
  const ctx = resolveWebAuthnContext(c.req.url);
  if (!ctx) {
    return c.json({ error: "Unsupported WebAuthn origin" }, 400);
  }

  const authUser = await getAuthUser(c.req.raw, c.env);
  const body = await c.req.json<{ username?: string }>().catch(() => ({ username: undefined }));
  const nowSeconds = Math.floor(Date.now() / 1000);
  const challengeId = crypto.randomUUID();

  if (authUser) {
    const existingCreds = await getPasskeysByUserId(c.env.DB, authUser.id);
    const userID = await encodeWebAuthnUserId(authUser.id);
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: ctx.rpID,
      userName: authUser.username,
      userDisplayName: authUser.username,
      userID,
      attestationType: "none",
      excludeCredentials: existingCreds.map((cred) => ({
        id: cred.id,
        transports: parseTransports(cred.transports),
      })),
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "preferred",
      },
    });

    await createWebAuthnChallenge(
      c.env.DB,
      {
        id: challengeId,
        challenge: options.challenge,
        userId: authUser.id,
        username: authUser.username,
        kind: "register",
        rpId: ctx.rpID,
        origin: ctx.origin,
        expiresAt: nowSeconds + WEBAUTHN_CHALLENGE_TTL_SECONDS,
      },
      nowSeconds,
    );

    const challengeCookie = buildCookieHeader(
      WEBAUTHN_CHALLENGE_COOKIE_NAME,
      challengeId,
      c.req.url,
      WEBAUTHN_CHALLENGE_TTL_SECONDS,
    );
    return c.json({ ...options, challengeId }, 200, { "Set-Cookie": challengeCookie });
  }

  const username = typeof body.username === "string" ? body.username.trim() : "";
  if (!USERNAME_PATTERN.test(username)) {
    return c.json(
      { error: "Username must be 2-32 characters (letters, numbers, _ or -)" },
      400,
    );
  }

  const existingUser = await getUserByUsername(c.env.DB, username);
  if (existingUser) {
    return c.json(
      { error: "Username already exists. Sign in to add a passkey to an existing account." },
      409,
    );
  }

  const newUserId = crypto.randomUUID();
  const userID = await encodeWebAuthnUserId(newUserId);
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: ctx.rpID,
    userName: username,
    userDisplayName: username,
    userID,
    attestationType: "none",
    authenticatorSelection: {
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "preferred",
    },
  });

  await createWebAuthnChallenge(
    c.env.DB,
    {
      id: challengeId,
      challenge: options.challenge,
      userId: newUserId,
      username,
      kind: "register",
      rpId: ctx.rpID,
      origin: ctx.origin,
      expiresAt: nowSeconds + WEBAUTHN_CHALLENGE_TTL_SECONDS,
    },
    nowSeconds,
  );

  const challengeCookie = buildCookieHeader(
    WEBAUTHN_CHALLENGE_COOKIE_NAME,
    challengeId,
    c.req.url,
    WEBAUTHN_CHALLENGE_TTL_SECONDS,
  );
  return c.json({ ...options, challengeId }, 200, { "Set-Cookie": challengeCookie });
});

app.post("/api/auth/passkey/register/verify", async (c) => {
  const ctx = resolveWebAuthnContext(c.req.url);
  if (!ctx) {
    return c.json({ error: "Unsupported WebAuthn origin" }, 400);
  }
  if (!c.env.OAUTH_STATE_ENCRYPTION_KEY) {
    return c.json({ error: "Session signing key not configured" }, 503);
  }

  const clearChallengeCookie = clearCookieHeader(WEBAUTHN_CHALLENGE_COOKIE_NAME, c.req.url);
  const body = await c.req
    .json<{ response?: RegistrationResponseJSON; challengeId?: string; deviceName?: string }>()
    .catch(() => ({ response: undefined, challengeId: undefined, deviceName: undefined }));

  const challengeId = extractChallengeId(c.req.raw, body.challengeId);
  if (!challengeId || !body.response || typeof body.response !== "object") {
    return c.json({ error: "Invalid registration payload" }, 400, {
      "Set-Cookie": clearChallengeCookie,
    });
  }

  const challenge = await consumeWebAuthnChallenge(c.env.DB, {
    id: challengeId,
    kind: "register",
    rpId: ctx.rpID,
    origin: ctx.origin,
  });
  if (!challenge || !challenge.user_id || !challenge.username) {
    return c.json({ error: "Invalid or expired registration challenge" }, 400, {
      "Set-Cookie": clearChallengeCookie,
    });
  }

  const authUser = await getAuthUser(c.req.raw, c.env);
  const existingUser = await getUserById(c.env.DB, challenge.user_id);

  if (existingUser) {
    if (!authUser || authUser.id !== existingUser.id) {
      return c.json({ error: "Authentication mismatch for passkey registration" }, 403, {
        "Set-Cookie": clearChallengeCookie,
      });
    }
  } else {
    if (authUser) {
      return c.json({ error: "Sign out before creating a new account" }, 409, {
        "Set-Cookie": clearChallengeCookie,
      });
    }
    const collision = await getUserByUsername(c.env.DB, challenge.username);
    if (collision) {
      return c.json({ error: "Username already exists" }, 409, {
        "Set-Cookie": clearChallengeCookie,
      });
    }
  }

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: ctx.origin,
      expectedRPID: ctx.rpID,
      requireUserVerification: false,
    });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : "Passkey verification failed" },
      400,
      { "Set-Cookie": clearChallengeCookie },
    );
  }

  if (!verification.verified || !verification.registrationInfo) {
    return c.json({ error: "Passkey verification failed" }, 400, {
      "Set-Cookie": clearChallengeCookie,
    });
  }

  const { credential } = verification.registrationInfo;
  const duplicateCred = await getPasskeyById(c.env.DB, credential.id);
  if (duplicateCred) {
    return c.json({ error: "This passkey is already registered" }, 409, {
      "Set-Cookie": clearChallengeCookie,
    });
  }

  if (!existingUser) {
    const isAdmin = Boolean(c.env.ADMIN_USER_ID && challenge.user_id === c.env.ADMIN_USER_ID);
    await c.env.DB.prepare("INSERT INTO users (id, username, is_admin) VALUES (?, ?, ?)")
      .bind(challenge.user_id, challenge.username, isAdmin ? 1 : 0)
      .run();
  }

  await insertPasskeyCredential(c.env.DB, {
    id: credential.id,
    userId: challenge.user_id,
    publicKey: bytesToBase64Url(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports ? JSON.stringify(credential.transports) : null,
    deviceName: inferDeviceName(c.req.header("User-Agent"), body.deviceName),
  });

  const userRow = await getUserById(c.env.DB, challenge.user_id);
  if (!userRow) {
    return c.json({ error: "Failed to load account after registration" }, 500, {
      "Set-Cookie": clearChallengeCookie,
    });
  }

  const signedInUser = rowToAuthUser(userRow, "passkey", c.env.ADMIN_USER_ID);
  const sessionToken = await createSessionToken(signedInUser, c.env.OAUTH_STATE_ENCRYPTION_KEY);
  const sessionCookie = buildCookieHeader(
    SESSION_COOKIE_NAME,
    sessionToken,
    c.req.url,
    SESSION_TTL_SECONDS,
  );

  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
  headers.append("Set-Cookie", sessionCookie);
  headers.append("Set-Cookie", clearChallengeCookie);

  return new Response(
    JSON.stringify({ ok: true, user: signedInUser, credentialId: credential.id }),
    { status: 200, headers },
  );
});

app.post("/api/auth/passkey/login/options", async (c) => {
  const ctx = resolveWebAuthnContext(c.req.url);
  if (!ctx) {
    return c.json({ error: "Unsupported WebAuthn origin" }, 400);
  }

  const body = await c.req.json<{ username?: string }>().catch(() => ({ username: undefined }));
  const username = typeof body.username === "string" ? body.username.trim() : "";

  let allowCredentials:
    | Array<{ id: string; transports?: ReturnType<typeof parseTransports> }>
    | undefined;
  let targetUserId: string | null = null;

  if (username) {
    const userRow = await getUserByUsername(c.env.DB, username);
    if (userRow) {
      targetUserId = userRow.id;
      const creds = await getPasskeysByUserId(c.env.DB, userRow.id);
      if (creds.length > 0) {
        allowCredentials = creds.map((cred) => ({
          id: cred.id,
          transports: parseTransports(cred.transports),
        }));
      }
    }
  }

  const options = await generateAuthenticationOptions({
    rpID: ctx.rpID,
    allowCredentials: allowCredentials ?? [],
    userVerification: "preferred",
  });

  const nowSeconds = Math.floor(Date.now() / 1000);
  const challengeId = crypto.randomUUID();
  await createWebAuthnChallenge(
    c.env.DB,
    {
      id: challengeId,
      challenge: options.challenge,
      userId: targetUserId,
      username: username || null,
      kind: "login",
      rpId: ctx.rpID,
      origin: ctx.origin,
      expiresAt: nowSeconds + WEBAUTHN_CHALLENGE_TTL_SECONDS,
    },
    nowSeconds,
  );

  const challengeCookie = buildCookieHeader(
    WEBAUTHN_CHALLENGE_COOKIE_NAME,
    challengeId,
    c.req.url,
    WEBAUTHN_CHALLENGE_TTL_SECONDS,
  );
  return c.json({ ...options, challengeId }, 200, { "Set-Cookie": challengeCookie });
});

app.post("/api/auth/passkey/login/verify", async (c) => {
  const ctx = resolveWebAuthnContext(c.req.url);
  if (!ctx) {
    return c.json({ error: "Unsupported WebAuthn origin" }, 400);
  }
  if (!c.env.OAUTH_STATE_ENCRYPTION_KEY) {
    return c.json({ error: "Session signing key not configured" }, 503);
  }

  const clearChallengeCookie = clearCookieHeader(WEBAUTHN_CHALLENGE_COOKIE_NAME, c.req.url);
  const body = await c.req
    .json<{ response?: AuthenticationResponseJSON; challengeId?: string }>()
    .catch(() => ({ response: undefined, challengeId: undefined }));

  const challengeId = extractChallengeId(c.req.raw, body.challengeId);
  if (!challengeId || !body.response || typeof body.response !== "object" || !body.response.id) {
    return c.json({ error: "Invalid passkey login payload" }, 400, {
      "Set-Cookie": clearChallengeCookie,
    });
  }

  const challenge = await consumeWebAuthnChallenge(c.env.DB, {
    id: challengeId,
    kind: "login",
    rpId: ctx.rpID,
    origin: ctx.origin,
  });
  if (!challenge) {
    return c.json({ error: "Invalid or expired passkey login challenge" }, 400, {
      "Set-Cookie": clearChallengeCookie,
    });
  }

  const cred = await getPasskeyById(c.env.DB, body.response.id);
  if (!cred) {
    return c.json({ error: "Passkey not recognized" }, 404, {
      "Set-Cookie": clearChallengeCookie,
    });
  }

  const userRow = await getUserById(c.env.DB, cred.user_id);
  if (!userRow) {
    return c.json({ error: "Account not found" }, 404, {
      "Set-Cookie": clearChallengeCookie,
    });
  }

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: ctx.origin,
      expectedRPID: ctx.rpID,
      credential: {
        id: cred.id,
        publicKey: base64UrlToBytes(cred.public_key),
        counter: cred.counter,
        transports: parseTransports(cred.transports),
      },
      requireUserVerification: false,
    });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : "Passkey authentication failed" },
      401,
      { "Set-Cookie": clearChallengeCookie },
    );
  }

  if (!verification.verified) {
    return c.json({ error: "Passkey authentication failed" }, 401, {
      "Set-Cookie": clearChallengeCookie,
    });
  }

  await updatePasskeyCounter(c.env.DB, cred.id, verification.authenticationInfo.newCounter);

  const signedInUser = rowToAuthUser(userRow, "passkey", c.env.ADMIN_USER_ID);
  const sessionToken = await createSessionToken(signedInUser, c.env.OAUTH_STATE_ENCRYPTION_KEY);
  const sessionCookie = buildCookieHeader(
    SESSION_COOKIE_NAME,
    sessionToken,
    c.req.url,
    SESSION_TTL_SECONDS,
  );

  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
  headers.append("Set-Cookie", sessionCookie);
  headers.append("Set-Cookie", clearChallengeCookie);

  return new Response(JSON.stringify({ ok: true, user: signedInUser }), { status: 200, headers });
});

app.get("/api/auth/passkeys", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);

  const rows = await getPasskeysByUserId(c.env.DB, user.id);
  return c.json({
    passkeys: rows.map((r) => ({
      id: r.id,
      device_name: r.device_name,
      transports: parseTransports(r.transports),
      created_at: r.created_at,
      last_used_at: r.last_used_at,
    })),
  });
});

app.delete("/api/auth/passkeys/:id", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);

  const id = c.req.param("id");
  if (!id) return c.json({ error: "Passkey ID required" }, 400);

  const deleted = await deletePasskeyForUser(c.env.DB, user.id, id);
  if (!deleted) return c.json({ error: "Passkey not found" }, 404);
  return c.json({ ok: true });
});

// --- Require auth helper ---
async function requireUser(c: { req: { raw: Request }; env: WorkerEnv }): Promise<AuthUser | null> {
  return getAuthUser(c.req.raw, c.env);
}

// --- Watched entities ---
app.get("/api/watched", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const [users, items, keywords] = await Promise.all([
    getWatchedUsers(c.env.DB, user.id),
    getWatchedItems(c.env.DB, user.id),
    getWatchedKeywords(c.env.DB, user.id),
  ]);
  return c.json({ users, items, keywords });
});

app.post("/api/watch/user", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const body = await c.req.json<{ username?: string }>().catch(() => ({ username: undefined }));
  const username = body.username;
  if (!username || typeof username !== "string") return c.json({ error: "username required" }, 400);
  const trimmed = username.trim().slice(0, 50);
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) return c.json({ error: "Invalid username format" }, 400);

  const existing = await getWatchedUsers(c.env.DB, user.id);
  if (existing.some((w) => w.username.toLowerCase() === trimmed.toLowerCase())) {
    return c.json({ ok: true, alreadyWatched: true });
  }
  if (existing.length >= MAX_WATCHED_USERS) {
    return c.json({ error: `Maximum ${MAX_WATCHED_USERS} watched users reached` }, 400);
  }

  const hnUser = await fetchUser(trimmed);
  if (!hnUser) return c.json({ error: "HN user not found" }, 404);

  await addWatchedUser(c.env.DB, user.id, hnUser.id);
  await updateUserSnapshot(
    c.env.DB,
    user.id,
    hnUser.id,
    hnUser.karma,
    (hnUser.submitted || []).slice(0, 50),
    hnUser.about || "",
    JSON.stringify(hnUser),
  );
  return c.json({ ok: true, username: hnUser.id, karma: hnUser.karma });
});

app.delete("/api/watch/user/:username", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  await removeWatchedUser(c.env.DB, user.id, c.req.param("username"));
  return c.json({ ok: true });
});

app.post("/api/watch/item", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const body = await c.req.json<{ itemId?: number | string }>().catch(() => ({ itemId: undefined }));
  const id = Number(body.itemId);
  if (!id || Number.isNaN(id) || id < 1 || id > 999_999_999) {
    return c.json({ error: "Invalid item ID" }, 400);
  }

  const existing = await getWatchedItems(c.env.DB, user.id);
  if (existing.some((w) => w.item_id === id)) {
    return c.json({ ok: true, alreadyWatched: true });
  }
  if (existing.length >= MAX_WATCHED_ITEMS) {
    return c.json({ error: `Maximum ${MAX_WATCHED_ITEMS} watched items reached` }, 400);
  }

  const item = await fetchItem(id);
  if (!item) return c.json({ error: "HN item not found" }, 404);

  const title = item.title || `${item.type} by ${item.by || "unknown"}`;
  await addWatchedItem(c.env.DB, user.id, id, item.type, title);
  await updateItemSnapshot(
    c.env.DB,
    user.id,
    id,
    item.score || 0,
    item.descendants || 0,
    item.text || "",
    item.kids || [],
    JSON.stringify(item),
  );
  return c.json({ ok: true, itemId: id, title });
});

app.delete("/api/watch/item/:id", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const id = Number(c.req.param("id"));
  if (!id || Number.isNaN(id)) return c.json({ error: "Invalid item ID" }, 400);
  await removeWatchedItem(c.env.DB, user.id, id);
  return c.json({ ok: true });
});

app.post("/api/watch/keyword", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const body = await c.req
    .json<{ pattern?: string; matchType?: KeywordMatchType }>()
    .catch(() => ({ pattern: undefined, matchType: undefined }));

  const rawPattern = typeof body.pattern === "string" ? body.pattern.trim() : "";
  if (!rawPattern || rawPattern.length < 2 || rawPattern.length > 80) {
    return c.json({ error: "Pattern must be between 2 and 80 characters" }, 400);
  }

  const matchType: KeywordMatchType =
    body.matchType === "keyword" || body.matchType === "domain"
      ? body.matchType
      : inferMatchType(rawPattern);

  const normalized = normalizeWatchPattern(rawPattern, matchType);
  if (!normalized || normalized.length < 2) {
    return c.json({ error: "Invalid watch pattern" }, 400);
  }

  const existing = await getWatchedKeywords(c.env.DB, user.id);
  if (existing.length >= MAX_WATCHED_KEYWORDS) {
    return c.json({ error: `Maximum ${MAX_WATCHED_KEYWORDS} watched keywords reached` }, 400);
  }

  const created = await addWatchedKeyword(c.env.DB, user.id, normalized, matchType);
  return c.json({ ok: true, keyword: created });
});

app.delete("/api/watch/keyword/:id", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const id = Number(c.req.param("id"));
  if (!id || Number.isNaN(id)) return c.json({ error: "Invalid keyword ID" }, 400);
  await removeWatchedKeyword(c.env.DB, user.id, id);
  return c.json({ ok: true });
});

// --- Activity events & unread tracking ---
app.get("/api/events", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);

  const limit = Math.min(Math.max(Number(c.req.query("limit") || 50), 1), MAX_EVENTS_LIMIT);
  const eventType = c.req.query("type");
  const entityType = c.req.query("entityType");
  const query = c.req.query("q")?.trim() || "";

  const conditions = ["user_id = ?"];
  const bindings: unknown[] = [user.id];

  if (eventType && (VALID_EVENT_TYPES as readonly string[]).includes(eventType)) {
    conditions.push("event_type = ?");
    bindings.push(eventType);
  }
  if (entityType && (entityType === "user" || entityType === "item" || entityType === "keyword")) {
    conditions.push("entity_type = ?");
    bindings.push(entityType);
  }
  if (query) {
    conditions.push("(entity_id LIKE ? OR event_data LIKE ?)");
    const like = `%${query}%`;
    bindings.push(like, like);
  }

  bindings.push(limit);
  const sql = `SELECT * FROM activity_events WHERE ${conditions.join(" AND ")} ORDER BY id DESC LIMIT ?`;
  const [{ results }, unreadCount, settings] = await Promise.all([
    c.env.DB.prepare(sql).bind(...bindings).all(),
    getUnreadEventCount(c.env.DB, user.id),
    getUserNotificationSettings(c.env.DB, user.id),
  ]);

  return c.json({
    events: results,
    unreadCount,
    lastReadEventId: settings.last_read_event_id,
  });
});

app.post("/api/events/mark-read", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const lastReadEventId = await markAllEventsRead(c.env.DB, user.id);
  return c.json({ ok: true, lastReadEventId, unreadCount: 0 });
});

app.post("/api/events", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);

  const body = await c.req.json<{
    entity_type?: string;
    entity_id?: string | number;
    event_type?: string;
    event_data?: Record<string, unknown>;
    dedup_key?: string;
    notification?: { title?: string; body?: string; url?: string };
  }>();

  const { entity_type, entity_id, event_type, event_data, dedup_key, notification } = body;
  if (!entity_type || !entity_id || !event_type) {
    return c.json({ error: "Missing required fields" }, 400);
  }
  if (entity_type !== "user" && entity_type !== "item") {
    return c.json({ error: "Invalid entity_type" }, 400);
  }
  if (!(VALID_EVENT_TYPES as readonly string[]).includes(event_type)) {
    return c.json({ error: "Invalid event_type" }, 400);
  }

  const entityIdStr = String(entity_id);
  if (entity_type === "user") {
    const watching = await isStillWatchingUser(c.env.DB, user.id, entityIdStr);
    if (!watching) return c.json({ error: "Not watching this user" }, 403);
  } else {
    const watching = await isStillWatchingItem(c.env.DB, user.id, Number(entity_id));
    if (!watching) return c.json({ error: "Not watching this item" }, 403);
  }

  const safeData: Record<string, unknown> = {};
  if (event_data && typeof event_data === "object") {
    for (const [k, v] of Object.entries(event_data)) {
      if (typeof v === "string") safeData[k] = v.slice(0, 500);
      else if (typeof v === "number" || typeof v === "boolean") safeData[k] = v;
      else if (Array.isArray(v)) safeData[k] = v.slice(0, 10);
    }
  }

  const inserted = await addActivityEvent(
    c.env.DB,
    user.id,
    entity_type,
    entityIdStr,
    event_type as EventType,
    safeData,
    typeof dedup_key === "string" && dedup_key ? dedup_key.slice(0, 160) : null,
  );

  if (inserted && notification && typeof notification === "object" && c.env.VAPID_KEYS && c.env.VAPID_SUBJECT) {
    const settings = await getUserNotificationSettings(c.env.DB, user.id);
    const isMuted = settings.muted_event_types.includes(event_type as EventType);
    if (!isMuted && !isWithinQuietHours(settings)) {
      const subscriptions = await getPushSubscriptions(c.env.DB, user.id);
      const payloadJson = JSON.stringify({
        title: String(notification.title || "HN Watcher").slice(0, 100),
        body: String(notification.body || "").slice(0, 200),
        url:
          typeof notification.url === "string" && notification.url.startsWith("https://")
            ? notification.url
            : "/",
        tag: `${entity_type}:${entityIdStr}:${event_type}`,
      });
      c.executionCtx.waitUntil(
        Promise.all(
          subscriptions.map(async (sub) => {
            try {
              const res = await sendWebPush(
                { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
                payloadJson,
                c.env.VAPID_KEYS!,
                c.env.VAPID_SUBJECT!,
              );
              if (res.stale) await removePushSubscription(c.env.DB, sub.endpoint);
            } catch {
              // Ignore transient push errors on live SSE path
            }
          }),
        ),
      );
    }
  }

  return c.json({ ok: true, inserted });
});

app.delete("/api/events/:id", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const eventId = Number(c.req.param("id"));
  if (!eventId || Number.isNaN(eventId)) return c.json({ error: "Invalid event ID" }, 400);
  await deleteActivityEvent(c.env.DB, user.id, eventId);
  return c.json({ ok: true });
});

app.delete("/api/events", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  await clearAllActivityEvents(c.env.DB, user.id);
  return c.json({ ok: true });
});

// --- Notification settings (muted event types + quiet hours) ---
app.get("/api/settings/notifications", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const settings = await getUserNotificationSettings(c.env.DB, user.id);
  return c.json({ settings });
});

app.put("/api/settings/notifications", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const body = await c.req.json<{
    muted_event_types?: string[];
    quiet_hours_enabled?: boolean;
    quiet_start_hour?: number;
    quiet_end_hour?: number;
    timezone_offset_minutes?: number;
  }>();

  const patch: Parameters<typeof updateUserNotificationSettings>[2] = {};
  if (Array.isArray(body.muted_event_types)) {
    patch.muted_event_types = body.muted_event_types.filter((t): t is EventType =>
      (VALID_EVENT_TYPES as readonly string[]).includes(t),
    );
  }
  if (typeof body.quiet_hours_enabled === "boolean") {
    patch.quiet_hours_enabled = body.quiet_hours_enabled;
  }
  if (typeof body.quiet_start_hour === "number" && Number.isFinite(body.quiet_start_hour)) {
    patch.quiet_start_hour = body.quiet_start_hour;
  }
  if (typeof body.quiet_end_hour === "number" && Number.isFinite(body.quiet_end_hour)) {
    patch.quiet_end_hour = body.quiet_end_hour;
  }
  if (typeof body.timezone_offset_minutes === "number" && Number.isFinite(body.timezone_offset_minutes)) {
    patch.timezone_offset_minutes = body.timezone_offset_minutes;
  }

  const settings = await updateUserNotificationSettings(c.env.DB, user.id, patch);
  return c.json({ settings });
});

// Legacy muted-events endpoints kept for convenience
app.get("/api/settings/muted-events", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const settings = await getUserNotificationSettings(c.env.DB, user.id);
  return c.json({ muted: settings.muted_event_types });
});

app.put("/api/settings/muted-events", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const { muted } = await c.req.json<{ muted: string[] }>();
  if (!Array.isArray(muted)) return c.json({ error: "muted must be an array" }, 400);
  const filtered = muted.filter((t): t is EventType =>
    (VALID_EVENT_TYPES as readonly string[]).includes(t),
  );
  const updated = await updateUserNotificationSettings(c.env.DB, user.id, {
    muted_event_types: filtered,
  });
  return c.json({ muted: updated.muted_event_types });
});

// --- Push subscriptions ---
app.get("/api/push/status", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const subs = await getPushSubscriptions(c.env.DB, user.id);
  return c.json({ subscriptionCount: subs.length });
});

app.post("/api/subscribe", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const sub = await c.req.json<{ endpoint?: string; keys?: { p256dh?: string; auth?: string } }>();
  if (!sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) {
    return c.json({ error: "Invalid subscription" }, 400);
  }
  try {
    const endpointUrl = new URL(sub.endpoint);
    if (endpointUrl.protocol !== "https:") {
      return c.json({ error: "Invalid endpoint protocol" }, 400);
    }
  } catch {
    return c.json({ error: "Invalid endpoint URL" }, 400);
  }

  await addPushSubscription(c.env.DB, user.id, sub.endpoint, sub.keys.p256dh, sub.keys.auth);
  return c.json({ ok: true });
});

app.delete("/api/subscribe", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const { endpoint } = await c.req.json<{ endpoint?: string }>().catch(() => ({ endpoint: undefined }));
  if (endpoint) await removePushSubscriptionForUser(c.env.DB, user.id, endpoint);
  return c.json({ ok: true });
});

app.post("/api/test-push", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  if (!c.env.VAPID_KEYS || !c.env.VAPID_SUBJECT) {
    return c.json({ error: "VAPID secrets are not configured" }, 500);
  }

  const subs = await getPushSubscriptions(c.env.DB, user.id);
  if (subs.length === 0) {
    return c.json({ error: "No push subscriptions registered for your account" }, 400);
  }

  const payloadJson = JSON.stringify({
    title: "🔶 HN Watcher Test",
    body: "Push notifications are working on Cloudflare Workers!",
    url: "/",
    tag: "hn-watcher-test",
  });

  let sent = 0;
  let staleRemoved = 0;
  const errors: string[] = [];

  for (const sub of subs) {
    try {
      const res = await sendWebPush(
        { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
        payloadJson,
        c.env.VAPID_KEYS,
        c.env.VAPID_SUBJECT,
      );
      if (res.ok) sent++;
      else if (res.stale) {
        await removePushSubscription(c.env.DB, sub.endpoint);
        staleRemoved++;
      } else if (res.error) {
        errors.push(res.error);
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (sent === 0 && errors.length > 0) {
    return c.json({ ok: false, sent, staleRemoved, error: errors[0], errors }, 502);
  }
  return c.json({ ok: true, sent, staleRemoved, errors });
});

// --- Web Share Target ---
app.post("/api/share", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);

  const { title, text, url } = await c.req.json<{
    title?: string;
    text?: string;
    url?: string;
  }>();
  const parsed = parseHNShare(url, title, text);

  if (parsed.length === 0 || (parsed.length === 1 && parsed[0].type === "unknown")) {
    return c.json({
      results: parsed.map((p) => ({ type: p.type, status: "error", error: "No HN entity found" })),
    });
  }

  const results: Array<Record<string, unknown>> = [];
  for (const entity of parsed) {
    if (entity.type === "item" && entity.itemId) {
      const existing = await getWatchedItems(c.env.DB, user.id);
      if (existing.some((w) => w.item_id === entity.itemId)) {
        const item = await fetchItem(entity.itemId);
        results.push({
          type: "item",
          itemId: entity.itemId,
          title: item?.title || `Item #${entity.itemId}`,
          itemType: item?.type,
          by: item?.by,
          status: "already_watched",
        });
        continue;
      }
      if (existing.length >= MAX_WATCHED_ITEMS) {
        results.push({
          type: "item",
          itemId: entity.itemId,
          status: "error",
          error: `Maximum ${MAX_WATCHED_ITEMS} watched items reached`,
        });
        continue;
      }
      const item = await fetchItem(entity.itemId);
      if (!item) {
        results.push({ type: "item", itemId: entity.itemId, status: "error", error: "HN item not found" });
        continue;
      }
      const itemTitle = item.title || `${item.type} by ${item.by || "unknown"}`;
      await addWatchedItem(c.env.DB, user.id, item.id, item.type, itemTitle);
      await updateItemSnapshot(
        c.env.DB,
        user.id,
        item.id,
        item.score || 0,
        item.descendants || 0,
        item.text || "",
        item.kids || [],
        JSON.stringify(item),
      );
      results.push({
        type: "item",
        itemId: item.id,
        title: itemTitle,
        itemType: item.type,
        by: item.by,
        status: "watched",
      });
    } else if (entity.type === "user" && entity.username) {
      const existing = await getWatchedUsers(c.env.DB, user.id);
      if (existing.some((w) => w.username.toLowerCase() === entity.username!.toLowerCase())) {
        const hnUser = await fetchUser(entity.username);
        results.push({
          type: "user",
          username: entity.username,
          karma: hnUser?.karma,
          status: "already_watched",
        });
        continue;
      }
      if (existing.length >= MAX_WATCHED_USERS) {
        results.push({
          type: "user",
          username: entity.username,
          status: "error",
          error: `Maximum ${MAX_WATCHED_USERS} watched users reached`,
        });
        continue;
      }
      const hnUser = await fetchUser(entity.username);
      if (!hnUser) {
        results.push({ type: "user", username: entity.username, status: "error", error: "HN user not found" });
        continue;
      }
      await addWatchedUser(c.env.DB, user.id, hnUser.id);
      await updateUserSnapshot(
        c.env.DB,
        user.id,
        hnUser.id,
        hnUser.karma,
        (hnUser.submitted || []).slice(0, 50),
        hnUser.about || "",
        JSON.stringify(hnUser),
      );
      results.push({
        type: "user",
        username: hnUser.id,
        karma: hnUser.karma,
        status: "watched",
      });
    } else {
      results.push({ type: "unknown", status: "error", error: "Not a recognized HN URL" });
    }
  }

  return c.json({ results });
});

// --- Admin endpoints ---
app.get("/api/admin/status", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  if (!user.is_admin) return c.json({ error: "Forbidden" }, 403);

  const [counts, lastCronRun, users] = await Promise.all([
    getTableCounts(c.env.DB),
    getLastCronRun(c.env.DB),
    listUsersForAdmin(c.env.DB),
  ]);

  return c.json({
    counts,
    lastCronRun,
    users,
    vapidConfigured: Boolean(c.env.VAPID_KEYS && c.env.VAPID_SUBJECT),
    vapidSubjectConfigured: Boolean(
      c.env.VAPID_SUBJECT && c.env.VAPID_SUBJECT !== "mailto:test@example.com",
    ),
    authMethods: getAuthCapabilities(c.env),
  });
});

app.post("/api/admin/invite-link", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  if (!user.is_admin) return c.json({ error: "Forbidden" }, 403);
  if (!c.env.OAUTH_STATE_ENCRYPTION_KEY) {
    return c.json({ error: "OAUTH_STATE_ENCRYPTION_KEY is not configured" }, 503);
  }

  const body = await c.req
    .json<{ userId?: string; username?: string; ttlHours?: number }>()
    .catch(() => ({ userId: undefined, username: undefined, ttlHours: undefined }));

  const rawUserId = typeof body.userId === "string" ? body.userId.trim() : "";
  const rawUsername = typeof body.username === "string" ? body.username.trim() : "";

  let targetUserId = rawUserId;
  let targetUsername = rawUsername;

  if (rawUserId) {
    const existing = await getUserById(c.env.DB, rawUserId);
    if (existing) {
      targetUserId = existing.id;
      targetUsername = rawUsername || existing.username;
    } else if (!USERNAME_PATTERN.test(rawUsername)) {
      return c.json(
        { error: "Username (2-32 chars, letters/numbers/_/-) is required for a new user ID" },
        400,
      );
    }
  } else if (rawUsername) {
    const existing = await getUserByUsername(c.env.DB, rawUsername);
    if (existing) {
      targetUserId = existing.id;
      targetUsername = existing.username;
    } else if (!USERNAME_PATTERN.test(rawUsername)) {
      return c.json(
        { error: "Username must be 2-32 characters (letters, numbers, _ or -)" },
        400,
      );
    } else {
      targetUserId = crypto.randomUUID();
      targetUsername = rawUsername;
    }
  } else {
    return c.json({ error: "Select or enter a userId or username" }, 400);
  }

  const ttlHours = Math.min(168, Math.max(1, Math.round(Number(body.ttlHours ?? 24) || 24)));
  const token = await createMagicLinkToken(
    targetUserId,
    targetUsername,
    c.env.OAUTH_STATE_ENCRYPTION_KEY,
    ttlHours * 3600,
  );
  const origin = new URL(c.req.url).origin;
  const url = `${origin}/auth/magic?token=${encodeURIComponent(token)}`;

  return c.json({
    ok: true,
    url,
    userId: targetUserId,
    username: targetUsername,
    ttlHours,
  });
});

app.post("/api/admin/poll", async (c) => {
  const user = await requireUser(c);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  if (!user.is_admin) return c.json({ error: "Forbidden" }, 403);

  const body = await c.req.json<{ dryRun?: boolean }>().catch(() => ({ dryRun: true }));
  const dryRun = body.dryRun !== false;
  const result = await runWatcherPoll(c.env, { dryRun });
  return c.json(result);
});

app.all("/api/*", (c) => c.json({ error: "API route not found" }, 404));

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: WorkerEnv, ctx: ExecutionContext) {
    ctx.waitUntil(runWatcherPoll(env, { dryRun: false }));
  },
} satisfies ExportedHandler<WorkerEnv>;

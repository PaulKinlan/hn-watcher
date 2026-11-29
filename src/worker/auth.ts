import {
  getUserByEmail,
  getUserByGithubId,
  getUserById,
  upsertUser,
  type UserRow,
} from "./db";
import type { AuthCapabilities, AuthUser } from "../shared/types";
import { base64UrlToBytes, bytesToBase64Url } from "./webpush";

export interface AuthEnv {
  DB: D1Database;
  OAUTH_STATE_ENCRYPTION_KEY?: string;
  ADMIN_USER_ID?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
}

export const SESSION_COOKIE_NAME = "hnw_session";
export const OAUTH_STATE_COOKIE_NAME = "hnw_oauth_state";
export const SESSION_TTL_SECONDS = 30 * 24 * 3600; // 30 days
const MAGIC_LINK_DEFAULT_TTL_SECONDS = 24 * 3600;

interface SessionPayload {
  uid: string;
  username: string;
  method: AuthUser["auth_method"];
  exp: number;
}

export interface MagicLinkPayload {
  uid: string;
  username?: string;
  exp: number;
  purpose: "magic-link";
}

interface OAuthStatePayload {
  nonce: string;
  redirectTo: string;
  exp: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

async function importHmacKey(secret: string, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    usages,
  );
}

/**
 * Sign an arbitrary JSON payload into `<b64url-payload>.<b64url-hmac-sha256>`.
 */
export async function signHmacToken<T extends object>(payload: T, secret: string): Promise<string> {
  if (!secret) throw new Error("Missing HMAC signing secret");
  const encodedPayload = bytesToBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(encodedPayload));
  return `${encodedPayload}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

/**
 * Verify and decode an HMAC-SHA256 signed token using constant-time Web Crypto verification.
 */
export async function verifyHmacToken<T extends { exp?: number }>(
  token: string,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<T | null> {
  if (!token || !secret) return null;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || dotIdx === token.length - 1) return null;

  const encodedPayload = token.slice(0, dotIdx);
  const encodedSig = token.slice(dotIdx + 1);
  if (encodedSig.includes(".")) return null;

  try {
    const key = await importHmacKey(secret, ["verify"]);
    const sigBytes = base64UrlToBytes(encodedSig);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      textEncoder.encode(encodedPayload),
    );
    if (!valid) return null;

    const payloadJson = textDecoder.decode(base64UrlToBytes(encodedPayload));
    const parsed = JSON.parse(payloadJson) as T;
    if (typeof parsed.exp === "number" && parsed.exp < nowSeconds) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function createMagicLinkToken(
  uid: string,
  username: string | undefined,
  secret: string,
  ttlSeconds: number = MAGIC_LINK_DEFAULT_TTL_SECONDS,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const payload: MagicLinkPayload = {
    uid,
    username,
    exp: nowSeconds + ttlSeconds,
    purpose: "magic-link",
  };
  return signHmacToken(payload, secret);
}

export async function verifyMagicLinkToken(
  token: string,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<MagicLinkPayload | null> {
  const payload = await verifyHmacToken<MagicLinkPayload>(token, secret, nowSeconds);
  if (!payload || payload.purpose !== "magic-link" || !payload.uid) {
    return null;
  }
  return payload;
}

export async function createSessionToken(
  user: Pick<AuthUser, "id" | "username" | "auth_method">,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const payload: SessionPayload = {
    uid: user.id,
    username: user.username,
    method: user.auth_method,
    exp: nowSeconds + SESSION_TTL_SECONDS,
  };
  return signHmacToken(payload, secret);
}

export function parseCookies(cookieHeader: string | null | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

export function buildCookieHeader(
  name: string,
  value: string,
  requestUrl: string,
  maxAgeSeconds: number,
): string {
  const isHttps = new URL(requestUrl).protocol === "https:";
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export function clearCookieHeader(name: string, requestUrl: string): string {
  return buildCookieHeader(name, "", requestUrl, 0);
}

// --- Cloudflare Access JWT Verification ---

interface JwkWithKid extends JsonWebKey {
  kid?: string;
}

interface CfAccessClaims {
  aud?: string[] | string;
  email?: string;
  exp?: number;
  nbf?: number;
  iss?: string;
  sub?: string;
  common_name?: string;
}

let cachedCerts: { url: string; fetchedAt: number; keys: JwkWithKid[] } | null = null;

async function fetchCfAccessCerts(teamDomain: string): Promise<JwkWithKid[]> {
  const normalizedDomain = teamDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const url = `https://${normalizedDomain}/cdn-cgi/access/certs`;
  const now = Date.now();
  if (cachedCerts && cachedCerts.url === url && now - cachedCerts.fetchedAt < 300_000) {
    return cachedCerts.keys;
  }
  const resp = await fetch(url);
  if (!resp.ok) return [];
  const data = (await resp.json()) as { keys?: JwkWithKid[] };
  const keys = Array.isArray(data.keys) ? data.keys : [];
  cachedCerts = { url, fetchedAt: now, keys };
  return keys;
}

export async function verifyCloudflareAccessJwt(
  jwt: string,
  teamDomain: string,
  expectedAud: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<CfAccessClaims | null> {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;

  try {
    const header = JSON.parse(textDecoder.decode(base64UrlToBytes(headerB64))) as {
      alg?: string;
      kid?: string;
    };
    if (header.alg !== "RS256") return null;

    const claims = JSON.parse(textDecoder.decode(base64UrlToBytes(payloadB64))) as CfAccessClaims;
    if (typeof claims.exp !== "number" || claims.exp < nowSeconds) return null;
    if (typeof claims.nbf === "number" && claims.nbf > nowSeconds + 60) return null;

    const audList = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
    if (!audList.includes(expectedAud)) return null;

    const normalizedDomain = teamDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "");
    if (claims.iss && !claims.iss.includes(normalizedDomain)) return null;

    const keys = await fetchCfAccessCerts(normalizedDomain);
    const matchingKeys = header.kid ? keys.filter((k) => k.kid === header.kid) : keys;
    const signedData = textEncoder.encode(`${headerB64}.${payloadB64}`);
    const sigBytes = base64UrlToBytes(sigB64);

    for (const jwk of matchingKeys) {
      try {
        const key = await crypto.subtle.importKey(
          "jwk",
          jwk,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sigBytes, signedData);
        if (ok) return claims;
      } catch {
        // Try next key
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function rowToAuthUser(
  row: UserRow,
  method: AuthUser["auth_method"],
  adminUserId?: string,
): AuthUser {
  return {
    id: row.id,
    username: row.username,
    avatar_url: row.avatar_url,
    is_admin: row.is_admin === 1 || (Boolean(adminUserId) && row.id === adminUserId),
    auth_method: method,
  };
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Resolve the authenticated user from:
 * 1. Cloudflare Access JWT (`Cf-Access-Jwt-Assertion` or `CF_Authorization` cookie)
 * 2. Signed `hnw_session` cookie (from GitHub OAuth or Magic Link)
 */
export async function getAuthUser(request: Request, env: AuthEnv): Promise<AuthUser | null> {
  const cookies = parseCookies(request.headers.get("Cookie"));

  // 1. Cloudflare Access JWT (when configured)
  if (env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD) {
    const cfJwt =
      request.headers.get("Cf-Access-Jwt-Assertion") || cookies["CF_Authorization"] || "";
    if (cfJwt) {
      const claims = await verifyCloudflareAccessJwt(
        cfJwt,
        env.CF_ACCESS_TEAM_DOMAIN,
        env.CF_ACCESS_AUD,
      );
      if (claims) {
        const email = claims.email || null;
        const username = email
          ? email.split("@")[0]
          : claims.common_name || claims.sub || "cf-user";

        let userRow: UserRow | null = null;
        if (email) userRow = await getUserByEmail(env.DB, email);
        if (!userRow && claims.sub) userRow = await getUserById(env.DB, claims.sub);

        if (userRow) {
          return rowToAuthUser(userRow, "cloudflare-access", env.ADMIN_USER_ID);
        }

        const newId = claims.sub || `cf:${email || crypto.randomUUID()}`;
        const created = await upsertUser(env.DB, {
          id: newId,
          username,
          email,
          isAdmin: Boolean(env.ADMIN_USER_ID && newId === env.ADMIN_USER_ID),
        });
        return rowToAuthUser(created, "cloudflare-access", env.ADMIN_USER_ID);
      }
    }
  }

  // 2. Signed HMAC session cookie
  const sessionToken = cookies[SESSION_COOKIE_NAME];
  if (sessionToken && env.OAUTH_STATE_ENCRYPTION_KEY) {
    const session = await verifyHmacToken<SessionPayload>(
      sessionToken,
      env.OAUTH_STATE_ENCRYPTION_KEY,
    );
    if (session?.uid) {
      const row = await getUserById(env.DB, session.uid);
      if (row) {
        return rowToAuthUser(row, session.method || "magic-link", env.ADMIN_USER_ID);
      }
    }
  }

  return null;
}

export function getAuthCapabilities(env: AuthEnv): AuthCapabilities {
  return {
    cloudflareAccess: Boolean(env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD),
    github: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
    magicLink: Boolean(env.OAUTH_STATE_ENCRYPTION_KEY),
    passkey: true,
  };
}

export function sanitizeRedirectPath(raw: string | null | undefined): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return "/";
  return raw;
}

// --- GitHub OAuth helpers ---

export async function createGitHubAuthorizeRedirect(
  requestUrl: string,
  env: AuthEnv,
  redirectTo: string,
): Promise<{ location: string; stateCookie: string }> {
  if (!env.GITHUB_CLIENT_ID || !env.OAUTH_STATE_ENCRYPTION_KEY) {
    throw new Error("GitHub OAuth is not configured");
  }
  const url = new URL(requestUrl);
  const callbackUrl = `${url.origin}/auth/github/callback`;
  const statePayload: OAuthStatePayload = {
    nonce: crypto.randomUUID(),
    redirectTo: sanitizeRedirectPath(redirectTo),
    exp: Math.floor(Date.now() / 1000) + 600,
  };
  const stateToken = await signHmacToken(statePayload, env.OAUTH_STATE_ENCRYPTION_KEY);
  const authUrl = new URL("https://github.com/login/oauth/authorize");
  authUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", callbackUrl);
  authUrl.searchParams.set("scope", "read:user user:email");
  authUrl.searchParams.set("state", stateToken);

  return {
    location: authUrl.toString(),
    stateCookie: buildCookieHeader(OAUTH_STATE_COOKIE_NAME, stateToken, requestUrl, 600),
  };
}

export async function completeGitHubOAuthCallback(
  request: Request,
  env: AuthEnv,
): Promise<{ user: AuthUser; sessionCookie: string; clearStateCookie: string; redirectTo: string }> {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.OAUTH_STATE_ENCRYPTION_KEY) {
    throw new Error("GitHub OAuth is not configured");
  }

  const reqUrl = new URL(request.url);
  const code = reqUrl.searchParams.get("code");
  const state = reqUrl.searchParams.get("state");
  const cookies = parseCookies(request.headers.get("Cookie"));
  const stateCookie = cookies[OAUTH_STATE_COOKIE_NAME];

  if (!code || !state || !stateCookie || state !== stateCookie) {
    throw new Error("Invalid OAuth state");
  }

  const statePayload = await verifyHmacToken<OAuthStatePayload>(
    state,
    env.OAUTH_STATE_ENCRYPTION_KEY,
  );
  if (!statePayload) {
    throw new Error("Expired or invalid OAuth state");
  }

  const tokenResp = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: `${reqUrl.origin}/auth/github/callback`,
    }),
  });
  if (!tokenResp.ok) {
    throw new Error("Failed to exchange GitHub code");
  }
  const tokenJson = (await tokenResp.json()) as { access_token?: string; error?: string };
  if (!tokenJson.access_token) {
    throw new Error(tokenJson.error || "GitHub OAuth did not return an access token");
  }

  const userResp = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${tokenJson.access_token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "hn-watcher-worker",
    },
  });
  if (!userResp.ok) {
    throw new Error("Failed to load GitHub profile");
  }
  const ghUser = (await userResp.json()) as {
    id: number;
    login: string;
    avatar_url?: string;
    email?: string | null;
  };

  let email = ghUser.email ?? null;
  if (!email) {
    const emailResp = await fetch("https://api.github.com/user/emails", {
      headers: {
        Authorization: `Bearer ${tokenJson.access_token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "hn-watcher-worker",
      },
    });
    if (emailResp.ok) {
      const emails = (await emailResp.json()) as Array<{
        email: string;
        primary: boolean;
        verified: boolean;
      }>;
      const primary = emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified);
      email = primary?.email ?? null;
    }
  }

  const githubId = String(ghUser.id);
  let userRow = await getUserByGithubId(env.DB, githubId);
  if (!userRow && email) {
    userRow = await getUserByEmail(env.DB, email);
  }

  const userId = userRow?.id ?? `gh:${githubId}`;
  const upserted = await upsertUser(env.DB, {
    id: userId,
    username: userRow?.username || ghUser.login,
    avatarUrl: ghUser.avatar_url ?? null,
    email,
    githubId,
    isAdmin: Boolean(env.ADMIN_USER_ID && userId === env.ADMIN_USER_ID),
  });

  const authUser = rowToAuthUser(upserted, "github", env.ADMIN_USER_ID);
  const sessionToken = await createSessionToken(authUser, env.OAUTH_STATE_ENCRYPTION_KEY);

  return {
    user: authUser,
    sessionCookie: buildCookieHeader(
      SESSION_COOKIE_NAME,
      sessionToken,
      request.url,
      SESSION_TTL_SECONDS,
    ),
    clearStateCookie: clearCookieHeader(OAUTH_STATE_COOKIE_NAME, request.url),
    redirectTo: sanitizeRedirectPath(statePayload.redirectTo),
  };
}

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";
import worker, { type WorkerEnv } from "../src/worker/index";
import { resolveWebAuthnContext } from "../src/worker/webauthn";

/**
 * Minimal D1Database wrapper backed by Node's built-in `node:sqlite` (`DatabaseSync`),
 * so SQL queries, RETURNING clauses, indexes, and constraints execute against real SQLite.
 */
function createSqliteD1(sqlite: DatabaseSync): D1Database {
  const makeStatement = (sql: string, bound: unknown[] = []): D1PreparedStatement => {
    const stmt = sqlite.prepare(sql);
    const normalizeParams = (params: unknown[]) =>
      params.map((v) => (v === undefined ? null : v)) as Array<string | number | Uint8Array | null>;

    return {
      bind(...values: unknown[]) {
        return makeStatement(sql, values);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const row = stmt.get(...normalizeParams(bound)) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName) return (row[colName] as T) ?? null;
        return row as T;
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const results = stmt.all(...normalizeParams(bound)) as T[];
        return {
          results,
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: results.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const info = stmt.run(...normalizeParams(bound));
        return {
          results: [],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(info.changes),
            last_row_id: Number(info.lastInsertRowid),
            changed_db: Number(info.changes) > 0,
            changes: Number(info.changes),
          },
        };
      },
      async raw<T = unknown[]>(): Promise<T[]> {
        return stmt.all(...normalizeParams(bound)).map((r) => Object.values(r as object)) as T[];
      },
    } as D1PreparedStatement;
  };

  return {
    prepare(sql: string) {
      return makeStatement(sql);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const out: D1Result<T>[] = [];
      for (const s of statements) {
        out.push(await s.run<T>());
      }
      return out;
    },
    async exec(sql: string): Promise<D1ExecResult> {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

function createTestEnv(): { env: WorkerEnv; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      avatar_url TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      is_admin INTEGER NOT NULL DEFAULT 0,
      muted_event_types TEXT DEFAULT '[]',
      email TEXT,
      github_id TEXT,
      quiet_hours_enabled INTEGER NOT NULL DEFAULT 0,
      quiet_start_hour INTEGER NOT NULL DEFAULT 22,
      quiet_end_hour INTEGER NOT NULL DEFAULT 7,
      timezone_offset_minutes INTEGER NOT NULL DEFAULT 0,
      last_read_event_id INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE watched_users (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, username TEXT NOT NULL);
    CREATE TABLE watched_items (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, item_id INTEGER NOT NULL);
    CREATE TABLE watched_keywords (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, pattern TEXT NOT NULL, match_type TEXT NOT NULL DEFAULT 'keyword');
    CREATE TABLE push_subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, endpoint TEXT UNIQUE NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL);
    CREATE TABLE activity_events (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, event_type TEXT NOT NULL, event_data TEXT NOT NULL, detected_at TEXT DEFAULT (datetime('now')), dedup_key TEXT);
    CREATE TABLE cron_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL DEFAULT (datetime('now')), status TEXT NOT NULL DEFAULT 'running');

    CREATE TABLE passkey_credentials (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      public_key TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports TEXT,
      device_name TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_used_at TEXT
    );
    CREATE INDEX idx_passkey_credentials_user_id ON passkey_credentials(user_id);

    CREATE TABLE webauthn_challenges (
      id TEXT PRIMARY KEY,
      challenge TEXT NOT NULL,
      user_id TEXT,
      username TEXT,
      kind TEXT NOT NULL,
      rp_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE claim_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      redirect_to TEXT NOT NULL DEFAULT '/?setupPasskey=1',
      expires_at INTEGER NOT NULL
    );

    INSERT INTO users (id, username, is_admin) VALUES
      ('25f41957-737e-448b-bae4-dec9937eed5b', 'paulkinlan', 1);
  `);

  const env: WorkerEnv = {
    DB: createSqliteD1(sqlite),
    OAUTH_STATE_ENCRYPTION_KEY: "test-secret-key-for-hn-watcher-sessions-32bytes",
    ADMIN_USER_ID: "25f41957-737e-448b-bae4-dec9937eed5b",
  };
  return { env, sqlite };
}

function concatUint8(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const len = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(new ArrayBuffer(len));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/**
 * Convert Web Crypto's 64-byte IEEE P1363 (r || s) ECDSA signature into ASN.1 DER
 * as expected by WebAuthn authenticators and `@simplewebauthn/server`.
 */
function p1363ToDer(sig: Uint8Array): Uint8Array<ArrayBuffer> {
  const encodeInt = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let slice: Uint8Array<ArrayBuffer> = new Uint8Array(bytes.slice(i));
    if (slice[0] & 0x80) {
      slice = concatUint8(new Uint8Array([0x00]), slice);
    }
    return concatUint8(new Uint8Array([0x02, slice.length]), slice);
  };
  const r = encodeInt(sig.slice(0, 32));
  const s = encodeInt(sig.slice(32, 64));
  const body = concatUint8(r, s);
  return concatUint8(new Uint8Array([0x30, body.length]), body);
}

async function createSimulatedAuthenticator(rpId = "hn-watcher.dev", origin = "https://hn-watcher.dev") {
  const keyPair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const x = isoBase64URL.toBuffer(jwk.x!);
  const y = isoBase64URL.toBuffer(jwk.y!);
  const credIdBytes = crypto.getRandomValues(new Uint8Array(16));
  const credId = isoBase64URL.fromBuffer(credIdBytes);
  const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId)));

  const coseKey = new Map<number, number | Uint8Array>([
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, x],
    [-3, y],
  ]);
  const coseKeyBytes = isoCBOR.encode(coseKey);

  return {
    credId,
    async createAttestation(challenge: string) {
      const clientDataJSON = isoBase64URL.fromUTF8String(
        JSON.stringify({
          type: "webauthn.create",
          challenge,
          origin,
          crossOrigin: false,
        }),
      );
      const flags = new Uint8Array([0x45]); // UP | UV | AT
      const signCount = new Uint8Array(4); // 0
      const aaguid = new Uint8Array(16); // zeros
      const credIdLen = new Uint8Array([(credIdBytes.length >> 8) & 0xff, credIdBytes.length & 0xff]);
      const authData = concatUint8(rpIdHash, flags, signCount, aaguid, credIdLen, credIdBytes, coseKeyBytes);

      const attestationObject = isoCBOR.encode(
        new Map<string, string | Uint8Array | Map<string, string>>([
          ["fmt", "none"],
          ["attStmt", new Map<string, string>()],
          ["authData", authData],
        ]),
      );

      return {
        id: credId,
        rawId: credId,
        type: "public-key" as const,
        authenticatorAttachment: "platform" as const,
        clientExtensionResults: {},
        response: {
          clientDataJSON,
          attestationObject: isoBase64URL.fromBuffer(attestationObject),
          transports: ["internal" as const],
        },
      };
    },
    async createAssertion(challenge: string, counter: number) {
      const clientDataBytes = new TextEncoder().encode(
        JSON.stringify({
          type: "webauthn.get",
          challenge,
          origin,
          crossOrigin: false,
        }),
      );
      const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));
      const flags = new Uint8Array([0x05]); // UP | UV
      const signCount = new Uint8Array(4);
      new DataView(signCount.buffer).setUint32(0, counter, false);
      const authData = concatUint8(rpIdHash, flags, signCount);
      const sigBase = concatUint8(authData, clientDataHash);
      const rawSig = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keyPair.privateKey, sigBase),
      );
      const derSig = p1363ToDer(rawSig);

      return {
        id: credId,
        rawId: credId,
        type: "public-key" as const,
        authenticatorAttachment: "platform" as const,
        clientExtensionResults: {},
        response: {
          clientDataJSON: isoBase64URL.fromBuffer(clientDataBytes),
          authenticatorData: isoBase64URL.fromBuffer(authData),
          signature: isoBase64URL.fromBuffer(derSig),
        },
      };
    },
  };
}

function extractSetCookies(res: Response): string[] {
  const hdrs = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof hdrs.getSetCookie === "function") {
    return hdrs.getSetCookie();
  }
  const single = res.headers.get("Set-Cookie");
  return single ? [single] : [];
}

function extractCookieValue(setCookies: string[], name: string): string | null {
  for (const sc of setCookies) {
    const first = sc.split(";")[0];
    const idx = first.indexOf("=");
    if (idx > 0 && first.slice(0, idx) === name) {
      return first.slice(idx + 1);
    }
  }
  return null;
}

const dummyCtx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

describe("WebAuthn context allowlist", () => {
  it("accepts allowlisted hostnames with valid schemes and rejects others", () => {
    expect(resolveWebAuthnContext("https://hn-watcher.dev/api/auth/passkey/login/options")).toEqual({
      rpID: "hn-watcher.dev",
      origin: "https://hn-watcher.dev",
    });
    expect(
      resolveWebAuthnContext("https://hn-watcher.kinlan-test.workers.dev/api/auth/passkey/login/options"),
    ).toEqual({
      rpID: "hn-watcher.kinlan-test.workers.dev",
      origin: "https://hn-watcher.kinlan-test.workers.dev",
    });
    expect(resolveWebAuthnContext("http://localhost:5173/api/auth")).toEqual({
      rpID: "localhost",
      origin: "http://localhost:5173",
    });
    expect(resolveWebAuthnContext("http://127.0.0.1:8787/api/auth")).toEqual({
      rpID: "127.0.0.1",
      origin: "http://127.0.0.1:8787",
    });

    // Reject insecure production origin and untrusted hosts
    expect(resolveWebAuthnContext("http://hn-watcher.dev/api/auth")).toBeNull();
    expect(resolveWebAuthnContext("https://evil.example.com/api/auth")).toBeNull();
    expect(resolveWebAuthnContext("https://hn-watcher.dev.attacker.com/api/auth")).toBeNull();
  });
});

describe("Passkey WebAuthn + Claim + Admin endpoints", () => {
  it("reports passkey: true in /api/me", async () => {
    const { env } = createTestEnv();
    const res = await worker.fetch(new Request("https://hn-watcher.dev/api/me"), env, dummyCtx);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { user: unknown; authMethods: { passkey: boolean } };
    expect(data.user).toBeNull();
    expect(data.authMethods.passkey).toBe(true);
  });

  it("refuses unauthenticated registration for existing username (409) and invalid usernames (400)", async () => {
    const { env } = createTestEnv();

    const conflictRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkey/register/options", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "PaulKinlan" }),
      }),
      env,
      dummyCtx,
    );
    expect(conflictRes.status).toBe(409);

    const badRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkey/register/options", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "x" }),
      }),
      env,
      dummyCtx,
    );
    expect(badRes.status).toBe(400);
  });

  it("completes registration, rejects challenge replay, authenticates, enforces counter, and manages passkeys", async () => {
    const { env } = createTestEnv();
    const auth = await createSimulatedAuthenticator("hn-watcher.dev", "https://hn-watcher.dev");

    // 1. Register options for fresh user
    const regOptRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkey/register/options", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "alice_test" }),
      }),
      env,
      dummyCtx,
    );
    expect(regOptRes.status).toBe(200);
    const regOpts = (await regOptRes.json()) as {
      challenge: string;
      challengeId: string;
      rp: { id: string };
    };
    expect(regOpts.rp.id).toBe("hn-watcher.dev");
    const regChallengeCookie = extractCookieValue(extractSetCookies(regOptRes), "hnw_webauthn_challenge");
    expect(regChallengeCookie).toBe(regOpts.challengeId);

    // 2. Register verify
    const attestation = await auth.createAttestation(regOpts.challenge);
    const regVerifyRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkey/register/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `hnw_webauthn_challenge=${regChallengeCookie}`,
        },
        body: JSON.stringify({
          challengeId: regOpts.challengeId,
          deviceName: "Test MacBook",
          response: attestation,
        }),
      }),
      env,
      dummyCtx,
    );
    expect(regVerifyRes.status).toBe(200);
    const regVerifyJson = (await regVerifyRes.json()) as {
      ok: boolean;
      user: { id: string; username: string; auth_method: string; is_admin: boolean };
    };
    expect(regVerifyJson.ok).toBe(true);
    expect(regVerifyJson.user.username).toBe("alice_test");
    expect(regVerifyJson.user.auth_method).toBe("passkey");
    expect(regVerifyJson.user.is_admin).toBe(false);

    const sessionCookie = extractCookieValue(extractSetCookies(regVerifyRes), "hnw_session");
    expect(sessionCookie).toBeTruthy();

    // 3. Challenge replay MUST be rejected
    const replayRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkey/register/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: regOpts.challengeId,
          response: attestation,
        }),
      }),
      env,
      dummyCtx,
    );
    expect(replayRes.status).toBe(400);

    // 4. Unauthenticated GET /api/auth/passkeys -> 401
    const unauthListRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkeys"),
      env,
      dummyCtx,
    );
    expect(unauthListRes.status).toBe(401);

    // 5. Authenticated GET /api/auth/passkeys lists 1 passkey without public_key
    const listRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkeys", {
        headers: { Cookie: `hnw_session=${sessionCookie}` },
      }),
      env,
      dummyCtx,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      passkeys: Array<{ id: string; device_name: string; public_key?: string }>;
    };
    expect(listJson.passkeys).toHaveLength(1);
    expect(listJson.passkeys[0].id).toBe(auth.credId);
    expect(listJson.passkeys[0].device_name).toBe("Test MacBook");
    expect(listJson.passkeys[0].public_key).toBeUndefined();

    // 6. Login options -> 200 with rpId: "hn-watcher.dev"
    const loginOptRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkey/login/options", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      env,
      dummyCtx,
    );
    expect(loginOptRes.status).toBe(200);
    const loginOpts = (await loginOptRes.json()) as {
      challenge: string;
      challengeId: string;
      rpId: string;
    };
    expect(loginOpts.rpId).toBe("hn-watcher.dev");

    // 7. Login verify with counter = 1 succeeds
    const assertion1 = await auth.createAssertion(loginOpts.challenge, 1);
    const loginVerifyRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkey/login/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `hnw_webauthn_challenge=${loginOpts.challengeId}`,
        },
        body: JSON.stringify({
          challengeId: loginOpts.challengeId,
          response: assertion1,
        }),
      }),
      env,
      dummyCtx,
    );
    expect(loginVerifyRes.status).toBe(200);
    const loginVerifyJson = (await loginVerifyRes.json()) as {
      ok: boolean;
      user: { username: string; auth_method: string };
    };
    expect(loginVerifyJson.user.username).toBe("alice_test");
    expect(loginVerifyJson.user.auth_method).toBe("passkey");

    // 8. Replaying login challenge fails
    const loginReplayRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkey/login/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: loginOpts.challengeId,
          response: assertion1,
        }),
      }),
      env,
      dummyCtx,
    );
    expect(loginReplayRes.status).toBe(400);

    // 9. Stale counter (1 <= stored 1) fails with 401
    const loginOpt2 = (await (
      await worker.fetch(
        new Request("https://hn-watcher.dev/api/auth/passkey/login/options", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }),
        env,
        dummyCtx,
      )
    ).json()) as { challenge: string; challengeId: string };
    const staleAssertion = await auth.createAssertion(loginOpt2.challenge, 1);
    const staleRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkey/login/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeId: loginOpt2.challengeId, response: staleAssertion }),
      }),
      env,
      dummyCtx,
    );
    expect(staleRes.status).toBe(401);

    // 10. Authenticated add second passkey -> excludeCredentials contains first
    const secondAuth = await createSimulatedAuthenticator("hn-watcher.dev", "https://hn-watcher.dev");
    const addOptRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkey/register/options", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `hnw_session=${sessionCookie}`,
        },
        body: JSON.stringify({}),
      }),
      env,
      dummyCtx,
    );
    expect(addOptRes.status).toBe(200);
    const addOpts = (await addOptRes.json()) as {
      challenge: string;
      challengeId: string;
      excludeCredentials: Array<{ id: string }>;
    };
    expect(addOpts.excludeCredentials.map((c) => c.id)).toContain(auth.credId);

    const addAttestation = await secondAuth.createAttestation(addOpts.challenge);
    const addVerifyRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/auth/passkey/register/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `hnw_session=${sessionCookie}; hnw_webauthn_challenge=${addOpts.challengeId}`,
        },
        body: JSON.stringify({
          challengeId: addOpts.challengeId,
          deviceName: "Backup Key",
          response: addAttestation,
        }),
      }),
      env,
      dummyCtx,
    );
    expect(addVerifyRes.status).toBe(200);

    // 11. Delete first passkey scoped to user
    const delRes = await worker.fetch(
      new Request(`https://hn-watcher.dev/api/auth/passkeys/${encodeURIComponent(auth.credId)}`, {
        method: "DELETE",
        headers: { Cookie: `hnw_session=${sessionCookie}` },
      }),
      env,
      dummyCtx,
    );
    expect(delRes.status).toBe(200);

    // Second delete -> 404
    const delAgainRes = await worker.fetch(
      new Request(`https://hn-watcher.dev/api/auth/passkeys/${encodeURIComponent(auth.credId)}`, {
        method: "DELETE",
        headers: { Cookie: `hnw_session=${sessionCookie}` },
      }),
      env,
      dummyCtx,
    );
    expect(delAgainRes.status).toBe(404);
  });

  it("redeems single-use /auth/claim tokens, rejects reuse/expiry, and allows claiming account passkey setup", async () => {
    const { env, sqlite } = createTestEnv();
    const rawToken = "claim-secret-token-sample-value";
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    const futureExp = Math.floor(Date.now() / 1000) + 900;

    sqlite
      .prepare("INSERT INTO claim_tokens (token_hash, user_id, redirect_to, expires_at) VALUES (?, ?, ?, ?)")
      .run(tokenHash, "25f41957-737e-448b-bae4-dec9937eed5b", "/?setupPasskey=1", futureExp);

    // First redemption succeeds
    const claimRes = await worker.fetch(
      new Request(`https://hn-watcher.dev/auth/claim?token=${encodeURIComponent(rawToken)}`),
      env,
      dummyCtx,
    );
    expect(claimRes.status).toBe(302);
    expect(claimRes.headers.get("Location")).toBe("/?setupPasskey=1");
    const sessionCookie = extractCookieValue(extractSetCookies(claimRes), "hnw_session");
    expect(sessionCookie).toBeTruthy();

    // Second redemption with same token MUST fail
    const reuseRes = await worker.fetch(
      new Request(`https://hn-watcher.dev/auth/claim?token=${encodeURIComponent(rawToken)}`),
      env,
      dummyCtx,
    );
    expect(reuseRes.status).toBe(302);
    expect(reuseRes.headers.get("Location")).toContain("authError=");

    // Expired token MUST fail
    const expiredRaw = "expired-claim-token";
    const expiredHash = createHash("sha256").update(expiredRaw).digest("hex");
    sqlite
      .prepare("INSERT INTO claim_tokens (token_hash, user_id, redirect_to, expires_at) VALUES (?, ?, ?, ?)")
      .run(expiredHash, "25f41957-737e-448b-bae4-dec9937eed5b", "/?setupPasskey=1", Math.floor(Date.now() / 1000) - 60);
    const expiredRes = await worker.fetch(
      new Request(`https://hn-watcher.dev/auth/claim?token=${encodeURIComponent(expiredRaw)}`),
      env,
      dummyCtx,
    );
    expect(expiredRes.status).toBe(302);
    expect(expiredRes.headers.get("Location")).toContain("authError=");

    // Claimed admin user can inspect /api/me and generate an invite link
    const meRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/me", {
        headers: { Cookie: `hnw_session=${sessionCookie}` },
      }),
      env,
      dummyCtx,
    );
    const meJson = (await meRes.json()) as {
      user: { id: string; username: string; is_admin: boolean; auth_method: string };
    };
    expect(meJson.user).toMatchObject({
      id: "25f41957-737e-448b-bae4-dec9937eed5b",
      username: "paulkinlan",
      is_admin: true,
      auth_method: "claim",
    });

    // Admin invite-link generation
    const inviteRes = await worker.fetch(
      new Request("https://hn-watcher.dev/api/admin/invite-link", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `hnw_session=${sessionCookie}`,
        },
        body: JSON.stringify({ username: "invited_friend", ttlHours: 12 }),
      }),
      env,
      dummyCtx,
    );
    expect(inviteRes.status).toBe(200);
    const inviteJson = (await inviteRes.json()) as { ok: boolean; url: string; username: string };
    expect(inviteJson.ok).toBe(true);
    expect(inviteJson.url).toMatch(/^https:\/\/hn-watcher\.dev\/auth\/magic\?token=/);

    // Unauthenticated invite-link -> 401
    const unauthInvite = await worker.fetch(
      new Request("https://hn-watcher.dev/api/admin/invite-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "x" }),
      }),
      env,
      dummyCtx,
    );
    expect(unauthInvite.status).toBe(401);
  });
});

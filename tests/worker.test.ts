import { describe, expect, it } from "vitest";
import {
  buildCookieHeader,
  createMagicLinkToken,
  createSessionToken,
  parseCookies,
  sanitizeRedirectPath,
  signHmacToken,
  verifyHmacToken,
  verifyMagicLinkToken,
} from "../src/worker/auth";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  createVapidAuthHeader,
  decryptWebPushPayload,
  encryptWebPushPayload,
  getVapidPublicKeyBase64Url,
  sendWebPush,
} from "../src/worker/webpush";

describe("auth HMAC tokens and cookies", () => {
  const secret = "test-super-secret-hmac-key-32-chars";

  it("signs and verifies HMAC tokens and rejects tampering or expiration", async () => {
    const token = await signHmacToken({ uid: "u1", exp: 2000 }, secret);
    const decoded = await verifyHmacToken<{ uid: string; exp: number }>(token, secret, 1500);
    expect(decoded?.uid).toBe("u1");

    // Expired
    expect(await verifyHmacToken(token, secret, 2500)).toBeNull();
    // Tampered
    const [p, s] = token.split(".");
    expect(await verifyHmacToken(`${p}x.${s}`, secret, 1500)).toBeNull();
    // Wrong secret
    expect(await verifyHmacToken(token, "wrong-secret", 1500)).toBeNull();
  });

  it("creates and verifies magic link and session tokens", async () => {
    const magic = await createMagicLinkToken("user-123", "paul", secret, 3600, 1000);
    const verified = await verifyMagicLinkToken(magic, secret, 1500);
    expect(verified).toMatchObject({ uid: "user-123", username: "paul", purpose: "magic-link" });

    const session = await createSessionToken(
      { id: "user-123", username: "paul", auth_method: "magic-link" },
      secret,
      1000,
    );
    const sessionVerified = await verifyHmacToken<{ uid: string; method: string; exp?: number }>(
      session,
      secret,
      1500,
    );
    expect(sessionVerified).toMatchObject({ uid: "user-123", method: "magic-link" });
  });

  it("parses cookies, builds secure cookie headers, and sanitizes redirects", () => {
    const parsed = parseCookies("a=1; hnw_session=abc%3D123; theme=dark");
    expect(parsed.hnw_session).toBe("abc=123");

    const header = buildCookieHeader("hnw_session", "tok", "https://example.com/auth", 600);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("Secure");
    expect(header).toContain("SameSite=Lax");

    expect(sanitizeRedirectPath("/share?url=1")).toBe("/share?url=1");
    expect(sanitizeRedirectPath("//evil.com")).toBe("/");
    expect(sanitizeRedirectPath("https://evil.com")).toBe("/");
  });
});

describe("webpush VAPID + RFC 8291 encryption", () => {
  async function generateVapidJson(): Promise<string> {
    const kp = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const publicKey = await crypto.subtle.exportKey("jwk", kp.publicKey);
    const privateKey = await crypto.subtle.exportKey("jwk", kp.privateKey);
    return JSON.stringify({ publicKey, privateKey });
  }

  it("generates valid ES256 VAPID JWT headers verifiable with the public key", async () => {
    const vapidJson = await generateVapidJson();
    const pubB64 = await getVapidPublicKeyBase64Url(vapidJson);
    expect(base64UrlToBytes(pubB64).length).toBe(65);

    const { authorization, jwt, publicKey } = await createVapidAuthHeader(
      "https://fcm.googleapis.com/fcm/send/abc",
      "mailto:test@example.com",
      vapidJson,
      1700000000,
    );
    expect(authorization).toBe(`vapid t=${jwt}, k=${publicKey}`);

    const [h, p, s] = jwt.split(".");
    const parsedPayload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(p))) as {
      aud: string;
      sub: string;
      exp: number;
    };
    expect(parsedPayload.aud).toBe("https://fcm.googleapis.com");
    expect(parsedPayload.sub).toBe("mailto:test@example.com");

    const jwk = JSON.parse(vapidJson).publicKey as JsonWebKey;
    const verifyKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const validSig = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      verifyKey,
      base64UrlToBytes(s),
      new TextEncoder().encode(`${h}.${p}`),
    );
    expect(validSig).toBe(true);
  });

  it("encrypts and decrypts aes128gcm payloads end-to-end (RFC 8291/8188)", async () => {
    const uaKeyPair = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const uaPubBytes = new Uint8Array(await crypto.subtle.exportKey("raw", uaKeyPair.publicKey));
    const authSecret = crypto.getRandomValues(new Uint8Array(16));

    const plaintext = JSON.stringify({ title: "HN Watcher", body: "pg karma +5" });
    const encrypted = await encryptWebPushPayload(
      new TextEncoder().encode(plaintext),
      uaPubBytes,
      authSecret,
    );

    const decrypted = await decryptWebPushPayload(encrypted, uaKeyPair, authSecret);
    expect(new TextDecoder().decode(decrypted)).toBe(plaintext);
  });

  it("marks 404/410 push endpoints as stale", async () => {
    const vapidJson = await generateVapidJson();
    const uaKeyPair = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const uaPubB64 = bytesToBase64Url(
      new Uint8Array(await crypto.subtle.exportKey("raw", uaKeyPair.publicKey)),
    );
    const authB64 = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));

    const mockFetch: typeof fetch = async () => new Response("Gone", { status: 410 });
    const res = await sendWebPush(
      { endpoint: "https://push.example/sub/1", p256dh: uaPubB64, auth: authB64 },
      JSON.stringify({ title: "Hi", body: "Test" }),
      vapidJson,
      "mailto:test@example.com",
      { topic: "hn:test!" },
      mockFetch,
    );

    expect(res.ok).toBe(false);
    expect(res.stale).toBe(true);
    expect(res.status).toBe(410);
  });
});

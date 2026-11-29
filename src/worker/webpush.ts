/**
 * Standards-compliant Web Push implementation using pure Web Crypto API:
 * - RFC 8292: VAPID JWT signing with ES256 (ECDSA P-256 + SHA-256)
 * - RFC 8291 / RFC 8188: aes128gcm payload encryption (ECDH P-256 + HKDF-SHA256 + AES-128-GCM)
 *
 * Zero Node.js crypto dependencies — works identically in Cloudflare Workers, Vitest, and Node.
 */

export interface VapidKeyPairJwk {
  publicKey: JsonWebKey;
  privateKey: JsonWebKey;
}

export interface WebPushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface WebPushOptions {
  ttl?: number;
  urgency?: "very-low" | "low" | "normal" | "high";
  topic?: string;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (input.length % 4)) % 4);
  const base64 = (input + padding).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Parse VAPID_KEYS secret JSON and export the 65-byte uncompressed P-256 public key as base64url.
 */
export async function getVapidPublicKeyBase64Url(vapidKeysJson: string): Promise<string> {
  const parsed = parseVapidKeys(vapidKeysJson);
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    parsed.publicKey,
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"],
  );
  const raw = await crypto.subtle.exportKey("raw", publicKey);
  return bytesToBase64Url(new Uint8Array(raw));
}

export function parseVapidKeys(vapidKeysJson: string): VapidKeyPairJwk {
  let parsed: unknown;
  try {
    parsed = JSON.parse(vapidKeysJson);
  } catch (err) {
    throw new Error(`Invalid VAPID_KEYS JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("publicKey" in parsed) ||
    !("privateKey" in parsed)
  ) {
    throw new Error("VAPID_KEYS JSON must contain publicKey and privateKey JWKs");
  }
  return parsed as VapidKeyPairJwk;
}

/**
 * Build an RFC 8292 VAPID Authorization header (`vapid t=<jwt>, k=<base64url-pubkey>`).
 */
export async function createVapidAuthHeader(
  endpoint: string,
  subject: string,
  vapidKeysJson: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<{ authorization: string; jwt: string; publicKey: string }> {
  const parsed = parseVapidKeys(vapidKeysJson);
  const origin = new URL(endpoint).origin;

  const [publicKey, privateKey] = await Promise.all([
    crypto.subtle.importKey(
      "jwk",
      parsed.publicKey,
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["verify"],
    ),
    crypto.subtle.importKey(
      "jwk",
      parsed.privateKey,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    ),
  ]);

  const rawPubKey = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
  const publicKeyB64Url = bytesToBase64Url(rawPubKey);

  const header = bytesToBase64Url(
    new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })),
  );
  const payload = bytesToBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        aud: origin,
        exp: nowSeconds + 12 * 3600,
        sub: subject,
      }),
    ),
  );

  const unsignedToken = `${header}.${payload}`;
  const sigBuffer = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(unsignedToken),
  );
  const signature = bytesToBase64Url(new Uint8Array(sigBuffer));
  const jwt = `${unsignedToken}.${signature}`;

  return {
    authorization: `vapid t=${jwt}, k=${publicKeyB64Url}`,
    jwt,
    publicKey: publicKeyB64Url,
  };
}

async function hmacSha256(
  keyBytes: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", hmacKey, data);
  return new Uint8Array(sig);
}

/**
 * Encrypt a Web Push payload according to RFC 8291 (`aes128gcm`) and RFC 8188.
 * Optional `ephemeralKeyPair` and `salt` allow deterministic RFC 8291 vector testing.
 */
export async function encryptWebPushPayload(
  plaintext: Uint8Array<ArrayBuffer>,
  subscriberPublicKeyBytes: Uint8Array<ArrayBuffer>,
  authSecretBytes: Uint8Array<ArrayBuffer>,
  deterministic?: {
    asKeyPair: CryptoKeyPair;
    salt: Uint8Array<ArrayBuffer>;
    recordSize?: number;
  },
): Promise<Uint8Array<ArrayBuffer>> {
  if (subscriberPublicKeyBytes.length !== 65 || subscriberPublicKeyBytes[0] !== 0x04) {
    throw new Error("Invalid subscriber p256dh key: expected 65-byte uncompressed P-256 point");
  }
  if (authSecretBytes.length < 16) {
    throw new Error("Invalid subscriber auth secret");
  }

  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    subscriberPublicKeyBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const asKeyPair =
    deterministic?.asKeyPair ??
    ((await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair);

  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", asKeyPair.publicKey));

  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaPublicKey },
      asKeyPair.privateKey,
      256,
    ),
  );

  const salt = deterministic?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const recordSize = deterministic?.recordSize ?? 4096;

  // RFC 8291 Section 3.3: Derive IKM from ECDH shared secret + auth secret
  const prkKey = await hmacSha256(authSecretBytes, ecdhSecret);
  const keyInfo = concatBytes(
    new TextEncoder().encode("WebPush: info\0"),
    subscriberPublicKeyBytes,
    asPublicBytes,
    new Uint8Array([0x01]),
  );
  const ikm = await hmacSha256(prkKey, keyInfo);

  // RFC 8291 Section 3.4 / RFC 8188 Section 2.2: Derive CEK (16 bytes) and Nonce (12 bytes)
  const prk = await hmacSha256(salt, ikm);
  const cekInfo = concatBytes(
    new TextEncoder().encode("Content-Encoding: aes128gcm\0"),
    new Uint8Array([0x01]),
  );
  const cekBytes = new Uint8Array((await hmacSha256(prk, cekInfo)).slice(0, 16));

  const nonceInfo = concatBytes(
    new TextEncoder().encode("Content-Encoding: nonce\0"),
    new Uint8Array([0x01]),
  );
  const nonceBytes = new Uint8Array((await hmacSha256(prk, nonceInfo)).slice(0, 12));

  // RFC 8188 Section 2: Final record delimiter 0x02 appended to plaintext
  const paddedPlaintext = concatBytes(plaintext, new Uint8Array([0x02]));

  const aesKey = await crypto.subtle.importKey(
    "raw",
    cekBytes,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonceBytes, tagLength: 128 },
      aesKey,
      paddedPlaintext,
    ),
  );

  // RFC 8188 Section 2.1 header: salt (16) || rs (4 BE) || idlen (1 = 65) || keyid (65)
  const rsBytes = new Uint8Array(4);
  new DataView(rsBytes.buffer).setUint32(0, recordSize, false);
  const header = concatBytes(salt, rsBytes, new Uint8Array([asPublicBytes.length]), asPublicBytes);

  return concatBytes(header, ciphertext);
}

/**
 * Decrypt an RFC 8291 (`aes128gcm`) payload — used by tests to verify round-trip correctness.
 */
export async function decryptWebPushPayload(
  encryptedBody: Uint8Array<ArrayBuffer>,
  uaKeyPair: CryptoKeyPair,
  authSecretBytes: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  if (encryptedBody.length < 86 + 17) {
    throw new Error("Encrypted Web Push payload is too short");
  }
  const salt = new Uint8Array(encryptedBody.slice(0, 16));
  const idLen = encryptedBody[20];
  const asPublicBytes = new Uint8Array(encryptedBody.slice(21, 21 + idLen));
  const ciphertext = new Uint8Array(encryptedBody.slice(21 + idLen));

  const uaPublicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", uaKeyPair.publicKey));
  const asPublicKey = await crypto.subtle.importKey(
    "raw",
    asPublicBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: asPublicKey },
      uaKeyPair.privateKey,
      256,
    ),
  );

  const prkKey = await hmacSha256(authSecretBytes, ecdhSecret);
  const keyInfo = concatBytes(
    new TextEncoder().encode("WebPush: info\0"),
    uaPublicBytes,
    asPublicBytes,
    new Uint8Array([0x01]),
  );
  const ikm = await hmacSha256(prkKey, keyInfo);

  const prk = await hmacSha256(salt, ikm);
  const cekBytes = new Uint8Array(
    (
      await hmacSha256(
        prk,
        concatBytes(new TextEncoder().encode("Content-Encoding: aes128gcm\0"), new Uint8Array([0x01])),
      )
    ).slice(0, 16),
  );
  const nonceBytes = new Uint8Array(
    (
      await hmacSha256(
        prk,
        concatBytes(new TextEncoder().encode("Content-Encoding: nonce\0"), new Uint8Array([0x01])),
      )
    ).slice(0, 12),
  );

  const aesKey = await crypto.subtle.importKey("raw", cekBytes, { name: "AES-GCM" }, false, ["decrypt"]);
  const decrypted = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonceBytes, tagLength: 128 }, aesKey, ciphertext),
  );

  // Strip trailing zero padding and final 0x02 delimiter
  let end = decrypted.length - 1;
  while (end >= 0 && decrypted[end] === 0) end--;
  if (end < 0 || decrypted[end] !== 0x02) {
    throw new Error("Invalid RFC 8188 record delimiter");
  }
  return new Uint8Array(decrypted.slice(0, end));
}

export interface SendPushResult {
  ok: boolean;
  status: number;
  stale: boolean;
  error?: string;
}

/**
 * Send an encrypted Web Push notification to a single subscription endpoint.
 */
export async function sendWebPush(
  subscription: WebPushSubscription,
  payloadJson: string,
  vapidKeysJson: string,
  vapidSubject: string,
  options: WebPushOptions = {},
  fetchImpl: typeof fetch = fetch,
): Promise<SendPushResult> {
  const { authorization } = await createVapidAuthHeader(
    subscription.endpoint,
    vapidSubject,
    vapidKeysJson,
  );

  const body = await encryptWebPushPayload(
    new TextEncoder().encode(payloadJson),
    base64UrlToBytes(subscription.p256dh),
    base64UrlToBytes(subscription.auth),
  );

  const headers: Record<string, string> = {
    Authorization: authorization,
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(options.ttl ?? 86400),
    Urgency: options.urgency ?? "normal",
  };
  if (options.topic) {
    headers.Topic = options.topic.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  }

  const resp = await fetchImpl(subscription.endpoint, {
    method: "POST",
    headers,
    body,
  });

  if (resp.ok || resp.status === 201 || resp.status === 202) {
    return { ok: true, status: resp.status, stale: false };
  }

  const errText = await resp.text().catch(() => "");
  return {
    ok: false,
    status: resp.status,
    stale: resp.status === 404 || resp.status === 410,
    error: `Push service ${resp.status}: ${errText.slice(0, 200)}`,
  };
}

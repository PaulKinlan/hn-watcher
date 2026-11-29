import type { AuthenticatorTransportFuture } from "@simplewebauthn/server";

export const RP_NAME = "HN Watcher";
export const WEBAUTHN_CHALLENGE_COOKIE_NAME = "hnw_webauthn_challenge";
export const WEBAUTHN_CHALLENGE_TTL_SECONDS = 300; // 5 minutes
export const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{2,32}$/;

const ALLOWED_WEBAUTHN_HOSTNAMES = new Set([
  "hn-watcher.dev",
  "hn-watcher.kinlan-test.workers.dev",
  "localhost",
  "127.0.0.1",
]);

const VALID_TRANSPORTS = new Set<AuthenticatorTransportFuture>([
  "ble",
  "cable",
  "hybrid",
  "internal",
  "nfc",
  "smart-card",
  "usb",
]);

export interface WebAuthnContext {
  rpID: string;
  origin: string;
}

/**
 * Derive and strictly validate WebAuthn `rpID` and `origin` against an explicit hostname allowlist.
 * Never trusts unvalidated Host headers or arbitrary origins.
 */
export function resolveWebAuthnContext(requestUrl: string): WebAuthnContext | null {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }

  const hostname = url.hostname.toLowerCase();
  if (!ALLOWED_WEBAUTHN_HOSTNAMES.has(hostname)) {
    return null;
  }

  const isLocal = hostname === "localhost" || hostname === "127.0.0.1";
  if (isLocal) {
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  } else if (url.protocol !== "https:") {
    return null;
  }

  return {
    rpID: hostname,
    origin: url.origin,
  };
}

/**
 * Encode an application user ID to a WebAuthn-compliant 1..64 byte Uint8Array.
 */
export async function encodeWebAuthnUserId(userId: string): Promise<Uint8Array<ArrayBuffer>> {
  const encoded = new TextEncoder().encode(userId);
  if (encoded.length >= 1 && encoded.length <= 64) {
    return encoded;
  }
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return new Uint8Array(digest);
}

export function parseTransports(raw: string | null | undefined): AuthenticatorTransportFuture[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (t): t is AuthenticatorTransportFuture =>
        typeof t === "string" && VALID_TRANSPORTS.has(t as AuthenticatorTransportFuture),
    );
  } catch {
    return [];
  }
}

export function inferDeviceName(
  userAgent: string | null | undefined,
  customName?: string | null,
): string {
  if (typeof customName === "string" && customName.trim().length > 0) {
    return customName.trim().slice(0, 80);
  }
  const ua = userAgent || "";
  if (/iPhone/i.test(ua)) return "iPhone Passkey";
  if (/iPad/i.test(ua)) return "iPad Passkey";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Mac Passkey";
  if (/Android/i.test(ua)) return "Android Passkey";
  if (/Windows/i.test(ua)) return "Windows Passkey";
  if (/Linux/i.test(ua)) return "Linux Passkey";
  return "Passkey";
}

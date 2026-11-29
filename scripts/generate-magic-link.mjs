#!/usr/bin/env node
/**
 * Generate a signed Magic Link URL for logging into HN Watcher without external OAuth.
 *
 * Usage:
 *   OAUTH_STATE_ENCRYPTION_KEY="..." node scripts/generate-magic-link.mjs <userId> [username] [baseUrl] [ttlHours]
 *
 * Example:
 *   OAUTH_STATE_ENCRYPTION_KEY="..." npm run magic-link -- 25f41957-737e-448b-bae4-dec9937eed5b paulkinlan https://hn-watcher.dev
 */

import { webcrypto } from "node:crypto";

const secret = process.env.OAUTH_STATE_ENCRYPTION_KEY;
if (!secret) {
  console.error("Error: OAUTH_STATE_ENCRYPTION_KEY environment variable is required.");
  process.exit(1);
}

const [uid, username = "paulkinlan", baseUrl = "https://hn-watcher.dev", ttlHoursRaw = "24"] =
  process.argv.slice(2);

if (!uid) {
  console.error(
    "Usage: OAUTH_STATE_ENCRYPTION_KEY=... node scripts/generate-magic-link.mjs <userId> [username] [baseUrl] [ttlHours]",
  );
  process.exit(1);
}

const ttlSeconds = Math.max(60, Math.round(Number(ttlHoursRaw) * 3600));
const exp = Math.floor(Date.now() / 1000) + ttlSeconds;

function toBase64Url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

const payload = {
  uid,
  username,
  exp,
  purpose: "magic-link",
};

const encodedPayload = toBase64Url(Buffer.from(JSON.stringify(payload), "utf8"));
const key = await webcrypto.subtle.importKey(
  "raw",
  new TextEncoder().encode(secret),
  { name: "HMAC", hash: "SHA-256" },
  false,
  ["sign"],
);
const sig = await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode(encodedPayload));
const token = `${encodedPayload}.${toBase64Url(sig)}`;
const cleanBase = baseUrl.replace(/\/+$/, "");

console.log(`${cleanBase}/auth/magic?token=${encodeURIComponent(token)}`);

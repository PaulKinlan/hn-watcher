#!/usr/bin/env node
/**
 * Generate a single-use, 15-minute account claim URL using Wrangler D1 directly.
 * Requires ZERO secret environment variables — only an authenticated Wrangler CLI session.
 *
 * Usage:
 *   npm run claim-link -- <username> [baseUrl] [ttlMinutes]
 *
 * Example:
 *   npm run claim-link -- paulkinlan https://hn-watcher.dev
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "..");
const wranglerBin = resolve(appRoot, "node_modules/.bin/wrangler");

const [usernameArg, baseUrlArg = "https://hn-watcher.dev", ttlMinutesArg = "15"] =
  process.argv.slice(2);

const username = (usernameArg || "").trim();
if (!username) {
  console.error("Usage: npm run claim-link -- <username> [baseUrl] [ttlMinutes]");
  process.exit(1);
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runD1Query(sql) {
  const output = execFileSync(
    wranglerBin,
    ["d1", "execute", "hn-watcher-db", "--remote", "--json", "--command", sql],
    {
      cwd: appRoot,
      env: { ...process.env, CI: "true" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const parsed = JSON.parse(output);
  if (!Array.isArray(parsed) || !parsed[0]?.success) {
    throw new Error(`D1 query failed: ${output}`);
  }
  return parsed[0].results || [];
}

const rows = runD1Query(
  `SELECT id, username FROM users WHERE lower(username) = lower(${sqlLiteral(username)}) LIMIT 1;`,
);

if (rows.length === 0) {
  console.error(`No user found in hn-watcher-db with username "${username}".`);
  process.exit(1);
}

const user = rows[0];
const ttlMinutes = Math.min(120, Math.max(1, Math.round(Number(ttlMinutesArg) || 15)));
const nowSeconds = Math.floor(Date.now() / 1000);
const expiresAt = nowSeconds + ttlMinutes * 60;

const rawToken = randomBytes(32).toString("base64url");
const tokenHash = createHash("sha256").update(rawToken).digest("hex");
const redirectTo = "/?setupPasskey=1";

runD1Query(
  `DELETE FROM claim_tokens WHERE expires_at < ${nowSeconds}; ` +
    `INSERT INTO claim_tokens (token_hash, user_id, redirect_to, expires_at) ` +
    `VALUES (${sqlLiteral(tokenHash)}, ${sqlLiteral(user.id)}, ${sqlLiteral(redirectTo)}, ${expiresAt});`,
);

const cleanBase = baseUrlArg.replace(/\/+$/, "");
console.log(`${cleanBase}/auth/claim?token=${encodeURIComponent(rawToken)}`);

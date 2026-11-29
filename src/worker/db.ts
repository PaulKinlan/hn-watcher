import type {
  ActivityEventRecord,
  EntityType,
  EventType,
  KeywordMatchType,
  PushSubscriptionRecord,
  UserNotificationSettings,
  WatchedItemRecord,
  WatchedKeywordRecord,
  WatchedUserRecord,
} from "../shared/types";
import { VALID_EVENT_TYPES } from "../shared/types";

export interface UserRow {
  id: string;
  username: string;
  avatar_url: string | null;
  created_at: string;
  is_admin: number;
  muted_event_types: string | null;
  email?: string | null;
  github_id?: string | null;
  quiet_hours_enabled?: number | null;
  quiet_start_hour?: number | null;
  quiet_end_hour?: number | null;
  timezone_offset_minutes?: number | null;
  last_read_event_id?: number | null;
}

export async function getUserById(db: D1Database, id: string): Promise<UserRow | null> {
  return db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
}

export async function getUserByEmail(db: D1Database, email: string): Promise<UserRow | null> {
  return db
    .prepare("SELECT * FROM users WHERE lower(email) = lower(?) LIMIT 1")
    .bind(email)
    .first<UserRow>();
}

export async function getUserByGithubId(db: D1Database, githubId: string): Promise<UserRow | null> {
  return db
    .prepare("SELECT * FROM users WHERE github_id = ? LIMIT 1")
    .bind(githubId)
    .first<UserRow>();
}

export async function getUserByUsername(db: D1Database, username: string): Promise<UserRow | null> {
  return db
    .prepare("SELECT * FROM users WHERE lower(username) = lower(?) LIMIT 1")
    .bind(username)
    .first<UserRow>();
}

export async function upsertUser(
  db: D1Database,
  params: {
    id: string;
    username: string;
    avatarUrl?: string | null;
    email?: string | null;
    githubId?: string | null;
    isAdmin?: boolean;
  },
): Promise<UserRow> {
  await db
    .prepare(
      `INSERT INTO users (id, username, avatar_url, email, github_id, is_admin)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         username = COALESCE(excluded.username, users.username),
         avatar_url = COALESCE(excluded.avatar_url, users.avatar_url),
         email = COALESCE(excluded.email, users.email),
         github_id = COALESCE(excluded.github_id, users.github_id)`,
    )
    .bind(
      params.id,
      params.username,
      params.avatarUrl ?? null,
      params.email ?? null,
      params.githubId ?? null,
      params.isAdmin ? 1 : 0,
    )
    .run();
  const row = await getUserById(db, params.id);
  if (!row) throw new Error("Failed to read upserted user");
  return row;
}

export async function isUserAdmin(db: D1Database, id: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT is_admin FROM users WHERE id = ?")
    .bind(id)
    .first<{ is_admin: number }>();
  return row?.is_admin === 1;
}

// --- Watched Users ---
export async function getWatchedUsers(
  db: D1Database,
  userId: string,
): Promise<WatchedUserRecord[]> {
  const { results } = await db
    .prepare("SELECT * FROM watched_users WHERE user_id = ? ORDER BY added_at DESC")
    .bind(userId)
    .all<WatchedUserRecord>();
  return results;
}

export async function addWatchedUser(
  db: D1Database,
  userId: string,
  username: string,
): Promise<void> {
  await db
    .prepare("INSERT OR IGNORE INTO watched_users (user_id, username) VALUES (?, ?)")
    .bind(userId, username)
    .run();
}

export async function removeWatchedUser(
  db: D1Database,
  userId: string,
  username: string,
): Promise<void> {
  await db
    .prepare("DELETE FROM watched_users WHERE user_id = ? AND username = ?")
    .bind(userId, username)
    .run();
}

export async function updateUserSnapshot(
  db: D1Database,
  userId: string,
  username: string,
  karma: number,
  submittedIds: number[],
  about: string,
  snapshot: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE watched_users
       SET last_karma = ?, last_submitted_ids = ?, last_about = ?,
           last_snapshot = ?, last_checked_at = datetime('now')
       WHERE user_id = ? AND username = ?`,
    )
    .bind(
      karma,
      JSON.stringify(submittedIds.slice(0, 50)),
      about || "",
      snapshot,
      userId,
      username,
    )
    .run();
}

export async function getDistinctWatchedUsernames(db: D1Database): Promise<
  Array<{
    username: string;
    last_karma: number | null;
    last_submitted_ids: string;
    last_about: string | null;
  }>
> {
  const { results } = await db
    .prepare(
      `SELECT username,
              MAX(last_karma) AS last_karma,
              MAX(last_submitted_ids) AS last_submitted_ids,
              MAX(last_about) AS last_about
       FROM watched_users
       GROUP BY username`,
    )
    .all<{
      username: string;
      last_karma: number | null;
      last_submitted_ids: string;
      last_about: string | null;
    }>();
  return results;
}

export async function getUsersWatching(db: D1Database, hnUsername: string): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT DISTINCT user_id FROM watched_users WHERE username = ?")
    .bind(hnUsername)
    .all<{ user_id: string }>();
  return results.map((r) => r.user_id);
}

export async function isStillWatchingUser(
  db: D1Database,
  userId: string,
  hnUsername: string,
): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM watched_users WHERE user_id = ? AND username = ? LIMIT 1")
    .bind(userId, hnUsername)
    .first<{ ok: number }>();
  return Boolean(row);
}

export async function bulkUpdateUserSnapshot(
  db: D1Database,
  hnUsername: string,
  karma: number,
  submittedIds: number[],
  about: string,
  snapshot: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE watched_users
       SET last_karma = ?, last_submitted_ids = ?, last_about = ?,
           last_snapshot = ?, last_checked_at = datetime('now')
       WHERE username = ?`,
    )
    .bind(karma, JSON.stringify(submittedIds.slice(0, 50)), about || "", snapshot, hnUsername)
    .run();
}

// --- Watched Items ---
export async function getWatchedItems(
  db: D1Database,
  userId: string,
): Promise<WatchedItemRecord[]> {
  const { results } = await db
    .prepare("SELECT * FROM watched_items WHERE user_id = ? ORDER BY added_at DESC")
    .bind(userId)
    .all<WatchedItemRecord>();
  return results;
}

export async function addWatchedItem(
  db: D1Database,
  userId: string,
  itemId: number,
  itemType: string,
  title: string,
): Promise<void> {
  await db
    .prepare(
      "INSERT OR IGNORE INTO watched_items (user_id, item_id, item_type, title) VALUES (?, ?, ?, ?)",
    )
    .bind(userId, itemId, itemType, title)
    .run();
}

export async function removeWatchedItem(
  db: D1Database,
  userId: string,
  itemId: number,
): Promise<void> {
  await db
    .prepare("DELETE FROM watched_items WHERE user_id = ? AND item_id = ?")
    .bind(userId, itemId)
    .run();
}

export async function updateItemSnapshot(
  db: D1Database,
  userId: string,
  itemId: number,
  score: number,
  descendants: number,
  text: string,
  kids: number[],
  snapshot: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE watched_items
       SET last_score = ?, last_descendants = ?, last_text = ?, last_kids = ?,
           last_snapshot = ?, last_checked_at = datetime('now')
       WHERE user_id = ? AND item_id = ?`,
    )
    .bind(
      score,
      descendants,
      text || "",
      JSON.stringify(kids.slice(0, 100)),
      snapshot,
      userId,
      itemId,
    )
    .run();
}

export async function getDistinctWatchedItems(db: D1Database): Promise<
  Array<{
    item_id: number;
    item_type: string | null;
    title: string | null;
    last_score: number;
    last_descendants: number;
    last_text: string | null;
    last_kids: string | null;
  }>
> {
  const { results } = await db
    .prepare(
      `SELECT item_id,
              MAX(item_type) AS item_type,
              MAX(title) AS title,
              MAX(last_score) AS last_score,
              MAX(last_descendants) AS last_descendants,
              MAX(last_text) AS last_text,
              MAX(last_kids) AS last_kids
       FROM watched_items
       GROUP BY item_id`,
    )
    .all<{
      item_id: number;
      item_type: string | null;
      title: string | null;
      last_score: number;
      last_descendants: number;
      last_text: string | null;
      last_kids: string | null;
    }>();
  return results;
}

export async function getUsersWatchingItem(db: D1Database, itemId: number): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT DISTINCT user_id FROM watched_items WHERE item_id = ?")
    .bind(itemId)
    .all<{ user_id: string }>();
  return results.map((r) => r.user_id);
}

export async function isStillWatchingItem(
  db: D1Database,
  userId: string,
  itemId: number,
): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM watched_items WHERE user_id = ? AND item_id = ? LIMIT 1")
    .bind(userId, itemId)
    .first<{ ok: number }>();
  return Boolean(row);
}

export async function bulkUpdateItemSnapshot(
  db: D1Database,
  itemId: number,
  score: number,
  descendants: number,
  text: string,
  kids: number[],
  snapshot: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE watched_items
       SET last_score = ?, last_descendants = ?, last_text = ?, last_kids = ?,
           last_snapshot = ?, last_checked_at = datetime('now')
       WHERE item_id = ?`,
    )
    .bind(score, descendants, text || "", JSON.stringify(kids.slice(0, 100)), snapshot, itemId)
    .run();
}

// --- Watched Keywords / Domains ---
export async function getWatchedKeywords(
  db: D1Database,
  userId: string,
): Promise<WatchedKeywordRecord[]> {
  const { results } = await db
    .prepare("SELECT * FROM watched_keywords WHERE user_id = ? ORDER BY added_at DESC")
    .bind(userId)
    .all<WatchedKeywordRecord>();
  return results;
}

export async function getAllWatchedKeywords(db: D1Database): Promise<WatchedKeywordRecord[]> {
  const { results } = await db
    .prepare("SELECT * FROM watched_keywords ORDER BY id ASC")
    .all<WatchedKeywordRecord>();
  return results;
}

export async function addWatchedKeyword(
  db: D1Database,
  userId: string,
  pattern: string,
  matchType: KeywordMatchType,
): Promise<WatchedKeywordRecord | null> {
  await db
    .prepare(
      "INSERT OR IGNORE INTO watched_keywords (user_id, pattern, match_type) VALUES (?, ?, ?)",
    )
    .bind(userId, pattern, matchType)
    .run();
  return db
    .prepare(
      "SELECT * FROM watched_keywords WHERE user_id = ? AND pattern = ? AND match_type = ? LIMIT 1",
    )
    .bind(userId, pattern, matchType)
    .first<WatchedKeywordRecord>();
}

export async function removeWatchedKeyword(
  db: D1Database,
  userId: string,
  keywordId: number,
): Promise<void> {
  await db
    .prepare("DELETE FROM watched_keywords WHERE id = ? AND user_id = ?")
    .bind(keywordId, userId)
    .run();
}

export async function updateKeywordMatchedIds(
  db: D1Database,
  keywordId: number,
  matchedIds: number[],
): Promise<void> {
  await db
    .prepare(
      "UPDATE watched_keywords SET last_matched_ids = ?, last_checked_at = datetime('now') WHERE id = ?",
    )
    .bind(JSON.stringify(matchedIds.slice(-100)), keywordId)
    .run();
}

// --- Activity Events ---
export async function getActivityEvents(
  db: D1Database,
  userId: string,
  limit = 60,
): Promise<ActivityEventRecord[]> {
  const { results } = await db
    .prepare("SELECT * FROM activity_events WHERE user_id = ? ORDER BY id DESC LIMIT ?")
    .bind(userId, limit)
    .all<ActivityEventRecord>();
  return results;
}

export async function getUnreadEventCount(db: D1Database, userId: string): Promise<number> {
  const user = await db
    .prepare("SELECT COALESCE(last_read_event_id, 0) AS last_read_event_id FROM users WHERE id = ?")
    .bind(userId)
    .first<{ last_read_event_id: number }>();
  const lastRead = user?.last_read_event_id ?? 0;
  const row = await db
    .prepare("SELECT COUNT(*) AS cnt FROM activity_events WHERE user_id = ? AND id > ?")
    .bind(userId, lastRead)
    .first<{ cnt: number }>();
  return row?.cnt ?? 0;
}

export async function markAllEventsRead(db: D1Database, userId: string): Promise<number> {
  const latest = await db
    .prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM activity_events WHERE user_id = ?")
    .bind(userId)
    .first<{ max_id: number }>();
  const maxId = latest?.max_id ?? 0;
  await db
    .prepare("UPDATE users SET last_read_event_id = ? WHERE id = ?")
    .bind(maxId, userId)
    .run();
  return maxId;
}

/**
 * Insert an activity event idempotently using `dedup_key`.
 * Returns `true` if a new event row was inserted, `false` if deduplicated.
 */
export async function addActivityEvent(
  db: D1Database,
  userId: string,
  entityType: EntityType,
  entityId: string,
  eventType: EventType,
  eventData: Record<string, unknown>,
  dedupKey?: string | null,
): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO activity_events
       (user_id, entity_type, entity_id, event_type, event_data, dedup_key)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(userId, entityType, entityId, eventType, JSON.stringify(eventData), dedupKey ?? null)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function deleteActivityEvent(
  db: D1Database,
  userId: string,
  eventId: number,
): Promise<void> {
  await db
    .prepare("DELETE FROM activity_events WHERE id = ? AND user_id = ?")
    .bind(eventId, userId)
    .run();
}

export async function clearAllActivityEvents(db: D1Database, userId: string): Promise<void> {
  await db.prepare("DELETE FROM activity_events WHERE user_id = ?").bind(userId).run();
}

// --- Push Subscriptions ---
export async function getPushSubscriptions(
  db: D1Database,
  userId: string,
): Promise<PushSubscriptionRecord[]> {
  const { results } = await db
    .prepare("SELECT * FROM push_subscriptions WHERE user_id = ?")
    .bind(userId)
    .all<PushSubscriptionRecord>();
  return results;
}

export async function addPushSubscription(
  db: D1Database,
  userId: string,
  endpoint: string,
  p256dh: string,
  auth: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id = ?, p256dh = ?, auth = ?`,
    )
    .bind(userId, endpoint, p256dh, auth, userId, p256dh, auth)
    .run();
}

export async function removePushSubscription(db: D1Database, endpoint: string): Promise<void> {
  await db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(endpoint).run();
}

export async function removePushSubscriptionForUser(
  db: D1Database,
  userId: string,
  endpoint: string,
): Promise<void> {
  await db
    .prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?")
    .bind(userId, endpoint)
    .run();
}

// --- Notification Settings (Muted types + Quiet hours + Unread marker) ---
export async function getUserNotificationSettings(
  db: D1Database,
  userId: string,
): Promise<UserNotificationSettings> {
  const row = await db
    .prepare(
      `SELECT muted_event_types, quiet_hours_enabled, quiet_start_hour,
              quiet_end_hour, timezone_offset_minutes, last_read_event_id
       FROM users WHERE id = ?`,
    )
    .bind(userId)
    .first<{
      muted_event_types: string | null;
      quiet_hours_enabled: number | null;
      quiet_start_hour: number | null;
      quiet_end_hour: number | null;
      timezone_offset_minutes: number | null;
      last_read_event_id: number | null;
    }>();

  let muted: EventType[] = [];
  if (row?.muted_event_types) {
    try {
      const parsed = JSON.parse(row.muted_event_types) as string[];
      if (Array.isArray(parsed)) {
        muted = parsed.filter((t): t is EventType =>
          (VALID_EVENT_TYPES as readonly string[]).includes(t),
        );
      }
    } catch {
      muted = [];
    }
  }

  return {
    muted_event_types: muted,
    quiet_hours_enabled: Boolean(row?.quiet_hours_enabled),
    quiet_start_hour: row?.quiet_start_hour ?? 22,
    quiet_end_hour: row?.quiet_end_hour ?? 7,
    timezone_offset_minutes: row?.timezone_offset_minutes ?? 0,
    last_read_event_id: row?.last_read_event_id ?? 0,
  };
}

export async function updateUserNotificationSettings(
  db: D1Database,
  userId: string,
  patch: Partial<Omit<UserNotificationSettings, "last_read_event_id">>,
): Promise<UserNotificationSettings> {
  const current = await getUserNotificationSettings(db, userId);
  const next: UserNotificationSettings = {
    ...current,
    ...patch,
    quiet_start_hour: Math.min(23, Math.max(0, Math.trunc(patch.quiet_start_hour ?? current.quiet_start_hour))),
    quiet_end_hour: Math.min(23, Math.max(0, Math.trunc(patch.quiet_end_hour ?? current.quiet_end_hour))),
    timezone_offset_minutes: Math.min(
      840,
      Math.max(-720, Math.trunc(patch.timezone_offset_minutes ?? current.timezone_offset_minutes)),
    ),
  };

  await db
    .prepare(
      `UPDATE users
       SET muted_event_types = ?,
           quiet_hours_enabled = ?,
           quiet_start_hour = ?,
           quiet_end_hour = ?,
           timezone_offset_minutes = ?
       WHERE id = ?`,
    )
    .bind(
      JSON.stringify(next.muted_event_types),
      next.quiet_hours_enabled ? 1 : 0,
      next.quiet_start_hour,
      next.quiet_end_hour,
      next.timezone_offset_minutes,
      userId,
    )
    .run();

  return next;
}

// --- Admin & Cron Observability ---
export async function getTableCounts(db: D1Database): Promise<Record<string, number>> {
  const row = await db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM users) AS users,
        (SELECT COUNT(*) FROM passkey_credentials) AS passkey_credentials,
        (SELECT COUNT(*) FROM watched_users) AS watched_users,
        (SELECT COUNT(*) FROM watched_items) AS watched_items,
        (SELECT COUNT(*) FROM watched_keywords) AS watched_keywords,
        (SELECT COUNT(*) FROM push_subscriptions) AS push_subscriptions,
        (SELECT COUNT(*) FROM activity_events) AS activity_events,
        (SELECT COUNT(*) FROM cron_runs) AS cron_runs`,
    )
    .first<Record<string, number>>();

  return row ?? {};
}

export async function listUsersForAdmin(
  db: D1Database,
): Promise<Array<{ id: string; username: string; is_admin: number }>> {
  const { results } = await db
    .prepare("SELECT id, username, is_admin FROM users ORDER BY username COLLATE NOCASE ASC")
    .all<{ id: string; username: string; is_admin: number }>();
  return results;
}

// --- Passkey Credentials, WebAuthn Challenges & Claim Tokens ---
export interface PasskeyCredentialRow {
  id: string;
  user_id: string;
  public_key: string;
  counter: number;
  transports: string | null;
  device_name: string | null;
  created_at: string;
  last_used_at: string | null;
}

export interface WebAuthnChallengeRow {
  id: string;
  challenge: string;
  user_id: string | null;
  username: string | null;
  kind: string;
  rp_id: string;
  origin: string;
  expires_at: number;
}

export interface ClaimTokenRow {
  token_hash: string;
  user_id: string;
  redirect_to: string;
  expires_at: number;
}

export async function getPasskeysByUserId(
  db: D1Database,
  userId: string,
): Promise<PasskeyCredentialRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM passkey_credentials WHERE user_id = ? ORDER BY created_at DESC")
    .bind(userId)
    .all<PasskeyCredentialRow>();
  return results;
}

export async function getPasskeyById(
  db: D1Database,
  id: string,
): Promise<PasskeyCredentialRow | null> {
  return db
    .prepare("SELECT * FROM passkey_credentials WHERE id = ? LIMIT 1")
    .bind(id)
    .first<PasskeyCredentialRow>();
}

export async function insertPasskeyCredential(
  db: D1Database,
  params: {
    id: string;
    userId: string;
    publicKey: string;
    counter: number;
    transports?: string | null;
    deviceName?: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO passkey_credentials (id, user_id, public_key, counter, transports, device_name)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      params.id,
      params.userId,
      params.publicKey,
      params.counter,
      params.transports ?? null,
      params.deviceName ?? null,
    )
    .run();
}

export async function updatePasskeyCounter(
  db: D1Database,
  id: string,
  counter: number,
): Promise<void> {
  await db
    .prepare(
      "UPDATE passkey_credentials SET counter = ?, last_used_at = CURRENT_TIMESTAMP WHERE id = ?",
    )
    .bind(counter, id)
    .run();
}

export async function deletePasskeyForUser(
  db: D1Database,
  userId: string,
  id: string,
): Promise<boolean> {
  const res = await db
    .prepare("DELETE FROM passkey_credentials WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function createWebAuthnChallenge(
  db: D1Database,
  params: {
    id: string;
    challenge: string;
    userId: string | null;
    username: string | null;
    kind: "register" | "login";
    rpId: string;
    origin: string;
    expiresAt: number;
  },
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<void> {
  // Opportunistically clean up expired challenges before inserting a fresh one
  await db.prepare("DELETE FROM webauthn_challenges WHERE expires_at < ?").bind(nowSeconds).run();
  await db
    .prepare(
      `INSERT INTO webauthn_challenges (id, challenge, user_id, username, kind, rp_id, origin, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      params.id,
      params.challenge,
      params.userId,
      params.username,
      params.kind,
      params.rpId,
      params.origin,
      params.expiresAt,
    )
    .run();
}

export async function consumeWebAuthnChallenge(
  db: D1Database,
  params: {
    id: string;
    kind: "register" | "login";
    rpId: string;
    origin: string;
  },
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<WebAuthnChallengeRow | null> {
  return db
    .prepare(
      `DELETE FROM webauthn_challenges
       WHERE id = ? AND kind = ? AND rp_id = ? AND origin = ? AND expires_at >= ?
       RETURNING *`,
    )
    .bind(params.id, params.kind, params.rpId, params.origin, nowSeconds)
    .first<WebAuthnChallengeRow>();
}

export async function insertClaimToken(
  db: D1Database,
  params: {
    tokenHash: string;
    userId: string;
    redirectTo?: string;
    expiresAt: number;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO claim_tokens (token_hash, user_id, redirect_to, expires_at)
       VALUES (?, ?, ?, ?)`,
    )
    .bind(
      params.tokenHash,
      params.userId,
      params.redirectTo ?? "/?setupPasskey=1",
      params.expiresAt,
    )
    .run();
}

export async function consumeClaimToken(
  db: D1Database,
  tokenHash: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<{ user_id: string; redirect_to: string } | null> {
  return db
    .prepare(
      `DELETE FROM claim_tokens
       WHERE token_hash = ? AND expires_at >= ?
       RETURNING user_id, redirect_to`,
    )
    .bind(tokenHash, nowSeconds)
    .first<{ user_id: string; redirect_to: string }>();
}

export async function recordCronRunStart(db: D1Database): Promise<number | null> {
  const res = await db
    .prepare("INSERT INTO cron_runs (status) VALUES ('running')")
    .run();
  return res.meta?.last_row_id ?? null;
}

export async function recordCronRunFinish(
  db: D1Database,
  runId: number | null,
  summary: {
    status: "ok" | "error";
    users_checked: number;
    items_checked: number;
    keywords_checked: number;
    events_created: number;
    pushes_sent: number;
    error?: string | null;
  },
): Promise<void> {
  if (!runId) return;
  await db
    .prepare(
      `UPDATE cron_runs
       SET finished_at = datetime('now'),
           status = ?,
           users_checked = ?,
           items_checked = ?,
           keywords_checked = ?,
           events_created = ?,
           pushes_sent = ?,
           error = ?
       WHERE id = ?`,
    )
    .bind(
      summary.status,
      summary.users_checked,
      summary.items_checked,
      summary.keywords_checked,
      summary.events_created,
      summary.pushes_sent,
      summary.error ?? null,
      runId,
    )
    .run();
}

export async function getLastCronRun(db: D1Database): Promise<Record<string, unknown> | null> {
  return db
    .prepare("SELECT * FROM cron_runs ORDER BY id DESC LIMIT 1")
    .first<Record<string, unknown>>();
}

export interface HNUser {
  id: string;
  created: number;
  karma: number;
  about?: string;
  submitted?: number[];
}

export interface HNItem {
  id: number;
  type: "story" | "comment" | "poll" | "job" | "pollopt";
  by?: string;
  time: number;
  title?: string;
  url?: string;
  text?: string;
  score?: number;
  descendants?: number;
  kids?: number[];
  parent?: number;
  deleted?: boolean;
  dead?: boolean;
}

export type EventType =
  | "karma_change"
  | "new_submission"
  | "profile_edit"
  | "score_change"
  | "new_comment"
  | "item_edit"
  | "keyword_match";

export const VALID_EVENT_TYPES: readonly EventType[] = [
  "karma_change",
  "new_submission",
  "profile_edit",
  "score_change",
  "new_comment",
  "item_edit",
  "keyword_match",
] as const;

export type EntityType = "user" | "item" | "keyword";

export type KeywordMatchType = "keyword" | "domain";

export interface AuthUser {
  id: string;
  username: string;
  avatar_url: string | null;
  is_admin: boolean;
  auth_method: "cloudflare-access" | "github" | "magic-link" | "passcode" | "passkey" | "claim";
}

export interface AuthCapabilities {
  cloudflareAccess: boolean;
  github: boolean;
  magicLink: boolean;
  passkey: boolean;
}

export interface PasskeyCredentialSummary {
  id: string;
  device_name: string | null;
  transports: string[];
  created_at: string;
  last_used_at: string | null;
}

export interface WatchedUserRecord {
  id: number;
  user_id: string;
  username: string;
  last_karma: number | null;
  last_submitted_ids: string;
  last_about: string;
  last_snapshot: string;
  added_at: string;
  last_checked_at: string | null;
}

export interface WatchedItemRecord {
  id: number;
  user_id: string;
  item_id: number;
  item_type: string | null;
  title: string | null;
  last_score: number;
  last_descendants: number;
  last_text: string;
  last_kids: string;
  last_snapshot: string;
  added_at: string;
  last_checked_at: string | null;
}

export interface WatchedKeywordRecord {
  id: number;
  user_id: string;
  pattern: string;
  match_type: KeywordMatchType;
  last_matched_ids: string;
  added_at: string;
  last_checked_at: string | null;
}

export interface ActivityEventRecord {
  id: number;
  user_id: string;
  entity_type: EntityType;
  entity_id: string;
  event_type: EventType;
  event_data: string;
  detected_at: string;
  dedup_key?: string | null;
}

export interface PushSubscriptionRecord {
  id: number;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: string;
}

export interface UserNotificationSettings {
  muted_event_types: EventType[];
  quiet_hours_enabled: boolean;
  quiet_start_hour: number;
  quiet_end_hour: number;
  timezone_offset_minutes: number;
  last_read_event_id: number;
}

export interface PushNotificationPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

export interface DetectedEvent {
  entity_type: EntityType;
  entity_id: string;
  event_type: EventType;
  event_data: Record<string, unknown>;
  dedup_key: string;
  notification: PushNotificationPayload;
}

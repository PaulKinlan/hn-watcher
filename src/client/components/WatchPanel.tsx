import { useState, type FormEvent } from "react";
import { inferMatchType } from "../../shared/keyword-matcher";
import { parseHNShare } from "../../shared/hn-url-parser";
import type {
  EventType,
  KeywordMatchType,
  UserNotificationSettings,
  WatchedItemRecord,
  WatchedKeywordRecord,
  WatchedUserRecord,
} from "../../shared/types";

const EVENT_TYPE_OPTIONS: Array<{ key: EventType; label: string; description: string }> = [
  { key: "score_change", label: "Score changes", description: "Item upvotes/downvotes" },
  { key: "karma_change", label: "Karma changes", description: "User karma updates" },
  { key: "new_comment", label: "New comments", description: "Comments on watched items" },
  { key: "new_submission", label: "New submissions", description: "Posts by watched users" },
  { key: "item_edit", label: "Content edits", description: "Item text changes" },
  { key: "profile_edit", label: "Profile edits", description: "User bio changes" },
  { key: "keyword_match", label: "Keyword/domain matches", description: "HN frontpage/new matches" },
];

type WatchInputMode = "auto" | "user" | "item" | "keyword" | "domain";

interface Props {
  users: WatchedUserRecord[];
  items: WatchedItemRecord[];
  keywords: WatchedKeywordRecord[];
  settings: UserNotificationSettings;
  onAddUser: (username: string) => Promise<void>;
  onAddItem: (itemId: number) => Promise<void>;
  onAddKeyword: (pattern: string, matchType: KeywordMatchType) => Promise<void>;
  onRemoveUser: (username: string) => Promise<void>;
  onRemoveItem: (itemId: number) => Promise<void>;
  onRemoveKeyword: (keywordId: number) => Promise<void>;
  onUpdateSettings: (patch: Partial<Omit<UserNotificationSettings, "last_read_event_id">>) => Promise<void>;
}

function formatOffsetLabel(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${h}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

export function WatchPanel({
  users,
  items,
  keywords,
  settings,
  onAddUser,
  onAddItem,
  onAddKeyword,
  onRemoveUser,
  onRemoveItem,
  onRemoveKeyword,
  onUpdateSettings,
}: Props) {
  const [mode, setMode] = useState<WatchInputMode>("auto");
  const [input, setInput] = useState("");
  const [adding, setAdding] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || adding) return;

    setAdding(true);
    try {
      if (mode === "keyword" || mode === "domain") {
        await onAddKeyword(trimmed, mode);
      } else if (mode === "item") {
        const parsed = parseHNShare(trimmed, undefined, trimmed);
        const itemId = parsed.find((p) => p.type === "item")?.itemId ?? Number(trimmed);
        await onAddItem(itemId);
      } else if (mode === "user") {
        const parsed = parseHNShare(trimmed, undefined, trimmed);
        const username = parsed.find((p) => p.type === "user")?.username ?? trimmed;
        await onAddUser(username);
      } else {
        // Auto-detect: HN URL / item ID / username / domain / multi-word keyword
        const parsed = parseHNShare(trimmed, undefined, trimmed);
        const first = parsed[0];
        if (first?.type === "item" && first.itemId) {
          await onAddItem(first.itemId);
        } else if (/^https?:\/\//i.test(trimmed) && !/news\.ycombinator\.com/i.test(trimmed)) {
          await onAddKeyword(trimmed, "domain");
        } else if (inferMatchType(trimmed) === "domain") {
          await onAddKeyword(trimmed, "domain");
        } else if (/\s/.test(trimmed)) {
          await onAddKeyword(trimmed, "keyword");
        } else if (first?.type === "user" && first.username) {
          await onAddUser(first.username);
        } else {
          await onAddKeyword(trimmed, "keyword");
        }
      }
      setInput("");
    } finally {
      setAdding(false);
    }
  };

  const toggleMuted = async (eventType: EventType) => {
    const nextMuted = settings.muted_event_types.includes(eventType)
      ? settings.muted_event_types.filter((t) => t !== eventType)
      : [...settings.muted_event_types, eventType];
    setSavingSettings(true);
    try {
      await onUpdateSettings({ muted_event_types: nextMuted });
    } finally {
      setSavingSettings(false);
    }
  };

  const browserOffset = -new Date().getTimezoneOffset();

  return (
    <div>
      <form className="watch-form-grid" onSubmit={(e) => void handleSubmit(e)}>
        <label htmlFor="watch-mode" className="sr-only">
          Watch target type
        </label>
        <select
          id="watch-mode"
          className="select"
          value={mode}
          onChange={(e) => setMode(e.target.value as WatchInputMode)}
        >
          <option value="auto">Auto-detect</option>
          <option value="user">HN User</option>
          <option value="item">HN Item ID</option>
          <option value="keyword">Keyword</option>
          <option value="domain">Domain</option>
        </select>

        <label htmlFor="watch-input" className="sr-only">
          HN username, item ID, keyword, or domain
        </label>
        <input
          id="watch-input"
          type="text"
          className="input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Username (pg), item ID/URL, domain (simonwillison.net), or keyword..."
          disabled={adding}
        />

        <button type="submit" className="btn btn-primary" disabled={adding || !input.trim()}>
          {adding ? "Adding…" : "Watch"}
        </button>
      </form>

      {users.length > 0 && (
        <div>
          <div className="section-title">Watched Users ({users.length})</div>
          <div className="watch-list">
            {users.map((u) => (
              <div key={u.username} className="watch-tag">
                <span className="status-dot status-dot--pulse" aria-hidden="true" />
                <a
                  href={`https://news.ycombinator.com/user?id=${encodeURIComponent(u.username)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {u.username}
                </a>
                {u.last_karma != null && (
                  <span style={{ color: "var(--text-muted)", fontSize: "0.75rem" }}>
                    ({u.last_karma} karma)
                  </span>
                )}
                <button
                  type="button"
                  className="watch-tag-remove"
                  aria-label={`Stop watching user ${u.username}`}
                  onClick={() => void onRemoveUser(u.username)}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {items.length > 0 && (
        <div>
          <div className="section-title">Watched Items ({items.length})</div>
          <div className="watch-list">
            {items.map((item) => (
              <div key={item.item_id} className="watch-tag">
                <span className="status-dot status-dot--pulse" aria-hidden="true" />
                <a
                  href={`https://news.ycombinator.com/item?id=${item.item_id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {item.title ? item.title.slice(0, 48) : `#${item.item_id}`}
                </a>
                <button
                  type="button"
                  className="watch-tag-remove"
                  aria-label={`Stop watching item ${item.item_id}`}
                  onClick={() => void onRemoveItem(item.item_id)}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {keywords.length > 0 && (
        <div>
          <div className="section-title">Watched Keywords &amp; Domains ({keywords.length})</div>
          <div className="watch-list">
            {keywords.map((kw) => (
              <div key={kw.id} className="watch-tag">
                <span className="watch-tag-badge">{kw.match_type}</span>
                <span>{kw.pattern}</span>
                <button
                  type="button"
                  className="watch-tag-remove"
                  aria-label={`Stop watching ${kw.match_type} ${kw.pattern}`}
                  onClick={() => void onRemoveKeyword(kw.id)}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="settings-subsection">
        <div className="section-title" style={{ marginTop: 0 }}>
          Mute Notification Types {savingSettings ? "(saving…)" : ""}
        </div>
        <div className="chip-grid">
          {EVENT_TYPE_OPTIONS.map((opt) => {
            const isMuted = settings.muted_event_types.includes(opt.key);
            return (
              <button
                key={opt.key}
                type="button"
                className="filter-chip"
                aria-pressed={isMuted}
                title={opt.description}
                onClick={() => void toggleMuted(opt.key)}
              >
                <span>{opt.label}</span>
                {isMuted && <span className="watch-tag-badge">muted</span>}
              </button>
            );
          })}
        </div>
      </div>

      <div className="settings-subsection">
        <div className="section-title" style={{ marginTop: 0 }}>
          Quiet Hours (suppress Web Push while keeping timeline history)
        </div>
        <div className="quiet-hours-row">
          <label style={{ display: "inline-flex", alignItems: "center", gap: "0.4rem" }}>
            <input
              type="checkbox"
              checked={settings.quiet_hours_enabled}
              onChange={(e) =>
                void onUpdateSettings({
                  quiet_hours_enabled: e.target.checked,
                  timezone_offset_minutes: browserOffset,
                })
              }
            />
            <span>Enable quiet hours</span>
          </label>

          <label style={{ display: "inline-flex", alignItems: "center", gap: "0.35rem" }}>
            <span>From</span>
            <select
              className="select"
              value={settings.quiet_start_hour}
              disabled={!settings.quiet_hours_enabled}
              onChange={(e) =>
                void onUpdateSettings({
                  quiet_start_hour: Number(e.target.value),
                  timezone_offset_minutes: browserOffset,
                })
              }
            >
              {Array.from({ length: 24 }, (_, h) => (
                <option key={h} value={h}>
                  {String(h).padStart(2, "0")}:00
                </option>
              ))}
            </select>
          </label>

          <label style={{ display: "inline-flex", alignItems: "center", gap: "0.35rem" }}>
            <span>to</span>
            <select
              className="select"
              value={settings.quiet_end_hour}
              disabled={!settings.quiet_hours_enabled}
              onChange={(e) =>
                void onUpdateSettings({
                  quiet_end_hour: Number(e.target.value),
                  timezone_offset_minutes: browserOffset,
                })
              }
            >
              {Array.from({ length: 24 }, (_, h) => (
                <option key={h} value={h}>
                  {String(h).padStart(2, "0")}:00
                </option>
              ))}
            </select>
          </label>

          <span style={{ color: "var(--text-muted)", fontSize: "0.78rem" }}>
            Timezone: {formatOffsetLabel(settings.timezone_offset_minutes || browserOffset)}
          </span>
        </div>
      </div>
    </div>
  );
}

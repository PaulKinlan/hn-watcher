import { useState, type RefObject } from "react";
import { stripHtmlToText } from "../../shared/keyword-matcher";
import type { ActivityEventRecord, EntityType, EventType } from "../../shared/types";

const EVENT_ICONS: Record<EventType, string> = {
  new_submission: "📝",
  karma_change: "⬆️",
  profile_edit: "✏️",
  score_change: "⭐",
  new_comment: "💬",
  item_edit: "✏️",
  keyword_match: "🔎",
};

function timeAgo(dateStr: string): string {
  const iso = dateStr.includes("T") ? dateStr : `${dateStr.replace(" ", "T")}Z`;
  const diff = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (Number.isNaN(diff)) return dateStr;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

interface Props {
  events: ActivityEventRecord[];
  unreadCount: number;
  lastReadEventId: number;
  selectedIndex: number;
  filterQuery: string;
  filterEntityType: "" | EntityType;
  filterEventType: "" | EventType;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onFilterQueryChange: (q: string) => void;
  onFilterEntityTypeChange: (t: "" | EntityType) => void;
  onFilterEventTypeChange: (t: "" | EventType) => void;
  onMarkAllRead: () => Promise<void>;
  onDismiss: (id: number) => Promise<void>;
  onClearAll: () => Promise<void>;
}

export function ActivityFeed({
  events,
  unreadCount,
  lastReadEventId,
  selectedIndex,
  filterQuery,
  filterEntityType,
  filterEventType,
  searchInputRef,
  onFilterQueryChange,
  onFilterEntityTypeChange,
  onFilterEventTypeChange,
  onMarkAllRead,
  onDismiss,
  onClearAll,
}: Props) {
  const [clearing, setClearing] = useState(false);

  return (
    <div>
      <div className="toolbar">
        <div className="toolbar-group">
          <label htmlFor="activity-search" className="sr-only">
            Filter activity events
          </label>
          <input
            ref={searchInputRef}
            id="activity-search"
            type="search"
            className="input"
            value={filterQuery}
            onChange={(e) => onFilterQueryChange(e.target.value)}
            placeholder="Filter timeline (/ to focus)…"
          />

          <label htmlFor="filter-entity" className="sr-only">
            Entity filter
          </label>
          <select
            id="filter-entity"
            className="select"
            value={filterEntityType}
            onChange={(e) => onFilterEntityTypeChange(e.target.value as "" | EntityType)}
          >
            <option value="">All targets</option>
            <option value="user">Users</option>
            <option value="item">Items</option>
            <option value="keyword">Keywords/Domains</option>
          </select>

          <label htmlFor="filter-event" className="sr-only">
            Event type filter
          </label>
          <select
            id="filter-event"
            className="select"
            value={filterEventType}
            onChange={(e) => onFilterEventTypeChange(e.target.value as "" | EventType)}
          >
            <option value="">All events</option>
            <option value="new_submission">Submissions</option>
            <option value="new_comment">Comments</option>
            <option value="score_change">Score changes</option>
            <option value="karma_change">Karma changes</option>
            <option value="keyword_match">Keyword matches</option>
            <option value="item_edit">Item edits</option>
            <option value="profile_edit">Profile edits</option>
          </select>
        </div>

        <div className="toolbar-group">
          {unreadCount > 0 && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => void onMarkAllRead()}
            >
              Mark read ({unreadCount})
            </button>
          )}
          {events.length > 0 && (
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={clearing}
              onClick={async () => {
                setClearing(true);
                try {
                  await onClearAll();
                } finally {
                  setClearing(false);
                }
              }}
            >
              {clearing ? "Clearing…" : "Clear all"}
            </button>
          )}
        </div>
      </div>

      {events.length === 0 ? (
        <div className="empty-state">
          <p>No activity events match the current filter. Add HN users, items, or keywords above.</p>
        </div>
      ) : (
        <div>
          {events.map((event, idx) => {
            let data: Record<string, unknown> = {};
            try {
              data =
                typeof event.event_data === "string"
                  ? (JSON.parse(event.event_data) as Record<string, unknown>)
                  : (event.event_data as Record<string, unknown>);
            } catch {
              data = {};
            }

            let icon = EVENT_ICONS[event.event_type] ?? "📋";
            if (event.event_type === "item_edit" && typeof data.summary === "string") {
              if (data.summary.includes("deleted")) icon = "🗑️";
              else if (data.summary.includes("flagged")) icon = "🚩";
            }

            let title = event.entity_id;
            let body = "";
            let url = "";
            let externalUrl = "";

            if (event.entity_type === "user") {
              url = `https://news.ycombinator.com/user?id=${encodeURIComponent(event.entity_id)}`;
              if (event.event_type === "karma_change") {
                const delta = Number(data.delta || 0);
                body = `Karma: ${String(data.prev)} → ${String(data.current)} (${delta > 0 ? "+" : ""}${delta})`;
              } else if (event.event_type === "new_submission") {
                if (data.item_type === "comment") {
                  title = `${event.entity_id} commented`;
                  body = data.text
                    ? stripHtmlToText(String(data.text)).slice(0, 160)
                    : "New comment";
                } else {
                  title = `${event.entity_id} posted`;
                  body = String(data.title || `New ${String(data.item_type || "submission")}`);
                  if (typeof data.url === "string") externalUrl = data.url;
                }
                if (data.item_id) url = `https://news.ycombinator.com/item?id=${String(data.item_id)}`;
              } else if (event.event_type === "profile_edit") {
                body = data.new_about
                  ? `Updated bio: "${stripHtmlToText(String(data.new_about)).slice(0, 140)}"`
                  : "Updated profile bio";
              }
            } else if (event.entity_type === "keyword") {
              title = `Match: ${event.entity_id}`;
              body = String(data.title || `Item #${String(data.item_id || "")}`);
              if (data.item_id) url = `https://news.ycombinator.com/item?id=${String(data.item_id)}`;
              if (typeof data.url === "string") externalUrl = data.url;
            } else {
              url = `https://news.ycombinator.com/item?id=${encodeURIComponent(event.entity_id)}`;
              title = String(data.item_title || `Item #${event.entity_id}`);
              if (event.event_type === "score_change") {
                const delta = Number(data.delta || 0);
                body = `Score: ${String(data.prev)} → ${String(data.current)} (${delta > 0 ? "+" : ""}${delta})`;
              } else if (event.event_type === "new_comment") {
                const delta = Number(data.delta || 1);
                body = `${delta} new comment${delta > 1 ? "s" : ""} (${String(data.current)} total)`;
              } else if (event.event_type === "item_edit") {
                body = String(data.summary || "Content was edited");
              }
            }

            const isUnread = event.id > lastReadEventId;
            const isSelected = idx === selectedIndex;
            const comments = Array.isArray(data.new_comments)
              ? (data.new_comments as Array<{ id: number; by: string; text: string }>)
              : [];

            return (
              <article
                key={event.id}
                className={`event-card ${isUnread ? "event-card--unread" : ""} ${isSelected ? "event-card--selected" : ""}`}
              >
                <span className="event-icon" aria-hidden="true">
                  {icon}
                </span>
                <div className="event-content">
                  <div className="event-title">
                    {title}
                    {isUnread && (
                      <span className="watch-tag-badge" style={{ marginLeft: "0.45rem" }}>
                        new
                      </span>
                    )}
                  </div>
                  {body && <div className="event-body">{body}</div>}

                  {comments.length > 0 && (
                    <div>
                      {comments.map((c) => (
                        <div key={c.id} className="event-detail-box">
                          <strong style={{ color: "var(--hn-orange-ink)" }}>{c.by}:</strong>{" "}
                          <span>{c.text.slice(0, 160)}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {externalUrl && (
                    <div style={{ marginTop: "0.25rem", fontSize: "0.75rem", wordBreak: "break-all" }}>
                      <a href={externalUrl} target="_blank" rel="noopener noreferrer">
                        {externalUrl}
                      </a>
                    </div>
                  )}

                  <div className="event-time">{timeAgo(event.detected_at)}</div>
                </div>

                <div className="event-actions">
                  {url && (
                    <a
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-sm btn-secondary"
                    >
                      View →
                    </a>
                  )}
                  <button
                    type="button"
                    className="watch-tag-remove"
                    aria-label={`Dismiss event ${title}`}
                    onClick={() => void onDismiss(event.id)}
                  >
                    ✕
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

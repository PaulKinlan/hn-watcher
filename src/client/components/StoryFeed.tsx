import { useCallback, useEffect, useState } from "react";
import { extractHostname } from "../../shared/keyword-matcher";
import type { HNFeedKey } from "../../shared/hn-api";
import type { HNItem } from "../../shared/types";

const FEEDS: Array<{ key: HNFeedKey; label: string }> = [
  { key: "top", label: "Top" },
  { key: "new", label: "New" },
  { key: "best", label: "Best" },
  { key: "ask", label: "Ask" },
  { key: "show", label: "Show" },
  { key: "jobs", label: "Jobs" },
];

function timeAgo(unixSeconds: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - unixSeconds));
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

interface Props {
  isAuthenticated: boolean;
  watchedItemIds: Set<number>;
  selectedIndex: number;
  refreshTrigger: number;
  onWatchItem: (itemId: number) => Promise<void>;
  onRequireLogin: () => void;
}

export function StoryFeed({
  isAuthenticated,
  watchedItemIds,
  selectedIndex,
  refreshTrigger,
  onWatchItem,
  onRequireLogin,
}: Props) {
  const [activeFeed, setActiveFeed] = useState<HNFeedKey>("top");
  const [stories, setStories] = useState<Partial<Record<HNFeedKey, HNItem[]>>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [watchingId, setWatchingId] = useState<number | null>(null);

  const loadFeed = useCallback(async (feed: HNFeedKey, force = false) => {
    if (!force && stories[feed]) return;
    setLoading(true);
    setError(null);
    try {
      const resp = await fetch(`/api/hn/${feed}?limit=30`);
      const data = (await resp.json()) as { items?: HNItem[]; error?: string };
      if (!resp.ok) throw new Error(data.error || "Failed to load HN feed");
      setStories((prev) => ({ ...prev, [feed]: data.items ?? [] }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load HN stories");
    } finally {
      setLoading(false);
    }
  }, [stories]);

  useEffect(() => {
    void loadFeed(activeFeed, false);
  }, [activeFeed, loadFeed]);

  useEffect(() => {
    if (refreshTrigger > 0) {
      void loadFeed(activeFeed, true);
    }
  }, [refreshTrigger, activeFeed, loadFeed]);

  const currentStories = stories[activeFeed] ?? [];

  return (
    <div>
      <div className="toolbar">
        <div className="feed-pills" role="group" aria-label="Hacker News feeds">
          {FEEDS.map((feed) => (
            <button
              key={feed.key}
              type="button"
              className="feed-pill"
              aria-pressed={activeFeed === feed.key}
              onClick={() => setActiveFeed(feed.key)}
            >
              {feed.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="btn btn-sm btn-secondary"
          onClick={() => void loadFeed(activeFeed, true)}
          disabled={loading}
        >
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {error && (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      )}

      {loading && currentStories.length === 0 ? (
        <div className="empty-state">Loading {activeFeed} stories…</div>
      ) : currentStories.length === 0 ? (
        <div className="empty-state">No stories available right now.</div>
      ) : (
        <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {currentStories.map((story, idx) => {
            const isWatched = watchedItemIds.has(story.id);
            const isWatching = watchingId === story.id;
            const domain = extractHostname(story.url);
            const isSelected = idx === selectedIndex;

            return (
              <li
                key={story.id}
                className={`story-row ${isSelected ? "story-row--selected" : ""}`}
                data-story-index={idx}
              >
                <span className="story-rank">{idx + 1}.</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div>
                    <a
                      href={story.url || `https://news.ycombinator.com/item?id=${story.id}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="story-title"
                    >
                      {story.title || `Item #${story.id}`}
                    </a>
                    {domain && <span className="story-domain">({domain})</span>}
                  </div>
                  <div className="story-meta">
                    {story.score != null && <span>{story.score} pts · </span>}
                    {story.by && (
                      <>
                        by{" "}
                        <a
                          href={`https://news.ycombinator.com/user?id=${encodeURIComponent(story.by)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {story.by}
                        </a>{" "}
                        ·{" "}
                      </>
                    )}
                    <span>{timeAgo(story.time)} ago</span>
                    {story.descendants != null && (
                      <>
                        {" · "}
                        <a
                          href={`https://news.ycombinator.com/item?id=${story.id}`}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {story.descendants} comments
                        </a>
                      </>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className={`btn btn-sm ${isWatched ? "btn-primary" : "btn-secondary"}`}
                  disabled={isWatched || isWatching}
                  onClick={async () => {
                    if (!isAuthenticated) {
                      onRequireLogin();
                      return;
                    }
                    setWatchingId(story.id);
                    try {
                      await onWatchItem(story.id);
                    } finally {
                      setWatchingId(null);
                    }
                  }}
                >
                  {isWatched ? "Watching" : isWatching ? "…" : "Watch"}
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

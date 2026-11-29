import { useEffect, useState } from "react";

interface ShareResult {
  type: "item" | "user" | "unknown";
  itemId?: number;
  username?: string;
  title?: string;
  itemType?: string;
  by?: string;
  karma?: number;
  status: "watched" | "already_watched" | "error";
  error?: string;
}

interface Props {
  isAuthenticated: boolean;
  onRequireLogin: () => void;
  onDone: () => void;
}

export function ShareView({ isAuthenticated, onRequireLogin, onDone }: Props) {
  const params = new URLSearchParams(window.location.search);
  const title = params.get("title") || "";
  const text = params.get("text") || "";
  const url = params.get("url") || "";

  const [loading, setLoading] = useState(true);
  const [results, setResults] = useState<ShareResult[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!title && !text && !url) {
      setLoading(false);
      return;
    }
    if (!isAuthenticated) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    fetch("/api/share", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, text, url }),
    })
      .then(async (resp) => {
        const data = (await resp.json()) as { results?: ShareResult[]; error?: string };
        if (!resp.ok) throw new Error(data.error || "Failed to process share");
        if (!cancelled) setResults(data.results ?? []);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Share failed");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [title, text, url, isAuthenticated]);

  return (
    <section className="card" aria-label="Web Share Target">
      <div className="dialog-header">
        <h2>Shared to HN Watcher</h2>
        <button type="button" className="btn btn-sm btn-secondary" onClick={onDone}>
          ← Back to Dashboard
        </button>
      </div>

      {!title && !text && !url ? (
        <div className="empty-state">No Hacker News URL or text was shared.</div>
      ) : !isAuthenticated ? (
        <div className="empty-state">
          <p>Sign in first to watch this shared Hacker News item or user.</p>
          <button type="button" className="btn btn-primary" onClick={onRequireLogin}>
            Sign In
          </button>
        </div>
      ) : loading ? (
        <div className="empty-state">Parsing &amp; adding shared Hacker News target…</div>
      ) : error ? (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      ) : (
        <div>
          {results.map((r, i) => (
            <div key={i} className="event-card">
              <span className="watch-tag-badge">{r.type}</span>
              <div className="event-content">
                <div className="event-title">
                  {r.type === "item"
                    ? r.title || `#${r.itemId}`
                    : r.type === "user"
                      ? r.username
                      : "Unrecognized share"}
                </div>
                <div className="event-body">
                  {r.status === "watched"
                    ? "Added to your watchlist."
                    : r.status === "already_watched"
                      ? "Already in your watchlist."
                      : r.error || "Failed to watch."}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

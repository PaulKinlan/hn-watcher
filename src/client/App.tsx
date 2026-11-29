import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityFeed } from "./components/ActivityFeed";
import { LoginDialog, PasskeysDialog, SetupDialog } from "./components/Dialogs";
import { NotificationBanner } from "./components/NotificationBanner";
import { ShareView } from "./components/ShareView";
import { StoryFeed } from "./components/StoryFeed";
import { WatchPanel } from "./components/WatchPanel";
import { useFirebaseSSE } from "./hooks/useFirebaseSSE";
import {
  formatPasskeyError,
  isPasskeySupported,
  registerPasskeyFlow,
  syncAcceptedPasskeysSignal,
} from "./passkey-client";
import type {
  ActivityEventRecord,
  AuthCapabilities,
  AuthUser,
  DetectedEvent,
  EntityType,
  EventType,
  KeywordMatchType,
  PasskeyCredentialSummary,
  UserNotificationSettings,
  WatchedItemRecord,
  WatchedKeywordRecord,
  WatchedUserRecord,
} from "../shared/types";

type MainTab = "stories" | "notifications";

const DEFAULT_SETTINGS: UserNotificationSettings = {
  muted_event_types: [],
  quiet_hours_enabled: false,
  quiet_start_hour: 22,
  quiet_end_hour: 7,
  timezone_offset_minutes: -new Date().getTimezoneOffset(),
  last_read_event_id: 0,
};

export function App() {
  const [user, setUser] = useState<AuthUser | null | undefined>(undefined);
  const [authMethods, setAuthMethods] = useState<AuthCapabilities>({
    cloudflareAccess: false,
    github: false,
    magicLink: true,
    passkey: true,
  });

  const [watchedUsers, setWatchedUsers] = useState<WatchedUserRecord[]>([]);
  const [watchedItems, setWatchedItems] = useState<WatchedItemRecord[]>([]);
  const [watchedKeywords, setWatchedKeywords] = useState<WatchedKeywordRecord[]>([]);
  const [events, setEvents] = useState<ActivityEventRecord[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [settings, setSettings] = useState<UserNotificationSettings>(DEFAULT_SETTINGS);
  const [passkeys, setPasskeys] = useState<PasskeyCredentialSummary[]>([]);
  const [passkeysLoaded, setPasskeysLoaded] = useState(false);
  const [passkeysLoading, setPasskeysLoading] = useState(false);

  const [pushEnabled, setPushEnabled] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(true);
  const [activeTab, setActiveTab] = useState<MainTab>("stories");

  const [filterQuery, setFilterQuery] = useState("");
  const [filterEntityType, setFilterEntityType] = useState<"" | EntityType>("");
  const [filterEventType, setFilterEventType] = useState<"" | EventType>("");

  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [refreshTrigger, setRefreshTrigger] = useState(0);

  const [loginOpen, setLoginOpen] = useState(false);
  const [passkeysOpen, setPasskeysOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupPasskeyDismissed, setSetupPasskeyDismissed] = useState(false);
  const [addingBannerPasskey, setAddingBannerPasskey] = useState(false);
  const [bannerMsg, setBannerMsg] = useState<{ text: string; isError: boolean } | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [isShareRoute, setIsShareRoute] = useState(() => window.location.pathname === "/share");

  const urlParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const authError = urlParams.get("authError");
  const setupPasskeyParam = urlParams.get("setupPasskey") === "1";

  const showMessage = useCallback((text: string, isError = false) => {
    setBannerMsg({ text, isError });
  }, []);

  useEffect(() => {
    if (urlParams.get("login") === "1" || authError) {
      setLoginOpen(true);
    }
  }, [urlParams, authError]);

  // Auth bootstrap
  useEffect(() => {
    fetch("/api/me")
      .then((r) => r.json() as Promise<{ user?: AuthUser | null; authMethods?: typeof authMethods }>)
      .then((data) => {
        setUser(data.user ?? null);
        if (data.authMethods) setAuthMethods(data.authMethods);
        if (data.user) setActiveTab("notifications");
      })
      .catch(() => setUser(null));
  }, []);

  // Push status check
  useEffect(() => {
    if ("serviceWorker" in navigator && "PushManager" in window) {
      navigator.serviceWorker.ready
        .then((reg) => reg.pushManager.getSubscription())
        .then((sub) => setPushEnabled(Boolean(sub)))
        .catch(() => {});
    }
  }, []);

  const fetchWatched = useCallback(async () => {
    const resp = await fetch("/api/watched");
    if (!resp.ok) return;
    const data = (await resp.json()) as {
      users?: WatchedUserRecord[];
      items?: WatchedItemRecord[];
      keywords?: WatchedKeywordRecord[];
    };
    setWatchedUsers(data.users ?? []);
    setWatchedItems(data.items ?? []);
    setWatchedKeywords(data.keywords ?? []);
  }, []);

  const fetchEvents = useCallback(async () => {
    const params = new URLSearchParams({ limit: "60" });
    if (filterQuery.trim()) params.set("q", filterQuery.trim());
    if (filterEntityType) params.set("entityType", filterEntityType);
    if (filterEventType) params.set("type", filterEventType);

    const resp = await fetch(`/api/events?${params.toString()}`);
    if (!resp.ok) return;
    const data = (await resp.json()) as {
      events?: ActivityEventRecord[];
      unreadCount?: number;
      lastReadEventId?: number;
    };
    setEvents(data.events ?? []);
    setUnreadCount(data.unreadCount ?? 0);
    if (typeof data.lastReadEventId === "number") {
      setSettings((prev) => ({ ...prev, last_read_event_id: data.lastReadEventId! }));
    }
  }, [filterQuery, filterEntityType, filterEventType]);

  const fetchSettings = useCallback(async () => {
    const resp = await fetch("/api/settings/notifications");
    if (!resp.ok) return;
    const data = (await resp.json()) as { settings?: UserNotificationSettings };
    if (data.settings) setSettings(data.settings);
  }, []);

  const fetchPasskeys = useCallback(async (): Promise<PasskeyCredentialSummary[]> => {
    setPasskeysLoading(true);
    try {
      const resp = await fetch("/api/auth/passkeys");
      if (!resp.ok) return [];
      const data = (await resp.json()) as { passkeys?: PasskeyCredentialSummary[] };
      const list = data.passkeys ?? [];
      setPasskeys(list);
      setPasskeysLoaded(true);
      if (user) {
        void syncAcceptedPasskeysSignal(user.id, list);
      }
      return list;
    } finally {
      setPasskeysLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (!user) {
      setPasskeys([]);
      setPasskeysLoaded(false);
      return;
    }
    void Promise.all([fetchWatched(), fetchEvents(), fetchSettings(), fetchPasskeys()]);
    const timer = setInterval(() => {
      void fetchEvents();
    }, 30_000);
    return () => clearInterval(timer);
  }, [user, fetchWatched, fetchEvents, fetchSettings, fetchPasskeys]);

  // Listen to Service Worker push broadcasts while tab is open
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMsg = (e: MessageEvent) => {
      if (e.data?.type === "HN_WATCHER_PUSH") {
        setLiveAnnouncement(`Push alert: ${e.data.payload?.title || "New HN activity"}`);
        if (user) void fetchEvents();
      }
    };
    navigator.serviceWorker.addEventListener("message", onMsg);
    return () => navigator.serviceWorker.removeEventListener("message", onMsg);
  }, [user, fetchEvents]);

  // Live Firebase SSE stream
  const handleSSEEvents = useCallback(
    async (detected: DetectedEvent[]) => {
      for (const ev of detected) {
        await fetch("/api/events", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(ev),
        });
      }
      setLiveAnnouncement(detected.map((d) => d.notification.title).join(", "));
      await fetchEvents();
    },
    [fetchEvents],
  );

  const sseStatus = useFirebaseSSE(
    user ? watchedUsers : [],
    user ? watchedItems : [],
    handleSSEEvents,
  );

  // Keyboard shortcuts: j/k navigate, / focus filter, r refresh
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        target?.isContentEditable;

      if (e.key === "/" && !isInput) {
        e.preventDefault();
        if (activeTab === "notifications" && searchInputRef.current) {
          searchInputRef.current.focus();
        } else {
          document.getElementById("watch-input")?.focus();
        }
        return;
      }

      if (isInput || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "j") {
        e.preventDefault();
        setSelectedIndex((prev) => prev + 1);
      } else if (e.key === "k") {
        e.preventDefault();
        setSelectedIndex((prev) => Math.max(0, prev - 1));
      } else if (e.key === "r") {
        e.preventDefault();
        if (activeTab === "stories") setRefreshTrigger((n) => n + 1);
        else if (user) void fetchEvents();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab, user, fetchEvents]);

  useEffect(() => {
    setSelectedIndex(-1);
  }, [activeTab]);

  // Watch mutations
  const addUser = async (username: string) => {
    const resp = await fetch("/api/watch/user", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username }),
    });
    const data = (await resp.json().catch(() => ({}))) as { error?: string };
    if (!resp.ok) {
      showMessage(data.error || "Failed to watch user", true);
      return;
    }
    showMessage(`Now watching HN user "${username}".`);
    await fetchWatched();
  };

  const addItem = async (itemId: number) => {
    const resp = await fetch("/api/watch/item", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemId }),
    });
    const data = (await resp.json().catch(() => ({}))) as { error?: string };
    if (!resp.ok) {
      showMessage(data.error || "Failed to watch item", true);
      return;
    }
    showMessage(`Now watching item #${itemId}.`);
    await fetchWatched();
  };

  const addKeyword = async (pattern: string, matchType: KeywordMatchType) => {
    const resp = await fetch("/api/watch/keyword", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pattern, matchType }),
    });
    const data = (await resp.json().catch(() => ({}))) as { error?: string };
    if (!resp.ok) {
      showMessage(data.error || "Failed to watch keyword", true);
      return;
    }
    showMessage(`Now watching ${matchType} "${pattern}".`);
    await fetchWatched();
  };

  const removeUser = async (username: string) => {
    await fetch(`/api/watch/user/${encodeURIComponent(username)}`, { method: "DELETE" });
    await fetchWatched();
  };

  const removeItem = async (itemId: number) => {
    await fetch(`/api/watch/item/${itemId}`, { method: "DELETE" });
    await fetchWatched();
  };

  const removeKeyword = async (keywordId: number) => {
    await fetch(`/api/watch/keyword/${keywordId}`, { method: "DELETE" });
    await fetchWatched();
  };

  const updateSettings = async (
    patch: Partial<Omit<UserNotificationSettings, "last_read_event_id">>,
  ) => {
    const resp = await fetch("/api/settings/notifications", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (resp.ok) {
      const data = (await resp.json()) as { settings: UserNotificationSettings };
      setSettings(data.settings);
    }
  };

  const markAllRead = async () => {
    const resp = await fetch("/api/events/mark-read", { method: "POST" });
    if (resp.ok) {
      const data = (await resp.json()) as { lastReadEventId: number };
      setUnreadCount(0);
      setSettings((prev) => ({ ...prev, last_read_event_id: data.lastReadEventId }));
    }
  };

  const dismissEvent = async (eventId: number) => {
    setEvents((prev) => prev.filter((e) => e.id !== eventId));
    await fetch(`/api/events/${eventId}`, { method: "DELETE" });
  };

  const clearAllEvents = async () => {
    setEvents([]);
    setUnreadCount(0);
    await fetch("/api/events", { method: "DELETE" });
  };

  const testPush = async () => {
    const resp = await fetch("/api/test-push", { method: "POST" });
    const data = (await resp.json().catch(() => ({}))) as {
      ok?: boolean;
      sent?: number;
      error?: string;
    };
    if (!resp.ok) {
      showMessage(data.error || "Push test failed", true);
    } else {
      showMessage(`Sent test push to ${data.sent ?? 1} device(s).`);
    }
  };

  const handleQuickAddPasskey = async () => {
    if (!user) return;
    setAddingBannerPasskey(true);
    try {
      await registerPasskeyFlow({});
      await fetchPasskeys();
      showMessage("Passkey added! You can now sign in with one tap on this device.");
      if (setupPasskeyParam) {
        window.history.replaceState({}, "", window.location.pathname);
      }
    } catch (err) {
      showMessage(formatPasskeyError(err), true);
    } finally {
      setAddingBannerPasskey(false);
    }
  };

  const showSetupPasskeyPrompt =
    Boolean(user) &&
    (setupPasskeyParam || user?.auth_method === "claim") &&
    passkeysLoaded &&
    passkeys.length === 0 &&
    !setupPasskeyDismissed &&
    isPasskeySupported();

  const watchedCount = watchedUsers.length + watchedItems.length + watchedKeywords.length;
  const watchedItemIdSet = useMemo(
    () => new Set(watchedItems.map((i) => i.item_id)),
    [watchedItems],
  );

  return (
    <div className="container">
      <a href="#main-content" className="skip-link">
        Skip to content
      </a>

      <div aria-live="polite" className="sr-only">
        {liveAnnouncement}
      </div>

      <header className="app-header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            Y
          </span>
          <h1>HN Watcher</h1>
          {user && sseStatus.activeStreams > 0 && (
            <span className="sse-pill" title="Live Firebase SSE connections">
              <span className="status-dot status-dot--pulse" aria-hidden="true" />
              Live {sseStatus.connectedStreams}/{sseStatus.activeStreams}
            </span>
          )}
        </div>

        <div className="header-actions">
          {user ? (
            <>
              <span className="user-badge">{user.username}</span>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={() => setPasskeysOpen(true)}
              >
                Passkeys{passkeysLoaded && passkeys.length > 0 ? ` (${passkeys.length})` : ""}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={() => void testPush()}
                disabled={!pushEnabled}
                title={pushEnabled ? "Send test notification" : "Enable push notifications first"}
              >
                Test Push
              </button>
              {user.is_admin && (
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() => setSetupOpen(true)}
                >
                  Admin
                </button>
              )}
              <form action="/auth/logout" method="POST" style={{ margin: 0 }}>
                <button type="submit" className="btn btn-sm btn-secondary">
                  Logout
                </button>
              </form>
            </>
          ) : user === null ? (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => setLoginOpen(true)}
            >
              Sign In
            </button>
          ) : null}
        </div>
      </header>

      <main id="main-content">
        {bannerMsg && (
          <div
            className={`alert ${bannerMsg.isError ? "alert--error" : "alert--success"}`}
            role={bannerMsg.isError ? "alert" : "status"}
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}
          >
            <span>{bannerMsg.text}</span>
            <button
              type="button"
              className="watch-tag-remove"
              aria-label="Dismiss notice"
              onClick={() => setBannerMsg(null)}
            >
              ✕
            </button>
          </div>
        )}

        {isShareRoute ? (
          <ShareView
            isAuthenticated={Boolean(user)}
            onRequireLogin={() => setLoginOpen(true)}
            onDone={() => {
              window.history.replaceState({}, "", "/");
              setIsShareRoute(false);
              if (user) void fetchWatched();
            }}
          />
        ) : (
          <>
            {user && (
              <>
                {showSetupPasskeyPrompt && (
                  <div className="notification-banner" role="region" aria-label="Passkey setup recommendation">
                    <div>
                      <p>
                        <strong>Welcome back, {user.username}!</strong> Add a passkey to this device
                        for instant Touch ID, Face ID, or security key sign-in next time.
                      </p>
                      <p className="notification-hint">
                        Claim links expire after one use—saving a passkey keeps your account easy to
                        access.
                      </p>
                    </div>
                    <div className="header-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={addingBannerPasskey}
                        onClick={() => void handleQuickAddPasskey()}
                      >
                        {addingBannerPasskey ? "Adding…" : "Add Passkey to This Device"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setSetupPasskeyDismissed(true)}
                      >
                        Later
                      </button>
                    </div>
                  </div>
                )}

                <NotificationBanner
                  enabled={pushEnabled}
                  onEnable={() => setPushEnabled(true)}
                  onDisable={() => setPushEnabled(false)}
                  onMessage={showMessage}
                />

                <section className="settings-accordion" aria-label="Watchlist and notification settings">
                  <button
                    type="button"
                    className="settings-toggle"
                    aria-expanded={settingsOpen}
                    onClick={() => setSettingsOpen((o) => !o)}
                  >
                    <span className="settings-toggle-left">
                      <span aria-hidden="true">{settingsOpen ? "▾" : "▸"}</span>
                      <span>Watch Settings &amp; Quiet Hours</span>
                      {watchedCount > 0 && <span className="count-pill">{watchedCount}</span>}
                    </span>
                    <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                      {settings.quiet_hours_enabled ? "Quiet hours on" : "Alerts active"}
                    </span>
                  </button>

                  {settingsOpen && (
                    <div className="settings-body">
                      <WatchPanel
                        users={watchedUsers}
                        items={watchedItems}
                        keywords={watchedKeywords}
                        settings={settings}
                        onAddUser={addUser}
                        onAddItem={addItem}
                        onAddKeyword={addKeyword}
                        onRemoveUser={removeUser}
                        onRemoveItem={removeItem}
                        onRemoveKeyword={removeKeyword}
                        onUpdateSettings={updateSettings}
                      />
                    </div>
                  )}
                </section>
              </>
            )}

            {user === null && (
              <div className="notification-banner" style={{ alignItems: "center" }}>
                <div>
                  <p>
                    <strong>Public Read-Only Mode:</strong> Browse live edge-cached Hacker News
                    feeds below.
                  </p>
                  <p className="notification-hint">
                    Sign in to watch users, threads, keywords, or domains with real-time SSE and
                    Web Push alerts.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setLoginOpen(true)}
                >
                  Sign In
                </button>
              </div>
            )}

            <div className="main-tabs" role="tablist" aria-label="HN Watcher sections">
              {user && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "notifications"}
                  className="main-tab"
                  onClick={() => setActiveTab("notifications")}
                >
                  <span>Activity Timeline</span>
                  {unreadCount > 0 && <span className="count-pill">{unreadCount}</span>}
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "stories"}
                className="main-tab"
                onClick={() => setActiveTab("stories")}
              >
                <span>HN Stories</span>
              </button>
            </div>

            <div className="tab-panel" role="tabpanel">
              {activeTab === "notifications" && user ? (
                <ActivityFeed
                  events={events}
                  unreadCount={unreadCount}
                  lastReadEventId={settings.last_read_event_id}
                  selectedIndex={selectedIndex}
                  filterQuery={filterQuery}
                  filterEntityType={filterEntityType}
                  filterEventType={filterEventType}
                  searchInputRef={searchInputRef}
                  onFilterQueryChange={setFilterQuery}
                  onFilterEntityTypeChange={setFilterEntityType}
                  onFilterEventTypeChange={setFilterEventType}
                  onMarkAllRead={markAllRead}
                  onDismiss={dismissEvent}
                  onClearAll={clearAllEvents}
                />
              ) : (
                <StoryFeed
                  isAuthenticated={Boolean(user)}
                  watchedItemIds={watchedItemIdSet}
                  selectedIndex={selectedIndex}
                  refreshTrigger={refreshTrigger}
                  onWatchItem={addItem}
                  onRequireLogin={() => setLoginOpen(true)}
                />
              )}
            </div>
          </>
        )}
      </main>

      <footer className="app-footer">
        Shortcuts: <span className="kbd">j</span> / <span className="kbd">k</span> navigate ·{" "}
        <span className="kbd">/</span> filter · <span className="kbd">r</span> refresh · Cloudflare
        Workers + D1 + Web Push
      </footer>

      <LoginDialog
        open={loginOpen}
        authMethods={authMethods}
        authError={authError}
        onAuthenticated={(signedInUser) => {
          setUser(signedInUser);
          setActiveTab("notifications");
          showMessage(`Signed in as ${signedInUser.username}.`);
        }}
        onClose={() => setLoginOpen(false)}
      />

      {user && (
        <PasskeysDialog
          open={passkeysOpen}
          user={user}
          passkeys={passkeys}
          loading={passkeysLoading}
          onRefresh={fetchPasskeys}
          onClose={() => setPasskeysOpen(false)}
        />
      )}

      {user?.is_admin && <SetupDialog open={setupOpen} onClose={() => setSetupOpen(false)} />}
    </div>
  );
}

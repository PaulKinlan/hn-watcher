import { useEffect, useRef, useState } from "react";
import type { AuthCapabilities, AuthUser, PasskeyCredentialSummary } from "../../shared/types";
import type { PollResult } from "../../worker/poller";
import {
  formatPasskeyError,
  isPasskeySupported,
  loginWithPasskeyFlow,
  registerPasskeyFlow,
  syncAcceptedPasskeysSignal,
} from "../passkey-client";

interface LoginDialogProps {
  open: boolean;
  authMethods: AuthCapabilities;
  authError?: string | null;
  onAuthenticated: (user: AuthUser) => void;
  onClose: () => void;
}

export function LoginDialog({
  open,
  authMethods,
  authError,
  onAuthenticated,
  onClose,
}: LoginDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [signupUsername, setSignupUsername] = useState("");
  const [busyMode, setBusyMode] = useState<"login" | "register" | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const webAuthnSupported = isPasskeySupported();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setLocalError(null);
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const handlePasskeySignIn = async () => {
    setBusyMode("login");
    setLocalError(null);
    try {
      const user = await loginWithPasskeyFlow();
      onAuthenticated(user);
      onClose();
    } catch (err) {
      setLocalError(formatPasskeyError(err));
    } finally {
      setBusyMode(null);
    }
  };

  const handlePasskeySignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = signupUsername.trim();
    if (!/^[a-zA-Z0-9_-]{2,32}$/.test(trimmed)) {
      setLocalError("Username must be 2–32 characters (letters, numbers, _ or -).");
      return;
    }
    setBusyMode("register");
    setLocalError(null);
    try {
      const { user } = await registerPasskeyFlow({ username: trimmed });
      setSignupUsername("");
      onAuthenticated(user);
      onClose();
    } catch (err) {
      setLocalError(formatPasskeyError(err));
    } finally {
      setBusyMode(null);
    }
  };

  const displayError = localError || authError;

  return (
    <dialog
      ref={dialogRef}
      className="app-dialog"
      aria-labelledby="login-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="dialog-header">
        <h2 id="login-dialog-title">Sign in to HN Watcher</h2>
        <button type="button" className="btn btn-sm btn-secondary" onClick={onClose}>
          Close
        </button>
      </div>

      {displayError && (
        <div className="alert alert--error" role="alert">
          {displayError}
        </div>
      )}

      <p className="dialog-intro">
        Browse live Hacker News feeds without an account, or sign in with a passkey to manage
        watchlists, keyword alerts, quiet hours, and Web Push notifications.
      </p>

      <div className="auth-stack">
        {authMethods.passkey && (
          <div className="auth-section">
            <button
              type="button"
              className="btn btn-primary auth-primary-btn"
              disabled={!webAuthnSupported || busyMode !== null}
              onClick={() => void handlePasskeySignIn()}
            >
              {busyMode === "login" ? "Waiting for passkey…" : "Sign in with Passkey"}
            </button>

            {!webAuthnSupported && (
              <p className="dialog-hint" role="status">
                Passkeys require a modern browser over HTTPS or localhost.
              </p>
            )}

            <form className="passkey-signup-form" onSubmit={(e) => void handlePasskeySignUp(e)}>
              <div className="passkey-divider">
                <span>New here? Create an account with a passkey</span>
              </div>
              <label htmlFor="passkey-signup-username" className="field-label">
                Choose a username
              </label>
              <div className="passkey-signup-row">
                <input
                  id="passkey-signup-username"
                  type="text"
                  className="input"
                  value={signupUsername}
                  onChange={(e) => setSignupUsername(e.target.value)}
                  placeholder="e.g. alice_hn"
                  autoComplete="username webauthn"
                  minLength={2}
                  maxLength={32}
                  pattern="[a-zA-Z0-9_-]{2,32}"
                  disabled={!webAuthnSupported || busyMode !== null}
                  required
                />
                <button
                  type="submit"
                  className="btn btn-secondary"
                  disabled={!webAuthnSupported || busyMode !== null}
                >
                  {busyMode === "register" ? "Creating…" : "Create account"}
                </button>
              </div>
            </form>
          </div>
        )}

        {authMethods.github && (
          <a href="/auth/github" className="btn btn-secondary auth-primary-btn">
            Sign in with GitHub
          </a>
        )}

        {authMethods.cloudflareAccess && (
          <p className="alert" style={{ margin: 0 }}>
            <strong>Cloudflare Access:</strong> Open this app via your Cloudflare Zero Trust domain
            to sign in automatically.
          </p>
        )}
      </div>
    </dialog>
  );
}

interface PasskeysDialogProps {
  open: boolean;
  user: AuthUser;
  passkeys: PasskeyCredentialSummary[];
  loading: boolean;
  onRefresh: () => Promise<PasskeyCredentialSummary[]>;
  onClose: () => void;
}

export function PasskeysDialog({
  open,
  user,
  passkeys,
  loading,
  onRefresh,
  onClose,
}: PasskeysDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [deviceName, setDeviceName] = useState("");
  const [adding, setAdding] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const webAuthnSupported = isPasskeySupported();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setError(null);
      setNotice(null);
      dialog.showModal();
      void onRefresh();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, onRefresh]);

  const handleAddPasskey = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdding(true);
    setError(null);
    setNotice(null);
    try {
      await registerPasskeyFlow({ deviceName: deviceName.trim() || undefined });
      setDeviceName("");
      const updated = await onRefresh();
      await syncAcceptedPasskeysSignal(user.id, updated);
      setNotice("Passkey added to your account.");
    } catch (err) {
      setError(formatPasskeyError(err));
    } finally {
      setAdding(false);
    }
  };

  const handleDelete = async (id: string) => {
    setDeletingId(id);
    setError(null);
    setNotice(null);
    try {
      const resp = await fetch(`/api/auth/passkeys/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!resp.ok) {
        const data = (await resp.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || "Failed to remove passkey");
      }
      const updated = await onRefresh();
      await syncAcceptedPasskeysSignal(user.id, updated);
      setNotice("Passkey removed.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove passkey");
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="app-dialog"
      aria-labelledby="passkeys-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="dialog-header">
        <h2 id="passkeys-dialog-title">Passkeys &amp; Security</h2>
        <button type="button" className="btn btn-sm btn-secondary" onClick={onClose}>
          Close
        </button>
      </div>

      {error && (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="alert alert--success" role="status">
          {notice}
        </div>
      )}

      <p className="dialog-intro">
        Signed in as <strong>{user.username}</strong>. Register Touch ID, Face ID, Windows Hello,
        1Password, or a hardware security key for passwordless sign-in.
      </p>

      <form className="passkey-add-form" onSubmit={(e) => void handleAddPasskey(e)}>
        <label htmlFor="passkey-device-name" className="field-label">
          Device label (optional)
        </label>
        <div className="passkey-signup-row">
          <input
            id="passkey-device-name"
            type="text"
            className="input"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            placeholder="e.g. MacBook Touch ID"
            maxLength={80}
            disabled={!webAuthnSupported || adding}
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!webAuthnSupported || adding}
          >
            {adding ? "Adding…" : "Add Passkey to This Device"}
          </button>
        </div>
      </form>

      <h3 className="section-title">Registered Passkeys ({passkeys.length})</h3>
      {loading && passkeys.length === 0 ? (
        <div className="empty-state" style={{ padding: "1.25rem" }}>
          Loading passkeys…
        </div>
      ) : passkeys.length === 0 ? (
        <div className="alert" role="status">
          No passkeys registered yet. Add one above so you can sign in with one tap next time.
        </div>
      ) : (
        <ul className="passkey-list">
          {passkeys.map((pk) => (
            <li key={pk.id} className="passkey-item">
              <div className="passkey-item-info">
                <div className="passkey-item-name">{pk.device_name || "Passkey"}</div>
                <div className="passkey-item-meta">
                  Added {new Date(pk.created_at).toLocaleDateString()}
                  {pk.last_used_at
                    ? ` · Last used ${new Date(pk.last_used_at).toLocaleDateString()}`
                    : " · Not used yet"}
                  {pk.transports.length > 0 ? ` · ${pk.transports.join(", ")}` : ""}
                </div>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={deletingId === pk.id}
                onClick={() => void handleDelete(pk.id)}
              >
                {deletingId === pk.id ? "Removing…" : "Remove"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </dialog>
  );
}

interface AdminUserOption {
  id: string;
  username: string;
  is_admin: number;
}

interface AdminStatus {
  counts: Record<string, number>;
  lastCronRun: Record<string, unknown> | null;
  users?: AdminUserOption[];
  vapidConfigured: boolean;
  vapidSubjectConfigured: boolean;
}

interface SetupDialogProps {
  open: boolean;
  onClose: () => void;
}

export function SetupDialog({ open, onClose }: SetupDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<AdminStatus | null>(null);
  const [pollResult, setPollResult] = useState<PollResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [polling, setPolling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedUserId, setSelectedUserId] = useState("");
  const [inviteUsername, setInviteUsername] = useState("");
  const [inviteUserId, setInviteUserId] = useState("");
  const [inviteTtlHours, setInviteTtlHours] = useState(24);
  const [inviting, setInviting] = useState(false);
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      setLoading(true);
      setError(null);
      setInviteUrl(null);
      setCopied(false);
      fetch("/api/admin/status")
        .then(async (r) => {
          const data = (await r.json()) as AdminStatus & { error?: string };
          if (!r.ok) throw new Error(data.error || "Failed to load admin status");
          setStatus(data);
        })
        .catch((err) => setError(err instanceof Error ? err.message : "Error"))
        .finally(() => setLoading(false));
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const runDryPoll = async () => {
    setPolling(true);
    setError(null);
    try {
      const resp = await fetch("/api/admin/poll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: true }),
      });
      const data = (await resp.json()) as PollResult & { error?: string };
      if (!resp.ok) throw new Error(data.error || "Dry-run poll failed");
      setPollResult(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Poll error");
    } finally {
      setPolling(false);
    }
  };

  const handleSelectUser = (userId: string) => {
    setSelectedUserId(userId);
    const match = status?.users?.find((u) => u.id === userId);
    if (match) {
      setInviteUserId(match.id);
      setInviteUsername(match.username);
    } else {
      setInviteUserId("");
      setInviteUsername("");
    }
  };

  const generateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setInviting(true);
    setError(null);
    setInviteUrl(null);
    setCopied(false);
    try {
      const resp = await fetch("/api/admin/invite-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: inviteUserId.trim() || undefined,
          username: inviteUsername.trim() || undefined,
          ttlHours: inviteTtlHours,
        }),
      });
      const data = (await resp.json()) as { url?: string; error?: string };
      if (!resp.ok || !data.url) {
        throw new Error(data.error || "Failed to generate invite link");
      }
      setInviteUrl(data.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invite error");
    } finally {
      setInviting(false);
    }
  };

  const copyInviteUrl = async () => {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="app-dialog"
      aria-labelledby="setup-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="dialog-header">
        <h2 id="setup-dialog-title">Admin Diagnostics &amp; Invites</h2>
        <button type="button" className="btn btn-sm btn-secondary" onClick={onClose}>
          Close
        </button>
      </div>

      {error && (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      )}

      {loading ? (
        <div className="empty-state">Loading D1 diagnostics…</div>
      ) : status ? (
        <div>
          <div className="alert">
            <strong>VAPID Keys:</strong> {status.vapidConfigured ? "Configured" : "Missing"} ·{" "}
            <strong>Subject:</strong> {status.vapidSubjectConfigured ? "Configured" : "Missing"}
          </div>

          <div className="stats-grid">
            {Object.entries(status.counts).map(([table, count]) => (
              <div key={table} className="stat-box">
                <div className="stat-label">{table}</div>
                <div className="stat-value">{count.toLocaleString()}</div>
              </div>
            ))}
          </div>

          {status.lastCronRun && (
            <div className="alert" style={{ fontSize: "0.78rem" }}>
              <strong>Last Cron Run:</strong> {String(status.lastCronRun.status)} at{" "}
              {String(status.lastCronRun.started_at)} (events:{" "}
              {String(status.lastCronRun.events_created)}, pushes:{" "}
              {String(status.lastCronRun.pushes_sent)})
            </div>
          )}

          <div className="settings-subsection">
            <h3 className="section-title" style={{ marginTop: 0 }}>
              Generate Signed Invite / Recovery Link
            </h3>
            <form className="invite-form" onSubmit={(e) => void generateInvite(e)}>
              {status.users && status.users.length > 0 && (
                <div>
                  <label htmlFor="admin-user-select" className="field-label">
                    Existing account (optional)
                  </label>
                  <select
                    id="admin-user-select"
                    className="select"
                    style={{ width: "100%" }}
                    value={selectedUserId}
                    onChange={(e) => handleSelectUser(e.target.value)}
                  >
                    <option value="">-- Enter new or existing user below --</option>
                    {status.users.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.username} ({u.id.slice(0, 8)}…)
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="invite-fields-grid">
                <div>
                  <label htmlFor="invite-username" className="field-label">
                    Username
                  </label>
                  <input
                    id="invite-username"
                    type="text"
                    className="input"
                    style={{ width: "100%" }}
                    value={inviteUsername}
                    onChange={(e) => setInviteUsername(e.target.value)}
                    placeholder="username"
                  />
                </div>
                <div>
                  <label htmlFor="invite-userid" className="field-label">
                    User ID (optional for new)
                  </label>
                  <input
                    id="invite-userid"
                    type="text"
                    className="input"
                    style={{ width: "100%" }}
                    value={inviteUserId}
                    onChange={(e) => setInviteUserId(e.target.value)}
                    placeholder="UUID or existing ID"
                  />
                </div>
                <div>
                  <label htmlFor="invite-ttl" className="field-label">
                    TTL (hours)
                  </label>
                  <input
                    id="invite-ttl"
                    type="number"
                    className="input"
                    style={{ width: "100%" }}
                    min={1}
                    max={168}
                    value={inviteTtlHours}
                    onChange={(e) => setInviteTtlHours(Number(e.target.value) || 24)}
                  />
                </div>
              </div>

              <button type="submit" className="btn btn-secondary btn-sm" disabled={inviting}>
                {inviting ? "Generating…" : "Generate Invite Link"}
              </button>
            </form>

            {inviteUrl && (
              <div className="invite-result" role="status">
                <input
                  type="text"
                  readOnly
                  className="input"
                  aria-label="Generated invite URL"
                  value={inviteUrl}
                  onFocus={(e) => e.target.select()}
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void copyInviteUrl()}
                >
                  {copied ? "Copied!" : "Copy"}
                </button>
              </div>
            )}
          </div>

          <div style={{ display: "flex", gap: "0.5rem", marginTop: "0.9rem" }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={polling}
              onClick={() => void runDryPoll()}
            >
              {polling ? "Running dry-run poll…" : "Run Dry-Run Poll"}
            </button>
          </div>

          {pollResult && (
            <pre
              style={{
                marginTop: "0.75rem",
                padding: "0.65rem",
                background: "var(--bg-input)",
                borderRadius: "8px",
                fontSize: "0.75rem",
                overflowX: "auto",
                maxHeight: "220px",
              }}
            >
              {JSON.stringify(pollResult, null, 2)}
            </pre>
          )}
        </div>
      ) : null}
    </dialog>
  );
}

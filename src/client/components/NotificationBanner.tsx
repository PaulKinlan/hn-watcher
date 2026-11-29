import { useState } from "react";

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

interface Props {
  enabled: boolean;
  onEnable: () => void;
  onDisable: () => void;
  onMessage: (msg: string, isError?: boolean) => void;
}

export function NotificationBanner({ enabled, onEnable, onDisable, onMessage }: Props) {
  const [busy, setBusy] = useState(false);

  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    return null;
  }

  const handleEnable = async () => {
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;

      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        onMessage("Browser notification permission was denied.", true);
        return;
      }

      const keyResp = await fetch("/api/vapid-public-key");
      const { publicKey, error } = (await keyResp.json()) as {
        publicKey?: string;
        error?: string;
      };
      if (!keyResp.ok || !publicKey) {
        onMessage(error || "VAPID public key is not configured.", true);
        return;
      }

      const subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });

      const saveResp = await fetch("/api/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(subscription.toJSON()),
      });
      if (!saveResp.ok) {
        const err = (await saveResp.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error || "Failed to save push subscription");
      }

      onEnable();
      onMessage("Web Push notifications enabled on this device.");
    } catch (err) {
      onMessage(err instanceof Error ? err.message : "Failed to enable push", true);
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async () => {
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      const subscription = await reg.pushManager.getSubscription();
      if (subscription) {
        const endpoint = subscription.endpoint;
        await subscription.unsubscribe();
        await fetch("/api/subscribe", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint }),
        });
      }
      onDisable();
      onMessage("Web Push notifications turned off for this device.");
    } catch (err) {
      onMessage(err instanceof Error ? err.message : "Failed to disable push", true);
    } finally {
      setBusy(false);
    }
  };

  if (enabled) {
    return (
      <section className="notification-banner notification-banner--enabled" aria-label="Push status">
        <p>
          <strong>Web Push enabled</strong> — background alerts arrive even when this tab is closed.
        </p>
        <button
          type="button"
          className="btn btn-sm btn-secondary"
          onClick={handleDisable}
          disabled={busy}
        >
          {busy ? "Disabling…" : "Turn off"}
        </button>
      </section>
    );
  }

  return (
    <section className="notification-banner" aria-label="Enable Web Push">
      <div>
        <p>
          <strong>Enable push notifications</strong> to receive background alerts for watched users,
          threads, and keyword matches.
        </p>
        <p className="notification-hint">
          Tip: You can mute noisy event types (like score changes) and configure Quiet Hours in
          Watch Settings below.
        </p>
      </div>
      <button
        type="button"
        className="btn btn-primary btn-sm"
        onClick={handleEnable}
        disabled={busy}
      >
        {busy ? "Enabling…" : "Enable Push"}
      </button>
    </section>
  );
}

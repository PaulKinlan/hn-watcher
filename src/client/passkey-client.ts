import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  WebAuthnError,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import type { AuthUser, PasskeyCredentialSummary } from "../shared/types";

interface PublicKeyCredentialSignalsStatic {
  signalUnknownCredential?: (opts: { rpId: string; credentialId: string }) => Promise<void>;
  signalAllAcceptedCredentials?: (opts: {
    rpId: string;
    userId: string;
    allAcceptedCredentialIds: string[];
  }) => Promise<void>;
}

function getSignalApi(): PublicKeyCredentialSignalsStatic | null {
  if (typeof PublicKeyCredential === "undefined") return null;
  return PublicKeyCredential as unknown as PublicKeyCredentialSignalsStatic;
}

function toBase64UrlUtf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function isPasskeySupported(): boolean {
  return typeof window !== "undefined" && browserSupportsWebAuthn();
}

export function formatPasskeyError(err: unknown): string {
  if (err instanceof WebAuthnError) {
    if (err.code === "ERROR_CEREMONY_ABORTED" || err.name === "NotAllowedError") {
      return "Passkey prompt was cancelled or timed out.";
    }
    if (err.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED" || err.name === "InvalidStateError") {
      return "A passkey for this device or provider is already registered to your account.";
    }
    if (err.name === "SecurityError") {
      return "Passkeys require a secure HTTPS origin matching this site.";
    }
    return err.message;
  }
  if (err instanceof Error) {
    if (err.name === "NotAllowedError") {
      return "Passkey prompt was cancelled or timed out.";
    }
    if (err.name === "InvalidStateError") {
      return "A passkey for this device or provider is already registered to your account.";
    }
    return err.message;
  }
  return "Passkey operation failed.";
}

export async function loginWithPasskeyFlow(username?: string): Promise<AuthUser> {
  const optResp = await fetch("/api/auth/passkey/login/options", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(username ? { username } : {}),
  });
  const optData = (await optResp.json().catch(() => ({}))) as PublicKeyCredentialRequestOptionsJSON & {
    challengeId?: string;
    error?: string;
  };
  if (!optResp.ok || !optData.challenge) {
    throw new Error(optData.error || "Could not start passkey sign-in");
  }

  const assertion = await startAuthentication({ optionsJSON: optData });

  const verifyResp = await fetch("/api/auth/passkey/login/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      challengeId: optData.challengeId,
      response: assertion,
    }),
  });
  const verifyData = (await verifyResp.json().catch(() => ({}))) as {
    ok?: boolean;
    user?: AuthUser;
    error?: string;
  };

  if (!verifyResp.ok || !verifyData.user) {
    if (verifyResp.status === 404 && optData.rpId) {
      const signals = getSignalApi();
      if (signals?.signalUnknownCredential) {
        await signals
          .signalUnknownCredential({ rpId: optData.rpId, credentialId: assertion.id })
          .catch(() => {});
      }
    }
    throw new Error(verifyData.error || "Passkey sign-in failed");
  }

  return verifyData.user;
}

export async function registerPasskeyFlow(params: {
  username?: string;
  deviceName?: string;
}): Promise<{ user: AuthUser; credentialId: string }> {
  const optResp = await fetch("/api/auth/passkey/register/options", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params.username ? { username: params.username } : {}),
  });
  const optData = (await optResp.json().catch(() => ({}))) as PublicKeyCredentialCreationOptionsJSON & {
    challengeId?: string;
    error?: string;
  };
  if (!optResp.ok || !optData.challenge) {
    throw new Error(optData.error || "Could not start passkey registration");
  }

  const attestation = await startRegistration({ optionsJSON: optData });

  const verifyResp = await fetch("/api/auth/passkey/register/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      challengeId: optData.challengeId,
      deviceName: params.deviceName?.trim() || undefined,
      response: attestation,
    }),
  });
  const verifyData = (await verifyResp.json().catch(() => ({}))) as {
    ok?: boolean;
    user?: AuthUser;
    credentialId?: string;
    error?: string;
  };

  if (!verifyResp.ok || !verifyData.user || !verifyData.credentialId) {
    const signals = getSignalApi();
    if (optData.rp?.id && signals?.signalUnknownCredential) {
      await signals
        .signalUnknownCredential({ rpId: optData.rp.id, credentialId: attestation.id })
        .catch(() => {});
    }
    throw new Error(verifyData.error || "Passkey registration failed");
  }

  return { user: verifyData.user, credentialId: verifyData.credentialId };
}

export async function syncAcceptedPasskeysSignal(
  userId: string,
  passkeys: PasskeyCredentialSummary[],
): Promise<void> {
  const signals = getSignalApi();
  if (!signals?.signalAllAcceptedCredentials || typeof window === "undefined") return;
  try {
    await signals.signalAllAcceptedCredentials({
      rpId: window.location.hostname,
      userId: toBase64UrlUtf8(userId),
      allAcceptedCredentialIds: passkeys.map((p) => p.id),
    });
  } catch {
    // Progressive enhancement: ignore unsupported/failed Signal API updates
  }
}

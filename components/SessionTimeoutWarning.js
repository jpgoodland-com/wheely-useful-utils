"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useAuth } from "@/lib/AuthContext";
import { useDialog } from "./useDialog";
import { useReauth } from "./ReauthDialog";
import styles from "./Modal.module.css";

/**
 * WCAG 2.2.1 Timing Adjustable: warns before the session ends and lets the
 * user extend it with one action.
 *
 * Sessions end after SESSION_IDLE_MINUTES without a request (default 30) and,
 * whatever the activity, SESSION_MAX_HOURS after sign-in (default 12). Every
 * API call slides the idle limit, and other tabs share the session, so this
 * doesn't keep its own clock: it asks GET /api/auth/session (which doesn't
 * count as activity) how long is left, sleeps until WARN_BEFORE_MS before the
 * end, then asks again. If the end is still that close, the warning opens.
 *
 * Near the idle limit, "Stay signed in" extends the session. Near the
 * 12-hour limit, activity can't help, so the warning offers "Confirm it's
 * you" instead: re-authenticating starts a new 12-hour window
 * (markReauthenticated in lib/sessions/store.js).
 */
export const WARN_BEFORE_MS = 2 * 60 * 1000;
// While the warning is open, re-check so that activity in another tab closes it.
export const RECHECK_WHILE_WARNING_MS = 15 * 1000;
export const RETRY_AFTER_ERROR_MS = 30 * 1000;
// setTimeout overflows above 2^31 - 1 ms; a recheck then is harmless.
const MAX_DELAY_MS = 2 ** 31 - 1;

// A full page load, so the app starts again signed out. (Updating the auth
// state in place would let the page's own redirect to a bare /login race
// this one and lose `next`.) An object so tests can replace it.
export const navigation = { assign: (url) => window.location.assign(url) };

export function formatTimeLeft(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  const parts = [];
  if (m) parts.push(`${m} minute${m === 1 ? "" : "s"}`);
  if (s || !m) parts.push(`${s} second${s === 1 ? "" : "s"}`);
  return parts.join(" ");
}

async function sessionStatus(method = "GET") {
  const res = await fetch("/api/auth/session", { method, cache: "no-store" });
  if (res.status === 401) return { signedIn: false };
  if (!res.ok) throw new Error(`Session status failed with ${res.status}`);
  return res.json();
}

export function SessionTimeoutWarning() {
  const { user } = useAuth();
  const signedIn = Boolean(user);
  // phase: "hidden" | "warning" | "ended"
  const [state, setState] = useState({ phase: "hidden" });
  const timer = useRef(null);
  const checkRef = useRef(null);
  // Set when the user chooses "Not now" at the 12-hour limit, so rechecks
  // don't reopen the warning.
  const dismissed = useRef(false);
  const { confirmIdentity, reauthDialog } = useReauth();
  const [confirming, setConfirming] = useState(false);

  const schedule = useCallback((ms) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => checkRef.current(), Math.min(Math.max(0, ms), MAX_DELAY_MS));
  }, []);

  const apply = useCallback((status) => {
    if (!status.signedIn) {
      clearTimeout(timer.current);
      setState({ phase: "ended" });
      return;
    }
    const left = status.expiresInMs;
    if (left > WARN_BEFORE_MS) {
      dismissed.current = false;
      setState({ phase: "hidden" });
      schedule(left - WARN_BEFORE_MS);
      return;
    }
    // Close enough to warn. Keep checking until it ends: just after the
    // deadline the server reports the session gone, which shows "ended".
    const hide = !status.canExtend && dismissed.current;
    setState(hide ? { phase: "hidden" } : { phase: "warning", deadline: Date.now() + left, canExtend: status.canExtend });
    schedule(Math.min(RECHECK_WHILE_WARNING_MS, left + 1000));
  }, [schedule]);

  const checkNow = useCallback(async () => {
    try {
      apply(await sessionStatus());
    } catch {
      schedule(RETRY_AFTER_ERROR_MS);
    }
  }, [apply, schedule]);

  useEffect(() => {
    checkRef.current = checkNow;
  }, [checkNow]);

  useEffect(() => {
    if (!signedIn) return undefined;
    checkNow();
    // Browsers throttle timers in background tabs; check again on return.
    const onVisible = () => {
      if (document.visibilityState === "visible") checkNow();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      clearTimeout(timer.current);
      dismissed.current = false;
      setState({ phase: "hidden" });
    };
  }, [signedIn, checkNow]);

  const extend = useCallback(async () => {
    apply(await sessionStatus("POST"));
  }, [apply]);

  const dismiss = useCallback(() => {
    dismissed.current = true;
    setState({ phase: "hidden" });
  }, []);

  // The re-auth dialog replaces the warning while it's open (one modal at a
  // time), then the time left is checked again: confirmed, the warning stays
  // closed; cancelled, it comes back.
  const confirm = useCallback(async () => {
    setConfirming(true);
    await confirmIdentity({ purpose: "session" });
    setConfirming(false);
    await checkNow();
  }, [confirmIdentity, checkNow]);

  if (confirming) return reauthDialog;
  if (state.phase === "hidden") return null;
  return <TimeoutDialog state={state} onExtend={extend} onConfirm={confirm} onDismiss={dismiss} />;
}

function TimeoutDialog({ state, onExtend, onConfirm, onDismiss }) {
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef(null);
  const endedButtonRef = useRef(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { phase, deadline, canExtend } = state;

  const signInAgain = () => {
    const next = `${window.location.pathname}${window.location.search}`;
    navigation.assign(`/login?next=${encodeURIComponent(next)}`);
  };

  const stay = async () => {
    setBusy(true);
    setError("");
    try {
      await onExtend();
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };

  // Escape does what the main button does.
  const onEscape = phase === "ended" ? signInAgain : canExtend ? stay : onDismiss;
  useDialog(dialogRef, onEscape);

  useEffect(() => {
    if (phase !== "warning") return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [phase]);

  // The dialog stays open when the warning turns into "ended"; move focus to
  // the new button so keyboard users aren't left on a removed one.
  useEffect(() => {
    if (phase === "ended") endedButtonRef.current?.focus();
  }, [phase]);

  return (
    <div className={styles.overlay}>
      <div
        ref={dialogRef}
        className={`${styles.modal} ${styles.sm}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
      >
        <div className={styles.header}>
          <h2 id={titleId} className={styles.title}>
            {phase === "ended" ? "You've been signed out" : "Are you still there?"}
          </h2>
        </div>
        <div className={styles.body}>
          {phase === "ended" ? (
            <p id={descId}>Your session ended. Sign in again to carry on where you left off.</p>
          ) : canExtend ? (
            <p id={descId}>
              For your security, you&apos;ll be signed out after a period of inactivity. Choose &ldquo;Stay signed in&rdquo; to keep working.
            </p>
          ) : (
            <p id={descId}>
              For your security, sessions end 12 hours after you sign in. Confirm it&apos;s you to keep working for another 12 hours.
            </p>
          )}
          {phase === "warning" && (
            // Not a live region: a screen reader reading the time every second
            // would drown everything else out. The dialog's description is
            // announced when it opens.
            <p className="text-muted" style={{ marginTop: "0.75rem" }}>
              Time left: <strong>{formatTimeLeft(deadline - now)}</strong>
            </p>
          )}
          {error && (
            <p className="form-error" role="alert" style={{ marginTop: "0.75rem" }}>
              {error}
            </p>
          )}
        </div>
        <div className={styles.footer}>
          {phase === "ended" ? (
            <button ref={endedButtonRef} type="button" className="btn btn-primary" onClick={signInAgain}>
              Sign in again
            </button>
          ) : canExtend ? (
            <button type="button" className="btn btn-primary" onClick={stay} disabled={busy} data-autofocus>
              {busy ? "Staying signed in…" : "Stay signed in"}
            </button>
          ) : (
            <>
              <button type="button" className="btn btn-outline" onClick={onDismiss}>
                Not now
              </button>
              <button type="button" className="btn btn-primary" onClick={onConfirm} data-autofocus>
                Confirm it&apos;s you
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";

let mockUser;
jest.mock("@/lib/AuthContext", () => ({ useAuth: () => ({ user: mockUser }) }));
// The re-auth dialog has its own tests; here it's a stand-in the test answers.
let mockConfirm;
jest.mock("@/components/ReauthDialog", () => {
  const { useState } = require("react");
  return {
    useReauth: () => {
      const [open, setOpen] = useState(null);
      return {
        confirmIdentity: (opts) => new Promise((resolve) => {
          mockConfirm = (ok) => { setOpen(null); resolve(ok); };
          setOpen(opts);
        }),
        reauthDialog: open ? <div role="dialog" aria-label="Confirm it's you" data-purpose={open.purpose} /> : null,
      };
    },
  };
});

import {
  formatTimeLeft,
  navigation,
  RECHECK_WHILE_WARNING_MS,
  RETRY_AFTER_ERROR_MS,
  SessionTimeoutWarning,
  WARN_BEFORE_MS,
} from "@/components/SessionTimeoutWarning";

const MIN = 60 * 1000;
let replies;
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const calls = (method) => global.fetch.mock.calls.filter(([, opts]) => (opts?.method || "GET") === method);

// Answers GET/POST /api/auth/session from the `replies` queue (last one repeats).
beforeEach(() => {
  jest.useFakeTimers();
  mockUser = { userId: "u1" };
  jest.spyOn(navigation, "assign").mockImplementation(() => {});
  replies = { GET: [], POST: [] };
  global.fetch = jest.fn(async (_url, opts = {}) => {
    const queue = replies[opts.method || "GET"];
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next instanceof Error) throw next;
    return next;
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const advance = (ms) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
const user = () => userEvent.setup({ advanceTimers: jest.advanceTimersByTime });

async function renderWarning() {
  const view = render(<SessionTimeoutWarning />);
  await advance(0);
  return view;
}

describe("formatTimeLeft", () => {
  it.each([
    [125_000, "2 minutes 5 seconds"],
    [60_000, "1 minute"],
    [1_000, "1 second"],
    [400, "1 second"],
    [-5, "0 seconds"],
  ])("%p ms reads %p", (ms, text) => expect(formatTimeLeft(ms)).toBe(text));
});

describe("SessionTimeoutWarning", () => {
  it("does nothing while signed out", async () => {
    mockUser = null;
    await renderWarning();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("sleeps until two minutes before the end, then warns with a countdown", async () => {
    replies.GET = [
      json({ signedIn: true, expiresInMs: 30 * MIN, canExtend: true }),
      json({ signedIn: true, expiresInMs: WARN_BEFORE_MS, canExtend: true }),
    ];
    await renderWarning();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    await advance(30 * MIN - WARN_BEFORE_MS - 1);
    expect(calls("GET")).toHaveLength(1);
    await advance(1);
    const dialog = screen.getByRole("alertdialog", { name: "Are you still there?" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleDescription(/signed out after a period of inactivity/);
    expect(screen.getByRole("button", { name: "Stay signed in" })).toHaveFocus();
    expect(dialog).toHaveTextContent("Time left: 2 minutes");

    await advance(5000);
    expect(dialog).toHaveTextContent("Time left: 1 minute 55 seconds");
  });

  it("re-checks first, so activity since the last check (or in another tab) postpones the warning", async () => {
    replies.GET = [
      json({ signedIn: true, expiresInMs: 10 * MIN, canExtend: true }),
      json({ signedIn: true, expiresInMs: 25 * MIN, canExtend: true }),
      json({ signedIn: true, expiresInMs: WARN_BEFORE_MS, canExtend: true }),
    ];
    await renderWarning();
    await advance(8 * MIN);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await advance(23 * MIN);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("'Stay signed in' extends the session in one action and closes the warning", async () => {
    replies.GET = [json({ signedIn: true, expiresInMs: MIN, canExtend: true })];
    replies.POST = [json({ signedIn: true, expiresInMs: 30 * MIN, canExtend: true })];
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    await renderWarning();

    await user().click(screen.getByRole("button", { name: "Stay signed in" }));
    await advance(0);
    expect(calls("POST")).toHaveLength(1);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
    opener.remove();
  });

  it("Escape also keeps the user signed in", async () => {
    replies.GET = [json({ signedIn: true, expiresInMs: MIN, canExtend: true })];
    replies.POST = [json({ signedIn: true, expiresInMs: 30 * MIN, canExtend: true })];
    await renderWarning();
    await user().keyboard("{Escape}");
    await advance(0);
    expect(calls("POST")).toHaveLength(1);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("shows an error and keeps the warning open when extending fails", async () => {
    replies.GET = [json({ signedIn: true, expiresInMs: MIN, canExtend: true })];
    replies.POST = [json({ error: "Internal Error" }, 500)];
    await renderWarning();
    await user().click(screen.getByRole("button", { name: "Stay signed in" }));
    await advance(0);
    expect(screen.getByRole("alert")).toHaveTextContent(/Couldn't reach the server/);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("closes when the session is extended elsewhere while the warning is open", async () => {
    replies.GET = [
      json({ signedIn: true, expiresInMs: MIN, canExtend: true }),
      json({ signedIn: true, expiresInMs: 29 * MIN, canExtend: true }),
    ];
    await renderWarning();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    await advance(RECHECK_WHILE_WARNING_MS);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("says when the session has ended and offers to sign in again, back to this page", async () => {
    replies.GET = [json({ signedIn: true, expiresInMs: 10_000, canExtend: true }), json({ signedIn: false })];
    window.history.pushState({}, "", "/features/wheel?tab=mine");
    await renderWarning();
    await advance(11_000);
    expect(screen.getByRole("alertdialog", { name: "You've been signed out" })).toBeInTheDocument();
    const signIn = screen.getByRole("button", { name: "Sign in again" });
    expect(signIn).toHaveFocus();

    await user().click(signIn);
    await advance(0);
    expect(navigation.assign).toHaveBeenCalledWith(`/login?next=${encodeURIComponent("/features/wheel?tab=mine")}`);
  });

  it("at the 12-hour limit, offers to confirm it's you, which starts a new window", async () => {
    replies.GET = [
      json({ signedIn: true, expiresInMs: MIN, canExtend: false }),
      json({ signedIn: true, expiresInMs: 30 * MIN, canExtend: true }),
    ];
    await renderWarning();
    const warning = screen.getByRole("alertdialog");
    expect(warning).toHaveAccessibleDescription(/sessions end 12 hours after you sign in. Confirm it's you to keep working for another 12 hours/);
    expect(screen.queryByRole("button", { name: "Stay signed in" })).not.toBeInTheDocument();
    const confirm = screen.getByRole("button", { name: "Confirm it's you" });
    expect(confirm).toHaveFocus();

    await user().click(confirm);
    // One modal at a time: the warning gives way to the re-auth dialog.
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Confirm it's you" })).toHaveAttribute("data-purpose", "session");

    await act(async () => mockConfirm(true));
    await advance(0);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(calls("GET")).toHaveLength(2);
  });

  it("brings the warning back if the confirmation is cancelled", async () => {
    replies.GET = [json({ signedIn: true, expiresInMs: MIN, canExtend: false })];
    await renderWarning();
    await user().click(screen.getByRole("button", { name: "Confirm it's you" }));
    await act(async () => mockConfirm(false));
    await advance(0);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("'Not now' dismisses the 12-hour warning for good", async () => {
    replies.GET = [json({ signedIn: true, expiresInMs: MIN, canExtend: false })];
    await renderWarning();
    await user().click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await advance(RECHECK_WHILE_WARNING_MS);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("retries when the status check fails", async () => {
    replies.GET = [new Error("offline"), json({ signedIn: true, expiresInMs: MIN, canExtend: true })];
    await renderWarning();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await advance(RETRY_AFTER_ERROR_MS);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("checks again when the tab becomes visible", async () => {
    replies.GET = [json({ signedIn: true, expiresInMs: 30 * MIN, canExtend: true })];
    await renderWarning();
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(calls("GET")).toHaveLength(2);
  });

  it.each([
    ["warning", { signedIn: true, expiresInMs: MIN, canExtend: true }],
    ["12-hour limit", { signedIn: true, expiresInMs: MIN, canExtend: false }],
    ["ended", { signedIn: false }],
  ])("has no axe violations (%s)", async (_name, status) => {
    jest.useRealTimers();
    replies.GET = [json(status)];
    const { container } = render(<SessionTimeoutWarning />);
    await screen.findByRole("alertdialog");
    const results = await axe(container, { rules: { region: { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});

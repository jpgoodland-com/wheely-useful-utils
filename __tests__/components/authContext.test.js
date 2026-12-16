/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { act, render, screen } from "@testing-library/react";
import { AUTH_RETRY_DELAYS_MS, AuthProvider, useAuth } from "@/lib/AuthContext";

function Probe() {
  const { user, loading, refreshUser } = useAuth();
  return (
    <>
      <p data-testid="state">{loading ? "loading" : user ? `user:${user.username}` : "signed-out"}</p>
      <button type="button" onClick={() => refreshUser()}>refresh</button>
    </>
  );
}

const ok = (user) => ({ ok: true, status: 200, json: async () => ({ user }) });
const status = (code) => ({ ok: false, status: code, json: async () => ({ error: "nope" }) });
const networkError = () => Promise.reject(new TypeError("Load failed"));

const state = () => screen.getByTestId("state").textContent;
const flush = () => act(async () => {});
const advance = (ms) => act(async () => { jest.advanceTimersByTime(ms); });

beforeEach(() => {
  jest.useFakeTimers();
  document.cookie = "theme=; Path=/; Max-Age=0";
});
afterEach(() => {
  jest.useRealTimers();
});

describe("AuthProvider sign-in check", () => {
  it("reports a signed-in user", async () => {
    global.fetch = jest.fn(async () => ok({ userId: "u1", username: "alice" }));
    render(<AuthProvider><Probe /></AuthProvider>);
    expect(state()).toBe("loading");
    await flush();
    expect(state()).toBe("user:alice");
    expect(global.fetch).toHaveBeenCalledWith("/api/auth/me", { cache: "no-store" });
  });

  it("reports signed out only when the server says so", async () => {
    global.fetch = jest.fn(async () => ok(null));
    render(<AuthProvider><Probe /></AuthProvider>);
    await flush();
    expect(state()).toBe("signed-out");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an aborted request", networkError],
    ["a 429", async () => status(429)],
    ["a 500", async () => status(500)],
  ])("keeps loading and retries after %s instead of signing the user out", async (_label, failure) => {
    global.fetch = jest.fn()
      .mockImplementationOnce(failure)
      .mockImplementationOnce(async () => ok({ userId: "u1", username: "alice" }));
    render(<AuthProvider><Probe /></AuthProvider>);
    await flush();
    expect(state()).toBe("loading");

    await advance(AUTH_RETRY_DELAYS_MS[0]);
    expect(state()).toBe("user:alice");
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("gives up after every retry fails and carries on as signed out", async () => {
    global.fetch = jest.fn(networkError);
    render(<AuthProvider><Probe /></AuthProvider>);
    for (const ms of AUTH_RETRY_DELAYS_MS) {
      await flush();
      expect(state()).toBe("loading");
      await advance(ms);
    }
    await flush();
    expect(state()).toBe("signed-out");
    expect(global.fetch).toHaveBeenCalledTimes(AUTH_RETRY_DELAYS_MS.length + 1);
  });

  it("stops retrying once unmounted", async () => {
    global.fetch = jest.fn(networkError);
    const { unmount } = render(<AuthProvider><Probe /></AuthProvider>);
    await flush();
    unmount();
    await advance(60_000);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("refreshUser keeps the current user when the check fails", async () => {
    global.fetch = jest.fn()
      .mockImplementationOnce(async () => ok({ userId: "u1", username: "alice" }))
      .mockImplementationOnce(async () => status(503))
      .mockImplementationOnce(async () => ok({ userId: "u1", username: "alice2" }));
    render(<AuthProvider><Probe /></AuthProvider>);
    await flush();
    expect(state()).toBe("user:alice");

    await act(async () => screen.getByRole("button", { name: "refresh" }).click());
    expect(state()).toBe("user:alice");

    await act(async () => screen.getByRole("button", { name: "refresh" }).click());
    expect(state()).toBe("user:alice2");
  });
});

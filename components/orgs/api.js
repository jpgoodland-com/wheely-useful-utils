"use client";

/**
 * Small JSON helper for the org pages. Pass `fetchWithReauth` from
 * useReauth() for actions that may need a step-up; it retries after the
 * user confirms who they are.
 */
export async function orgApi(path, { method = "GET", body, fetcher = fetch } = {}) {
  const res = await fetcher(path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

export const ROLE_LABELS = { owner: "Owner", admin: "Admin", member: "Member" };

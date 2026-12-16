import { NextResponse } from "next/server";
import { getSession } from "@/lib/session";

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ user: null });
  }
  // The time left changes every second; the timeout warning asks
  // /api/auth/session for it instead.
  const { sessionId: _sid, expiresInMs: _left, canExtend: _canExtend, ...user } = session;
  return NextResponse.json({ user });
}

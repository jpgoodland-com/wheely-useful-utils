import { NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { logError } from "@/lib/errorLog";

/**
 * The session-timeout warning (components/SessionTimeoutWarning.js, WCAG
 * 2.2.1) uses these:
 *
 *   GET  -> { signedIn, expiresInMs, canExtend }. Doesn't count as
 *           activity, so checking the time left never extends the session.
 *   POST -> the same, after sliding the idle timeout ("Stay signed in").
 *           401 when the session has already ended.
 *
 * Times are relative (milliseconds left), so a wrong client clock doesn't
 * matter.
 */
const NO_STORE = { "Cache-Control": "no-store" };

const timeLeft = ({ expiresInMs, canExtend }) => ({ signedIn: true, expiresInMs, canExtend });

export async function GET() {
  try {
    const session = await getSession({ touch: "none" });
    if (!session) return NextResponse.json({ signedIn: false }, { headers: NO_STORE });
    return NextResponse.json(timeLeft(session), { headers: NO_STORE });
  } catch (e) {
    logError("session_status_failed", e);
    return NextResponse.json({ error: "Internal Error" }, { status: 500 });
  }
}

export async function POST() {
  try {
    const session = await getSession({ touch: "force" });
    if (!session) return NextResponse.json({ signedIn: false }, { status: 401, headers: NO_STORE });
    return NextResponse.json(timeLeft(session), { headers: NO_STORE });
  } catch (e) {
    logError("session_extend_failed", e);
    return NextResponse.json({ error: "Internal Error" }, { status: 500 });
  }
}

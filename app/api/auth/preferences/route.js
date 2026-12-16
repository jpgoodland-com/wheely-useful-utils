import { NextResponse } from "next/server";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { docClient, TableNames } from "@/lib/dynamodb";
import { getSession } from "@/lib/session";
import { readJsonLimited } from "@/lib/requestBody";
import { isSafePlainObject } from "@/lib/objectGuard";
import { isTheme } from "@/lib/themeShared";
import { logError } from "@/lib/errorLog";

const ALLOWED_FIELDS = ["themePreference"];

/**
 * PATCH /api/auth/preferences { themePreference }: saves display
 * preferences on the signed-in user's account so they follow the account
 * to other devices. Not a security action, so it isn't audited.
 */
export async function PATCH(req) {
  try {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { body, error } = await readJsonLimited(req, 1024);
    if (error) return error;
    if (!isSafePlainObject(body)) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    if (Object.keys(body).some((k) => !ALLOWED_FIELDS.includes(k))) {
      return NextResponse.json({ error: "Unknown preference" }, { status: 400 });
    }
    if (!isTheme(body.themePreference)) {
      return NextResponse.json({ error: "Theme must be system, light or dark." }, { status: 400 });
    }
    const prefs = { themePreference: body.themePreference };

    await docClient.send(new UpdateCommand({
      TableName: TableNames.Users,
      Key: { PK: `USER#${session.userId}` },
      UpdateExpression: "SET themePreference = :theme",
      ConditionExpression: "attribute_exists(PK)",
      ExpressionAttributeValues: { ":theme": prefs.themePreference },
    }));

    return NextResponse.json(prefs);
  } catch (e) {
    if (e?.name === "ConditionalCheckFailedException") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    logError("preferences_update_failed", e);
    return NextResponse.json({ error: "Internal Error" }, { status: 500 });
  }
}

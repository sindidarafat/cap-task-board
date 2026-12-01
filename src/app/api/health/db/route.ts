import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser, isApprovedAdmin } from "@/lib/auth";
import { checkDbHealth, NO_STORE_HEADERS, testDbWrite } from "@/lib/db";

export async function GET() {
  const storage = await checkDbHealth();
  const ok = Boolean(storage.isPersistent && storage.dbConnected);
  const status = storage.isPersistent && storage.dbConnected === false ? 503 : 200;

  return NextResponse.json(
    { ok, storage },
    { status, headers: NO_STORE_HEADERS }
  );
}

export async function POST(request: NextRequest) {
  const user = await getCurrentUser(request);
  if (!isApprovedAdmin(user)) {
    return NextResponse.json(
      { error: "Forbidden: Only approved Admins can run database write checks." },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  const storage = await testDbWrite();
  const ok = Boolean(storage.isPersistent && storage.dbConnected);
  const status = storage.dbConnected === false ? 503 : 200;

  return NextResponse.json(
    { ok, storage },
    { status, headers: NO_STORE_HEADERS }
  );
}

import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser, isApprovedAdmin } from "@/lib/auth";
import {
  appendActivity,
  getDbWithMeta,
  getStorageInfo,
  mutateDb,
  NO_STORE_HEADERS,
  RouteError,
  sanitizeUser,
  saveDb,
} from "@/lib/db";
import { createInitialDatabase } from "@/lib/seed-data";

export async function GET(request: NextRequest) {
  try {
    const { db, storage } = await getDbWithMeta();
    const user = await getCurrentUser(request);

    return NextResponse.json(
      {
        user,
        tasks: db.tasks,
        clients: db.clients,
        team: db.team,
        estimateBuffer: db.estimateBuffer,
        users: db.users.map(sanitizeUser),
        activityLog: db.activityLog,
        deletedTaskIds: db.deletedTaskIds || [],
        storage,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to connect to database.";
    console.error("GET /api/board DB error:", err);
    return NextResponse.json(
      {
        error: `Database connection error: ${msg}`,
        storage: {
          ...getStorageInfo(),
          dbConnected: false,
          lastSavedAt: null,
          error: msg,
        },
      },
      { status: 503, headers: NO_STORE_HEADERS }
    );
  }
}

export async function PUT(request: NextRequest) {
  try {
    const user = await getCurrentUser(request);
    if (!isApprovedAdmin(user)) {
      return NextResponse.json(
        { error: "Only approved Admins can modify board settings." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const body = await request.json();

    if (body.action === "reset_seed") {
      const { db } = await mutateDb((cur) => {
        const fresh = createInitialDatabase();
        fresh.users = cur.users;
        appendActivity(fresh, {
          actorName: user!.name,
          actorEmail: user!.email,
          action: "Reset Board to Original Excel Seed",
          details: "Restored all 26 tasks, 10 clients, and 14 team members from CAP_Task_Board.xlsx.",
          category: "TASK",
        });
        cur.tasks = fresh.tasks;
        cur.clients = fresh.clients;
        cur.team = fresh.team;
        cur.estimateBuffer = fresh.estimateBuffer;
        cur.activityLog = fresh.activityLog;
        cur.deletedTaskIds = [];
      });
      await saveDb(db);
      return NextResponse.json(
        {
          tasks: db.tasks,
          clients: db.clients,
          team: db.team,
          estimateBuffer: db.estimateBuffer,
          users: db.users.map(sanitizeUser),
          activityLog: db.activityLog,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "import_data") {
      const { db } = await mutateDb((cur) => {
        if (Array.isArray(body.tasks)) cur.tasks = body.tasks;
        if (Array.isArray(body.clients)) cur.clients = body.clients;
        if (Array.isArray(body.team)) cur.team = body.team;
        if (typeof body.estimateBuffer === "number") cur.estimateBuffer = body.estimateBuffer;

        appendActivity(cur, {
          actorName: user!.name,
          actorEmail: user!.email,
          action: "Imported Board Data",
          details: `Imported ${cur.tasks.length} tasks, ${cur.clients.length} clients, and ${cur.team.length} team members.`,
          category: "TASK",
        });
      });

      return NextResponse.json(
        {
          tasks: db.tasks,
          clients: db.clients,
          team: db.team,
          estimateBuffer: db.estimateBuffer,
          users: db.users.map(sanitizeUser),
          activityLog: db.activityLog,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { error: "Unknown action" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    if (err instanceof RouteError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.status, headers: NO_STORE_HEADERS }
      );
    }
    const msg = err instanceof Error ? err.message : "Database error modifying board.";
    console.error("PUT /api/board error:", err);
    return NextResponse.json(
      { error: `Failed to save board changes to database: ${msg}` },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

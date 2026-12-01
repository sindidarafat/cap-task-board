import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser, isApprovedAdmin } from "@/lib/auth";
import { appendActivity, mutateDb, NO_STORE_HEADERS, RouteError } from "@/lib/db";
import { getTodayDateStr } from "@/lib/formulas";
import { ClientRecord, DatabaseSchema, TaskRecord, WorkType } from "@/lib/types";

function ensureClientExists(
  db: DatabaseSchema,
  clientName: string,
  workType?: WorkType
): ClientRecord | undefined {
  const cleanName = clientName.trim();
  if (!cleanName) return undefined;

  const existing = db.clients.find(
    (c) => c.name.trim().toLowerCase() === cleanName.toLowerCase()
  );
  if (existing) return existing;

  const clientType: ClientRecord["type"] =
    workType === "Pitch" || workType === "Internal" ? workType : "Client";

  const newClient: ClientRecord = {
    id: `C-${String(db.clients.length + 1).padStart(3, "0")}-${Date.now().toString().slice(-3)}`,
    name: cleanName,
    type: clientType,
    accountLead: "",
    accountStatus: "Active",
    notes: "Added via Task form",
  };
  db.clients.push(newClient);
  return newClient;
}

export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser(request);
    if (!isApprovedAdmin(user)) {
      return NextResponse.json(
        { error: "Forbidden: Only approved Admins can add tasks." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const body = await request.json();
    const rawTaskTitle = (body.task || "").trim();
    if (!rawTaskTitle) {
      return NextResponse.json(
        { error: "Task / Deliverable title is required." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const { db, result: newTask, lastSavedAt } = await mutateDb((cur) => {
      const maxNum = cur.tasks.reduce((max, t) => {
        const match = t.id.match(/^T-(\d+)$/);
        return match ? Math.max(max, parseInt(match[1], 10)) : max;
      }, 0);
      const nextId = `T-${String(maxNum + 1).padStart(3, "0")}`;
      const now = new Date().toISOString();

      const clientName = (body.client || "").trim();
      const matchedClient = ensureClientExists(cur, clientName, body.workType || "Client");
      const matchedMember = cur.team.find(
        (m) => m.name.trim().toLowerCase() === (body.owner || "").trim().toLowerCase()
      );

      const created: TaskRecord = {
        id: nextId,
        dateAdded: body.dateAdded || getTodayDateStr(),
        client: matchedClient ? matchedClient.name : clientName,
        workType: body.workType || matchedClient?.type || "Client",
        task: rawTaskTitle,
        brief: body.brief || "",
        owner: (body.owner || "").trim(),
        team: body.team || matchedMember?.team || "",
        reviewer: (body.reviewer || "").trim(),
        priority: body.priority || "High",
        startDate: body.startDate || getTodayDateStr(),
        internalDeadline: body.internalDeadline || "",
        clientDeadline: body.clientDeadline || "",
        estHours:
          body.estHours !== undefined && body.estHours !== null && body.estHours !== ""
            ? Number(body.estHours)
            : null,
        status: body.status || "Not started",
        blockedBy: body.blockedBy || "",
        blockedSince: body.blockedSince || "",
        deliveredOn: body.deliveredOn || "",
        completedOn: body.completedOn || "",
        actualHours:
          body.actualHours !== undefined && body.actualHours !== null && body.actualHours !== ""
            ? Number(body.actualHours)
            : null,
        revisions:
          body.revisions !== undefined && body.revisions !== null && body.revisions !== ""
            ? Number(body.revisions)
            : null,
        firstRoundApproved: body.firstRoundApproved || "",
        notes: body.notes || "",
        updatedAt: now,
      };

      if (cur.deletedTaskIds) {
        cur.deletedTaskIds = cur.deletedTaskIds.filter((id) => id !== nextId);
      }

      cur.tasks.push(created);

      appendActivity(cur, {
        actorName: user!.name,
        actorEmail: user!.email,
        action: `Added Task ${created.id}`,
        details: `${created.client ? `[${created.client}] ` : ""}${created.task} (Owner: ${created.owner || "Unassigned"})`,
        category: "TASK",
      });

      return created;
    });

    return NextResponse.json(
      {
        task: newTask,
        tasks: db.tasks,
        clients: db.clients,
        activityLog: db.activityLog,
        lastSavedAt,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    if (err instanceof RouteError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.status, headers: NO_STORE_HEADERS }
      );
    }
    const msg = err instanceof Error ? err.message : "Database error while saving task.";
    console.error("POST /api/tasks error:", err);
    return NextResponse.json(
      { error: `Failed to save task to database: ${msg}` },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function PUT(request: NextRequest) {
  try {
    const user = await getCurrentUser(request);
    if (!isApprovedAdmin(user)) {
      return NextResponse.json(
        { error: "Forbidden: Only approved Admins can edit tasks." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const body = await request.json();

    const { db, result: updated, lastSavedAt } = await mutateDb((cur) => {
      const index = cur.tasks.findIndex((t) => t.id === body.id);
      if (index === -1) {
        throw new RouteError(404, "Task not found. Please refresh the board and try again.");
      }

      const now = new Date().toISOString();
      const existing = cur.tasks[index];
      const updatedClient =
        body.client !== undefined ? String(body.client).trim() : existing.client;
      const updatedOwner =
        body.owner !== undefined ? String(body.owner).trim() : existing.owner;

      const matchedClient = ensureClientExists(
        cur,
        updatedClient,
        body.workType ?? existing.workType
      );
      const matchedMember = cur.team.find(
        (m) => m.name.trim().toLowerCase() === updatedOwner.trim().toLowerCase()
      );

      const nextTask: TaskRecord = {
        ...existing,
        ...body,
        client: matchedClient ? matchedClient.name : updatedClient,
        owner: updatedOwner,
        workType: matchedClient ? matchedClient.type : body.workType ?? existing.workType,
        team: matchedMember ? matchedMember.team : body.team ?? existing.team,
        estHours:
          body.estHours === "" || body.estHours === null
            ? null
            : body.estHours !== undefined
            ? Number(body.estHours)
            : existing.estHours,
        actualHours:
          body.actualHours === "" || body.actualHours === null
            ? null
            : body.actualHours !== undefined
            ? Number(body.actualHours)
            : existing.actualHours,
        revisions:
          body.revisions === "" || body.revisions === null
            ? null
            : body.revisions !== undefined
            ? Number(body.revisions)
            : existing.revisions,
        updatedAt: now,
      };

      const today = getTodayDateStr();
      if (
        (nextTask.status === "Internal review" ||
          nextTask.status === "Client review" ||
          nextTask.status === "Done") &&
        !nextTask.deliveredOn &&
        existing.status !== nextTask.status
      ) {
        nextTask.deliveredOn = today;
      }
      if (nextTask.status === "Done" && !nextTask.completedOn && existing.status !== "Done") {
        nextTask.completedOn = today;
      }
      if (nextTask.blockedBy && !nextTask.blockedSince) {
        nextTask.blockedSince = today;
      }
      if (!nextTask.blockedBy) {
        nextTask.blockedSince = "";
      }

      if (cur.deletedTaskIds) {
        cur.deletedTaskIds = cur.deletedTaskIds.filter((id) => id !== nextTask.id);
      }

      cur.tasks[index] = nextTask;

      appendActivity(cur, {
        actorName: user!.name,
        actorEmail: user!.email,
        action: `Updated Task ${nextTask.id}`,
        details: `${nextTask.task} — Status: ${nextTask.status}${nextTask.owner ? `, Owner: ${nextTask.owner}` : ""}`,
        category: "TASK",
      });

      return nextTask;
    });

    return NextResponse.json(
      {
        task: updated,
        tasks: db.tasks,
        clients: db.clients,
        activityLog: db.activityLog,
        lastSavedAt,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    if (err instanceof RouteError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.status, headers: NO_STORE_HEADERS }
      );
    }
    const msg = err instanceof Error ? err.message : "Database error while updating task.";
    console.error("PUT /api/tasks error:", err);
    return NextResponse.json(
      { error: `Failed to save task update to database: ${msg}` },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const user = await getCurrentUser(request);
    if (!isApprovedAdmin(user)) {
      return NextResponse.json(
        { error: "Forbidden: Only approved Admins can delete tasks." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");
    if (!id) {
      return NextResponse.json(
        { error: "Task ID is required." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const { db, lastSavedAt } = await mutateDb((cur) => {
      const target = cur.tasks.find((t) => t.id === id);
      if (!target) {
        throw new RouteError(404, "Task not found.");
      }

      cur.tasks = cur.tasks.filter((t) => t.id !== id);

      if (!cur.deletedTaskIds) cur.deletedTaskIds = [];
      if (!cur.deletedTaskIds.includes(id)) {
        cur.deletedTaskIds.push(id);
      }

      appendActivity(cur, {
        actorName: user!.name,
        actorEmail: user!.email,
        action: `Deleted Task ${id}`,
        details: `Removed "${target.task}" (${target.client}) from Task Log.`,
        category: "TASK",
      });
    });

    return NextResponse.json(
      { tasks: db.tasks, activityLog: db.activityLog, deletedId: id, lastSavedAt },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    if (err instanceof RouteError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.status, headers: NO_STORE_HEADERS }
      );
    }
    const msg = err instanceof Error ? err.message : "Database error while deleting task.";
    console.error("DELETE /api/tasks error:", err);
    return NextResponse.json(
      { error: `Failed to delete task from database: ${msg}` },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

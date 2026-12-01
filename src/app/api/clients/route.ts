import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser, isApprovedAdmin } from "@/lib/auth";
import { appendActivity, mutateDb, NO_STORE_HEADERS, RouteError } from "@/lib/db";
import { ClientRecord } from "@/lib/types";

export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser(request);
    if (!isApprovedAdmin(user)) {
      return NextResponse.json(
        { error: "Forbidden: Only approved Admins can add clients or pitches." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const body = await request.json();
    const name = (body.name || "").trim();
    if (!name) {
      return NextResponse.json(
        { error: "Client / Prospect name is required." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const { db, result: newClient, lastSavedAt } = await mutateDb((cur) => {
      if (cur.clients.some((c) => c.name.trim().toLowerCase() === name.toLowerCase())) {
        throw new RouteError(409, "A client or pitch with this name already exists.");
      }

      const clientType: ClientRecord["type"] =
        body.type === "Pitch" || body.type === "Internal" ? body.type : "Client";

      const created: ClientRecord = {
        id: `C-${String(cur.clients.length + 1).padStart(3, "0")}-${Date.now().toString().slice(-3)}`,
        name,
        type: clientType,
        accountLead: (body.accountLead || "").trim(),
        accountStatus: body.accountStatus || "Active",
        notes: (body.notes || "").trim(),
      };

      cur.clients.push(created);

      appendActivity(cur, {
        actorName: user!.name,
        actorEmail: user!.email,
        action: `Added ${created.type}: ${created.name}`,
        details: `Account lead: ${created.accountLead || "Unassigned"}, Status: ${created.accountStatus}`,
        category: "CLIENT",
      });

      return created;
    });

    return NextResponse.json(
      { client: newClient, clients: db.clients, activityLog: db.activityLog, lastSavedAt },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    if (err instanceof RouteError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.status, headers: NO_STORE_HEADERS }
      );
    }
    const msg = err instanceof Error ? err.message : "Database error adding client.";
    console.error("POST /api/clients error:", err);
    return NextResponse.json(
      { error: `Failed to save client to database: ${msg}` },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function PUT(request: NextRequest) {
  try {
    const user = await getCurrentUser(request);
    if (!isApprovedAdmin(user)) {
      return NextResponse.json(
        { error: "Forbidden: Only approved Admins can edit clients or pitches." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const body = await request.json();

    const { db, lastSavedAt } = await mutateDb((cur) => {
      const idx = cur.clients.findIndex((c) => c.id === body.id);
      if (idx === -1) {
        throw new RouteError(404, "Client not found.");
      }

      const oldName = cur.clients[idx].name;
      const updated: ClientRecord = {
        ...cur.clients[idx],
        ...body,
        name: (body.name ?? cur.clients[idx].name).trim(),
      };
      cur.clients[idx] = updated;

      for (const t of cur.tasks) {
        if (t.client.trim().toLowerCase() === oldName.trim().toLowerCase()) {
          t.client = updated.name;
          t.workType = updated.type;
        }
      }

      appendActivity(cur, {
        actorName: user!.name,
        actorEmail: user!.email,
        action: `Updated Client/Pitch: ${updated.name}`,
        details: `Type: ${updated.type}, Status: ${updated.accountStatus}, Lead: ${updated.accountLead || "None"}`,
        category: "CLIENT",
      });
    });

    return NextResponse.json(
      {
        clients: db.clients,
        tasks: db.tasks,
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
    const msg = err instanceof Error ? err.message : "Database error updating client.";
    console.error("PUT /api/clients error:", err);
    return NextResponse.json(
      { error: `Failed to save client update to database: ${msg}` },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const user = await getCurrentUser(request);
    if (!isApprovedAdmin(user)) {
      return NextResponse.json(
        { error: "Forbidden: Only approved Admins can delete clients." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");

    const { db, lastSavedAt } = await mutateDb((cur) => {
      const target = cur.clients.find((c) => c.id === id);
      if (!target) {
        throw new RouteError(404, "Client not found.");
      }

      cur.clients = cur.clients.filter((c) => c.id !== id);
      appendActivity(cur, {
        actorName: user!.name,
        actorEmail: user!.email,
        action: `Removed Client/Pitch: ${target.name}`,
        details: `Deleted ${target.name} from Clients & Pitches directory.`,
        category: "CLIENT",
      });
    });

    return NextResponse.json(
      { clients: db.clients, activityLog: db.activityLog, lastSavedAt },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    if (err instanceof RouteError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.status, headers: NO_STORE_HEADERS }
      );
    }
    const msg = err instanceof Error ? err.message : "Database error deleting client.";
    console.error("DELETE /api/clients error:", err);
    return NextResponse.json(
      { error: `Failed to delete client from database: ${msg}` },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { getCurrentUser, isApprovedAdmin } from "@/lib/auth";
import { appendActivity, mutateDb, NO_STORE_HEADERS, RouteError } from "@/lib/db";
import { TeamMember, UserAccount } from "@/lib/types";

export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser(request);
    if (!isApprovedAdmin(user)) {
      return NextResponse.json(
        { error: "Forbidden: Only approved Admins can manage the Team roster." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const body = await request.json();
    const name = (body.name || "").trim();
    if (!name) {
      return NextResponse.json(
        { error: "Team member name is required." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const phone = (body.phone || "").trim();
    let email = (body.email || "").trim().toLowerCase();
    if (!email && name) {
      email = `${name.toLowerCase().replace(/[^a-z0-9]/g, ".")}@cap.direct`;
    }
    const defaultPasswordHash = await bcrypt.hash("Cap@2026!", 8);

    const { db, lastSavedAt } = await mutateDb((cur) => {
      if (cur.team.some((m) => m.name.trim().toLowerCase() === name.toLowerCase())) {
        throw new RouteError(409, "A team member with this name already exists.");
      }

      const newMember: TeamMember = {
        id: `M-${String(cur.team.length + 1).padStart(3, "0")}-${Date.now().toString().slice(-3)}`,
        name,
        role: (body.role || "").trim(),
        team: (body.team || "Creative").trim(),
        dailyCapacity: Number(body.dailyCapacity) || 6.0,
        notes: (body.notes || "").trim(),
        phone,
        email,
      };

      cur.team.push(newMember);

      const existingUser = cur.users.find(
        (u) =>
          u.email.toLowerCase() === email.toLowerCase() ||
          u.name.toLowerCase() === name.toLowerCase()
      );
      if (!existingUser) {
        const newUser: UserAccount = {
          id: `U-${String(cur.users.length + 1).padStart(3, "0")}-${Date.now().toString().slice(-4)}`,
          memberId: newMember.id,
          name: newMember.name,
          email: newMember.email || email,
          phone: newMember.phone || phone,
          passwordHash: defaultPasswordHash,
          passwordSet: true,
          role: "MEMBER",
          adminRequestStatus: "NONE",
          teamRole: newMember.role || "Team Member",
          approvedBy: null,
          approvedAt: null,
          requestedAt: null,
          createdAt: new Date().toISOString(),
          aliases: [newMember.name],
        };
        cur.users.push(newUser);
      } else {
        if (phone && !existingUser.phone) existingUser.phone = phone;
        if (email && !existingUser.email) existingUser.email = email;
      }

      appendActivity(cur, {
        actorName: user!.name,
        actorEmail: user!.email,
        action: `Added Team Member: ${newMember.name}`,
        details: `${newMember.role} (${newMember.team}) — Daily capacity: ${newMember.dailyCapacity} hrs`,
        category: "TEAM",
      });
    });

    return NextResponse.json(
      { team: db.team, activityLog: db.activityLog, lastSavedAt },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    if (err instanceof RouteError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.status, headers: NO_STORE_HEADERS }
      );
    }
    const msg = err instanceof Error ? err.message : "Database error adding team member.";
    console.error("POST /api/team error:", err);
    return NextResponse.json(
      { error: `Failed to save team member to database: ${msg}` },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function PUT(request: NextRequest) {
  try {
    const user = await getCurrentUser(request);
    if (!isApprovedAdmin(user)) {
      return NextResponse.json(
        { error: "Forbidden: Only approved Admins can update Team settings." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const body = await request.json();

    if (typeof body.estimateBuffer === "number") {
      const { db, lastSavedAt } = await mutateDb((cur) => {
        cur.estimateBuffer = Math.max(0, Math.min(2, body.estimateBuffer));
        appendActivity(cur, {
          actorName: user!.name,
          actorEmail: user!.email,
          action: "Updated Team Estimate Buffer",
          details: `Set Estimate Buffer to ${Math.round(cur.estimateBuffer * 100)}%.`,
          category: "TEAM",
        });
      });
      return NextResponse.json(
        {
          estimateBuffer: db.estimateBuffer,
          team: db.team,
          activityLog: db.activityLog,
          lastSavedAt,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    const { db, lastSavedAt } = await mutateDb((cur) => {
      const idx = cur.team.findIndex((m) => m.id === body.id);
      if (idx === -1) {
        throw new RouteError(404, "Team member not found.");
      }

      const oldName = cur.team[idx].name;
      const updated: TeamMember = {
        ...cur.team[idx],
        ...body,
        name: (body.name ?? cur.team[idx].name).trim(),
        dailyCapacity:
          body.dailyCapacity !== undefined
            ? Number(body.dailyCapacity)
            : cur.team[idx].dailyCapacity,
      };
      cur.team[idx] = updated;

      for (const t of cur.tasks) {
        if (t.owner.trim().toLowerCase() === oldName.trim().toLowerCase()) {
          t.owner = updated.name;
          t.team = updated.team;
        }
        if (t.reviewer.trim().toLowerCase() === oldName.trim().toLowerCase()) {
          t.reviewer = updated.name;
        }
      }

      const matchedUser = cur.users.find(
        (u) =>
          (u.memberId && u.memberId === updated.id) ||
          u.name.toLowerCase() === oldName.toLowerCase() ||
          (u.aliases && u.aliases.some((a) => a.toLowerCase() === oldName.toLowerCase()))
      );
      if (matchedUser) {
        matchedUser.name = updated.name;
        if (updated.email) matchedUser.email = updated.email;
        if (updated.phone) matchedUser.phone = updated.phone;
        if (updated.role) matchedUser.teamRole = updated.role;
        const aliases = new Set(matchedUser.aliases || []);
        aliases.add(oldName);
        aliases.add(updated.name);
        matchedUser.aliases = Array.from(aliases);
      }

      appendActivity(cur, {
        actorName: user!.name,
        actorEmail: user!.email,
        action: `Updated Team Member: ${updated.name}`,
        details: `${updated.role} (${updated.team}) — Capacity: ${updated.dailyCapacity} hrs/day`,
        category: "TEAM",
      });
    });

    return NextResponse.json(
      {
        team: db.team,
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
    const msg = err instanceof Error ? err.message : "Database error updating team member.";
    console.error("PUT /api/team error:", err);
    return NextResponse.json(
      { error: `Failed to save team update to database: ${msg}` },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const user = await getCurrentUser(request);
    if (!isApprovedAdmin(user)) {
      return NextResponse.json(
        { error: "Forbidden: Only approved Admins can remove Team members." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");

    const { db, lastSavedAt } = await mutateDb((cur) => {
      const target = cur.team.find((m) => m.id === id);
      if (!target) {
        throw new RouteError(404, "Team member not found.");
      }

      cur.team = cur.team.filter((m) => m.id !== id);
      appendActivity(cur, {
        actorName: user!.name,
        actorEmail: user!.email,
        action: `Removed Team Member: ${target.name}`,
        details: `Removed ${target.name} (${target.role}) from Team roster.`,
        category: "TEAM",
      });
    });

    return NextResponse.json(
      { team: db.team, activityLog: db.activityLog, lastSavedAt },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    if (err instanceof RouteError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.status, headers: NO_STORE_HEADERS }
      );
    }
    const msg = err instanceof Error ? err.message : "Database error deleting team member.";
    console.error("DELETE /api/team error:", err);
    return NextResponse.json(
      { error: `Failed to delete team member from database: ${msg}` },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { getCurrentUser, isApprovedAdmin } from "@/lib/auth";
import { appendActivity, getDb, NO_STORE_HEADERS, sanitizeUser, saveDb } from "@/lib/db";
import { UserAccount } from "@/lib/types";

export async function POST(request: NextRequest) {
  const currentUser = await getCurrentUser(request);
  if (!isApprovedAdmin(currentUser)) {
    return NextResponse.json(
      { error: "Forbidden: Only approved Admins in the Admin Room can manage accounts." },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  const body = await request.json();
  const action = body.action as string;
  const targetUserId = body.userId as string | undefined;

  const db = await getDb();
  const now = new Date().toISOString();

  if (action === "approve_admin" || action === "promote_to_admin") {
    const target = db.users.find((u) => u.id === targetUserId);
    if (!target) {
      return NextResponse.json({ error: "User not found." }, { status: 404 });
    }

    target.role = "ADMIN";
    target.adminRequestStatus = "APPROVED";
    target.approvedBy = currentUser!.name;
    target.approvedAt = now;

    appendActivity(db, {
      actorName: currentUser!.name,
      actorEmail: currentUser!.email,
      action:
        action === "approve_admin"
          ? `Approved Admin Request: ${target.name}`
          : `Promoted Member to Admin: ${target.name}`,
      details: `${target.name} (${target.email}) was approved as an Admin by ${currentUser!.name}.`,
      category: "ADMIN_ROOM",
    });

    await saveDb(db);
    return NextResponse.json(
      {
        users: db.users.map(sanitizeUser),
        activityLog: db.activityLog,
      },
      { headers: NO_STORE_HEADERS }
    );
  }

  if (action === "reject_admin") {
    const target = db.users.find((u) => u.id === targetUserId);
    if (!target) {
      return NextResponse.json({ error: "User not found." }, { status: 404 });
    }

    target.role = "MEMBER";
    target.adminRequestStatus = "REJECTED";

    appendActivity(db, {
      actorName: currentUser!.name,
      actorEmail: currentUser!.email,
      action: `Declined Admin Request: ${target.name}`,
      details: `${target.name} (${target.email}) remains a view-only Member (reviewed by ${currentUser!.name}).`,
      category: "ADMIN_ROOM",
    });

    await saveDb(db);
    return NextResponse.json(
      {
        users: db.users.map(sanitizeUser),
        activityLog: db.activityLog,
      },
      { headers: NO_STORE_HEADERS }
    );
  }

  if (action === "demote_to_member") {
    const target = db.users.find((u) => u.id === targetUserId);
    if (!target) {
      return NextResponse.json({ error: "User not found." }, { status: 404 });
    }

    const activeAdmins = db.users.filter(
      (u) => u.role === "ADMIN" && u.adminRequestStatus === "APPROVED"
    );
    if (activeAdmins.length <= 1 && target.role === "ADMIN") {
      return NextResponse.json(
        { error: "Cannot demote the last remaining Admin account." },
        { status: 400 }
      );
    }

    target.role = "MEMBER";
    target.adminRequestStatus = "NONE";
    target.approvedBy = null;
    target.approvedAt = null;

    appendActivity(db, {
      actorName: currentUser!.name,
      actorEmail: currentUser!.email,
      action: `Changed Admin to Member: ${target.name}`,
      details: `${target.name} (${target.email}) was moved to Member (view-only) role by ${currentUser!.name}.`,
      category: "ADMIN_ROOM",
    });

    await saveDb(db);
    return NextResponse.json(
      {
        users: db.users.map(sanitizeUser),
        activityLog: db.activityLog,
      },
      { headers: NO_STORE_HEADERS }
    );
  }

  if (action === "create_user") {
    const name = (body.name || "").trim();
    const email = (body.email || "").trim().toLowerCase();
    const password = body.password || "cap123";
    const role = body.role === "ADMIN" ? "ADMIN" : "MEMBER";
    const teamRole = (body.teamRole || (role === "ADMIN" ? "Admin" : "Team Member")).trim();

    if (!name || !email) {
      return NextResponse.json(
        { error: "Name and email are required." },
        { status: 400 }
      );
    }

    if (db.users.some((u) => u.email.toLowerCase() === email)) {
      return NextResponse.json(
        { error: "An account with this email already exists." },
        { status: 409 }
      );
    }

    const passwordHash = await bcrypt.hash(password, 8);

    const matchedTeamMember = db.team.find(
      (m) =>
        m.name.trim().toLowerCase() === name.toLowerCase() ||
        (body.memberId && m.id.toLowerCase() === String(body.memberId).toLowerCase())
    );

    let finalName = name;
    let finalTeamRole = teamRole;
    let memberId: string;

    if (matchedTeamMember) {
      finalName = matchedTeamMember.name;
      memberId = matchedTeamMember.id;
      if (!teamRole || teamRole === "Team Member") {
        finalTeamRole = matchedTeamMember.role || "Team Member";
      }
    } else {
      const existingNumericIds = db.team
        .map((m) => {
          const match = m.id.match(/\d+/);
          return match ? parseInt(match[0], 10) : 0;
        })
        .filter((n) => !isNaN(n));
      const nextNum =
        existingNumericIds.length > 0
          ? Math.max(...existingNumericIds) + 1
          : db.team.length + 1;
      memberId = `M-${String(nextNum).padStart(3, "0")}`;

      db.team.push({
        id: memberId,
        name: finalName,
        role: finalTeamRole,
        team: "Creative",
        dailyCapacity: 6,
        notes: "Created from Admin Room",
        phone: (body.phone || "").trim(),
        email,
      });
    }

    const newUser: UserAccount = {
      id: `U-${String(db.users.length + 1).padStart(3, "0")}-${Date.now().toString().slice(-4)}`,
      memberId,
      name: finalName,
      email,
      phone: (body.phone || "").trim(),
      passwordHash,
      passwordSet: true,
      role,
      adminRequestStatus: role === "ADMIN" ? "APPROVED" : "NONE",
      teamRole: finalTeamRole,
      approvedBy: role === "ADMIN" ? currentUser!.name : null,
      approvedAt: role === "ADMIN" ? now : null,
      requestedAt: role === "ADMIN" ? now : null,
      createdAt: now,
      aliases: [finalName],
    };

    db.users.push(newUser);

    appendActivity(db, {
      actorName: currentUser!.name,
      actorEmail: currentUser!.email,
      action: `Created ${role === "ADMIN" ? "Admin" : "Member"} Account: ${name}`,
      details: `${currentUser!.name} added ${name} (${email}) as ${role === "ADMIN" ? "an approved Admin" : "a view-only Member"}.`,
      category: "ADMIN_ROOM",
    });

    await saveDb(db);
    return NextResponse.json(
      {
        users: db.users.map(sanitizeUser),
        activityLog: db.activityLog,
      },
      { headers: NO_STORE_HEADERS }
    );
  }

  if (action === "reset_password") {
    const target = db.users.find((u) => u.id === targetUserId);
    if (!target) {
      return NextResponse.json({ error: "User not found." }, { status: 404 });
    }
    const newPassword = body.password || "";
    if (newPassword.length < 4) {
      return NextResponse.json(
        { error: "Password must be at least 4 characters long." },
        { status: 400 }
      );
    }
    target.passwordHash = await bcrypt.hash(newPassword, 8);
    appendActivity(db, {
      actorName: currentUser!.name,
      actorEmail: currentUser!.email,
      action: `Admin Reset Password: ${target.name}`,
      details: `${currentUser!.name} reset the password for ${target.name} (${target.email}).`,
      category: "ADMIN_ROOM",
    });
    await saveDb(db);
    return NextResponse.json(
      {
        users: db.users.map(sanitizeUser),
        activityLog: db.activityLog,
      },
      { headers: NO_STORE_HEADERS }
    );
  }

  if (action === "delete_user") {
    const target = db.users.find((u) => u.id === targetUserId);
    if (!target) {
      return NextResponse.json({ error: "User not found." }, { status: 404 });
    }

    if (target.id === currentUser!.id) {
      return NextResponse.json(
        { error: "You cannot delete your own active Admin account." },
        { status: 400 }
      );
    }

    db.users = db.users.filter((u) => u.id !== targetUserId);

    appendActivity(db, {
      actorName: currentUser!.name,
      actorEmail: currentUser!.email,
      action: `Removed Account: ${target.name}`,
      details: `${currentUser!.name} removed ${target.name} (${target.email}) from the system.`,
      category: "ADMIN_ROOM",
    });

    await saveDb(db);
    return NextResponse.json(
      {
        users: db.users.map(sanitizeUser),
        activityLog: db.activityLog,
      },
      { headers: NO_STORE_HEADERS }
    );
  }

  return NextResponse.json({ error: "Invalid Admin Room action." }, { status: 400 });
}

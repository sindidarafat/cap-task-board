import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { getCurrentUser, isApprovedAdmin } from "@/lib/auth";
import { appendActivity, mutateDb, NO_STORE_HEADERS, RouteError, sanitizeUser } from "@/lib/db";
import { UserAccount } from "@/lib/types";

export async function POST(request: NextRequest) {
  try {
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
    const now = new Date().toISOString();

    if (action === "approve_admin" || action === "promote_to_admin") {
      const { db, lastSavedAt } = await mutateDb((cur) => {
        const target = cur.users.find((u) => u.id === targetUserId);
        if (!target) throw new RouteError(404, "User not found.");

        target.role = "ADMIN";
        target.adminRequestStatus = "APPROVED";
        target.approvedBy = currentUser!.name;
        target.approvedAt = now;

        appendActivity(cur, {
          actorName: currentUser!.name,
          actorEmail: currentUser!.email,
          action:
            action === "approve_admin"
              ? `Approved Admin Request: ${target.name}`
              : `Promoted Member to Admin: ${target.name}`,
          details: `${target.name} (${target.email}) was approved as an Admin by ${currentUser!.name}.`,
          category: "ADMIN_ROOM",
        });
      });

      return NextResponse.json(
        { users: db.users.map(sanitizeUser), activityLog: db.activityLog, lastSavedAt },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "reject_admin") {
      const { db, lastSavedAt } = await mutateDb((cur) => {
        const target = cur.users.find((u) => u.id === targetUserId);
        if (!target) throw new RouteError(404, "User not found.");

        target.role = "MEMBER";
        target.adminRequestStatus = "REJECTED";

        appendActivity(cur, {
          actorName: currentUser!.name,
          actorEmail: currentUser!.email,
          action: `Declined Admin Request: ${target.name}`,
          details: `${target.name} (${target.email}) remains a view-only Member (reviewed by ${currentUser!.name}).`,
          category: "ADMIN_ROOM",
        });
      });

      return NextResponse.json(
        { users: db.users.map(sanitizeUser), activityLog: db.activityLog, lastSavedAt },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "demote_to_member") {
      const { db, lastSavedAt } = await mutateDb((cur) => {
        const target = cur.users.find((u) => u.id === targetUserId);
        if (!target) throw new RouteError(404, "User not found.");

        const activeAdmins = cur.users.filter(
          (u) => u.role === "ADMIN" && u.adminRequestStatus === "APPROVED"
        );
        if (activeAdmins.length <= 1 && target.role === "ADMIN") {
          throw new RouteError(400, "Cannot demote the last remaining Admin account.");
        }

        target.role = "MEMBER";
        target.adminRequestStatus = "NONE";
        target.approvedBy = null;
        target.approvedAt = null;

        appendActivity(cur, {
          actorName: currentUser!.name,
          actorEmail: currentUser!.email,
          action: `Changed Admin to Member: ${target.name}`,
          details: `${target.name} (${target.email}) was moved to Member (view-only) role by ${currentUser!.name}.`,
          category: "ADMIN_ROOM",
        });
      });

      return NextResponse.json(
        { users: db.users.map(sanitizeUser), activityLog: db.activityLog, lastSavedAt },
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
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const passwordHash = await bcrypt.hash(password, 8);

      const { db, lastSavedAt } = await mutateDb((cur) => {
        if (cur.users.some((u) => u.email.toLowerCase() === email)) {
          throw new RouteError(409, "An account with this email already exists.");
        }

        const matchedTeamMember = cur.team.find(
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
          const existingNumericIds = cur.team
            .map((m) => {
              const match = m.id.match(/\d+/);
              return match ? parseInt(match[0], 10) : 0;
            })
            .filter((n) => !isNaN(n));
          const nextNum =
            existingNumericIds.length > 0
              ? Math.max(...existingNumericIds) + 1
              : cur.team.length + 1;
          memberId = `M-${String(nextNum).padStart(3, "0")}`;

          cur.team.push({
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
          id: `U-${String(cur.users.length + 1).padStart(3, "0")}-${Date.now().toString().slice(-4)}`,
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

        cur.users.push(newUser);

        appendActivity(cur, {
          actorName: currentUser!.name,
          actorEmail: currentUser!.email,
          action: `Created ${role === "ADMIN" ? "Admin" : "Member"} Account: ${name}`,
          details: `${currentUser!.name} added ${name} (${email}) as ${role === "ADMIN" ? "an approved Admin" : "a view-only Member"}.`,
          category: "ADMIN_ROOM",
        });
      });

      return NextResponse.json(
        { users: db.users.map(sanitizeUser), activityLog: db.activityLog, lastSavedAt },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "reset_password") {
      const newPassword = body.password || "";
      if (newPassword.length < 4) {
        return NextResponse.json(
          { error: "Password must be at least 4 characters long." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const passwordHash = await bcrypt.hash(newPassword, 8);

      const { db, lastSavedAt } = await mutateDb((cur) => {
        const target = cur.users.find((u) => u.id === targetUserId);
        if (!target) throw new RouteError(404, "User not found.");
        target.passwordHash = passwordHash;
        appendActivity(cur, {
          actorName: currentUser!.name,
          actorEmail: currentUser!.email,
          action: `Admin Reset Password: ${target.name}`,
          details: `${currentUser!.name} reset the password for ${target.name} (${target.email}).`,
          category: "ADMIN_ROOM",
        });
      });

      return NextResponse.json(
        { users: db.users.map(sanitizeUser), activityLog: db.activityLog, lastSavedAt },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "delete_user") {
      const { db, lastSavedAt } = await mutateDb((cur) => {
        const target = cur.users.find((u) => u.id === targetUserId);
        if (!target) throw new RouteError(404, "User not found.");

        if (target.id === currentUser!.id) {
          throw new RouteError(400, "You cannot delete your own active Admin account.");
        }

        cur.users = cur.users.filter((u) => u.id !== targetUserId);

        appendActivity(cur, {
          actorName: currentUser!.name,
          actorEmail: currentUser!.email,
          action: `Removed Account: ${target.name}`,
          details: `${currentUser!.name} removed ${target.name} (${target.email}) from the system.`,
          category: "ADMIN_ROOM",
        });
      });

      return NextResponse.json(
        { users: db.users.map(sanitizeUser), activityLog: db.activityLog, lastSavedAt },
        { headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { error: "Invalid Admin Room action." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    if (err instanceof RouteError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.status, headers: NO_STORE_HEADERS }
      );
    }
    const msg = err instanceof Error ? err.message : "Database error updating account.";
    console.error("POST /api/admin/users error:", err);
    return NextResponse.json(
      { error: `Failed to save account changes to database: ${msg}` },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

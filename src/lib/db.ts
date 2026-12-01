import fs from "fs";
import path from "path";
import os from "os";
import { Pool } from "pg";
import {
  ActivityLogEntry,
  ClientRecord,
  DatabaseSchema,
  SafeUserAccount,
  StorageInfo,
  TaskRecord,
  TeamMember,
  UserAccount,
} from "./types";
import { createInitialDatabase } from "./seed-data";

declare global {
  // eslint-disable-next-line no-var
  var __capDbCache: DatabaseSchema | undefined;
  // eslint-disable-next-line no-var
  var __capPgPool: Pool | undefined;
  // eslint-disable-next-line no-var
  var __capPgTableReady: boolean | undefined;
}

const LOCAL_DATA_DIR = path.join(process.cwd(), "data");
const LOCAL_DB_FILE = path.join(LOCAL_DATA_DIR, "db.json");
const TMP_DB_FILE = path.join(os.tmpdir(), "cap-taskboard-db.json");
const REDIS_KEY = "cap_taskboard_db";

export const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

function getPostgresConnectionString(): string | null {
  const candidates = [
    process.env.DATABASE_URL_POOLED,
    process.env.POSTGRES_URL,
    process.env.POSTGRES_PRISMA_URL,
    process.env.DATABASE_URL,
  ];
  for (const candidate of candidates) {
    const val = (candidate || "").trim();
    if (val.startsWith("postgres://") || val.startsWith("postgresql://")) {
      return val;
    }
  }
  return null;
}

function getRedisCredentials(): { url: string; token: string } | null {
  const url = (
    process.env.UPSTASH_REDIS_REST_URL ||
    process.env.KV_REST_API_URL ||
    ""
  ).trim();
  const token = (
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    process.env.KV_REST_API_TOKEN ||
    ""
  ).trim();
  if (!url || !token) return null;
  return { url, token };
}

export function getStorageInfo(): StorageInfo {
  if (getPostgresConnectionString()) {
    return {
      mode: "postgres",
      isPersistent: true,
      providerLabel: "Cloud PostgreSQL",
    };
  }
  if (getRedisCredentials()) {
    return {
      mode: "redis",
      isPersistent: true,
      providerLabel: "Upstash Redis / Vercel KV",
    };
  }
  return {
    mode: "local",
    isPersistent: false,
    providerLabel: process.env.VERCEL
      ? "Temporary Server Memory (No Cloud DB Connected)"
      : "Local Disk (data/db.json)",
  };
}

function getPgPool(connStr: string): Pool {
  if (!globalThis.__capPgPool) {
    const isLocalHost =
      connStr.includes("localhost") || connStr.includes("127.0.0.1");
    globalThis.__capPgPool = new Pool({
      connectionString: connStr,
      max: 5,
      ssl: isLocalHost ? false : { rejectUnauthorized: false },
    });
  }
  return globalThis.__capPgPool;
}

async function ensurePgTable(pool: Pool): Promise<void> {
  if (globalThis.__capPgTableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cap_taskboard_state (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  globalThis.__capPgTableReady = true;
}

async function readFromPostgres(): Promise<DatabaseSchema | null> {
  const connStr = getPostgresConnectionString();
  if (!connStr) return null;

  try {
    const pool = getPgPool(connStr);
    await ensurePgTable(pool);
    const res = await pool.query<{ data: DatabaseSchema | string }>(
      "SELECT data FROM cap_taskboard_state WHERE id = 'main' LIMIT 1"
    );
    if (!res.rows || res.rows.length === 0) return null;
    const raw = res.rows[0].data;
    if (typeof raw === "string") {
      return JSON.parse(raw) as DatabaseSchema;
    }
    return raw as DatabaseSchema;
  } catch (err) {
    console.error("Failed to read from PostgreSQL:", err);
    return null;
  }
}

async function writeToPostgres(data: DatabaseSchema): Promise<void> {
  const connStr = getPostgresConnectionString();
  if (!connStr) return;

  try {
    const pool = getPgPool(connStr);
    await ensurePgTable(pool);
    await pool.query(
      `INSERT INTO cap_taskboard_state (id, data, updated_at)
       VALUES ('main', $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [JSON.stringify(data)]
    );
  } catch (err) {
    console.error("Failed to write to PostgreSQL:", err);
  }
}

function mergeDatabases(base: DatabaseSchema, overlay: DatabaseSchema): DatabaseSchema {
  const deletedTaskIds = new Set<string>([
    ...(base.deletedTaskIds || []),
    ...(overlay.deletedTaskIds || []),
  ]);

  const taskMap = new Map<string, TaskRecord>();
  for (const t of base.tasks || []) {
    if (!deletedTaskIds.has(t.id)) {
      taskMap.set(t.id, t);
    }
  }
  for (const t of overlay.tasks || []) {
    if (!deletedTaskIds.has(t.id)) {
      const existing = taskMap.get(t.id);
      if (!existing) {
        taskMap.set(t.id, t);
      } else {
        const overlayTime = t.updatedAt ? new Date(t.updatedAt).getTime() : 0;
        const existingTime = existing.updatedAt ? new Date(existing.updatedAt).getTime() : 0;
        if (overlayTime >= existingTime) {
          taskMap.set(t.id, { ...existing, ...t });
        }
      }
    }
  }

  const userMap = new Map<string, UserAccount>();
  for (const u of base.users || []) {
    userMap.set(u.email.toLowerCase(), u);
  }
  for (const u of overlay.users || []) {
    const key = u.email.toLowerCase();
    const existing = userMap.get(key);
    if (!existing) {
      userMap.set(key, u);
    } else {
      userMap.set(key, {
        ...existing,
        ...u,
        role: u.role === "ADMIN" || existing.role === "ADMIN" ? "ADMIN" : "MEMBER",
        adminRequestStatus:
          u.adminRequestStatus === "APPROVED" || existing.adminRequestStatus === "APPROVED"
            ? "APPROVED"
            : u.adminRequestStatus || existing.adminRequestStatus,
        passwordSet: u.passwordSet ?? existing.passwordSet,
        passwordHash: u.passwordHash || existing.passwordHash,
      });
    }
  }

  const teamMap = new Map<string, TeamMember>();
  for (const m of base.team || []) {
    teamMap.set(m.id || m.name.toLowerCase(), m);
  }
  for (const m of overlay.team || []) {
    const key = m.id || m.name.toLowerCase();
    teamMap.set(key, { ...(teamMap.get(key) || {}), ...m } as TeamMember);
  }

  const clientMap = new Map<string, ClientRecord>();
  for (const c of base.clients || []) {
    clientMap.set(c.id || c.name.toLowerCase(), c);
  }
  for (const c of overlay.clients || []) {
    const key = c.id || c.name.toLowerCase();
    clientMap.set(key, { ...(clientMap.get(key) || {}), ...c } as ClientRecord);
  }

  const actMap = new Map<string, ActivityLogEntry>();
  for (const a of base.activityLog || []) actMap.set(a.id, a);
  for (const a of overlay.activityLog || []) actMap.set(a.id, a);
  const activityLog = Array.from(actMap.values())
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    .slice(0, 200);

  const tasks = Array.from(taskMap.values()).sort((a, b) => {
    const numA = parseInt((a.id.match(/^T-(\d+)$/) || [])[1] || "0", 10);
    const numB = parseInt((b.id.match(/^T-(\d+)$/) || [])[1] || "0", 10);
    return numA - numB;
  });

  return {
    tasks,
    clients: Array.from(clientMap.values()),
    team: Array.from(teamMap.values()),
    estimateBuffer: overlay.estimateBuffer ?? base.estimateBuffer ?? 0.2,
    users: Array.from(userMap.values()),
    activityLog,
    settings: overlay.settings || base.settings,
    deletedTaskIds: Array.from(deletedTaskIds),
  };
}

function readFromDisk(): DatabaseSchema | null {
  let localData: DatabaseSchema | null = null;
  let localMtime = 0;
  let tmpData: DatabaseSchema | null = null;
  let tmpMtime = 0;

  try {
    if (fs.existsSync(LOCAL_DB_FILE)) {
      localMtime = fs.statSync(LOCAL_DB_FILE).mtimeMs;
      const raw = fs.readFileSync(LOCAL_DB_FILE, "utf-8");
      localData = JSON.parse(raw) as DatabaseSchema;
    }
  } catch {
    // ignore local read errors
  }

  try {
    if (fs.existsSync(TMP_DB_FILE)) {
      tmpMtime = fs.statSync(TMP_DB_FILE).mtimeMs;
      const raw = fs.readFileSync(TMP_DB_FILE, "utf-8");
      tmpData = JSON.parse(raw) as DatabaseSchema;
    }
  } catch {
    // ignore tmp read errors
  }

  if (localData && tmpData) {
    return tmpMtime >= localMtime
      ? mergeDatabases(localData, tmpData)
      : mergeDatabases(tmpData, localData);
  }
  return localData || tmpData || null;
}

function writeToDisk(data: DatabaseSchema): void {
  const json = JSON.stringify(data, null, 2);
  try {
    if (!fs.existsSync(LOCAL_DATA_DIR)) {
      fs.mkdirSync(LOCAL_DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(LOCAL_DB_FILE, json, "utf-8");
  } catch {
    // On Vercel serverless, process.cwd() is read-only; write to /tmp instead
  }

  try {
    fs.writeFileSync(TMP_DB_FILE, json, "utf-8");
  } catch {
    // ignore tmp write errors
  }
}

export function parseRedisPayload(rawResult: unknown): DatabaseSchema | null {
  if (!rawResult) return null;
  let parsed: unknown = rawResult;
  if (typeof parsed === "string") {
    parsed = JSON.parse(parsed);
  }
  // Recover gracefully if a legacy double-encoded JSON string was saved
  if (typeof parsed === "string") {
    parsed = JSON.parse(parsed);
  }
  if (parsed && typeof parsed === "object" && "tasks" in parsed) {
    return parsed as DatabaseSchema;
  }
  return null;
}

export function buildRedisSetBody(data: DatabaseSchema): string {
  return JSON.stringify(["SET", REDIS_KEY, JSON.stringify(data)]);
}

async function readFromVercelKV(): Promise<DatabaseSchema | null> {
  const creds = getRedisCredentials();
  if (!creds) return null;

  try {
    const res = await fetch(creds.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${creds.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(["GET", REDIS_KEY]),
      cache: "no-store",
    });
    if (!res.ok) {
      console.error("Failed to read from Redis/KV:", res.status, await res.text());
      return null;
    }
    const body = (await res.json()) as { result?: unknown };
    return parseRedisPayload(body.result);
  } catch (err) {
    console.error("Error reading from Redis/KV:", err);
    return null;
  }
}

async function writeToVercelKV(data: DatabaseSchema): Promise<void> {
  const creds = getRedisCredentials();
  if (!creds) return;

  try {
    const res = await fetch(creds.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${creds.token}`,
        "Content-Type": "application/json",
      },
      body: buildRedisSetBody(data),
      cache: "no-store",
    });
    if (!res.ok) {
      console.error("Failed to write to Redis/KV:", res.status, await res.text());
    }
  } catch (err) {
    console.error("Error writing to Redis/KV:", err);
  }
}

export async function getDb(): Promise<DatabaseSchema> {
  const initial = createInitialDatabase();
  const storage = getStorageInfo();
  let db: DatabaseSchema | null = null;
  let needsCloudBootstrap = false;

  if (storage.mode === "postgres") {
    db = await readFromPostgres();
    if (!db) {
      db = readFromDisk() || initial;
      needsCloudBootstrap = true;
    }
  } else if (storage.mode === "redis") {
    db = await readFromVercelKV();
    if (!db) {
      db = readFromDisk() || initial;
      needsCloudBootstrap = true;
    }
  } else {
    if (globalThis.__capDbCache) {
      db = globalThis.__capDbCache;
    } else {
      db = readFromDisk() || initial;
    }
  }

  // Seed missing/empty arrays cleanly without resurrecting deleted members
  if (!Array.isArray(db.users) || db.users.length === 0) {
    db.users = initial.users;
  } else {
    for (const initUser of initial.users) {
      const idx = db.users.findIndex(
        (u) =>
          u.email.toLowerCase() === initUser.email.toLowerCase() ||
          u.id === initUser.id
      );
      if (idx !== -1) {
        if (!storage.isPersistent && initUser.role === "ADMIN" && db.users[idx].role !== "ADMIN") {
          db.users[idx].role = "ADMIN";
          db.users[idx].adminRequestStatus = "APPROVED";
        }
        if (initUser.phone && !db.users[idx].phone) {
          db.users[idx].phone = initUser.phone;
        }
        if (initUser.aliases && (!db.users[idx].aliases || db.users[idx].aliases.length === 0)) {
          db.users[idx].aliases = initUser.aliases;
        }
      }
    }
    for (const u of db.users) {
      if (u.passwordHash && u.passwordSet === undefined) {
        u.passwordSet = true;
      }
    }
  }

  if (!Array.isArray(db.team) || db.team.length === 0) {
    db.team = initial.team;
  } else {
    for (const initMember of initial.team) {
      const tIdx = db.team.findIndex((m) => m.id === initMember.id);
      if (tIdx !== -1) {
        if (initMember.phone && !db.team[tIdx].phone) {
          db.team[tIdx].phone = initMember.phone;
        }
        if (initMember.email && !db.team[tIdx].email) {
          db.team[tIdx].email = initMember.email;
        }
        if (initMember.aliases && (!db.team[tIdx].aliases || db.team[tIdx].aliases.length === 0)) {
          db.team[tIdx].aliases = initMember.aliases;
        }
      }
    }
  }

  if (!Array.isArray(db.tasks)) {
    db.tasks = initial.tasks;
  }
  if (!Array.isArray(db.clients)) {
    db.clients = initial.clients;
  }
  if (!Array.isArray(db.activityLog)) {
    db.activityLog = initial.activityLog;
  }

  if (!db.settings) {
    db.settings = {
      resendApiKey: "",
      resendFromEmail: "CAP Task Board <onboarding@resend.dev>",
    };
  }

  globalThis.__capDbCache = db;

  if (needsCloudBootstrap) {
    await saveDb(db);
  }

  return db;
}

export async function saveDb(data: DatabaseSchema): Promise<DatabaseSchema> {
  globalThis.__capDbCache = data;
  writeToDisk(data);
  const storage = getStorageInfo();
  if (storage.mode === "postgres") {
    await writeToPostgres(data);
  } else if (storage.mode === "redis") {
    await writeToVercelKV(data);
  }
  return data;
}

export function sanitizeUser(u: UserAccount): SafeUserAccount {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { passwordHash, ...safe } = u;
  return safe;
}

export function appendActivity(
  db: DatabaseSchema,
  entry: Omit<ActivityLogEntry, "id" | "timestamp">
): void {
  const nextId = `ACT-${String(db.activityLog.length + 1).padStart(3, "0")}`;
  db.activityLog.unshift({
    id: nextId,
    timestamp: new Date().toISOString(),
    ...entry,
  });
  if (db.activityLog.length > 200) {
    db.activityLog = db.activityLog.slice(0, 200);
  }
}

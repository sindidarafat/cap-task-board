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

export class RouteError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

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
    const pool = new Pool({
      connectionString: connStr,
      max: 5,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000,
      ssl: isLocalHost ? false : { rejectUnauthorized: false },
    });
    pool.on("error", (err) => {
      console.error("PG pool idle error:", err);
    });
    globalThis.__capPgPool = pool;
  }
  return globalThis.__capPgPool;
}

function isTransientPgError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (err instanceof RouteError) return false;
  const code = String((err as { code?: unknown }).code || "");
  const msg = String((err as { message?: unknown }).message || "").toLowerCase();
  const transientCodes = new Set([
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "EPIPE",
    "57P01",
    "57P02",
    "57P03",
    "08000",
    "08003",
    "08006",
    "40001",
  ]);
  if (transientCodes.has(code)) return true;
  return (
    msg.includes("connection terminated unexpectedly") ||
    msg.includes("timeout") ||
    msg.includes("socket") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("etimedout") ||
    msg.includes("endpoint is starting") ||
    msg.includes("compute is waking up")
  );
}

async function withPgRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 3
): Promise<T> {
  const delays = [300, 700];
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt >= maxAttempts || !isTransientPgError(err)) {
        throw err;
      }
      const waitMs = delays[attempt - 1] ?? 700;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  throw lastError;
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

function toIsoString(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const parsed = new Date(String(val));
  return isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function parseRowData(raw: unknown): DatabaseSchema {
  if (typeof raw === "string") {
    return JSON.parse(raw) as DatabaseSchema;
  }
  return raw as DatabaseSchema;
}

async function readFromPostgres(): Promise<{
  data: DatabaseSchema;
  updatedAt: string | null;
} | null> {
  const connStr = getPostgresConnectionString();
  if (!connStr) return null;

  return withPgRetry(async () => {
    const pool = getPgPool(connStr);
    await ensurePgTable(pool);
    const res = await pool.query<{
      data: DatabaseSchema | string;
      updated_at: Date | string | null;
    }>(
      "SELECT data, updated_at FROM cap_taskboard_state WHERE id = 'main' LIMIT 1"
    );
    if (!res.rows || res.rows.length === 0) return null;
    return {
      data: parseRowData(res.rows[0].data),
      updatedAt: toIsoString(res.rows[0].updated_at),
    };
  });
}

async function bootstrapPostgresIfEmpty(
  seedData: DatabaseSchema
): Promise<{ data: DatabaseSchema; updatedAt: string | null }> {
  const connStr = getPostgresConnectionString();
  if (!connStr) {
    throw new Error("PostgreSQL connection string is not configured.");
  }

  return withPgRetry(async () => {
    const pool = getPgPool(connStr);
    await ensurePgTable(pool);
    await pool.query(
      `INSERT INTO cap_taskboard_state (id, data, updated_at)
       VALUES ('main', $1::jsonb, NOW())
       ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(seedData)]
    );
    const res = await pool.query<{
      data: DatabaseSchema | string;
      updated_at: Date | string | null;
    }>(
      "SELECT data, updated_at FROM cap_taskboard_state WHERE id = 'main' LIMIT 1"
    );
    if (!res.rows || res.rows.length === 0) {
      throw new Error("Failed to initialize PostgreSQL state row.");
    }
    return {
      data: parseRowData(res.rows[0].data),
      updatedAt: toIsoString(res.rows[0].updated_at),
    };
  });
}

async function writeToPostgres(data: DatabaseSchema): Promise<string | null> {
  const connStr = getPostgresConnectionString();
  if (!connStr) return null;

  return withPgRetry(async () => {
    const pool = getPgPool(connStr);
    await ensurePgTable(pool);
    const res = await pool.query<{ updated_at: Date | string | null }>(
      `INSERT INTO cap_taskboard_state (id, data, updated_at)
       VALUES ('main', $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()
       RETURNING updated_at`,
      [JSON.stringify(data)]
    );
    return toIsoString(res.rows?.[0]?.updated_at) || new Date().toISOString();
  });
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
    const errText = await res.text();
    throw new Error(`Failed to read from Redis/KV (${res.status}): ${errText}`);
  }
  const body = (await res.json()) as { result?: unknown };
  return parseRedisPayload(body.result);
}

async function writeToVercelKV(data: DatabaseSchema): Promise<void> {
  const creds = getRedisCredentials();
  if (!creds) return;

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
    const errText = await res.text();
    throw new Error(`Failed to write to Redis/KV (${res.status}): ${errText}`);
  }
}

export function normalizeDb(db: DatabaseSchema, isPersistent: boolean): DatabaseSchema {
  const initial = createInitialDatabase();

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
        if (!isPersistent && initUser.role === "ADMIN" && db.users[idx].role !== "ADMIN") {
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

  return db;
}

export async function getDbWithMeta(): Promise<{
  db: DatabaseSchema;
  storage: StorageInfo;
}> {
  const initial = createInitialDatabase();
  const baseInfo = getStorageInfo();

  if (baseInfo.mode === "postgres") {
    let row = await readFromPostgres();
    if (!row) {
      const seed = normalizeDb(readFromDisk() || initial, true);
      row = await bootstrapPostgresIfEmpty(seed);
    }
    const db = normalizeDb(row.data, true);
    globalThis.__capDbCache = db;
    return {
      db,
      storage: {
        ...baseInfo,
        dbConnected: true,
        lastSavedAt: row.updatedAt,
        error: null,
      },
    };
  }

  if (baseInfo.mode === "redis") {
    let db = await readFromVercelKV();
    if (!db) {
      db = normalizeDb(readFromDisk() || initial, true);
      await writeToVercelKV(db);
    } else {
      db = normalizeDb(db, true);
    }
    globalThis.__capDbCache = db;
    return {
      db,
      storage: {
        ...baseInfo,
        dbConnected: true,
        lastSavedAt: null,
        error: null,
      },
    };
  }

  const rawLocal = globalThis.__capDbCache || readFromDisk() || initial;
  const db = normalizeDb(rawLocal, false);
  globalThis.__capDbCache = db;
  return {
    db,
    storage: {
      ...baseInfo,
      dbConnected: !process.env.VERCEL,
      lastSavedAt: null,
      error: null,
    },
  };
}

export async function getDb(): Promise<DatabaseSchema> {
  const { db } = await getDbWithMeta();
  return db;
}

export async function saveDb(data: DatabaseSchema): Promise<DatabaseSchema> {
  const storage = getStorageInfo();
  if (storage.mode === "postgres") {
    await writeToPostgres(data);
  } else if (storage.mode === "redis") {
    await writeToVercelKV(data);
  }
  globalThis.__capDbCache = data;
  writeToDisk(data);
  return data;
}

export async function mutateDb<T>(
  mutator: (db: DatabaseSchema) => Promise<T> | T
): Promise<{ db: DatabaseSchema; result: T; lastSavedAt: string | null }> {
  const storage = getStorageInfo();

  if (storage.mode === "postgres") {
    const connStr = getPostgresConnectionString()!;
    return withPgRetry(async () => {
      const pool = getPgPool(connStr);
      await ensurePgTable(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        let res = await client.query<{
          data: DatabaseSchema | string;
          updated_at: Date | string | null;
        }>(
          "SELECT data, updated_at FROM cap_taskboard_state WHERE id = 'main' FOR UPDATE"
        );

        if (!res.rows || res.rows.length === 0) {
          const seed = normalizeDb(readFromDisk() || createInitialDatabase(), true);
          await client.query(
            `INSERT INTO cap_taskboard_state (id, data, updated_at)
             VALUES ('main', $1::jsonb, NOW())
             ON CONFLICT (id) DO NOTHING`,
            [JSON.stringify(seed)]
          );
          res = await client.query<{
            data: DatabaseSchema | string;
            updated_at: Date | string | null;
          }>(
            "SELECT data, updated_at FROM cap_taskboard_state WHERE id = 'main' FOR UPDATE"
          );
        }

        const db = normalizeDb(parseRowData(res.rows[0].data), true);
        const result = await mutator(db);

        const updateRes = await client.query<{ updated_at: Date | string | null }>(
          `UPDATE cap_taskboard_state
           SET data = $1::jsonb, updated_at = NOW()
           WHERE id = 'main'
           RETURNING updated_at`,
          [JSON.stringify(db)]
        );
        await client.query("COMMIT");

        globalThis.__capDbCache = db;
        writeToDisk(db);

        return {
          db,
          result,
          lastSavedAt:
            toIsoString(updateRes.rows?.[0]?.updated_at) ||
            new Date().toISOString(),
        };
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // ignore rollback error
        }
        throw err;
      } finally {
        client.release();
      }
    });
  }

  const db = await getDb();
  const result = await mutator(db);
  await saveDb(db);
  return {
    db,
    result,
    lastSavedAt: new Date().toISOString(),
  };
}

export function sanitizeUser(u: UserAccount): SafeUserAccount {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { passwordHash, ...safe } = u;
  return safe;
}

export async function checkDbHealth(): Promise<StorageInfo> {
  const start = Date.now();
  const checkedAt = new Date().toISOString();
  const baseInfo = getStorageInfo();

  if (baseInfo.mode === "postgres") {
    const connStr = getPostgresConnectionString()!;
    try {
      const lastSavedAt = await withPgRetry(async () => {
        const pool = getPgPool(connStr);
        await ensurePgTable(pool);
        const res = await pool.query<{
          updated_at: Date | string | null;
          has_tasks: boolean;
        }>(
          "SELECT updated_at, (data ? 'tasks') AS has_tasks FROM cap_taskboard_state WHERE id = 'main' LIMIT 1"
        );
        if (!res.rows || res.rows.length === 0) {
          const seed = normalizeDb(readFromDisk() || createInitialDatabase(), true);
          const bootstrapped = await bootstrapPostgresIfEmpty(seed);
          return bootstrapped.updatedAt;
        }
        return toIsoString(res.rows[0].updated_at);
      }, 2);

      return {
        ...baseInfo,
        dbConnected: true,
        lastSavedAt,
        checkedAt,
        latencyMs: Date.now() - start,
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Database connection failed.";
      return {
        ...baseInfo,
        dbConnected: false,
        lastSavedAt: null,
        checkedAt,
        latencyMs: Date.now() - start,
        error: msg,
      };
    }
  }

  if (baseInfo.mode === "redis") {
    try {
      await readFromVercelKV();
      return {
        ...baseInfo,
        dbConnected: true,
        lastSavedAt: null,
        checkedAt,
        latencyMs: Date.now() - start,
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Redis connection failed.";
      return {
        ...baseInfo,
        dbConnected: false,
        lastSavedAt: null,
        checkedAt,
        latencyMs: Date.now() - start,
        error: msg,
      };
    }
  }

  return {
    ...baseInfo,
    dbConnected: !process.env.VERCEL,
    lastSavedAt: null,
    checkedAt,
    latencyMs: Date.now() - start,
    error: process.env.VERCEL ? "No cloud database configured on Vercel." : null,
  };
}

export async function testDbWrite(): Promise<StorageInfo> {
  const start = Date.now();
  const checkedAt = new Date().toISOString();
  const baseInfo = getStorageInfo();

  if (baseInfo.mode === "postgres") {
    const connStr = getPostgresConnectionString()!;
    try {
      const lastSavedAt = await withPgRetry(async () => {
        const pool = getPgPool(connStr);
        await ensurePgTable(pool);
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const existing = await client.query<{ id: string }>(
            "SELECT id FROM cap_taskboard_state WHERE id = 'main' FOR UPDATE"
          );
          if (!existing.rows || existing.rows.length === 0) {
            const seed = normalizeDb(readFromDisk() || createInitialDatabase(), true);
            await client.query(
              `INSERT INTO cap_taskboard_state (id, data, updated_at)
               VALUES ('main', $1::jsonb, NOW())
               ON CONFLICT (id) DO NOTHING`,
              [JSON.stringify(seed)]
            );
          }
          const res = await client.query<{ updated_at: Date | string | null }>(
            "UPDATE cap_taskboard_state SET updated_at = NOW() WHERE id = 'main' RETURNING updated_at"
          );
          const updatedAt = toIsoString(res.rows?.[0]?.updated_at);
          if (!updatedAt) {
            throw new Error("Database write verification did not return a timestamp.");
          }
          await client.query("COMMIT");
          return updatedAt;
        } catch (err) {
          try {
            await client.query("ROLLBACK");
          } catch {
            // ignore rollback error
          }
          throw err;
        } finally {
          client.release();
        }
      }, 2);

      return {
        ...baseInfo,
        dbConnected: true,
        lastSavedAt,
        writeVerifiedAt: checkedAt,
        checkedAt,
        latencyMs: Date.now() - start,
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Database write check failed.";
      return {
        ...baseInfo,
        dbConnected: false,
        lastSavedAt: null,
        checkedAt,
        latencyMs: Date.now() - start,
        error: msg,
      };
    }
  }

  if (baseInfo.mode === "redis") {
    const creds = getRedisCredentials()!;
    try {
      const setRes = await fetch(creds.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(["SET", "cap_taskboard_heartbeat", checkedAt]),
        cache: "no-store",
      });
      if (!setRes.ok) {
        throw new Error(`Redis write check failed (${setRes.status}): ${await setRes.text()}`);
      }
      const getRes = await fetch(creds.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(["GET", "cap_taskboard_heartbeat"]),
        cache: "no-store",
      });
      if (!getRes.ok) {
        throw new Error(`Redis read-back check failed (${getRes.status}): ${await getRes.text()}`);
      }
      const getJson = (await getRes.json()) as { result?: unknown };
      if (getJson.result !== checkedAt) {
        throw new Error("Redis read-back verification mismatch.");
      }
      return {
        ...baseInfo,
        dbConnected: true,
        lastSavedAt: checkedAt,
        writeVerifiedAt: checkedAt,
        checkedAt,
        latencyMs: Date.now() - start,
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Redis write verification failed.";
      return {
        ...baseInfo,
        dbConnected: false,
        lastSavedAt: null,
        checkedAt,
        latencyMs: Date.now() - start,
        error: msg,
      };
    }
  }

  if (process.env.VERCEL) {
    return {
      ...baseInfo,
      dbConnected: false,
      lastSavedAt: null,
      checkedAt,
      latencyMs: Date.now() - start,
      error: "Not connected to a persistent cloud database.",
    };
  }

  try {
    if (!fs.existsSync(LOCAL_DATA_DIR)) {
      fs.mkdirSync(LOCAL_DATA_DIR, { recursive: true });
    }
    fs.accessSync(LOCAL_DATA_DIR, fs.constants.W_OK);
    return {
      ...baseInfo,
      dbConnected: true,
      lastSavedAt: checkedAt,
      writeVerifiedAt: checkedAt,
      checkedAt,
      latencyMs: Date.now() - start,
      error: null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Local data directory is not writable.";
    return {
      ...baseInfo,
      dbConnected: false,
      lastSavedAt: null,
      checkedAt,
      latencyMs: Date.now() - start,
      error: msg,
    };
  }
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

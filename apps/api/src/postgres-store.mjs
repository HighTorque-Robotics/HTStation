import { randomUUID } from "node:crypto";

const clone = (value) => structuredClone(value);

const schemaStatements = [
  `CREATE TABLE IF NOT EXISTS htstation_state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton = true),
    version bigint NOT NULL,
    payload jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY,
    username text NOT NULL UNIQUE,
    display_name text NOT NULL,
    password_hash text NOT NULL,
    role text NOT NULL,
    status text NOT NULL,
    active boolean NOT NULL,
    assigned_station_id text,
    email text,
    employee_id text,
    created_at timestamptz,
    last_login_at timestamptz,
    data jsonb NOT NULL DEFAULT '{}'::jsonb
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    station_id text,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL
  )`,
  "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS station_id text",
  `CREATE TABLE IF NOT EXISTS registration_requests (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    username text NOT NULL,
    status text NOT NULL,
    role text NOT NULL,
    assigned_station_id text,
    created_at timestamptz NOT NULL,
    reviewed_at timestamptz,
    reviewed_by text,
    rejection_reason text,
    data jsonb NOT NULL DEFAULT '{}'::jsonb
  )`,
  `CREATE TABLE IF NOT EXISTS user_station_bindings (
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    station_id text NOT NULL,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, station_id)
  )`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id text PRIMARY KEY,
    action text NOT NULL,
    actor_id text,
    target_id text,
    created_at timestamptz NOT NULL,
    data jsonb NOT NULL DEFAULT '{}'::jsonb
  )`,
];

const safeDate = (value) => value ? new Date(value) : null;

export class PostgresStore {
  constructor(databaseUrl, createSeed, { importStateFile = null } = {}) {
    this.databaseUrl = databaseUrl;
    this.createSeed = createSeed;
    this.importStateFile = importStateFile;
    this.pool = null;
    this.state = null;
    this.writeQueue = Promise.resolve();
  }

  async init() {
    const { Pool } = await import("pg");
    this.pool = new Pool({ connectionString: this.databaseUrl, max: 10 });
    const client = await this.pool.connect();
    try {
      await client.query("SELECT 1");
      await client.query("BEGIN");
      for (const statement of schemaStatements) await client.query(statement);
      const result = await client.query("SELECT payload FROM htstation_state WHERE singleton = true");
      if (result.rowCount) {
        this.state = result.rows[0].payload;
      } else {
        const imported = this.importStateFile ? await this.#readImportState() : null;
        this.state = imported || this.createSeed();
        await this.#persist(client, this.state);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      await this.pool.end();
      this.pool = null;
      throw error;
    } finally {
      client.release();
    }
    return this;
  }

  async #readImportState() {
    const { readFile } = await import("node:fs/promises");
    try {
      return JSON.parse(await readFile(this.importStateFile, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  snapshot() {
    if (!this.state) throw new Error("Store has not been initialized");
    return clone(this.state);
  }

  async transaction(mutator) {
    const operation = this.writeQueue.then(async () => {
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        const result = await client.query("SELECT payload FROM htstation_state WHERE singleton = true FOR UPDATE");
        const current = result.rowCount ? result.rows[0].payload : this.state;
        const draft = clone(current);
        const value = await mutator(draft);
        draft.version = Number(draft.version || 0) + 1;
        await this.#persist(client, draft);
        await client.query("COMMIT");
        this.state = draft;
        return clone(value);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    });
    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }

  async #persist(client, state) {
    await client.query(
      `INSERT INTO htstation_state (singleton, version, payload, updated_at)
       VALUES (true, $1, $2::jsonb, now())
       ON CONFLICT (singleton) DO UPDATE SET version = EXCLUDED.version, payload = EXCLUDED.payload, updated_at = now()`,
      [Number(state.version || 0), JSON.stringify(state)],
    );

    // 先按外键依赖顺序清空，再从状态快照重建规范化认证表。
    await client.query("DELETE FROM sessions");
    await client.query("DELETE FROM registration_requests");
    await client.query("DELETE FROM user_station_bindings");
    await client.query("DELETE FROM users");
    await client.query("DELETE FROM audit_logs");

    for (const user of state.users || []) {
      await client.query(
        `INSERT INTO users (id, username, display_name, password_hash, role, status, active, assigned_station_id, email, employee_id, created_at, last_login_at, data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
        [user.id, user.username, user.displayName, user.passwordHash, user.role, user.status || (user.active === false ? "disabled" : "active"), user.active !== false, user.assignedStationId || null, user.email || null, user.employeeId || null, safeDate(user.createdAt), safeDate(user.lastLoginAt), JSON.stringify(user)],
      );
    }

    for (const session of state.sessions || []) {
      await client.query(
        "INSERT INTO sessions (token_hash, user_id, station_id, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)",
        [session.tokenHash, session.userId, session.stationId || null, safeDate(session.createdAt), safeDate(session.expiresAt)],
      );
    }

    for (const request of state.registrationRequests || []) {
      await client.query(
        `INSERT INTO registration_requests (id, user_id, username, status, role, assigned_station_id, created_at, reviewed_at, reviewed_by, rejection_reason, data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
        [request.id, request.userId, request.username, request.status, request.role || "viewer", request.assignedStationId || null, safeDate(request.createdAt), safeDate(request.reviewedAt), request.reviewedBy || null, request.rejectionReason || null, JSON.stringify(request)],
      );
    }

    for (const user of state.users || []) {
      if (!user.assignedStationId) continue;
      await client.query(
        "INSERT INTO user_station_bindings (user_id, station_id, active) VALUES ($1, $2, true)",
        [user.id, user.assignedStationId],
      );
    }

    for (const log of state.auditLogs || []) {
      await client.query(
        "INSERT INTO audit_logs (id, action, actor_id, target_id, created_at, data) VALUES ($1,$2,$3,$4,$5,$6::jsonb)",
        [log.id || randomUUID(), log.action, log.actorId || null, log.targetId || null, safeDate(log.createdAt) || new Date(), JSON.stringify(log)],
      );
    }
  }

  async close() {
    if (!this.pool) return;
    await this.pool.end();
    this.pool = null;
  }
}

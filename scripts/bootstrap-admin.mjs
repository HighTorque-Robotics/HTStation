import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { hashPassword } from "../apps/api/src/auth-service.mjs";
import { PostgresStore } from "../apps/api/src/postgres-store.mjs";
import { JsonStore } from "../apps/api/src/store.mjs";
import { createInitialState } from "../apps/api/src/seed.mjs";

if (String(process.env.NODE_ENV || "").toLowerCase() !== "production") {
  throw new Error("管理员初始化只允许在 NODE_ENV=production 下执行");
}

const username = String(process.env.HTSTATION_BOOTSTRAP_USERNAME || "admin").trim().toLowerCase();
const password = String(process.env.HTSTATION_BOOTSTRAP_PASSWORD || "");
const displayName = String(process.env.HTSTATION_BOOTSTRAP_DISPLAY_NAME || "平台管理员").trim();
if (!/^[\p{L}][\p{L}\p{N}._-]{2,31}$/u.test(username)) throw new Error("管理员用户名格式无效");
if (password.length < 12 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
  throw new Error("管理员密码至少 12 位，且必须包含字母和数字");
}
if (!displayName || displayName.length > 64) throw new Error("管理员显示名称无效");

const dataRoot = resolve(process.env.HTSTATION_DATA_ROOT || "HTStationData");
const dataFile = resolve(process.env.HTSTATION_STATE_FILE || join(dataRoot, "state.json"));
const databaseUrl = process.env.DATABASE_URL || "";
const store = databaseUrl
  ? await new PostgresStore(databaseUrl, createInitialState, { importStateFile: process.env.HTSTATION_IMPORT_STATE_FILE || null }).init()
  : await new JsonStore(dataFile, createInitialState).init();

try {
  const snapshot = store.snapshot();
  if ((snapshot.users || []).some((user) => user.role === "admin" && user.status === "active" && user.active !== false)) {
    throw new Error("当前状态已经存在有效管理员，拒绝重复初始化");
  }
  if ((snapshot.users || []).some((user) => user.username === username)) {
    throw new Error(`用户名 ${username} 已存在，拒绝覆盖现有账户`);
  }
  const user = await store.transaction((draft) => {
    draft.users ||= [];
    draft.sessions ||= [];
    draft.registrationRequests ||= [];
    draft.auditLogs ||= [];
    const createdAt = new Date().toISOString();
    const next = {
      id: `USR-${randomUUID().slice(0, 8).toUpperCase()}`,
      username,
      displayName,
      role: "admin",
      assignedStationId: null,
      passwordHash: hashPassword(password),
      status: "active",
      active: true,
      createdAt,
    };
    draft.users.push(next);
    draft.auditLogs.push({
      id: `AUD-${randomUUID().slice(0, 8).toUpperCase()}`,
      action: "auth.bootstrap_admin",
      actorId: next.id,
      targetId: next.id,
      createdAt,
    });
    return { id: next.id, username: next.username, role: next.role, createdAt };
  });
  console.log(JSON.stringify({ bootstrapped: true, user }));
} finally {
  await store.close?.();
}

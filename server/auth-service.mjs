import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { invariant } from "./errors.mjs";

const PASSWORD_PREFIX = "htstation-password-v1:";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const digest = (prefix, value) => createHash("sha256").update(`${prefix}${value}`).digest("hex");

export const hashPassword = (password) => digest(PASSWORD_PREFIX, String(password));
export const hashAgentToken = (token) => digest("htstation-agent-v1:", String(token));

const sameSecret = (left, right) => {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
};

const publicUser = (user) => ({
  id: user.id,
  username: user.username,
  displayName: user.displayName,
  role: user.role,
  assignedStationId: user.assignedStationId || null,
});

const defaultUsers = () => [
  {
    id: "USR-OPERATOR",
    username: "operator",
    displayName: "采集操作员",
    role: "operator",
    assignedStationId: "ST-01",
    passwordHash: hashPassword("htstation"),
    active: true,
  },
  {
    id: "USR-ADMIN",
    username: "admin",
    displayName: "平台管理员",
    role: "admin",
    assignedStationId: null,
    passwordHash: hashPassword("htstation-admin"),
    active: true,
  },
  {
    id: "USR-VIEWER",
    username: "viewer",
    displayName: "只读用户",
    role: "viewer",
    assignedStationId: null,
    passwordHash: hashPassword("htstation-viewer"),
    active: true,
  },
];

export const createAgentToken = () => `sta_${randomBytes(24).toString("base64url")}`;

export class AuthService {
  constructor({ store, sessionTtlMs = SESSION_TTL_MS } = {}) {
    this.store = store;
    this.sessionTtlMs = sessionTtlMs;
    this.sessions = new Map();
  }

  async ensureDefaults() {
    const snapshot = this.store.snapshot();
    const hasUsers = Array.isArray(snapshot.users) && snapshot.users.length > 0;
    const hasLegacyStations = snapshot.stations?.some((station) => !station.agentTokenHash);
    const hasLegacyUserBindings = snapshot.users?.some((user) => user.role === "operator" && !user.assignedStationId);
    if (hasUsers && !hasLegacyStations && !hasLegacyUserBindings) return snapshot.users.length;
    return this.store.transaction((draft) => {
      if (!Array.isArray(draft.users) || draft.users.length === 0) draft.users = defaultUsers();
      draft.users.forEach((user) => {
        if (user.assignedStationId !== undefined) return;
        user.assignedStationId = user.role === "operator" ? "ST-01" : null;
      });
      draft.stations?.forEach((station) => {
        if (station.agentTokenHash) return;
        const developmentToken = `demo-${station.id.toLowerCase()}-agent-token`;
        station.agentTokenHash = hashAgentToken(developmentToken);
        station.agentTokenHint = `...${developmentToken.slice(-6)}`;
        station.registeredAt ||= new Date().toISOString();
        station.registeredBy ||= "state-migration";
      });
      return draft.users.length;
    });
  }

  async login(username, password) {
    invariant(typeof username === "string" && username.trim(), 400, "USERNAME_REQUIRED", "必须填写账户");
    invariant(typeof password === "string" && password, 400, "PASSWORD_REQUIRED", "必须填写密码");
    const user = this.store.snapshot().users?.find((item) => item.username === username.trim());
    invariant(user?.active !== false, 401, "INVALID_CREDENTIALS", "账户或密码错误");
    invariant(sameSecret(user.passwordHash, hashPassword(password)), 401, "INVALID_CREDENTIALS", "账户或密码错误");

    const token = randomBytes(32).toString("base64url");
    this.sessions.set(token, { userId: user.id, expiresAt: Date.now() + this.sessionTtlMs });
    return { token, user: publicUser(user), expiresAt: new Date(Date.now() + this.sessionTtlMs).toISOString() };
  }

  authenticate(token) {
    if (!token) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      return null;
    }
    const user = this.store.snapshot().users?.find((item) => item.id === session.userId);
    if (!user || user.active === false) return null;
    return publicUser(user);
  }

  logout(token) {
    if (token) this.sessions.delete(token);
  }

  requireUser(token) {
    const user = this.authenticate(token);
    invariant(user, 401, "AUTH_REQUIRED", "请先登录采集平台");
    return user;
  }

  requireRole(user, roles) {
    invariant(roles.includes(user.role), 403, "FORBIDDEN", "当前账户没有执行该操作的权限");
    return user;
  }
}

export { publicUser };

import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { normalizeCameraRoleDefaults } from "../../../packages/contracts/src/index.mjs";
import { invariant } from "./errors.mjs";

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const REGISTRATION_WINDOW_MS = 10 * 60 * 1000;
const PASSWORD_SCHEME = "scrypt-v1";
const RESERVED_USERNAMES = new Set(["admin", "administrator", "root", "system", "station", "agent", "support"]);

const digest = (prefix, value) => createHash("sha256").update(`${prefix}${value}`).digest("hex");
const hashSessionToken = (token) => digest("htstation-session-v1:", String(token));
const hashHardwareFingerprint = (fingerprint) => digest("htstation-hardware-v1:", String(fingerprint));

const normalizeIp = (value) => {
  const ip = String(value || "unknown").trim();
  return (ip || "unknown").replace(/^::ffff:/i, "").slice(0, 128);
};

export const detectClientDevice = (userAgent) => {
  const ua = String(userAgent || "");
  if (/iPad|iPhone|iPod/i.test(ua)) return "iOS";
  if (/Android/i.test(ua)) return "Android";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Windows";
  if (/Linux/i.test(ua)) return "Linux";
  return "Unknown";
};

export const hashPassword = (password) => {
  const salt = randomBytes(16);
  const derived = scryptSync(String(password), salt, 64, { N: 16_384, r: 8, p: 1 });
  return `${PASSWORD_SCHEME}$${salt.toString("base64url")}$${derived.toString("base64url")}`;
};

export const hashAgentToken = (token) => digest("htstation-agent-v1:", String(token));

const sameSecret = (left, right) => {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
};

const verifyPassword = (password, encoded) => {
  if (typeof encoded !== "string") return false;
  if (!encoded.startsWith(`${PASSWORD_SCHEME}$`)) {
    // 兼容现有开发状态中的旧 SHA-256 摘要；新注册和新初始化账号均使用 scrypt。
    return sameSecret(encoded, digest("htstation-password-v1:", String(password)));
  }
  const [, saltText, expectedText] = encoded.split("$");
  try {
    const actual = scryptSync(String(password), Buffer.from(saltText, "base64url"), 64, { N: 16_384, r: 8, p: 1 });
    return sameSecret(actual.toString("base64url"), expectedText);
  } catch {
    return false;
  }
};

const publicUser = (user) => ({
  id: user.id,
  username: user.username,
  displayName: user.displayName,
  role: user.role,
  status: user.status || (user.active === false ? "disabled" : "active"),
  assignedStationId: null,
});

const publicSessionUser = (user, currentStationId = null) => ({
  ...publicUser(user),
  currentStationId: currentStationId || null,
});

const defaultUsers = () => [
  {
    id: "USR-OPERATOR",
    username: "operator",
    displayName: "采集操作员",
    role: "operator",
    assignedStationId: null,
    passwordHash: hashPassword("htstation"),
    status: "active",
    active: true,
  },
  {
    id: "USR-ADMIN",
    username: "admin",
    displayName: "平台管理员",
    role: "admin",
    assignedStationId: null,
    passwordHash: hashPassword("htstation-admin"),
    status: "active",
    active: true,
  },
  {
    id: "USR-VIEWER",
    username: "viewer",
    displayName: "只读用户",
    role: "viewer",
    assignedStationId: null,
    passwordHash: hashPassword("htstation-viewer"),
    status: "active",
    active: true,
  },
];

export const createAgentToken = () => `sta_${randomBytes(24).toString("base64url")}`;

const audit = (draft, action, actorId, targetId, details = null) => {
  draft.auditLogs ||= [];
  draft.auditLogs.push({
    id: `AUD-${randomUUID().slice(0, 8).toUpperCase()}`,
    action,
    actorId,
    targetId,
    createdAt: new Date().toISOString(),
    ...(details ? { data: details } : {}),
  });
  if (draft.auditLogs.length > 5000) draft.auditLogs.splice(0, draft.auditLogs.length - 5000);
};

const sessionPublicView = (user, session, now = Date.now()) => ({
  sessionId: session.sessionId || null,
  userId: user.id,
  username: user.username,
  displayName: user.displayName,
  role: user.role,
  stationId: session.stationId || null,
  deviceType: session.deviceType || "Unknown",
  loginIp: session.loginIp || "unknown",
  createdAt: session.createdAt || null,
  expiresAt: session.expiresAt ? new Date(session.expiresAt).toISOString() : null,
  online: Number(session.expiresAt) > now,
});

export class AuthService {
  constructor({ store, sessionTtlMs = SESSION_TTL_MS, allowDefaultUsers = true } = {}) {
    this.store = store;
    this.sessionTtlMs = sessionTtlMs;
    this.allowDefaultUsers = allowDefaultUsers;
    this.sessions = new Map();
    this.stationBindingChallenges = new Map();
    this.loginAttempts = new Map();
    this.registrationAttempts = new Map();
  }

  async ensureDefaults() {
    const snapshot = this.store.snapshot();
    const hasUsers = Array.isArray(snapshot.users) && snapshot.users.length > 0;
    const hasLegacyStations = snapshot.stations?.some((station) => !station.agentTokenHash);
    const hasAssignedStationBindings = snapshot.users?.some((user) => user.assignedStationId)
      || snapshot.registrationRequests?.some((request) => request.assignedStationId);
    const missingCollections = !Array.isArray(snapshot.sessions)
      || !Array.isArray(snapshot.registrationRequests)
      || !Array.isArray(snapshot.auditLogs);
    if (hasUsers && !hasLegacyStations && !hasAssignedStationBindings && !missingCollections) return snapshot.users.length;
    return this.store.transaction((draft) => {
      if (!Array.isArray(draft.users) || draft.users.length === 0) {
        invariant(this.allowDefaultUsers, 500, "PRODUCTION_BOOTSTRAP_REQUIRED", "正式环境必须先完成管理员初始化，不能自动创建示例账号");
        draft.users = defaultUsers();
      }
      draft.sessions ||= [];
      draft.registrationRequests ||= [];
      draft.auditLogs ||= [];
      draft.users.forEach((user) => {
        user.assignedStationId = null;
        user.status ||= user.active === false ? "disabled" : "active";
        user.active = user.status === "active";
      });
      draft.registrationRequests.forEach((request) => {
        request.assignedStationId = null;
      });
      draft.stations?.forEach((station) => {
        if (station.agentTokenHash) return;
        // 旧状态中的工位没有凭证时不能继续假装可执行，管理员应重新注册并签发 Token。
        station.availability = "offline";
      });
      return draft.users.length;
    });
  }

  async login(username, password, { ip = "unknown", userAgent = "" } = {}) {
    invariant(typeof username === "string" && username.trim(), 400, "USERNAME_REQUIRED", "必须填写账户");
    invariant(typeof password === "string" && password, 400, "PASSWORD_REQUIRED", "必须填写密码");
    const normalizedUsername = username.trim().toLowerCase();
    const nowMs = Date.now();
    const loginAttempt = this.loginAttempts.get(normalizedUsername);
    if (loginAttempt?.blockedUntil > nowMs) {
      invariant(false, 429, "LOGIN_RATE_LIMITED", "登录尝试过于频繁，请稍后重试");
    }
    const user = this.store.snapshot().users?.find((item) => item.username.toLowerCase() === normalizedUsername);
    const valid = user?.status === "active" && user.active !== false && verifyPassword(password, user.passwordHash);
    if (!valid) {
      const recent = loginAttempt && nowMs - loginAttempt.startedAt < LOGIN_WINDOW_MS
        ? loginAttempt
        : { count: 0, startedAt: nowMs, blockedUntil: 0 };
      recent.count += 1;
      if (recent.count >= 5) recent.blockedUntil = nowMs + LOGIN_WINDOW_MS;
      this.loginAttempts.set(normalizedUsername, recent);
      invariant(false, 401, "INVALID_CREDENTIALS", "账户或密码错误");
    }
    this.loginAttempts.delete(normalizedUsername);

    const token = randomBytes(32).toString("base64url");
    const sessionId = `SES-${randomUUID().slice(0, 8).toUpperCase()}`;
    const createdAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + this.sessionTtlMs).toISOString();
    const loginIp = normalizeIp(ip);
    const safeUserAgent = String(userAgent || "").slice(0, 512);
    const deviceType = detectClientDevice(safeUserAgent);
    const session = {
      sessionId,
      userId: user.id,
      stationId: null,
      loginIp,
      userAgent: safeUserAgent || null,
      deviceType,
      createdAt,
      expiresAt: new Date(expiresAt).getTime(),
    };
    this.#clearMemorySessions(user.id);
    this.sessions.set(token, session);
    await this.store.transaction((draft) => {
      draft.sessions ||= [];
      draft.sessions = draft.sessions.filter((item) => item.expiresAt > createdAt && item.userId !== user.id);
      draft.sessions.push({ tokenHash: hashSessionToken(token), ...session, expiresAt });
      const current = draft.users.find((item) => item.id === user.id);
      if (current) {
        current.lastLoginAt = createdAt;
        current.lastLoginIp = loginIp;
        current.lastLoginDevice = deviceType;
      }
      audit(draft, "auth.login", user.id, user.id, { sessionId, deviceType, loginIp });
      return null;
    });
    return {
      token,
      user: publicSessionUser(user),
      session: sessionPublicView(user, session),
      expiresAt,
    };
  }

  #resolveSession(token) {
    if (!token) return null;
    let session = this.sessions.get(token);
    if (!session) {
      const persisted = this.store.snapshot().sessions?.find((item) => item.tokenHash === hashSessionToken(token));
      if (!persisted) return null;
      session = {
        sessionId: persisted.sessionId || null,
        userId: persisted.userId,
        stationId: persisted.stationId || null,
        loginIp: persisted.loginIp || "unknown",
        userAgent: persisted.userAgent || null,
        deviceType: persisted.deviceType || detectClientDevice(persisted.userAgent),
        createdAt: persisted.createdAt || null,
        expiresAt: new Date(persisted.expiresAt).getTime(),
      };
      this.sessions.set(token, session);
    }
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      return null;
    }
    return session;
  }

  authenticate(token) {
    const session = this.#resolveSession(token);
    if (!session) return null;
    const user = this.store.snapshot().users?.find((item) => item.id === session.userId);
    if (!user || user.status !== "active" || user.active === false) return null;
    return publicSessionUser(user, session.stationId);
  }

  getSessionInfo(token) {
    const session = this.#resolveSession(token);
    if (!session) return null;
    const user = this.store.snapshot().users?.find((item) => item.id === session.userId);
    if (!user || user.status !== "active" || user.active === false) return null;
    return sessionPublicView(user, session);
  }

  listSessions() {
    const snapshot = this.store.snapshot();
    const users = new Map((snapshot.users || []).map((user) => [user.id, user]));
    const now = Date.now();
    return (snapshot.sessions || [])
      .map((session) => {
        const user = users.get(session.userId);
        return user && user.status === "active" && user.active !== false ? sessionPublicView(user, {
          ...session,
          expiresAt: new Date(session.expiresAt).getTime(),
          loginIp: session.loginIp || "unknown",
          deviceType: session.deviceType || detectClientDevice(session.userAgent),
        }, now) : null;
      })
      .filter((session) => session?.online)
      .sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
  }

  async createStationBindingChallenge(sessionToken) {
    const user = this.requireUser(sessionToken);
    invariant(["admin", "operator"].includes(user.role), 403, "FORBIDDEN", "当前账户不能绑定工位上下文");
    const now = Date.now();
    for (const [challenge, item] of this.stationBindingChallenges) {
      if (item.expiresAt <= now) this.stationBindingChallenges.delete(challenge);
    }
    const challenge = randomBytes(24).toString("base64url");
    const expiresAt = new Date(now + 60 * 1000).toISOString();
    this.stationBindingChallenges.set(challenge, {
      sessionHash: hashSessionToken(sessionToken),
      userId: user.id,
      expiresAt: new Date(expiresAt).getTime(),
    });
    return { challenge, expiresAt };
  }

  async bindStationContext(challenge, stationId) {
    invariant(typeof challenge === "string" && challenge.trim(), 400, "STATION_BINDING_CHALLENGE_REQUIRED", "工位绑定挑战缺失");
    invariant(typeof stationId === "string" && stationId.trim(), 400, "STATION_REQUIRED", "工位 ID 缺失");
    const normalizedStationId = stationId.trim().toUpperCase();
    const binding = this.stationBindingChallenges.get(challenge);
    invariant(binding && binding.expiresAt > Date.now(), 401, "STATION_BINDING_CHALLENGE_INVALID", "工位绑定挑战无效或已过期");
    this.stationBindingChallenges.delete(challenge);
    await this.store.transaction((draft) => {
      const session = draft.sessions?.find((item) => item.tokenHash === binding.sessionHash);
      invariant(session && session.expiresAt > new Date().toISOString(), 401, "AUTH_REQUIRED", "登录会话已失效");
      const station = draft.stations?.find((item) => item.id === normalizedStationId && !item.deletedAt);
      invariant(station, 404, "STATION_NOT_FOUND", `工位 ${normalizedStationId} 不存在`);
      session.stationId = normalizedStationId;
      audit(draft, "auth.station_context_bound", binding.userId, normalizedStationId);
      return null;
    });
    for (const [token, session] of this.sessions) {
      if (session.userId === binding.userId && hashSessionToken(token) === binding.sessionHash) {
        session.stationId = normalizedStationId;
      }
    }
    return { stationId: normalizedStationId };
  }

  async enrollStationForSession(challenge, {
    hardwareFingerprint,
    hardwareFingerprintVersion = "v1",
    host = null,
    ip = null,
    gpu = null,
    gpuCount = 0,
    capabilities = [],
    cameraRoleDefaults,
  } = {}) {
    invariant(typeof challenge === "string" && challenge.trim(), 400, "STATION_BINDING_CHALLENGE_REQUIRED", "工位绑定挑战缺失");
    invariant(typeof hardwareFingerprint === "string" && /^[a-f0-9]{64}$/i.test(hardwareFingerprint), 400, "HARDWARE_FINGERPRINT_REQUIRED", "Agent 未提供有效的硬件指纹");
    const binding = this.stationBindingChallenges.get(challenge);
    invariant(binding && binding.expiresAt > Date.now(), 401, "STATION_BINDING_CHALLENGE_INVALID", "工位绑定挑战无效或已过期");
    this.stationBindingChallenges.delete(challenge);
    const token = createAgentToken();
    const normalizedFingerprint = hardwareFingerprint.toLowerCase();
    const safeCapabilities = Array.isArray(capabilities)
      ? capabilities.filter((item) => typeof item === "string" && item.trim()).slice(0, 32)
      : [];
    const result = await this.store.transaction((draft) => {
      const session = draft.sessions?.find((item) => item.tokenHash === binding.sessionHash);
      invariant(session && session.expiresAt > new Date().toISOString(), 401, "AUTH_REQUIRED", "登录会话已失效");
      const user = draft.users?.find((item) => item.id === binding.userId);
      invariant(user && ["admin", "operator"].includes(user.role), 403, "FORBIDDEN", "当前账户不能注册工位");
      const fingerprintHash = hashHardwareFingerprint(normalizedFingerprint);
      let station = draft.stations?.find((item) => item.hardwareFingerprintHash === fingerprintHash && !item.deletedAt);
      const matched = Boolean(station);
      const now = new Date().toISOString();
      if (!station) {
        const usedIds = new Set((draft.stations || []).map((item) => item.id));
        let sequence = 1;
        while (usedIds.has(`ST-${String(sequence).padStart(2, "0")}`)) sequence += 1;
        const stationId = `ST-${String(sequence).padStart(2, "0")}`;
        station = {
          id: stationId,
          name: `工位 ${stationId}`,
          host: typeof host === "string" && host.trim() ? host.trim() : stationId.toLowerCase(),
          ip: typeof ip === "string" && ip.trim() ? ip.trim() : null,
          availability: "offline",
          gpu: typeof gpu === "string" && gpu.trim() ? gpu.trim() : "未上报",
          gpuCount: Number.isInteger(gpuCount) && gpuCount >= 0 ? gpuCount : 0,
          load: null,
          capabilities: safeCapabilities,
          agentTokenHash: hashAgentToken(token),
          agentTokenHint: `...${token.slice(-6)}`,
          hardwareFingerprintHash: fingerprintHash,
          hardwareFingerprintVersion: String(hardwareFingerprintVersion || "v1"),
          registeredAt: now,
          registeredBy: `user:${user.username}`,
          lastSeenAt: null,
        };
        draft.stations.push(station);
      } else {
        station.agentTokenHash = hashAgentToken(token);
        station.agentTokenHint = `...${token.slice(-6)}`;
        station.hardwareFingerprintVersion = String(hardwareFingerprintVersion || station.hardwareFingerprintVersion || "v1");
        if (typeof host === "string" && host.trim()) station.host = host.trim();
        if (typeof ip === "string" && ip.trim()) station.ip = ip.trim();
        if (typeof gpu === "string" && gpu.trim()) station.gpu = gpu.trim();
        if (Number.isInteger(gpuCount) && gpuCount >= 0) station.gpuCount = gpuCount;
        if (safeCapabilities.length) station.capabilities = safeCapabilities;
        station.availability = "offline";
        station.lastSeenAt = null;
      }
      if (cameraRoleDefaults) station.cameraRoleDefaults = normalizeCameraRoleDefaults(cameraRoleDefaults);
      session.stationId = station.id;
      audit(draft, matched ? "station.auto_matched" : "station.auto_registered", binding.userId, station.id);
      const { agentTokenHash, hardwareFingerprintHash: ignoredFingerprint, ...safeStation } = station;
      return { station: safeStation, agentToken: token, matched };
    });
    for (const [tokenValue, session] of this.sessions) {
      if (session.userId === binding.userId && hashSessionToken(tokenValue) === binding.sessionHash) {
        session.stationId = result.station.id;
      }
    }
    return result;
  }

  logout(token) {
    if (!token) return Promise.resolve();
    this.sessions.delete(token);
    for (const [challenge, item] of this.stationBindingChallenges) {
      if (item.sessionHash === hashSessionToken(token)) this.stationBindingChallenges.delete(challenge);
    }
    return this.store.transaction((draft) => {
      draft.sessions = (draft.sessions || []).filter((session) => session.tokenHash !== hashSessionToken(token));
      return null;
    });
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

  async register({ username, displayName, password, confirmPassword, email = null, employeeId = null } = {}, { ip = "unknown" } = {}) {
    const normalizedUsername = String(username || "").trim().toLowerCase();
    const normalizedDisplayName = String(displayName || "").trim();
    invariant(/^[\p{L}][\p{L}\p{N}._-]{2,31}$/u.test(normalizedUsername), 400, "INVALID_USERNAME", "用户名需为 3～32 位字母、数字、点、下划线或短横线，且以字母开头");
    invariant(!RESERVED_USERNAMES.has(normalizedUsername), 400, "RESERVED_USERNAME", "该用户名不可注册");
    invariant(normalizedDisplayName.length >= 1 && normalizedDisplayName.length <= 64, 400, "DISPLAY_NAME_REQUIRED", "显示名称需为 1～64 个字符");
    invariant(typeof password === "string" && password.length >= 8 && /[A-Za-z]/.test(password) && /\d/.test(password), 400, "WEAK_PASSWORD", "密码至少 8 位，且必须包含字母和数字");
    invariant(password === confirmPassword, 400, "PASSWORD_MISMATCH", "两次输入的密码不一致");
    const nowMs = Date.now();
    const recentAttempts = (this.registrationAttempts.get(ip) || []).filter((timestamp) => nowMs - timestamp < REGISTRATION_WINDOW_MS);
    invariant(recentAttempts.length < 5, 429, "REGISTRATION_RATE_LIMITED", "注册申请过于频繁，请稍后重试");
    recentAttempts.push(nowMs);
    this.registrationAttempts.set(ip, recentAttempts);
    const createdAt = new Date().toISOString();
    const userId = `USR-${randomUUID().slice(0, 8).toUpperCase()}`;
    const requestId = `REG-${randomUUID().slice(0, 8).toUpperCase()}`;
    return this.store.transaction((draft) => {
      draft.users ||= [];
      draft.registrationRequests ||= [];
      invariant(!draft.users.some((item) => item.username.toLowerCase() === normalizedUsername), 409, "USERNAME_EXISTS", "该用户名已被使用");
      invariant(!draft.registrationRequests.some((item) => item.username === normalizedUsername && item.status === "pending"), 409, "REGISTRATION_EXISTS", "该账户已有待审核申请");
      draft.users.push({
        id: userId,
        username: normalizedUsername,
        displayName: normalizedDisplayName,
        email: email ? String(email).trim() : null,
        employeeId: employeeId ? String(employeeId).trim() : null,
        role: "viewer",
        assignedStationId: null,
        passwordHash: hashPassword(password),
        status: "pending",
        active: false,
        createdAt,
      });
      draft.registrationRequests.push({
        id: requestId,
        userId,
        username: normalizedUsername,
        displayName: normalizedDisplayName,
        email: email ? String(email).trim() : null,
        employeeId: employeeId ? String(employeeId).trim() : null,
        status: "pending",
        role: "viewer",
        assignedStationId: null,
        createdAt,
        reviewedAt: null,
        reviewedBy: null,
        rejectionReason: null,
      });
      audit(draft, "registration.submitted", userId, requestId);
      return { requestId, username: normalizedUsername, status: "pending", createdAt };
    });
  }

  getRegistrationStatus({ requestId, username } = {}) {
    const normalizedUsername = String(username || "").trim().toLowerCase();
    const request = this.store.snapshot().registrationRequests?.find((item) => (
      requestId ? item.id === requestId : item.username === normalizedUsername
    ));
    invariant(request, 404, "REGISTRATION_NOT_FOUND", "未找到对应的注册申请");
    return {
      id: request.id,
      username: request.username,
      status: request.status,
      createdAt: request.createdAt,
      reviewedAt: request.reviewedAt,
      rejectionReason: request.status === "rejected" ? request.rejectionReason : null,
    };
  }

  listRegistrationRequests(status = null) {
    return (this.store.snapshot().registrationRequests || [])
      .filter((request) => !status || request.status === status)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  listUsers() {
    return (this.store.snapshot().users || [])
      .map((user) => ({
        ...publicUser(user),
        email: user.email || null,
        employeeId: user.employeeId || null,
        createdAt: user.createdAt || null,
        lastLoginAt: user.lastLoginAt || null,
        lastLoginIp: user.lastLoginIp || null,
        lastLoginDevice: user.lastLoginDevice || null,
      }))
      .sort((left, right) => left.username.localeCompare(right.username));
  }

  async reviewRegistration(requestId, { decision, role = "viewer", rejectionReason = null } = {}, reviewedBy) {
    invariant(["approve", "reject"].includes(decision), 400, "INVALID_REVIEW_DECISION", "审核决定必须为 approve 或 reject");
    invariant(["viewer", "operator", "admin"].includes(role), 400, "INVALID_ROLE", "注册审核角色必须为 viewer、operator 或 admin");
    const reviewedAt = new Date().toISOString();
    return this.store.transaction((draft) => {
      const request = draft.registrationRequests?.find((item) => item.id === requestId);
      invariant(request, 404, "REGISTRATION_NOT_FOUND", `注册申请 ${requestId} 不存在`);
      invariant(request.status === "pending", 409, "REGISTRATION_ALREADY_REVIEWED", "该注册申请已经审核");
      const user = draft.users?.find((item) => item.id === request.userId);
      invariant(user, 404, "USER_NOT_FOUND", "注册申请关联的用户不存在");
      if (decision === "approve") {
        request.status = "approved";
        request.role = role;
        request.assignedStationId = null;
        request.rejectionReason = null;
        user.status = "active";
        user.active = true;
        user.role = role;
        user.assignedStationId = null;
      } else {
        request.status = "rejected";
        request.rejectionReason = String(rejectionReason || "注册申请未通过").slice(0, 500);
        user.status = "rejected";
        user.active = false;
      }
      request.reviewedAt = reviewedAt;
      request.reviewedBy = reviewedBy;
      audit(draft, `registration.${request.status}`, reviewedBy, requestId);
      return { request: { ...request }, user: publicUser(user) };
    });
  }

  async changePassword(userId, { currentPassword, newPassword, confirmPassword } = {}) {
    invariant(typeof newPassword === "string" && newPassword.length >= 8 && /[A-Za-z]/.test(newPassword) && /\d/.test(newPassword), 400, "WEAK_PASSWORD", "密码至少 8 位，且必须包含字母和数字");
    invariant(newPassword === confirmPassword, 400, "PASSWORD_MISMATCH", "两次输入的密码不一致");
    const changed = await this.store.transaction((draft) => {
      const user = draft.users?.find((item) => item.id === userId);
      invariant(user, 404, "USER_NOT_FOUND", "用户不存在");
      invariant(verifyPassword(currentPassword, user.passwordHash), 401, "INVALID_PASSWORD", "当前密码错误");
      user.passwordHash = hashPassword(newPassword);
      draft.sessions = (draft.sessions || []).filter((session) => session.userId !== userId);
      return true;
    });
    this.#clearMemorySessions(userId);
    return changed;
  }

  async setUserStatus(userId, status, actor) {
    invariant(["active", "disabled"].includes(status), 400, "INVALID_USER_STATUS", "用户状态无效");
    const updated = await this.store.transaction((draft) => {
      const user = draft.users?.find((item) => item.id === userId);
      invariant(user, 404, "USER_NOT_FOUND", "用户不存在");
      invariant(user.role !== "admin" || status === "active", 409, "ADMIN_STATUS_RESTRICTED", "不能通过此接口停用管理员");
      user.status = status;
      user.active = status === "active";
      if (status === "disabled") draft.sessions = (draft.sessions || []).filter((session) => session.userId !== userId);
      audit(draft, `user.${status}`, actor, userId);
      return publicUser(user);
    });
    if (status === "disabled") this.#clearMemorySessions(userId);
    return updated;
  }

  async updateUserRole(userId, { role } = {}, actorId, actorUsername) {
    invariant(["admin", "operator", "viewer"].includes(role), 400, "INVALID_ROLE", "用户角色必须为 admin、operator 或 viewer");
    invariant(userId !== actorId, 409, "SELF_ROLE_CHANGE_FORBIDDEN", "不能修改当前登录账户的身份");
    const updated = await this.store.transaction((draft) => {
      const user = draft.users?.find((item) => item.id === userId);
      invariant(user, 404, "USER_NOT_FOUND", "用户不存在");
      const activeAdmins = draft.users.filter((item) => item.role === "admin" && item.status === "active" && item.active !== false);
      invariant(user.role !== "admin" || role === "admin" || activeAdmins.length > 1, 409, "LAST_ADMIN_REQUIRED", "不能降级最后一个有效管理员");
      user.role = role;
      user.assignedStationId = null;
      audit(draft, "user.role_updated", actorUsername, userId);
      return publicUser(user);
    });
    this.#clearMemorySessions(userId);
    return updated;
  }

  async deleteUser(userId, actorId, actorUsername) {
    invariant(userId !== actorId, 409, "SELF_DELETE_FORBIDDEN", "不能删除当前登录账户");
    const deleted = await this.store.transaction((draft) => {
      const user = draft.users?.find((item) => item.id === userId);
      invariant(user, 404, "USER_NOT_FOUND", "用户不存在");
      const activeAdmins = draft.users.filter((item) => item.role === "admin" && item.status === "active" && item.active !== false);
      invariant(user.role !== "admin" || activeAdmins.length > 1, 409, "LAST_ADMIN_REQUIRED", "不能删除最后一个有效管理员");
      draft.users = draft.users.filter((item) => item.id !== userId);
      draft.sessions = (draft.sessions || []).filter((session) => session.userId !== userId);
      draft.registrationRequests = (draft.registrationRequests || []).filter((request) => request.userId !== userId);
      audit(draft, "user.deleted", actorUsername, userId);
      return { userId, username: user.username, deleted: true };
    });
    this.#clearMemorySessions(userId);
    return deleted;
  }

  #clearMemorySessions(userId) {
    for (const [token, session] of this.sessions) {
      if (session.userId === userId) this.sessions.delete(token);
    }
  }
}

export { publicUser };

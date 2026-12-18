import { timingSafeEqual } from "node:crypto";
import { ServiceError, invariant } from "./errors.mjs";
import { browseDirectory, pickLocalDirectory } from "./fs-browser.mjs";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname } from "node:path";

const maxBodyBytes = 1024 * 1024;
const maxReportBodyBytes = 16 * 1024 * 1024;
const sessionCookieName = "htstation_session";

const sendJson = (response, status, payload, headers = {}) => {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...headers,
  });
  response.end(body);
};

// Send bounded snapshots, not an unbounded line queue. Reconnecting EventSource
// clients receive the latest tail even if the connection dropped mid-warmup.
const streamLogTail = (response, events, channel, read) => {
  const initial = read();
  invariant(initial, 404, "LOG_NOT_FOUND", "日志来源已关闭");
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no",
  });
  let timer, previous;
  const close = () => response.end();
  const write = (lines) => {
    if (!lines) return close();
    const data = JSON.stringify(lines);
    if (previous !== data) response.write(`data: ${data}\n\n`);
    previous = data;
  };
  const update = () => {
    if (timer || response.writableNeedDrain) return;
    timer = setTimeout(() => {
      timer = null;
      if (!response.destroyed && !response.writableEnded) write(read());
    }, 75);
  };
  const keepAlive = setInterval(() => {
    if (!response.writableNeedDrain) response.write(": ping\n\n");
  }, 15000);
  const expiry = setTimeout(close, 300000); // Recheck the session on reconnect.
  events.on(channel, update);
  events.once("shutdown", close);
  response.on("drain", update);
  response.once("close", () => {
    clearInterval(keepAlive);
    clearTimeout(expiry);
    clearTimeout(timer);
    events.off(channel, update);
    events.off("shutdown", close);
  });
  write(initial);
};

const contentTypes = {
  ".json": "application/json; charset=utf-8",
  ".hdf5": "application/x-hdf5",
  ".parquet": "application/octet-stream",
  ".pkl": "application/octet-stream",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".yml": "text/yaml; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const sendFile = async (request, response, filePath, { filename = null, removeAfter = false } = {}) => {
  const fileStat = await stat(filePath);
  const ext = extname(filePath).toLowerCase();
  const contentType = contentTypes[ext] || "application/octet-stream";
  const cacheControl = !removeAfter && ext === ".mp4" ? "private, max-age=60" : "no-store";
  const baseHeaders = {
    "Accept-Ranges": "bytes",
    "Cache-Control": cacheControl,
    "Content-Type": contentType,
    ...(filename ? { "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` } : {}),
  };

  const rangeHeader = !removeAfter ? request?.headers?.range : null;
  if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      response.writeHead(416, { "Content-Range": `bytes */${fileStat.size}` });
      response.end();
      return;
    }
    const rawStart = match[1];
    const rawEnd = match[2];
    let start = rawStart ? Number(rawStart) : 0;
    let end = rawEnd ? Number(rawEnd) : fileStat.size - 1;
    if (!rawStart && rawEnd) {
      const suffixLength = Number(rawEnd);
      start = Math.max(0, fileStat.size - suffixLength);
      end = fileStat.size - 1;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= fileStat.size || end < start) {
      response.writeHead(416, { "Content-Range": `bytes */${fileStat.size}` });
      response.end();
      return;
    }
    end = Math.min(end, fileStat.size - 1);
    response.writeHead(206, {
      ...baseHeaders,
      "Content-Range": `bytes ${start}-${end}/${fileStat.size}`,
      "Content-Length": end - start + 1,
    });
    const stream = createReadStream(filePath, { start, end });
    stream.on("error", () => response.destroy());
    stream.pipe(response);
    return;
  }

  response.writeHead(200, {
    ...baseHeaders,
    "Content-Length": fileStat.size,
  });
  const stream = createReadStream(filePath);
  stream.on("error", () => response.destroy());
  stream.on("close", async () => {
    if (removeAfter) await import("node:fs/promises").then(({ rm }) => rm(filePath, { force: true }));
  });
  stream.pipe(response);
};

const sendStream = (response, stream, { sizeBytes = null, filename = null, contentType = "application/octet-stream" } = {}) => {
  response.writeHead(200, {
    "Cache-Control": "no-store",
    ...(sizeBytes === null ? {} : { "Content-Length": sizeBytes }),
    "Content-Type": contentType,
    ...(filename ? { "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` } : {}),
  });
  stream.on("error", () => response.destroy());
  stream.pipe(response);
};

const readJson = async (request, { maxBytes = maxBodyBytes } = {}) => {
  const chunks = [];
  let bytes = 0;

  for await (const chunk of request) {
    bytes += chunk.length;
    invariant(bytes <= maxBytes, 413, "BODY_TOO_LARGE", `请求体不能超过 ${Math.round(maxBytes / (1024 * 1024))} MB`);
    chunks.push(chunk);
  }

  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ServiceError(400, "INVALID_JSON", "请求体不是有效的 JSON");
  }
};

const parseCookies = (request) => Object.fromEntries(
  String(request.headers.cookie || "")
    .split(";")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const separator = item.indexOf("=");
      return separator < 0
        ? [decodeURIComponent(item), ""]
        : [decodeURIComponent(item.slice(0, separator)), decodeURIComponent(item.slice(separator + 1))];
    }),
);

export const sessionTokenFrom = (request) => parseCookies(request)[sessionCookieName] || null;
export const colocatedAgentUrl = () => process.env.HTSTATION_COLOCATED_AGENT_URL || "http://127.0.0.1:4174";
export const agentProxyOrigin = "http://127.0.0.1:4173";
const agentTokenFrom = (request) => {
  const token = request.headers["x-htstation-agent-token"];
  return typeof token === "string" && token.trim() ? token.trim() : null;
};
const reporterTokenValid = (request) => {
  const expected = process.env.HTSTATION_REPORTER_TOKEN;
  const provided = request.headers["x-htstation-reporter-token"];
  if (typeof expected !== "string" || !expected.trim() || typeof provided !== "string" || !provided.trim()) return false;
  const left = Buffer.from(expected.trim());
  const right = Buffer.from(provided.trim());
  return left.length === right.length && timingSafeEqual(left, right);
};

const sessionCookie = (token, maxAgeSeconds = 8 * 60 * 60) => (
  `${sessionCookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${process.env.NODE_ENV === "production" || process.env.HTSTATION_SESSION_COOKIE_SECURE === "true" ? "; Secure" : ""}`
);

const registrationMode = () => process.env.HTSTATION_REGISTRATION_MODE || "open_review";

const queryFilters = (url, keys) => Object.fromEntries(
  keys
    .map((key) => [key, url.searchParams.get(key)])
    .filter(([, value]) => value),
);

const routeNotFound = () => {
  throw new ServiceError(404, "ROUTE_NOT_FOUND", "接口不存在");
};

export const requireJobStationAccess = (user, job) => {
  if (user.role !== "operator") return;
  const stationId = user.currentStationId;
  invariant(stationId, 403, "STATION_NOT_BOUND", "当前操作员尚未匹配工位");
  invariant(
    job.stationId === stationId,
    403,
    "STATION_BINDING_MISMATCH",
    `普通操作员只能操作当前工位 ${stationId} 上的任务`,
  );
};

export const createApiHandler = (
  service,
  auth,
  storage,
  {
    qcService = null,
    modelAuditService = null,
    evalService = null,
    rolloutPlayerService = null,
    distributionOverlayService = null,
  } = {},
) => async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  if (!url.pathname.startsWith("/api/")) return false;

  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      Allow: "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-HTStation-Agent-Token, X-HTStation-Reporter-Token",
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    });
    response.end();
    return true;
  }

  try {
    const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    invariant(segments[0] === "api" && segments[1] === "v1", 404, "API_VERSION_NOT_FOUND", "API 版本不存在");
    const resource = segments[2];

    if (request.method === "GET" && resource === "health" && segments.length === 3) {
      sendJson(response, 200, { data: service.getHealth() });
      return true;
    }

    if (request.method === "POST" && resource === "auth" && segments[3] === "login" && segments.length === 4) {
      const body = await readJson(request);
      const session = await auth.login(body.username, body.password, {
        ip: request.socket.remoteAddress || "unknown",
        userAgent: request.headers["user-agent"] || "",
      });
      sendJson(response, 200, { data: { user: session.user, session: session.session, expiresAt: session.expiresAt } }, {
        "Set-Cookie": sessionCookie(session.token),
      });
      return true;
    }

    if (request.method === "POST" && resource === "auth" && segments[3] === "register" && segments.length === 4) {
      invariant(registrationMode() !== "closed", 403, "REGISTRATION_CLOSED", "当前平台暂未开放注册");
      const registration = await auth.register(await readJson(request), { ip: request.socket.remoteAddress || "unknown" });
      sendJson(response, 202, { data: registration });
      return true;
    }

    if (request.method === "GET" && resource === "auth" && segments[3] === "registration-status" && segments.length === 4) {
      const requestId = url.searchParams.get("requestId");
      const username = url.searchParams.get("username");
      sendJson(response, 200, { data: { mode: registrationMode(), ...(requestId || username ? auth.getRegistrationStatus({ requestId, username }) : {}) } });
      return true;
    }

    if (request.method === "POST" && resource === "auth" && segments[3] === "logout" && segments.length === 4) {
      await auth.logout(sessionTokenFrom(request));
      sendJson(response, 200, { data: { loggedOut: true } }, {
        "Set-Cookie": sessionCookie("", 0),
      });
      return true;
    }

    if (request.method === "GET" && resource === "auth" && segments[3] === "me" && segments.length === 4) {
      const token = sessionTokenFrom(request);
      sendJson(response, 200, { data: { user: auth.requireUser(token), session: auth.getSessionInfo(token) } });
      return true;
    }

    if (request.method === "POST" && resource === "auth" && segments[3] === "station-context" && segments[4] === "challenge" && segments.length === 5) {
      const challenge = await auth.createStationBindingChallenge(sessionTokenFrom(request));
      sendJson(response, 200, { data: challenge });
      return true;
    }

    if (request.method === "POST" && resource === "agent" && segments[3] === "enroll" && segments.length === 4) {
      const body = await readJson(request);
      const enrollment = await auth.enrollStationForSession(body.challenge, body);
      sendJson(response, 201, { data: enrollment });
      return true;
    }

    if (request.method === "POST" && resource === "stations" && segments[4] === "heartbeat" && segments.length === 5) {
      const station = await service.heartbeat(segments[3], await readJson(request), agentTokenFrom(request));
      sendJson(response, 200, { data: station });
      return true;
    }

    if (request.method === "POST" && resource === "stations" && segments[4] === "hardware" && segments.length === 5) {
      const station = await service.updateStationHardware(segments[3], await readJson(request), agentTokenFrom(request));
      sendJson(response, 200, { data: station });
      return true;
    }

    let user = auth.authenticate(sessionTokenFrom(request));
    const agentStation = storage?.authenticateAgentStation(agentTokenFrom(request));
    const isReporter = reporterTokenValid(request);
    if (!user && !agentStation && !isReporter) user = auth.requireUser(sessionTokenFrom(request));

    if (request.method === "GET" && resource === "auth" && segments[3] === "sessions" && segments.length === 4) {
      auth.requireRole(user, ["admin"]);
      sendJson(response, 200, { data: auth.listSessions() });
      return true;
    }

    if (request.method === "POST" && resource === "auth" && segments[3] === "station-context" && segments[4] === "bind" && segments.length === 5) {
      invariant(agentStation, 401, "INVALID_AGENT_TOKEN", "需要有效的 Station Agent 凭证");
      const result = await auth.bindStationContext((await readJson(request)).challenge, agentStation.id);
      sendJson(response, 200, { data: result });
      return true;
    }

    if (resource === "agent" && segments[3] === "jobs") {
      invariant(agentStation, 401, "INVALID_AGENT_TOKEN", "需要有效的 Station Agent 凭证");
      if (request.method === "GET" && segments[4] === "next" && segments.length === 5) {
        sendJson(response, 200, { data: service.getNextAgentJob(agentStation.id) });
        return true;
      }
      if (request.method === "POST" && segments[5] === "accept" && segments.length === 6) {
        const job = await service.acceptAgentJob(segments[4], agentStation.id);
        sendJson(response, 200, { data: job });
        return true;
      }
      if (request.method === "POST" && segments[5] === "events" && segments.length === 6) {
        const job = await service.reportAgentEvent(segments[4], agentStation.id, await readJson(request));
        sendJson(response, 200, { data: job });
        return true;
      }
      if (request.method === "GET" && segments[5] === "controls" && segments.length === 6) {
        const controls = service.getAgentLerobotControls(segments[4], agentStation.id, url.searchParams.get("after"));
        sendJson(response, 200, { data: controls });
        return true;
      }
      if (request.method === "POST" && segments[5] === "uploads" && segments[6] === "resume" && segments.length === 7) {
        const body = await readJson(request);
        const upload = body.uploadId
          ? storage.getUpload(body.uploadId)
          : storage.findUploadByClientKey(body.clientKey, agentStation.id, body.datasetId);
        if (upload) {
          invariant(upload.jobId === segments[4], 403, "UPLOAD_JOB_MISMATCH", "上传会话与任务不匹配");
          invariant(upload.stationId === agentStation.id, 403, "STATION_BINDING_MISMATCH", "Agent 只能恢复自身工位的上传");
        } else {
          invariant(!body.uploadId && body.clientKey && body.datasetId, 404, "UPLOAD_NOT_FOUND", "找不到可恢复的上传会话");
        }
        const job = await service.resumeAgentUpload(segments[4], agentStation.id);
        sendJson(response, 200, { data: job });
        return true;
      }
    }

    // Agent 与外部 Reporter 凭证不能充当平台用户读取全局数据；只允许受控写入上报与工位自身数据操作。
    const isReportWriteRoute = request.method === "POST"
      && ["qc-reports", "models", "model-audits", "eval-runs"].includes(resource)
      && segments.length === 3;
    const agentDatasetRead = agentStation && !user && resource === "datasets"
      && segments[3] && ["files", "archive"].includes(segments[4]);
    if (isReporter && !user && !isReportWriteRoute) {
      throw new ServiceError(403, "REPORTER_SCOPE_FORBIDDEN", "Reporter 凭证仅支持上报质检、模型、审计和评测报告");
    }
    if (agentStation && !user && !isReporter && resource !== "uploads" && !agentDatasetRead && !isReportWriteRoute) {
      throw new ServiceError(403, "AGENT_SCOPE_FORBIDDEN", "Station Agent 凭证不能访问平台级接口");
    }

    if (request.method === "GET" && resource === "system" && segments[3] === "storage" && segments.length === 4) {
      sendJson(response, 200, { data: await service.getSystemStorage() });
      return true;
    }

    if (request.method === "GET" && resource === "system" && segments[3] === "resources" && segments.length === 4) {
      sendJson(response, 200, { data: await service.getSystemResources() });
      return true;
    }

    if (resource === "local-agent" && process.env.HTSTATION_COLOCATED_AGENT !== "false") {
      auth.requireRole(user, ["admin", "operator"]);
      const action = segments[3];
      const posting = request.method === "POST" && ["bind-session", "enroll-session"].includes(action);
      if (segments.length !== 4 || !(posting || (request.method === "GET" && action === "status"))) routeNotFound();
      const headers = { Origin: agentProxyOrigin };
      let body;
      if (posting) {
        const { challenge } = await readJson(request);
        const serverUrl = process.env.HTSTATION_AGENT_SERVER_URL || `http://127.0.0.1:${request.socket.localPort || process.env.PORT || 4173}`;
        body = JSON.stringify(action === "enroll-session" ? { challenge, serverUrl } : { challenge });
        headers["Content-Type"] = "application/json";
      }
      try {
        const upstream = await fetch(new URL(`/${action}`, colocatedAgentUrl()), {
          method: request.method, headers, body, redirect: "error", signal: AbortSignal.timeout(15000),
        });
        sendJson(response, upstream.status, await upstream.json());
      } catch {
        throw new ServiceError(503, "LOCAL_AGENT_UNAVAILABLE", "无法连接同机 Station Agent");
      }
      return true;
    }

    if (resource === "fs") {
      invariant(user, 401, "AUTH_REQUIRED", "请先登录");
      auth.requireRole(user, ["admin", "operator"]);
      if (request.method === "GET" && segments[3] === "browse" && segments.length === 4) {
        const targetPath = url.searchParams.get("path") || "";
        const data = await browseDirectory(targetPath, {
          extraShortcuts: service.dataRoot ? [{ label: "HTStationData", path: service.dataRoot }] : [],
        }).catch((error) => {
          throw new ServiceError(error.status || 400, error.code || "FS_BROWSE_FAILED", error.message);
        });
        sendJson(response, 200, { data });
        return true;
      }
      if (request.method === "POST" && segments[3] === "pick-directory" && segments.length === 4) {
        const remote = String(request.socket.remoteAddress || "");
        const isLoopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote);
        invariant(isLoopback, 403, "NATIVE_PICKER_LOOPBACK_ONLY", "远端访问请使用内置目录浏览器或启动本机 Agent");
        const body = await readJson(request);
        const result = await pickLocalDirectory({
          initialPath: body.initialPath || service.dataRoot || "",
          title: typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 80) : "选择模型权重目录",
        }).catch((error) => {
          throw new ServiceError(error.status || 503, error.code || "NATIVE_PICKER_UNAVAILABLE", error.message);
        });
        sendJson(response, 200, { data: result });
        return true;
      }
    }

    if (resource === "system" && segments[3] === "storage" && segments[4] === "quota") {
      invariant(user, 401, "AUTH_REQUIRED", "请先登录");
      auth.requireRole(user, ["admin"]);
      if (request.method === "GET" && segments.length === 5) {
        sendJson(response, 200, { data: await storage.getQuotaStatus() });
        return true;
      }
    }

    if (resource === "maintenance") {
      invariant(user, 401, "AUTH_REQUIRED", "请先登录");
      auth.requireRole(user, ["admin"]);
      if (request.method === "GET" && segments[3] === "recycle-bin" && segments.length === 4) {
        sendJson(response, 200, { data: storage.listRecycleBin() });
        return true;
      }
      if (request.method === "GET" && segments[3] === "consistency-reports" && segments.length === 4) {
        sendJson(response, 200, { data: storage.listConsistencyReports() });
        return true;
      }
      if (request.method === "POST" && segments[3] === "cleanup" && segments.length === 4) {
        const body = await readJson(request);
        sendJson(response, 200, { data: await storage.cleanupExpired({ ...body, actorId: user.username }) });
        return true;
      }
      if (request.method === "POST" && segments[3] === "consistency-scan" && segments.length === 4) {
        sendJson(response, 200, { data: await storage.scanConsistency({ actorId: user.username }) });
        return true;
      }
      if (request.method === "POST" && segments[3] === "recycle-bin" && segments[4] === "restore" && segments.length === 5) {
        const body = await readJson(request);
        sendJson(response, 200, { data: await storage.restoreDatasetFromRecycleBin(body.recycleId, user.username) });
        return true;
      }
    }

    if (request.method === "GET" && resource === "catalog" && segments[3] === "robotwin" && segments.length === 4) {
      sendJson(response, 200, { data: service.getCatalog() });
      return true;
    }

    if (request.method === "PUT" && resource === "catalog" && segments[3] === "robotwin" && segments.length === 4) {
      auth.requireRole(user, ["admin"]);
      const catalog = await service.updateCatalog(await readJson(request), user.username);
      sendJson(response, 200, { data: catalog });
      return true;
    }

    if (request.method === "GET" && resource === "stations" && segments.length === 3) {
      sendJson(response, 200, {
        data: service.listStations({
          includeHardware: user?.role === "admin" || (user?.role === "operator" && !!user.currentStationId),
          hardwareStationId: user?.role === "operator" ? user.currentStationId : null,
        }),
      });
      return true;
    }

    if (request.method === "POST" && resource === "stations" && segments[4] === "hardware-discovery" && segments.length === 5) {
      auth.requireRole(user, ["admin", "operator"]);
      requireJobStationAccess(user, { stationId: segments[3] });
      const body = await readJson(request);
      const job = await service.createHardwareDiscovery({ ...body, stationId: segments[3] }, user.username, user.displayName);
      sendJson(response, 202, { data: job });
      return true;
    }

    if (request.method === "DELETE" && resource === "stations" && segments.length === 4) {
      auth.requireRole(user, ["admin"]);
      const result = await service.deleteStation(segments[3], user.username);
      sendJson(response, 200, { data: result });
      return true;
    }

    if (request.method === "POST" && resource === "stations" && segments[3] === "register" && segments.length === 4) {
      auth.requireRole(user, ["admin"]);
      const registration = await service.registerStation(await readJson(request), user.username);
      sendJson(response, 201, { data: registration });
      return true;
    }

    if (request.method === "POST" && resource === "stations" && segments[4] === "rename" && segments.length === 5) {
      auth.requireRole(user, ["admin"]);
      const renamed = await service.renameStation(segments[3], (await readJson(request)).name, user.username);
      sendJson(response, 200, { data: renamed });
      return true;
    }

    if (request.method === "POST" && resource === "auth" && segments[3] === "password" && segments.length === 4) {
      const currentUser = auth.requireUser(sessionTokenFrom(request));
      await auth.changePassword(currentUser.id, await readJson(request));
      sendJson(response, 200, { data: { changed: true } });
      return true;
    }

    if (resource === "auth" && segments[3] === "registration-requests") {
      auth.requireRole(user, ["admin"]);
      if (request.method === "GET" && segments.length === 4) {
        sendJson(response, 200, { data: auth.listRegistrationRequests(url.searchParams.get("status")) });
        return true;
      }
      if (request.method === "POST" && segments[5] === "review" && segments.length === 6) {
        const reviewed = await auth.reviewRegistration(segments[4], await readJson(request), user.username);
        sendJson(response, 200, { data: reviewed });
        return true;
      }
    }

    if (resource === "auth" && segments[3] === "users") {
      auth.requireRole(user, ["admin"]);
      if (request.method === "GET" && segments.length === 4) {
        sendJson(response, 200, { data: auth.listUsers() });
        return true;
      }
      if (request.method === "POST" && segments[5] === "status" && segments.length === 6) {
        const updated = await auth.setUserStatus(segments[4], (await readJson(request)).status, user.username);
        sendJson(response, 200, { data: updated });
        return true;
      }
      if (request.method === "POST" && segments[5] === "role" && segments.length === 6) {
        const updated = await auth.updateUserRole(segments[4], await readJson(request), user.id, user.username);
        sendJson(response, 200, { data: updated });
        return true;
      }
      if (request.method === "DELETE" && segments.length === 5) {
        const deleted = await auth.deleteUser(segments[4], user.id, user.username);
        sendJson(response, 200, { data: deleted });
        return true;
      }
    }

    if (resource === "uploads") {
      if (request.method === "POST" && segments.length === 3) {
        const body = await readJson(request);
        if (user) {
          auth.requireRole(user, ["admin", "operator"]);
        } else {
          invariant(body.stationId === agentStation.id, 403, "STATION_BINDING_MISMATCH", "Agent 只能为自身工位创建上传会话");
        }
        const upload = await storage.createUpload(
          body,
          user?.username || `agent:${agentStation.id}`,
          user?.displayName || null,
        );
        sendJson(response, 201, { data: upload });
        return true;
      }
      if (request.method === "GET" && segments.length === 4) {
        invariant(user || agentStation, 401, "AUTH_REQUIRED", "请先登录或提供 Agent 凭证");
        const upload = storage.getUpload(segments[3]);
        invariant(user || upload.stationId === agentStation.id, 403, "STATION_BINDING_MISMATCH", "Agent 只能读取自身工位的上传会话");
        sendJson(response, 200, { data: await storage.getUploadProgress(segments[3]) });
        return true;
      }
      if (request.method === "DELETE" && segments.length === 4) {
        const upload = storage.getUpload(segments[3]);
        if (user) {
          auth.requireRole(user, ["admin", "operator"]);
          invariant(user.role === "admin" || upload.requestedBy === user.username, 403, "UPLOAD_OWNER_MISMATCH", "只能取消自己创建的上传");
        } else {
          invariant(agentStation && upload.stationId === agentStation.id, 403, "STATION_BINDING_MISMATCH", "Agent 只能取消自身工位的数据");
        }
        sendJson(response, 200, { data: await storage.deleteUpload(segments[3], user?.username || `agent:${agentStation.id}`) });
        return true;
      }
      if (request.method === "PUT" && segments[4] === "files" && segments.length >= 6) {
        if (user) auth.requireRole(user, ["admin", "operator"]);
        const upload = storage.getUpload(segments[3]);
        invariant(user || upload.stationId === agentStation.id, 403, "STATION_BINDING_MISMATCH", "Agent 只能上传自身工位的数据");
        const contentRange = request.headers["content-range"];
        let file;
        if (contentRange) {
          const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/.exec(contentRange);
          invariant(match, 400, "INVALID_CONTENT_RANGE", "Content-Range 格式无效");
          file = await storage.writeUploadChunk(segments[3], segments.slice(5).join("/"), request, {
            start: Number(match[1]),
            end: Number(match[2]),
            total: Number(match[3]),
            chunkSha256: request.headers["x-htstation-chunk-sha256"] || null,
          });
        } else {
          file = await storage.writeUploadFile(segments[3], segments.slice(5).join("/"), request);
        }
        sendJson(response, 200, { data: file }, file.uploadedBytes === undefined ? {} : {
          "X-HTStation-Upload-Offset": String(file.uploadedBytes),
        });
        return true;
      }
      if (request.method === "POST" && segments[4] === "complete" && segments.length === 5) {
        if (user) auth.requireRole(user, ["admin", "operator"]);
        const upload = storage.getUpload(segments[3]);
        invariant(user || upload.stationId === agentStation.id, 403, "STATION_BINDING_MISMATCH", "Agent 只能完成自身工位的数据上传");
        const dataset = await storage.completeUpload(segments[3]);
        sendJson(response, 200, { data: dataset });
        return true;
      }
    }

    if (request.method === "DELETE" && resource === "datasets" && segments.length === 4) {
      auth.requireRole(user, ["admin", "operator"]);
      const result = await storage.deleteDataset(segments[3], user.username);
      sendJson(response, 200, { data: result });
      return true;
    }

    if (request.method === "POST" && resource === "datasets" && segments[4] === "rename" && segments.length === 5) {
      auth.requireRole(user, ["admin", "operator"]);
      const result = await storage.renameDataset(segments[3], (await readJson(request)).name, user.username);
      sendJson(response, 200, { data: result });
      return true;
    }

    if (request.method === "GET" && resource === "policies" && segments[3] === "lerobot" && segments.length === 4) {
      sendJson(response, 200, { data: service.getPolicyCatalog() });
      return true;
    }

    if (request.method === "GET" && resource === "fluxvla" && segments[3] === "profiles" && segments.length === 4) {
      invariant(service.fluxvlaServing, 503, "SERVING_UNAVAILABLE", "推理服务未配置");
      sendJson(response, 200, { data: await service.fluxvlaServing.profiles(url.searchParams.get("profile"), service.listModelAssets({})) });
      return true;
    }

    if (request.method === "GET" && resource === "models" && segments.length === 3) {
      const models = service.listModelAssets(queryFilters(url, ["status", "strategy"]));
      if (url.searchParams.get("deploymentDefaults") === "1" && service.fluxvlaServing) {
        for (const model of models) {
          if (model.status === "ready" && (model.executor === "fluxvla" || model.lineage?.framework === "fluxvla")) {
            model.servingDefaults = { serveMode: service.fluxvlaServing.defaultServeMode, endpoint: service.fluxvlaServing.tcpEndpoint };
            model.deploymentProfile = await service.fluxvlaServing.getDeploymentProfile?.(model) ?? null;
            model.deploymentDefaults = await service.fluxvlaServing.getDeploymentDefaults(model);
          }
        }
      }
      sendJson(response, 200, { data: models });
      return true;
    }

    if (request.method === "POST" && resource === "models" && segments.length === 3 && modelAuditService) {
      if (user) auth.requireRole(user, ["admin", "operator"]);
      const actor = user?.username || (agentStation ? `agent:${agentStation.id}` : "reporter");
      const asset = await modelAuditService.registerModel(await readJson(request, { maxBytes: maxReportBodyBytes }), actor);
      sendJson(response, 201, { data: asset });
      return true;
    }

    if (request.method === "GET" && resource === "models" && segments.length === 4) {
      sendJson(response, 200, { data: service.getModelAsset(segments[3]) });
      return true;
    }

    if (request.method === "POST" && resource === "models" && segments.length === 5 && segments[4] === "audit-runs" && modelAuditService) {
      auth.requireRole(user, ["admin", "operator"]);
      const body = await readJson(request);
      const job = await service.createModelAuditJob({ ...body, modelId: segments[3] }, user.username, user.displayName);
      sendJson(response, 201, { data: job });
      return true;
    }

    if (request.method === "DELETE" && resource === "models" && segments.length === 4) {
      auth.requireRole(user, ["admin", "operator"]);
      const asset = service.getModelAsset(segments[3]);
      if (user.role === "operator" && asset.registeredBy && asset.registeredBy !== user.username) {
        throw new ServiceError(403, "MODEL_OWNER_MISMATCH", "普通操作员只能删除自己登记的模型资产");
      }
      sendJson(response, 200, { data: await service.deleteModelAsset(asset.id, user.username) });
      return true;
    }

    if (resource === "qc-reports" && qcService) {
      if (request.method === "GET" && segments.length === 3) {
        sendJson(response, 200, { data: qcService.listReports(queryFilters(url, ["datasetId", "status"])) });
        return true;
      }
      if (request.method === "POST" && segments.length === 3) {
        if (user) auth.requireRole(user, ["admin", "operator"]);
        const actor = user?.username || (agentStation ? `agent:${agentStation.id}` : "reporter");
        const report = await qcService.createReport(await readJson(request, { maxBytes: maxReportBodyBytes }), actor);
        sendJson(response, 201, { data: report });
        return true;
      }
      if (request.method === "GET" && segments.length === 4) {
        sendJson(response, 200, { data: await qcService.getReport(segments[3]) });
        return true;
      }
      if (request.method === "GET" && segments[4] === "artifacts" && segments.length >= 6) {
        const artifactPath = qcService.resolveArtifactPath(segments[3], segments.slice(5).join("/"));
        await sendFile(request, response, artifactPath);
        return true;
      }
    }

    if (resource === "model-audits" && modelAuditService) {
      if (request.method === "GET" && segments.length === 3) {
        sendJson(response, 200, { data: modelAuditService.listAudits(queryFilters(url, ["modelId", "status"])) });
        return true;
      }
      if (request.method === "POST" && segments.length === 3) {
        if (user) auth.requireRole(user, ["admin", "operator"]);
        const actor = user?.username || (agentStation ? `agent:${agentStation.id}` : "reporter");
        const audit = await modelAuditService.createAudit(await readJson(request, { maxBytes: maxReportBodyBytes }), actor);
        sendJson(response, 201, { data: audit });
        return true;
      }
      if (request.method === "GET" && segments.length === 4) {
        sendJson(response, 200, { data: await modelAuditService.getAudit(segments[3]) });
        return true;
      }
    }

    if (resource === "eval-runs" && evalService) {
      if (request.method === "GET" && segments.length === 3) {
        sendJson(response, 200, { data: evalService.listEvalRuns(queryFilters(url, ["modelId", "mode", "stationId"])) });
        return true;
      }
      if (request.method === "POST" && segments.length === 3) {
        if (user) auth.requireRole(user, ["admin", "operator"]);
        const actor = user?.username || (agentStation ? `agent:${agentStation.id}` : "reporter");
        const evalRun = await evalService.createEvalRun(await readJson(request, { maxBytes: maxReportBodyBytes }), actor);
        sendJson(response, 201, { data: evalRun });
        return true;
      }
      if (request.method === "POST" && segments.length === 4 && segments[3] === "analyze") {
        auth.requireRole(user, ["admin", "operator"]);
        const job = await service.createEvalAnalyzeJob(await readJson(request), user.username, user.displayName);
        sendJson(response, 201, { data: job });
        return true;
      }
      if (request.method === "GET" && segments.length === 4) {
        sendJson(response, 200, { data: await evalService.getEvalRun(segments[3]) });
        return true;
      }
      if (request.method === "GET" && segments.length === 5 && segments[4] === "distribution-overlay" && distributionOverlayService) {
        const data = await distributionOverlayService.computeOverlay(segments[3], {
          datasetId: url.searchParams.get("datasetId") || null,
        });
        sendJson(response, 200, { data });
        return true;
      }
      if (request.method === "GET" && segments.length === 7 && segments[4] === "rollouts" && segments[6] === "telemetry" && rolloutPlayerService) {
        const data = await rolloutPlayerService.getRolloutTelemetry(segments[3], segments[5]);
        sendJson(response, 200, { data });
        return true;
      }
      if (request.method === "GET" && segments.length === 8 && segments[4] === "rollouts" && segments[6] === "video" && rolloutPlayerService) {
        const videoPath = await rolloutPlayerService.resolveRolloutVideoPath(segments[3], segments[5], segments[7]);
        await sendFile(request, response, videoPath);
        return true;
      }
      if (request.method === "PATCH" && segments.length === 6 && segments[4] === "rollouts") {
        auth.requireRole(user, ["admin", "operator"]);
        const updated = await evalService.updateRolloutAttribution(segments[3], decodeURIComponent(segments[5]), await readJson(request), user.username);
        sendJson(response, 200, { data: updated });
        return true;
      }
      if (request.method === "POST" && segments.length === 5 && segments[4] === "dagger-dataset") {
        auth.requireRole(user, ["admin", "operator"]);
        const ds = await evalService.registerDaggerDataset(segments[3], await readJson(request), user.username);
        sendJson(response, 201, { data: ds });
        return true;
      }
      if (request.method === "GET" && segments[4] === "artifacts" && segments.length >= 6) {
        const artifactPath = evalService.resolveArtifactPath(segments[3], segments.slice(5).join("/"));
        await sendFile(request, response, artifactPath);
        return true;
      }
    }

    if (request.method === "GET" && segments.length === 5 && segments[4] === "logs" && ["model-services", "jobs"].includes(resource)) {
      auth.requireRole(user, ["admin", "operator"]);
      invariant(service.fluxvlaServing, 503, "SERVING_UNAVAILABLE", "推理服务未配置");
      const id = segments[3];
      if (resource === "jobs") {
        const job = service.getJob(id);
        requireJobStationAccess(user, job);
        invariant(job.kind === "model.deployment", 400, "INVALID_JOB_KIND", "仅支持部署任务日志");
        streamLogTail(response, service.fluxvlaServing.liveLogs, `job:${id}`, () => service.deploymentLogs(id));
      } else {
        streamLogTail(response, service.fluxvlaServing.liveLogs, `serve:${id}`, () => service.modelServiceLogs(id));
      }
      return true;
    }

    if (request.method === "POST" && resource === "model-services" && segments.length === 4 && ["start", "status", "stop"].includes(segments[3])) {
      auth.requireRole(user, ["admin", "operator"]);
      const input = await readJson(request);
      if (segments[3] === "start" && input?.fluxvlaSpec?.profile) {
        invariant(user.currentStationId && input.stationId === user.currentStationId, 403, "STATION_BINDING_MISMATCH", "覆盖部署 Profile 需绑定目标工位");
      }
      const result = await service.modelService(input, { background: true, start: segments[3] === "start", stop: segments[3] === "stop" });
      sendJson(response, result.state === "loading" ? 202 : 200, { data: result });
      return true;
    }

    if (request.method === "GET" && resource === "deployments" && segments.length === 3) {
      sendJson(response, 200, { data: service.listJobs({ ...queryFilters(url, ["stationId", "status"]), kind: "model.deployment" }) });
      return true;
    }

    if (request.method === "POST" && resource === "deployments" && segments.length === 3) {
      auth.requireRole(user, ["admin", "operator"]);
      const body = await readJson(request);
      invariant(user.currentStationId, 403, "STATION_NOT_BOUND", "当前会话尚未绑定工位，不能部署真实机械臂");
      invariant(body.stationId === user.currentStationId, 403, "STATION_BINDING_MISMATCH", `真实机械臂任务只能在当前工位 ${user.currentStationId} 启动`);
      const job = await service.createModelDeployment(body, user.username, user.displayName);
      sendJson(response, 202, { data: job });
      return true;
    }

    if (resource === "datasets" && segments[3] && segments[4] === "conversion-preflight" && segments.length === 5 && request.method === "GET") {
      const strategy = url.searchParams.get("strategy") || "lerobot_v21";
      const fpsValue = url.searchParams.get("fps");
      const fps = fpsValue === null || fpsValue === "" ? null : Number(fpsValue);
      invariant(fps === null || Number.isInteger(fps), 400, "INVALID_FPS", "fps 必须是整数");
      const storageMode = url.searchParams.get("storageMode") || "video";
      const cameraProfile = url.searchParams.get("cameraProfile") || "lerobot";
      sendJson(response, 200, { data: await service.inspectDatasetForPolicy(segments[3], strategy, { fps, storageMode, cameraProfile }) });
      return true;
    }

    if (resource === "datasets" && segments[3] && segments[4] === "conversions" && segments.length === 5 && request.method === "POST") {
      auth.requireRole(user, ["admin", "operator"]);
      const body = await readJson(request);
      const job = await service.createDatasetConversion({
        ...body,
        datasetId: segments[3],
        stationId: body.stationId || user.currentStationId || null,
      }, user.username, user.displayName);
      sendJson(response, 202, { data: job });
      return true;
    }

    if (resource === "datasets" && segments[3] && segments[4] === "qc-runs" && segments.length === 5 && request.method === "POST") {
      auth.requireRole(user, ["admin", "operator"]);
      const body = await readJson(request);
      const job = await service.createDatasetQcJob({
        ...body,
        datasetId: segments[3],
        stationId: body.stationId || user.currentStationId || null,
      }, user.username, user.displayName);
      sendJson(response, 202, { data: job });
      return true;
    }

    if (resource === "datasets" && segments[3] && segments[4] === "qc-review" && segments.length === 5 && request.method === "PUT" && qcService) {
      auth.requireRole(user, ["admin", "operator"]);
      const body = await readJson(request);
      const review = await qcService.updateDatasetReview(segments[3], body, user.username);
      sendJson(response, 200, { data: review });
      return true;
    }

    if (request.method === "DELETE" && resource === "episodes" && segments.length === 4) {
      auth.requireRole(user, ["admin", "operator"]);
      const result = await storage.deleteEpisode(segments[3], user.username);
      sendJson(response, 200, { data: result });
      return true;
    }

    if (resource === "datasets" && request.method === "GET" && segments[3] && segments[4] === "files") {
      if (agentStation && !user) service.assertAgentDatasetAccess(segments[3], agentStation.id);
      if (segments.length === 5) {
        const files = storage.listDatasetFiles(segments[3]);
        const page = Number(url.searchParams.get("page"));
        const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get("pageSize")) || 50));
        if (Number.isInteger(page) && page > 0) {
          sendJson(response, 200, { data: { items: files.slice((page - 1) * pageSize, page * pageSize), total: files.length, page, pageSize } });
        } else {
          sendJson(response, 200, { data: files });
        }
        return true;
      }
      const file = await storage.getDatasetFile(segments[3], segments.slice(5).join("/"));
      if (file.filePath) await sendFile(request, response, file.filePath);
      else sendStream(response, file.stream, { sizeBytes: file.sizeBytes });
      return true;
    }

    if (resource === "datasets" && request.method === "GET" && segments[3] && segments[4] === "archive" && segments.length === 5) {
      if (agentStation && !user) service.assertAgentDatasetAccess(segments[3], agentStation.id);
      const archive = await storage.createDatasetArchive(segments[3]);
      await sendFile(request, response, archive.path, { filename: archive.filename, removeAfter: true });
      return true;
    }

    if (resource === "jobs" && segments.length === 3) {
      if (request.method === "GET") {
        const filters = queryFilters(url, ["stationId", "status", "kind"]);
        sendJson(response, 200, { data: service.listJobs(filters) });
        return true;
      }
      if (request.method === "POST") {
        auth.requireRole(user, ["admin", "operator"]);
        const body = await readJson(request);
        invariant(["robotwin.collection", "lerobot.collection", "model.deployment"].includes(body.kind), 400, "UNSUPPORTED_JOB_KIND", "当前只支持 RoboTwin、LeRobot 采集或模型部署任务");
        if (body.kind === "lerobot.collection") {
          invariant(user.currentStationId, 403, "STATION_NOT_BOUND", "当前会话尚未绑定本机工位，不能启动真实机械臂采集");
          invariant(body.stationId === user.currentStationId, 403, "STATION_BINDING_MISMATCH", `真实机械臂任务只能在当前工位 ${user.currentStationId} 启动`);
        } else if (body.kind === "model.deployment") {
          invariant(user.currentStationId, 403, "STATION_NOT_BOUND", "当前会话尚未绑定工位，不能部署真实机械臂");
          invariant(body.stationId === user.currentStationId, 403, "STATION_BINDING_MISMATCH", "模型部署只能发送到当前绑定工位");
        } else if (user.role === "operator") {
          const stationId = user.currentStationId;
          invariant(stationId, 403, "STATION_NOT_BOUND", "当前操作员尚未匹配工位");
          invariant(body.stationId === stationId, 403, "STATION_BINDING_MISMATCH", `普通操作员只能在当前工位 ${stationId} 上创建任务`);
        }
        const job = body.kind === "lerobot.collection"
          ? await service.createLerobotCollection(body, user.username, user.displayName)
          : body.kind === "model.deployment"
            ? await service.createModelDeployment(body, user.username, user.displayName)
            : await service.createCollection(body, user.username, user.displayName);
        sendJson(response, 202, { data: job });
        return true;
      }
    }

    if (request.method === "GET" && resource === "jobs" && segments[4] === "events" && segments.length === 5) {
      sendJson(response, 200, { data: service.listJobEvents(segments[3]).slice(-100) });
      return true;
    }

    if (request.method === "GET" && resource === "jobs" && segments.length === 4) {
      sendJson(response, 200, { data: service.getJob(segments[3]) });
      return true;
    }

    if (request.method === "POST" && resource === "jobs" && segments[4] === "stop" && segments.length === 5) {
      auth.requireRole(user, ["admin", "operator"]);
      const job = service.getJob(segments[3]);
      requireJobStationAccess(user, job);
      const stoppedJob = await service.stopJob(segments[3]);
      sendJson(response, 202, { data: stoppedJob });
      return true;
    }

    if (request.method === "POST" && resource === "jobs" && segments[4] === "control" && segments.length === 5) {
      auth.requireRole(user, ["admin", "operator"]);
      const job = service.getJob(segments[3]);
      invariant(user.currentStationId, 403, "STATION_NOT_BOUND", "当前会话尚未绑定本机工位，不能控制真实机械臂采集");
      invariant(job.stationId === user.currentStationId, 403, "STATION_BINDING_MISMATCH", `只能控制当前工位 ${user.currentStationId} 的真实机械臂任务`);
      const control = await service.queueLerobotControl(job.id, await readJson(request), user.username);
      sendJson(response, 202, { data: control });
      return true;
    }

    if (request.method === "POST" && resource === "jobs" && segments[4] === "events" && segments.length === 5) {
      auth.requireRole(user, ["admin", "operator"]);
      const job = service.getJob(segments[3]);
      requireJobStationAccess(user, job);
      const updatedJob = await service.reportJobEvent(segments[3], await readJson(request));
      sendJson(response, 200, { data: updatedJob });
      return true;
    }

    if (request.method === "GET" && resource === "datasets" && segments.length === 3) {
      const filters = queryFilters(url, ["stationId", "status", "q", "jobId", "from", "to", "page", "pageSize", "sort", "order"]);
      sendJson(response, 200, { data: service.listDatasets(filters) });
      return true;
    }

    if (request.method === "GET" && resource === "episodes" && segments.length === 3) {
      const filters = queryFilters(url, ["datasetId", "jobId", "stationId", "quality", "source", "page", "pageSize"]);
      sendJson(response, 200, { data: service.listEpisodes(filters) });
      return true;
    }

    if (request.method === "GET" && resource === "episodes" && segments[4] === "inspection" && segments.length === 5) {
      sendJson(response, 200, { data: await storage.inspectEpisode(segments[3]) });
      return true;
    }

    if (request.method === "POST" && resource === "replays" && segments.length === 3) {
      auth.requireRole(user, ["admin", "operator"]);
      const body = await readJson(request);
      if (user.role === "operator") {
        const stationId = user.currentStationId;
        invariant(stationId, 403, "STATION_NOT_BOUND", "当前操作员尚未匹配工位");
        invariant(body.stationId === stationId, 403, "STATION_BINDING_MISMATCH", `普通操作员只能在当前工位 ${stationId} 上回放`);
      }
      const replay = await service.createReplay(body, user.username, user.displayName);
      sendJson(response, 202, { data: replay });
      return true;
    }

    if (request.method === "POST" && resource === "replays" && segments[4] === "stop" && segments.length === 5) {
      auth.requireRole(user, ["admin", "operator"]);
      const replay = service.getJob(segments[3]);
      invariant(replay.kind === "robotwin.replay", 409, "NOT_A_REPLAY_JOB", `${segments[3]} 不是回放任务`);
      requireJobStationAccess(user, replay);
      const stoppedReplay = await service.stopJob(segments[3]);
      sendJson(response, 202, { data: stoppedReplay });
      return true;
    }

    routeNotFound();
  } catch (error) {
    if (error instanceof ServiceError) {
      sendJson(response, error.status, {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details === undefined ? {} : { details: error.details }),
        },
      });
      return true;
    }

    console.error(error);
    sendJson(response, 500, {
      error: { code: "INTERNAL_ERROR", message: "服务端发生未处理错误" },
    });
  }

  return true;
};

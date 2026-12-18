import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, STATUS_CODES } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { agentProxyOrigin, colocatedAgentUrl, createApiHandler, sessionTokenFrom } from "./api.mjs";

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".stl": "application/octet-stream",
  ".urdf": "application/xml; charset=utf-8",
};

const serveStatic = (root, request, response) => {
  const pathname = new URL(request.url, `http://${request.headers.host || "localhost"}`).pathname;
  const requestedPath = pathname === "/" ? "/index.html" : pathname;
  const safePath = normalize(requestedPath).replace(/^(\.\.(\/|\\|$))+/, "");
  const nodeModulesRoot = resolve(root, "..", "..", "node_modules");
  const vendorCandidates = pathname.startsWith("/vendor/three/")
    ? [join(nodeModulesRoot, "three", pathname.slice("/vendor/three/".length))]
    : pathname.startsWith("/vendor/urdf-loader/")
      ? [join(nodeModulesRoot, "urdf-loader", pathname.slice("/vendor/urdf-loader/".length))]
      : [];
  const candidates = [...vendorCandidates, join(root, safePath), join(root, "public", safePath)];
  const allowedRoots = [root, join(nodeModulesRoot, "three"), join(nodeModulesRoot, "urdf-loader")];
  const filePath = candidates.find((candidate) => allowedRoots.some((allowedRoot) => candidate.startsWith(`${allowedRoot}/`)) && existsSync(candidate) && statSync(candidate).isFile());

  if (!filePath) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }

  response.writeHead(200, {
    "Cache-Control": pathname.startsWith("/models/") || pathname.startsWith("/vendor/") ? "public, max-age=86400" : "no-store",
    "Content-Type": mimeTypes[extname(filePath).toLowerCase()] || "application/octet-stream",
  });
  const stream = createReadStream(filePath);
  stream.on("error", () => response.destroy());
  stream.pipe(response);
};

const relayPreview = (source, destination) => {
  source.on("message", (data, binary) => {
    if (destination.readyState !== WebSocket.OPEN) return;
    source.pause();
    destination.send(data, { binary }, () => source.resume());
  });
  source.on("error", () => destination.terminate());
  source.once("close", (code, reason) => {
    if (code === 1006) destination.terminate();
    else destination.close(code === 1005 ? undefined : code, reason);
  });
};

const attachPreviewProxy = (server, auth) => {
  const previews = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const reject = (status) => {
      socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
    };
    socket.on("error", () => socket.destroy());
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname !== "/api/v1/local-agent/preview" || process.env.HTSTATION_COLOCATED_AGENT === "false") return reject(404);
      const user = auth.authenticate(sessionTokenFrom(request));
      if (!user) return reject(401);
      auth.requireRole(user, ["admin", "operator"]);
      if (request.headers.origin && new URL(request.headers.origin).host !== request.headers.host) return reject(403);
      const jobId = url.searchParams.get("jobId");
      if (!jobId) return reject(400);

      const target = new URL("/preview", colocatedAgentUrl().replace(/^http/i, "ws"));
      target.searchParams.set("jobId", jobId);
      const upstream = new WebSocket(target, {
        headers: { Origin: agentProxyOrigin, "X-HTStation-Preview-Proxy": "1" }, handshakeTimeout: 5000,
      });
      const abort = () => upstream.terminate();
      socket.once("close", abort);
      socket.once("end", abort);
      const unavailable = () => {
        if (!socket.destroyed && !socket.writableEnded) reject(503);
      };
      upstream.on("error", unavailable);
      upstream.once("open", () => {
        previews.handleUpgrade(request, socket, head, (client) => {
          upstream.off("error", unavailable);
          socket.off("end", abort);
          socket.off("close", abort);
          relayPreview(client, upstream);
          relayPreview(upstream, client);
        });
      });
    } catch (error) {
      reject(error.status || 400);
    }
  });
  return () => {
    for (const client of previews.clients) client.terminate();
    previews.close();
  };
};

export const createAppServer = ({
  root,
  service,
  auth,
  storage,
  qcService = null,
  modelAuditService = null,
  evalService = null,
  rolloutPlayerService = null,
  distributionOverlayService = null,
}) => {
  const handleApi = createApiHandler(service, auth, storage, {
    qcService,
    modelAuditService,
    evalService,
    rolloutPlayerService,
    distributionOverlayService,
  });
  const server = createServer((request, response) => {
    void handleApi(request, response)
      .then((handled) => {
        if (!handled) serveStatic(root, request, response);
      })
      .catch((error) => {
        console.error(error);
        if (!response.headersSent) {
          response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        }
        response.end("Internal server error");
      });
  });
  server.closePreviews = attachPreviewProxy(server, auth);
  server.headersTimeout = Number(process.env.HTSTATION_HEADERS_TIMEOUT_MS || 15_000);
  server.requestTimeout = Number(process.env.HTSTATION_REQUEST_TIMEOUT_MS || 30 * 60 * 1000);
  server.keepAliveTimeout = Number(process.env.HTSTATION_KEEPALIVE_TIMEOUT_MS || 5_000);
  return server;
};

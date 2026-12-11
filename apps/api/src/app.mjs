import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { createApiHandler } from "./api.mjs";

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

export const createAppServer = ({ root, service, auth, storage, qcService = null, modelAuditService = null, evalService = null }) => {
  const handleApi = createApiHandler(service, auth, storage, { qcService, modelAuditService, evalService });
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
  server.headersTimeout = Number(process.env.HTSTATION_HEADERS_TIMEOUT_MS || 15_000);
  server.requestTimeout = Number(process.env.HTSTATION_REQUEST_TIMEOUT_MS || 30 * 60 * 1000);
  server.keepAliveTimeout = Number(process.env.HTSTATION_KEEPALIVE_TIMEOUT_MS || 5_000);
  return server;
};

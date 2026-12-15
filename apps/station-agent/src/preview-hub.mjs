import { WebSocketServer, WebSocket } from "ws";

const localConsoleOrigins = new Set(["http://127.0.0.1:4173", "http://localhost:4173"]);

const matchesConsoleOrigin = (origin, expected) => Boolean(origin) && (
  origin === expected || (localConsoleOrigins.has(expected) && localConsoleOrigins.has(origin))
);

export const createPreviewHub = () => {
  const listeners = new Set();
  let activeJobId = null;
  let snapshot = null;

  return {
    setActiveJob(jobId) {
      activeJobId = jobId || null;
      snapshot = null;
    },
    clear(jobId) {
      if (jobId && activeJobId !== jobId) return;
      activeJobId = null;
      snapshot = null;
    },
    publish(jobId, message) {
      if (!jobId || activeJobId !== jobId || !message) return;
      snapshot = message;
      const body = JSON.stringify({ jobId, ...message });
      for (const listener of listeners) listener(body, jobId);
    },
    getSnapshot(jobId) {
      return activeJobId === jobId ? snapshot : null;
    },
    attach(server, { allowedOrigin }) {
      const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
      server.on("upgrade", (request, socket, head) => {
        const url = new URL(request.url || "/", "http://127.0.0.1");
        const origin = request.headers.origin || "";
        const jobId = url.searchParams.get("jobId");
        const expectedOrigin = typeof allowedOrigin === "function" ? allowedOrigin() : allowedOrigin;
        // The loopback relay authenticates the console session, even when the Agent uses a LAN server URL.
        const fromProxy = origin === "http://127.0.0.1:4173" && request.headers["x-htstation-preview-proxy"] === "1";
        if (url.pathname !== "/preview" || !jobId || jobId !== activeJobId || !(fromProxy || matchesConsoleOrigin(origin, expectedOrigin))) {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        webSocketServer.handleUpgrade(request, socket, head, (client) => webSocketServer.emit("connection", client, jobId));
      });
      webSocketServer.on("connection", (client, jobId) => {
        const send = (body, sourceJobId) => {
          if (sourceJobId === jobId && client.readyState === WebSocket.OPEN && client.bufferedAmount < 2 * 1024 * 1024) client.send(body);
        };
        listeners.add(send);
        const current = this.getSnapshot(jobId);
        if (current) client.send(JSON.stringify({ jobId, ...current }));
        client.once("close", () => listeners.delete(send));
      });
      return webSocketServer;
    },
  };
};

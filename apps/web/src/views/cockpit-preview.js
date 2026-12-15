import { openPreviewSocket } from "../preview-socket.js";

const axes = ["J1", "J2", "J3", "J4", "J5", "J6", "Grip"];
const colors = ["#79c4ff", "#efac63", "#86d99c", "#ca9dec", "#f07777", "#e3cf78", "#87dad5"];
export const axisButtons = axes
  .map((axis, i) => `<button data-axis="${i}" style="--axis:${colors[i]}">${axis}</button>`)
  .join("");

export function mountPreview(root, onPhase) {
  const $ = (key) => root.querySelector(key);
  let viewer,
    disposed = false,
    socket,
    jobId,
    timer,
    filter = -1,
    samples = [],
    latest,
    lastArrival,
    drawFrame = 0;
  const connection = $("#fx-stream");
  const chart = $("#fx-chart");
  const draw = () => {
    const w = chart.clientWidth,
      h = chart.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    if (chart.width !== Math.round(w * dpr) || chart.height !== Math.round(h * dpr)) {
      chart.width = Math.round(w * dpr);
      chart.height = Math.round(h * dpr);
    }
    const ctx = chart.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const indices = filter < 0 ? axes.map((_, i) => i) : [filter];
    let extent = 0.1;
    for (const { qpos, target } of samples)
      for (const i of indices) extent = Math.max(extent, Math.abs(qpos[i]), Math.abs(target[i]));
    const y = (v) => h / 2 - ((h / 2 - 12) * v) / extent;
    ctx.font = "11px monospace";
    ctx.fillStyle = "#8794a3";
    ctx.lineWidth = 1;
    for (const level of [-1, -0.5, 0, 0.5, 1]) {
      ctx.strokeStyle = "#344253";
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(44, y(level * extent));
      ctx.lineTo(w, y(level * extent));
      ctx.stroke();
      ctx.fillText((level * extent).toFixed(2), 2, y(level * extent) + 3);
    }
    for (const i of indices)
      for (const field of ["qpos", "target"]) {
        ctx.strokeStyle = colors[i];
        ctx.setLineDash(field === "target" ? [5, 4] : []);
        ctx.beginPath();
        samples.forEach((m, n) => {
          const x = 44 + ((w - 46) * (150 - samples.length + n)) / 149;
          if (n) ctx.lineTo(x, y(m[field][i]));
          else ctx.moveTo(x, y(m[field][i]));
        });
        ctx.stroke();
      }
    $("#fx-readout").textContent =
      filter < 0 || !latest
        ? ""
        : `${axes[filter]} · 实测 ${latest.qpos[filter].toFixed(4)} / 目标 ${latest.target[filter].toFixed(4)} / 误差 ${(latest.qpos[filter] - latest.target[filter]).toFixed(4)} rad`;
  };
  const scheduleDraw = () => {
    if (drawFrame || disposed) return;
    drawFrame = requestAnimationFrame(() => {
      drawFrame = 0;
      if (!disposed) draw();
    });
  };
  const observer = new ResizeObserver(scheduleDraw);
  observer.observe(chart);
  root.querySelectorAll("[data-axis]").forEach(
    (b) =>
      (b.onclick = () => {
        filter = Number(b.dataset.axis);
        root
          .querySelectorAll("[data-axis]")
          .forEach((el) => el.setAttribute("aria-pressed", String(+el.dataset.axis === filter)));
        draw();
      }),
  );
  const container = $("[data-cockpit-robot-viewer]");
  import("../robot-viewer.js")
    .then(({ createPantheraViewer }) => createPantheraViewer(container))
    .then((v) => {
      if (disposed) return v.dispose();
      viewer = v;
      if (latest) viewer.setJoints(latest.joints, { smooth: true });
    })
    .catch(() => {
      if (!disposed) container.textContent = "当前环境无法加载 3D 视图";
    });
  $("#fx-reset-view").onclick = () => viewer?.resetView();
  const placeholders = () => {
    root.querySelectorAll("[data-camera-empty]").forEach((el) => (el.hidden = false));
    root.querySelectorAll("[data-fps]").forEach((el) => (el.textContent = "— FPS"));
  };
  function connect() {
    if (!jobId || disposed) return;
    lastArrival = 0;
    connection.textContent = "连接中";
    let sampleTime;
    let packetCount = 0;
    let fps = 0;
    const decoded = {};
    const pendingFrame = {};
    const camEls = {};
    for (const role of ["head", "wrist"]) {
      const canvas = $(`[data-camera="${role}"]`);
      camEls[role] = {
        canvas,
        ctx: canvas?.getContext("2d", { alpha: false }) || null,
        empty: $(`[data-camera-empty="${role}"]`),
        fpsEl: $(`[data-fps="${role}"]`),
        drawn: 0,
      };
    }
    const renderCamera = (role, b64) => {
      if (decoded[role]) {
        pendingFrame[role] = b64;
        return;
      }
      decoded[role] = true;
      const img = new Image();
      const next = () => {
        decoded[role] = false;
        const queued = pendingFrame[role];
        if (queued && peer === socket) {
          pendingFrame[role] = null;
          renderCamera(role, queued);
        }
      };
      img.onerror = next;
      img.onload = () => {
        if (peer === socket) {
          const el = camEls[role];
          if (el.ctx) {
            el.ctx.drawImage(img, 0, 0, el.canvas.width, el.canvas.height);
            el.drawn++;
          }
          if (el.empty && !el.empty.hidden) el.empty.hidden = true;
        }
        next();
      };
      img.src = "data:image/jpeg;base64," + b64;
    };
    const onMessage = ({ data }) => {
      if (peer !== socket) return;
      const m = JSON.parse(data);
      if (m.type !== "preview" || m.jobId !== jobId || m.qpos?.length !== 7 || m.target?.length !== 7) return;
      const now = performance.now();
      lastArrival = now;
      packetCount++;
      if (now - sampleTime >= 1000) {
        const elapsed = (now - sampleTime) / 1000;
        fps = packetCount / elapsed;
        for (const camera of Object.values(camEls)) {
          if (camera.fpsEl) camera.fpsEl.textContent = (camera.drawn / elapsed).toFixed(1) + " FPS";
          camera.drawn = 0;
        }
        packetCount = 0;
        sampleTime = now;
      }
      onPhase(m);
      latest = m;
      samples.push({ qpos: m.qpos, target: m.target });
      if (samples.length > 150) samples.shift();
      viewer?.setJoints(m.joints, { smooth: true });
      scheduleDraw();
      connection.textContent = "LIVE · " + fps.toFixed(1) + " Hz";
      $("#fx-health").textContent = [m.health, m.controlMode, m.holdReason].filter(Boolean).join(" · ");
      $("#fx-episode").textContent = "Episode #" + m.episodeIndex;
      $("#fx-steps").textContent = `${m.step} / ${m.maxSteps} · ${(m.step / m.controlHz).toFixed(1)} s`;
      $("#fx-latency").textContent = `${m.latencyMs?.toFixed(1) ?? "—"} ms · H=${m.horizon}`;
      $("#fx-error").textContent =
        Math.max(...m.qpos.slice(0, 6).map((v, i) => Math.abs(v - m.target[i]))).toFixed(4) + " rad";
      for (const role of ["head", "wrist"]) {
        if (m.cameras?.[role]) renderCamera(role, m.cameras[role]);
      }
    };
    const peer = openPreviewSocket(jobId, {
      onOpen() { sampleTime = performance.now(); },
      onMessage,
      onClose() {
        connection.textContent = "已断开 · 重连中";
        placeholders();
        timer = setTimeout(connect, 1000);
      },
    });
    socket = peer;
  }
  function attach(id) {
    if (jobId === id) return;
    jobId = id;
    const previous = socket;
    socket = null;
    previous?.close();
    clearTimeout(timer);
    placeholders();
    samples = [];
    latest = null;
    draw();
    for (const k of ["health", "episode", "steps", "latency", "error"]) $("#fx-" + k).textContent = "—";
    connection.textContent = "待机";
    if (id) connect();
  }
  const watchdog = setInterval(() => {
    if (socket?.readyState === WebSocket.OPEN && lastArrival && performance.now() - lastArrival > 2000) {
      connection.textContent = "等待新数据";
      placeholders();
    }
  }, 1000);
  return {
    attach,
    dispose() {
      clearInterval(watchdog);
      if (drawFrame) cancelAnimationFrame(drawFrame);
      drawFrame = 0;
      disposed = true;
      attach(null);
      observer.disconnect();
      viewer?.dispose();
    },
  };
}

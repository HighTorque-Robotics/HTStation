function suggestedMapping(cameras) {
  let head = cameras.find((d) => /D435|D455/i.test(d.model));
  let wrist = cameras.find((d) => /D405/i.test(d.model));
  head ??= cameras.find((d) => d.serialNumber !== wrist?.serialNumber);
  wrist ??= cameras.find((d) => d.serialNumber !== head?.serialNumber);
  if (!head || !wrist || head.serialNumber === wrist.serialNumber) return null;
  return { head: head.serialNumber, wrist: wrist.serialNumber };
}

export function hardwareReadiness({ station, online, bound, mode, mapping, now = Date.now() }) {
  const devices = station?.hardwareDevices || station?.hardwareSnapshot?.devices || [];
  const checked = Date.parse(station?.hardwareSummary?.checkedAt);
  const hasReport = Number.isFinite(checked);
  const seconds = Math.max(0, Math.floor((now - checked) / 1000));
  const stale = now - checked > 60_000;
  const dry = mode === "dry-run";
  let age = "尚无探测记录";
  if (hasReport) age = seconds < 2 ? "刚刚" : seconds + "s 前";
  if (stale) age = "硬件状态已过期 (>60s)";

  const binding = bound ? "已绑定" : "未绑定本机工位";
  const location = station ? station.id + (online ? " 在线" : " 工位离线") + " · " + binding : binding;
  let stationIssue = "";
  if (station && !online) stationIssue = "工位离线";
  else if (!bound) stationIssue = binding;
  else if (stale || !hasReport) stationIssue = age;
  else if (!station?.gpu) stationIssue = "未上报 GPU";

  const stationCard = {
    state: station && !online ? "failed" : stationIssue ? "warning" : "ready",
    text: [location, station?.gpu || "未上报 GPU", age].join("\n"),
  };
  const waiting = { state: "idle", text: "等待硬件检查" };
  const shownErrors = new Set();
  function detail(device, fallback = "") {
    const message = device?.error?.message;
    if (message) shownErrors.add(message);
    return message || fallback;
  }
  function arm(role) {
    const follower = role === "follower";
    if (dry) return { state: "ready", text: follower ? "模拟从臂 (Dry-Run 免真机)" : "模拟主臂 (Dry-Run)" };
    if (!hasReport) return waiting;
    const device = devices.find((d) => d.kind === "robot" && d.role === role);
    if (device?.ready && device.connected) {
      if (follower) return { state: "ready", text: "就绪 · " + (device.motorCount ? device.motorCount + " 轴通信正常" : "从臂通信正常") };
      return { state: "ready", text: mode === "dagger" ? "就绪 · DAgger 主臂正常" : "已连接 (Rollout 可选)" };
    }
    if (follower) return { state: "failed", text: detail(device, "未检测到 Follower 从臂，请检查供电与 CAN 线") };
    const required = mode === "dagger";
    const label = required ? "未就绪 · DAgger 必须连接主臂" : "未连接 (仅 DAgger 需要)";
    return { state: required ? "failed" : "idle", text: [label, detail(device)].filter(Boolean).join("\n") };
  }

  let autofill = null;
  function cameraPair() {
    if (dry) return { state: "ready", text: "模拟双相机 (640×480 @ 30fps)" };
    if (!hasReport) return waiting;
    const cameras = devices.filter((d) => d.kind === "camera");
    const verified = (d) => d.ready && d.frameVerified && d.serialNumber;
    const lines = [];
    let state = "ready";
    for (const [role, label] of [["head", "Head"], ["wrist", "Wrist"]]) {
      const serial = mapping[role];
      const device = cameras.find((d) => d.serialNumber === serial);
      let issue;
      if (!serial) issue = "未配置序列号";
      else if (mapping.head === mapping.wrist) issue = "两路序列号重复";
      else if (!device) issue = "未识别";
      else if (!verified(device)) issue = detail(device, "首帧未就绪");
      if (issue) state = "failed";
      const model = device?.model?.replace(/^Intel RealSense\s*/i, "");
      lines.push([label, model, serial && "(…" + serial.slice(-4) + ")", issue || "首帧正常"].filter(Boolean).join(" "));
    }
    if (state === "failed") autofill = suggestedMapping(cameras.filter(verified));
    return { state, text: lines.join("\n") };
  }

  const cards = { station: stationCard, follower: arm("follower"), leader: arm("leader"), cameras: cameraPair() };
  const errors = [...new Set((station?.hardwareErrors || [])
    .filter((e) => !(mode === "rollout" && /panthera\s+leader/i.test(e?.message || "")))
    .map((e) => e.message)
    .filter((m) => m && !shownErrors.has(m)))];
  const result = { cards, errors, autofill };
  if (station && !online) return { ...result, state: "failed", label: "工位离线", reason: stationIssue };
  if (!hasReport) return { ...result, state: "warning", label: "未检测", reason: age };
  const failed = Object.values(cards).find((card) => card.state === "failed");
  if (failed) return { ...result, state: "failed", label: "硬件未就绪", reason: failed.text };
  if (stationIssue || (!dry && errors.length)) {
    return { ...result, state: "warning", label: "需确认", reason: stationIssue || errors[0] };
  }
  return { ...result, state: "ready", label: dry ? "模拟设备就绪" : "硬件就绪" };
}

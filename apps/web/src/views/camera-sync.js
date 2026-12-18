// RealSense exposes RGB exposure in sensor-specific ticks, not a common time unit.
const sensors = {
  D435I: { name: "D435i", tickUs: 100, maxExposure: 10000, minGain: 0, maxGain: 128 },
  D405: { name: "D405", tickUs: 1, maxExposure: 165000, minGain: 16, maxGain: 248 },
};

export function cameraSettings(values, devices) {
  const fps = values["cameras.camera_fps"] || 30;
  function read(role, label) {
    const prefix = `cameras.${role}_`;
    const serial = String(values[prefix + "serial"] || "");
    const device = serial && devices.find((d) => d.kind === "camera" && d.serialNumber === serial);
    const model = device?.model?.toUpperCase().match(/\b(D435I|D405)\b/)?.[1];
    const sensor = sensors[model];
    const exposure = values[prefix + "exposure"], gain = values[prefix + "gain"];
    const us = sensor && exposure != null ? exposure * sensor.tickUs : null;
    let error = "";
    if (sensor) {
      const max = Math.min(sensor.maxExposure, Math.floor(1e6 / fps / sensor.tickUs));
      if (exposure != null && (!Number.isInteger(exposure) || exposure < 1 || exposure > max)) {
        error = `${label} ${sensor.name} 在 ${fps} FPS 下曝光应为 1–${max}（每单位 ${sensor.tickUs} μs）`;
      } else if (gain != null && (!Number.isInteger(gain) || gain < sensor.minGain || gain > sensor.maxGain)) {
        error = `${label} ${sensor.name} 增益应为 ${sensor.minGain}–${sensor.maxGain}`;
      }
    }
    const info = sensor
      ? `${label} ${sensor.name} · ${sensor.tickUs} μs/单位${us == null ? "" : ` · ${us / 1000} ms`}`
      : `${label} 型号未识别`;
    return { sensor, serial, us, gain, info, error };
  }
  const head = read("head", "High"), wrist = read("wrist", "Wrist");
  const canSync = Boolean(head.sensor && wrist.sensor && head.serial !== wrist.serial);
  return { head, wrist, canSync, error: head.error || wrist.error };
}

export function syncCameraExposure(settings, source) {
  if (!settings.canSync) throw new Error("请选择两台已识别的 D435i 或 D405 相机");
  const target = source === "head" ? "wrist" : "head";
  const { us, gain, error } = settings[source];
  if (error) throw new Error(error);
  if (us == null || gain == null) throw new Error("请先填写来源相机的曝光和增益");
  const { sensor } = settings[target];
  const exposure = us / sensor.tickUs;
  if (!Number.isInteger(exposure)) throw new Error(`目标相机要求曝光时长为 ${sensor.tickUs} μs 的整数倍`);
  if (gain < sensor.minGain || gain > sensor.maxGain) {
    throw new Error(`目标相机 ${sensor.name} 的增益范围为 ${sensor.minGain}–${sensor.maxGain}`);
  }
  return { [`cameras.${target}_exposure`]: exposure, [`cameras.${target}_gain`]: gain };
}

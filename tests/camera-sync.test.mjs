import assert from "node:assert/strict";
import test from "node:test";
import { cameraSettings, syncCameraExposure } from "../apps/web/src/views/camera-sync.js";

const devices = [
  { kind: "camera", serialNumber: "a", model: "Intel RealSense D435I" },
  { kind: "camera", serialNumber: "b", model: "Intel RealSense D405" },
];
const settings = (overrides = {}) => cameraSettings({
  "cameras.head_serial": "a", "cameras.wrist_serial": "b", "cameras.camera_fps": 30,
  "cameras.head_exposure": 160, "cameras.head_gain": 48, "cameras.head_white_balance": 6300, "cameras.head_hue": 11,
  "cameras.wrist_exposure": 20000, "cameras.wrist_gain": 18, "cameras.wrist_white_balance": 5400, "cameras.wrist_hue": 0,
  ...overrides,
}, devices);

test("双向换算曝光时长和增益，保留两路白平衡和色相", () => {
  assert.deepEqual(syncCameraExposure(settings(), "wrist"), { "cameras.head_exposure": 200, "cameras.head_gain": 18 });
  assert.deepEqual(syncCameraExposure(settings(), "head"), { "cameras.wrist_exposure": 16000, "cameras.wrist_gain": 48 });
  const swapped = settings({ "cameras.head_serial": "b", "cameras.wrist_serial": "a", "cameras.head_exposure": 12000 });
  assert.deepEqual(syncCameraExposure(swapped, "head"), { "cameras.wrist_exposure": 120, "cameras.wrist_gain": 48 });
});

test("可从正常来源修复 High 的超长曝光，禁止同步超出帧周期的设置", () => {
  for (const value of [10000, 20000]) {
    const invalid = settings({ "cameras.head_exposure": value });
    assert.match(invalid.error, /High D435i.*30 FPS/);
    assert.throws(() => syncCameraExposure(invalid, "head"), /曝光/);
    assert.equal(syncCameraExposure(invalid, "wrist")["cameras.head_exposure"], 200);
  }
  assert.match(settings({ "cameras.camera_fps": 60 }).error, /Wrist D405.*60 FPS/);
});

test("未知或重复相机、无手动参数、增益不兼容或无法精确换算时不写入", () => {
  for (const serial of ["a", "unknown"]) {
    assert.equal(settings({ "cameras.wrist_serial": serial }).canSync, false);
  }
  assert.throws(() => syncCameraExposure(settings({ "cameras.head_exposure": null }), "head"), /填写/);
  assert.throws(() => syncCameraExposure(settings({ "cameras.head_gain": 0 }), "head"), /增益范围/);
  assert.throws(() => syncCameraExposure(settings({ "cameras.wrist_exposure": 20001 }), "wrist"), /整数倍/);
});

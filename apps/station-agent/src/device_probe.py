#!/usr/bin/env python3
import json
import math
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def result_error(message, code="HARDWARE_PROBE_FAILED"):
    return {"schemaVersion": 1, "devices": [], "error": {"code": code, "message": str(message)}}


def probe_cameras():
    try:
        import pyrealsense2 as rs
    except Exception as exc:
        return [], {"code": "REALSENSE_UNAVAILABLE", "message": str(exc)}

    try:
        context = rs.context()
        discovered = [
            (device.get_info(rs.camera_info.serial_number), device.get_info(rs.camera_info.name))
            for device in context.query_devices()
        ]
        if not discovered:
            return [], None

        try:
            frame_timeout_ms = max(100, int(os.environ.get("HTSTATION_CAMERA_FRAME_TIMEOUT_MS", "3000")))
        except ValueError:
            frame_timeout_ms = 3000

        def probe_camera(item):
            serial, model = item
            camera = {
                "id": f"realsense-{serial}",
                "kind": "camera",
                "family": "realsense",
                "model": model,
                "serialNumber": serial,
                "connected": True,
                "ready": False,
                "frameVerified": False,
            }
            pipeline = rs.pipeline()
            config = rs.config()
            config.enable_device(serial)
            config.enable_stream(rs.stream.color, 640, 480, rs.format.bgr8, 30)
            try:
                pipeline.start(config)
                frames = pipeline.wait_for_frames(frame_timeout_ms)
                color = frames.get_color_frame()
                camera["frameVerified"] = color is not None and color.get_data() is not None
                camera["ready"] = camera["frameVerified"]
            except Exception as exc:
                camera["error"] = {"code": "CAMERA_FRAME_UNAVAILABLE", "message": str(exc)}
            finally:
                try:
                    pipeline.stop()
                except Exception:
                    pass
            return camera

        # 相机之间相互独立，可以并行取首帧；机械臂/CAN 探测仍保持后续串行。
        with ThreadPoolExecutor(max_workers=min(4, len(discovered))) as executor:
            devices = list(executor.map(probe_camera, discovered))
    except Exception as exc:
        return [], {"code": "CAMERA_ENUMERATION_FAILED", "message": str(exc)}
    return devices, None


def probe_panthera(config_path, role="follower"):
    if not config_path:
        return None, {"code": "PANTHERA_CONFIG_MISSING", "message": f"未配置 Panthera {role.capitalize()}.yaml"}
    path = Path(config_path)
    if not path.is_file():
        return None, {"code": "PANTHERA_CONFIG_NOT_FOUND", "message": f"配置文件不存在：{path}"}

    sdk_scripts = os.environ.get("PANTHERA_SDK_SCRIPTS")
    if sdk_scripts and sdk_scripts not in sys.path:
        sys.path.insert(0, sdk_scripts)
    try:
        from Panthera_lib.Panthera import Panthera
    except Exception as exc:
        return None, {"code": "PANTHERA_SDK_UNAVAILABLE", "message": str(exc)}

    robot = None
    try:
        import yaml
        config = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        joint_names = config.get("kinematics", {}).get("joint_names", [])
        robot = Panthera(str(path))
        motors = robot.get_motors()
        expected = len(joint_names)
        motor_count = int(getattr(robot, "motor_count", max(0, len(motors) - 1)))
        device = {
            "id": f"panthera-{role}",
            "kind": "robot",
            "family": "panthera",
            "role": role,
            "model": "panthera-6dof",
            "connected": False,
            "ready": False,
            "motorCount": motor_count,
            "jointNames": joint_names,
        }
        try:
            robot.send_get_motor_state_cmd()
        except Exception as exc:
            device["error"] = {"code": "PANTHERA_STATE_READ_FAILED", "message": str(exc)}
        states = []
        for motor in motors[:expected]:
            state = motor.get_current_motor_state()
            states.append(state)
        valid = len(states) == expected and expected > 0 and all(
            all(math.isfinite(float(value)) and abs(float(value)) < 998 for value in (
                state.position, state.velocity, state.torque
            )) for state in states
        )
        device["connected"] = valid
        device["ready"] = valid and motor_count == expected
        if not valid:
            device["error"] = {"code": "PANTHERA_MOTOR_DISCONNECTED", "message": "未读取到有效的机械臂电机状态"}
        return device, None
    # Panthera SDK/底层 CAN 驱动有时会抛出 SystemExit；机械臂断电不应
    # 让整个探测进程退出，否则前面已经成功枚举到的相机会被一起丢弃。
    except BaseException as exc:
        return None, {"code": "PANTHERA_PROBE_FAILED", "message": str(exc)}
    finally:
        if robot is not None:
            disconnect = getattr(robot, "disconnect", None)
            if callable(disconnect):
                try:
                    disconnect()
                except Exception:
                    pass


def probe_panthera_isolated(config_path, role):
    """在独立进程中调用 Panthera，隔离底层 CAN 驱动的崩溃。"""
    command = [sys.executable, str(Path(__file__).resolve()), "--arm-only", role]
    child_env = os.environ.copy()
    if config_path:
        key = "HTSTATION_PANTHERA_FOLLOWER_CONFIG" if role == "follower" else "HTSTATION_PANTHERA_LEADER_CONFIG"
        child_env[key] = str(config_path)
    try:
        completed = subprocess.run(
            command,
            env=child_env,
            capture_output=True,
            text=True,
            timeout=max(1, int(os.environ.get("HTSTATION_ARM_PROBE_TIMEOUT_S", "12"))),
            check=False,
        )
        lines = completed.stdout.strip().splitlines() if completed.stdout.strip() else []
        for line in reversed(lines):
            try:
                payload = json.loads(line)
                if isinstance(payload, dict) and ("device" in payload or "error" in payload):
                    return payload.get("device"), payload.get("error")
            except json.JSONDecodeError:
                continue
        return None, {"code": "PANTHERA_PROBE_CRASHED", "message": f"Panthera {role} 探测进程退出（代码 {completed.returncode}）"}
    except subprocess.TimeoutExpired:
        return None, {"code": "PANTHERA_PROBE_TIMEOUT", "message": f"Panthera {role} 探测超时"}
    except Exception as exc:
        return None, {"code": "PANTHERA_PROBE_SUBPROCESS_FAILED", "message": str(exc)}


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "--arm-only":
        role = sys.argv[2]
        config_key = "HTSTATION_PANTHERA_FOLLOWER_CONFIG" if role == "follower" else "HTSTATION_PANTHERA_LEADER_CONFIG"
        device, error = probe_panthera(os.environ.get(config_key), role)
        print(json.dumps({"device": device, "error": error}, ensure_ascii=False))
        return

    devices = []
    errors = []
    camera_devices, camera_error = probe_cameras()
    devices.extend(camera_devices)
    if camera_error:
        errors.append(camera_error)
    leader_config = os.environ.get("HTSTATION_PANTHERA_LEADER_CONFIG")
    arm_jobs = [("follower", os.environ.get("HTSTATION_PANTHERA_FOLLOWER_CONFIG"))]
    if leader_config and Path(leader_config).is_file():
        arm_jobs.append(("leader", leader_config))
    with ThreadPoolExecutor(max_workers=len(arm_jobs)) as executor:
        arm_results = list(executor.map(lambda item: probe_panthera_isolated(item[1], item[0]), arm_jobs))
    follower, follower_error = arm_results[0]
    leader, leader_error = arm_results[1] if len(arm_results) > 1 else (None, None)
    if follower:
        devices.append(follower)
    if follower_error:
        errors.append(follower_error)
    if leader:
        devices.append(leader)
    if leader_error:
        errors.append(leader_error)
    robots = [device for device in devices if device["kind"] == "robot"]
    cameras = [device for device in devices if device["kind"] == "camera"]
    connected_arm_count = sum(device["connected"] for device in robots)
    ready_camera_count = sum(device["ready"] for device in cameras)
    arm_status = (
        "disconnected" if not robots or connected_arm_count == 0
        else "connected" if connected_arm_count == len(robots)
        else "partial"
    )
    output = {
        "schemaVersion": 1,
        "scannedAt": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(),
        "devices": devices,
        "summary": {
            "armCount": len(robots),
            "connectedArmCount": connected_arm_count,
            "armConnectionStatus": arm_status,
            "cameraCount": len(cameras),
            "readyCameraCount": ready_camera_count,
            "hardwareReady": bool(robots) and bool(cameras) and connected_arm_count == len(robots) and ready_camera_count == len(cameras) and not errors,
        },
    }
    if errors:
        output["errors"] = errors
    print(json.dumps(output, ensure_ascii=False))


if __name__ == "__main__":
    main()

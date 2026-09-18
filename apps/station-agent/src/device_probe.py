#!/usr/bin/env python3
import json
import math
import os
import sys
from pathlib import Path


def result_error(message, code="HARDWARE_PROBE_FAILED"):
    return {"schemaVersion": 1, "devices": [], "error": {"code": code, "message": str(message)}}


def probe_cameras():
    devices = []
    try:
        import pyrealsense2 as rs
    except Exception as exc:
        return devices, {"code": "REALSENSE_UNAVAILABLE", "message": str(exc)}

    try:
        context = rs.context()
        for device in context.query_devices():
            serial = device.get_info(rs.camera_info.serial_number)
            camera = {
                "id": f"realsense-{serial}",
                "kind": "camera",
                "family": "realsense",
                "model": device.get_info(rs.camera_info.name),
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
                frames = pipeline.wait_for_frames(3000)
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
            devices.append(camera)
    except Exception as exc:
        return devices, {"code": "CAMERA_ENUMERATION_FAILED", "message": str(exc)}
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
    except Exception as exc:
        return None, {"code": "PANTHERA_PROBE_FAILED", "message": str(exc)}
    finally:
        if robot is not None:
            disconnect = getattr(robot, "disconnect", None)
            if callable(disconnect):
                try:
                    disconnect()
                except Exception:
                    pass


def main():
    devices = []
    errors = []
    camera_devices, camera_error = probe_cameras()
    devices.extend(camera_devices)
    if camera_error:
        errors.append(camera_error)
    follower, follower_error = probe_panthera(os.environ.get("HTSTATION_PANTHERA_FOLLOWER_CONFIG"), "follower")
    leader_config = os.environ.get("HTSTATION_PANTHERA_LEADER_CONFIG")
    leader, leader_error = (probe_panthera(leader_config, "leader")
                            if leader_config and Path(leader_config).is_file()
                            else (None, None))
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

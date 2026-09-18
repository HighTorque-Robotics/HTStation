#!/usr/bin/env python3
"""统一使用 Panthera SDK 安全回放 HDF5 与 LeRobot v3 轨迹。

该入口只负责识别/读取轨迹；实际真机控制复用 Panthera SDK 中
``5_replay_hdf5_trajectory.py`` 的安全回放器。
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import yaml


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_SDK_HDF5_SCRIPT = Path("/home/sunteng/Desktop/Panthera-HT/Panthera-HT_SDK/panthera_python/scripts/5_replay_hdf5_trajectory.py")
DEFAULT_CONFIG = Path("/home/sunteng/Desktop/Panthera-HT/Panthera-HT_SDK/panthera_python/scripts/../robot_param/Follower.yaml").resolve()
DEFAULT_LEROBOT_PYTHON = Path("/home/sunteng/.conda/envs/panthera-lerobot-v061/bin/python")
GRIPPER_VELOCITY_LIMIT = 1.0
GRIPPER_ACCELERATION_LIMIT = 5.0
START_MOVE_MIN_DURATION = 5.0
CONTROL_DT = 0.01
TRACKING_ABORT_ERROR = 0.50
FEEDBACK_SETTLE_S = 0.002
STALL_GRACE_S = 1.0
STALL_WINDOW_S = 1.0
STALL_COMMAND_ERROR = 0.05
STALL_MIN_MOTION = 0.002


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trajectory", type=Path, help="HDF5 文件或 LeRobot Dataset 根目录")
    parser.add_argument("--format", choices=("auto", "hdf5", "lerobot"), default="auto")
    parser.add_argument("--episode", type=int, default=0, help="LeRobot Episode 编号（默认 0）")
    parser.add_argument("--repo-id", default=None, help="LeRobot repo_id；本地数据可使用任意 local/* ID")
    parser.add_argument("--planner-trajectory", type=Path, help="HDF5 对应的 RoboTwin PKL 规划轨迹")
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG, help="Panthera Follower.yaml")
    parser.add_argument("--sdk-hdf5-script", type=Path, default=DEFAULT_SDK_HDF5_SCRIPT)
    parser.add_argument("--lerobot-python", type=Path, default=DEFAULT_LEROBOT_PYTHON)
    parser.add_argument("--dry-run", action="store_true", help="只读取和检查轨迹，不连接机械臂")
    parser.add_argument("--yes", action="store_true", help="跳过真机回放前的 REPLAY 确认")
    parser.add_argument(
        "--speed-scale",
        type=float,
        default=1.0,
        help="安全限速后的速度倍率，范围 (0, 1]，首次真机测试建议 0.25",
    )
    return parser.parse_args()


def load_sdk_replay_module(path: Path):
    if not path.is_file():
        raise FileNotFoundError(f"SDK HDF5 回放脚本不存在：{path}")
    spec = importlib.util.spec_from_file_location("panthera_hdf5_replay", path)
    if spec is None or spec.loader is None:
        raise ImportError(f"无法加载 SDK HDF5 回放脚本：{path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


LEROBOT_READER = r'''
import json
import sys
from pathlib import Path
import pyarrow.parquet as pq

root = Path(sys.argv[1]).expanduser().resolve()
episode = int(sys.argv[2])
repo_id = sys.argv[3]
info = json.loads((root / "meta" / "info.json").read_text(encoding="utf-8"))
if str(info.get("codebase_version", "")) not in {"v3.0", "3.0"}:
    raise RuntimeError(f"不支持的 LeRobot 数据格式：{info.get('codebase_version')}")
if info.get("robot_type") != "panthera_follower":
    raise RuntimeError(f"机器人类型不是 panthera_follower：{info.get('robot_type')}")
features = info.get("features", {})
action_names = features.get("action", {}).get("names", [])
expected_names = ["joint1.pos", "joint2.pos", "joint3.pos", "joint4.pos", "joint5.pos", "joint6.pos", "gripper.pos"]
if action_names != expected_names:
    raise RuntimeError(f"LeRobot action 字段必须为 {expected_names}，实际为 {action_names}")
paths = sorted((root / "data").glob("**/*.parquet"))
if not paths:
    raise RuntimeError("LeRobot 数据集缺少 data/*.parquet")
rows = []
for path in paths:
    rows.extend(pq.read_table(path, columns=["action", "episode_index"]).to_pylist())
selected = [row["action"] for row in rows if int(row["episode_index"]) == episode]
if len(selected) < 2:
    raise RuntimeError(f"LeRobot Episode {episode} 至少需要两帧，实际为 {len(selected)} 帧")
print(json.dumps({"repoId": repo_id, "episode": episode, "fps": int(info.get("fps", 0)), "actions": selected}, ensure_ascii=False))
'''


def read_lerobot_dataset(root: Path, episode: int, python: Path, repo_id: str) -> tuple[np.ndarray, int]:
    if not root.is_dir() or not (root / "meta" / "info.json").is_file():
        raise FileNotFoundError(f"LeRobot Dataset 根目录无效：{root}")
    result = subprocess.run(
        [str(python), "-B", "-c", LEROBOT_READER, str(root), str(episode), repo_id],
        check=True,
        capture_output=True,
        text=True,
    )
    try:
        payload = json.loads(result.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError) as error:
        raise RuntimeError(f"LeRobot 数据读取器返回无效结果：{result.stdout[-500:]}") from error
    actions = np.asarray(payload["actions"], dtype=float)
    fps = int(payload["fps"])
    if actions.ndim != 2 or actions.shape[1] != 7 or fps <= 0:
        raise ValueError(f"LeRobot 轨迹形状/FPS 无效：shape={actions.shape}, fps={fps}")
    if not np.all(np.isfinite(actions)):
        raise ValueError("LeRobot action 包含 NaN 或无穷大")
    return actions, fps


def load_acceleration_limits(config_path: Path) -> np.ndarray:
    with config_path.open("r", encoding="utf-8") as file:
        config = yaml.safe_load(file)
    limits = np.asarray(config["robot"]["acceleration_limits"], dtype=float)
    if limits.shape != (6,) or np.any(limits <= 0):
        raise ValueError("Follower.yaml 中的关节加速度限制无效")
    return limits


def validate_lerobot_trajectory(actions: np.ndarray, replay, config_path: Path):
    positions = actions[:, :6]
    gripper = actions[:, 6]
    lower, upper, velocity_limits = replay.load_joint_limits(config_path)
    replay.validate_position_limits(positions, lower, upper)
    if np.any(gripper < -1e-6) or np.any(gripper > 2.0 + 1e-6):
        raise ValueError(f"LeRobot gripper.pos 超出 [0, 2] rad：[{gripper.min():.6f}, {gripper.max():.6f}]")
    step_peak = np.max(np.abs(np.diff(actions, axis=0)), axis=0)
    if np.any(step_peak[:6] > 0.10) or step_peak[6] > 0.35:
        raise ValueError(f"LeRobot 轨迹存在不连续跳变，单帧最大变化为 {step_peak} rad")
    return positions, np.clip(gripper, 0.0, 2.0), velocity_limits


def prepare_lerobot_trajectory(
    actions: np.ndarray,
    fps: int,
    velocity_limits: np.ndarray,
    acceleration_limits: np.ndarray,
    speed_scale: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, float, float]:
    if not 0 < speed_scale <= 1:
        raise ValueError("--speed-scale 必须在 (0, 1] 范围内")
    positions = actions[:, :6]
    gripper = actions[:, 6]
    source_dt = 1.0 / fps
    source_velocity = np.gradient(positions, source_dt, axis=0)
    source_acceleration = np.gradient(source_velocity, source_dt, axis=0)
    gripper_velocity = np.gradient(gripper, source_dt)
    gripper_acceleration = np.gradient(gripper_velocity, source_dt)
    velocity_ratio = float(np.max(np.abs(source_velocity) / velocity_limits[None, :]))
    acceleration_ratio = float(np.max(np.abs(source_acceleration) / acceleration_limits[None, :]))
    gripper_velocity_ratio = float(np.max(np.abs(gripper_velocity)) / GRIPPER_VELOCITY_LIMIT)
    gripper_acceleration_ratio = float(np.max(np.abs(gripper_acceleration)) / GRIPPER_ACCELERATION_LIMIT)
    limit_scale = max(
        1.0,
        velocity_ratio,
        acceleration_ratio**0.5,
        gripper_velocity_ratio,
        gripper_acceleration_ratio**0.5,
    )
    time_scale = limit_scale / speed_scale
    playback_dt = source_dt * time_scale
    playback_velocity = np.gradient(positions, playback_dt, axis=0)
    return positions.copy(), gripper.copy(), playback_velocity, playback_dt, time_scale


def print_lerobot_preflight(
    actions: np.ndarray,
    fps: int,
    playback_velocity: np.ndarray,
    playback_dt: float,
    time_scale: float,
    velocity_limits: np.ndarray,
    acceleration_limits: np.ndarray,
) -> None:
    acceleration = np.gradient(playback_velocity, playback_dt, axis=0)
    print(f"LeRobot Episode 帧数：{len(actions)}")
    print(f"LeRobot 原始时长：{(len(actions) - 1) / fps:.3f} s，FPS：{fps}")
    print(f"安全回放时长：{(len(actions) - 1) * playback_dt:.3f} s，时间倍率：{time_scale:.3f}x")
    print(f"安全回放关节速度峰值：{np.max(np.abs(playback_velocity), axis=0)} rad/s")
    print(f"配置速度限幅：{velocity_limits} rad/s")
    print(f"安全回放关节加速度峰值：{np.max(np.abs(acceleration), axis=0)} rad/s²")
    print(f"配置加速度限幅：{acceleration_limits} rad/s²")
    print("回放执行将先以 100 Hz 连续插值移动到第一帧，再按安全时间轴发送动作并安全回零。")


def resolve_planner_path(trajectory: Path, explicit: Path | None) -> Path:
    if explicit is not None:
        return explicit.expanduser().resolve()
    candidates = [
        trajectory.with_suffix(".pkl"),
        trajectory.parent.parent / "_traj_data" / trajectory.with_suffix(".pkl").name,
    ]
    return next((path for path in candidates if path.is_file()), candidates[0])


def _send_joint_command(robot, position, velocity, max_torque, gripper_position, replay):
    if not robot.Joint_Pos_Vel(position, velocity, max_torque, iswait=False):
        raise RuntimeError("关节控制命令被 SDK 拒绝")
    replay.command_gripper_mit(robot, float(gripper_position))


def _stop_robot(robot) -> None:
    try:
        robot.set_stop()
    except Exception as stop_error:
        print(f"电机停止命令失败：{stop_error}", file=sys.stderr)


def _read_joint_feedback(robot, *, refresh: bool = True) -> np.ndarray:
    if refresh:
        robot.send_get_motor_state_cmd()
        robot.motor_send_cmd()
        time.sleep(FEEDBACK_SETTLE_S)
    current = np.asarray(robot.get_current_pos(), dtype=float)
    if current.shape != (robot.motor_count,) or not np.all(np.isfinite(current)):
        raise RuntimeError(f"无法获得有效关节反馈：{current}")
    return current


def _start_move_duration(robot, start: np.ndarray, target: np.ndarray) -> tuple[float, float, float]:
    duration = START_MOVE_MIN_DURATION
    speed_limits = np.minimum(np.asarray(robot.velocity_limits, dtype=float), 0.5)
    acceleration_limits = np.asarray(robot.acceleration_limits, dtype=float)
    if speed_limits.shape != start.shape or acceleration_limits.shape != start.shape:
        raise RuntimeError("机器人速度/加速度限制与关节数不匹配")
    while True:
        samples = [
            robot.septic_interpolation(start, target, duration, float(elapsed))
            for elapsed in np.linspace(0.0, duration, 201)
        ]
        peak_speed = float(np.max(np.abs(np.asarray([sample[1] for sample in samples])) / speed_limits))
        peak_acceleration = float(
            np.max(np.abs(np.asarray([sample[2] for sample in samples])) / acceleration_limits)
        )
        if peak_speed <= 1.0 + 1e-9 and peak_acceleration <= 1.0 + 1e-9:
            return duration, peak_speed, peak_acceleration
        duration *= max(1.05, peak_speed, peak_acceleration**0.5)
        if duration > 60.0:
            raise RuntimeError("无法在 60 秒内生成满足限速的起点插值轨迹")


def _feedback_stalled(
    actual: np.ndarray,
    commanded: np.ndarray,
    anchor: np.ndarray,
) -> bool:
    command_error = float(np.max(np.abs(commanded - actual)))
    feedback_motion = float(np.max(np.abs(actual - anchor)))
    return command_error > STALL_COMMAND_ERROR and feedback_motion < STALL_MIN_MOTION


def move_to_start_continuously(robot, target, gripper_target, max_torque, replay):
    start = _read_joint_feedback(robot)
    target = np.asarray(target, dtype=float)
    duration, speed_ratio, acceleration_ratio = _start_move_duration(robot, start, target)
    print(
        f"机械臂连续插值移动到轨迹起点，预计 {duration:.1f} 秒，"
        f"速度/加速度限幅占比 {speed_ratio:.0%}/{acceleration_ratio:.0%}..."
    )
    started = time.perf_counter()
    feedback_anchor = start.copy()
    anchor_time = started
    last_print = started
    while True:
        now = time.perf_counter()
        elapsed = now - started
        position, velocity, _ = robot.septic_interpolation(start, target, duration, elapsed)
        _send_joint_command(robot, position, velocity, max_torque, gripper_target, replay)
        actual = _read_joint_feedback(robot)
        error = float(np.max(np.abs(actual - target)))
        if now - last_print >= 0.5:
            print(f"  起点移动 {min(elapsed / duration, 1.0) * 100:5.1f}%，反馈误差 {error:.3f} rad")
            last_print = now
        if elapsed >= duration and error <= 0.05:
            print("已确认机械臂到达轨迹起点。")
            return
        if elapsed >= duration + 10.0:
            raise RuntimeError(f"起点移动超时，反馈误差 {error:.3f} rad")
        if elapsed >= STALL_GRACE_S and now - anchor_time >= STALL_WINDOW_S:
            if _feedback_stalled(actual, position, feedback_anchor):
                raise RuntimeError(
                    f"起点移动期间关节反馈持续 {STALL_WINDOW_S:.1f} 秒无进展，"
                    f"当前指令误差 {np.max(np.abs(position - actual)):.3f} rad，已停止发送"
                )
            feedback_anchor = actual.copy()
            anchor_time = now
        time.sleep(max(0.0, CONTROL_DT - (time.perf_counter() - now)))


def play_trajectory_safely(joint_pos, joint_velocity, gripper_pos, playback_dt, robot, replay):
    if robot.motor_count != 6:
        raise RuntimeError(f"期望发现 6 个机械臂电机，实际为 {robot.motor_count}")
    max_torque = replay.MAX_TORQUE.tolist()
    try:
        replay.move_gripper_to_start_mit(robot, float(gripper_pos[0]))
        move_to_start_continuously(robot, joint_pos[0], gripper_pos[0], max_torque, replay)
        print("开始安全回放...")
        started = time.perf_counter()
        total_duration = (len(joint_pos) - 1) * playback_dt
        feedback_anchor = _read_joint_feedback(robot)
        anchor_time = started
        while True:
            cycle_started = time.perf_counter()
            elapsed = min(cycle_started - started, total_duration)
            frame_position = elapsed / playback_dt
            lower_index = min(int(frame_position), len(joint_pos) - 1)
            upper_index = min(lower_index + 1, len(joint_pos) - 1)
            fraction = frame_position - lower_index
            target = (1.0 - fraction) * joint_pos[lower_index] + fraction * joint_pos[upper_index]
            velocity = (1.0 - fraction) * joint_velocity[lower_index] + fraction * joint_velocity[upper_index]
            gripper_target = (
                (1.0 - fraction) * gripper_pos[lower_index]
                + fraction * gripper_pos[upper_index]
            )
            _send_joint_command(robot, target, velocity, max_torque, gripper_target, replay)
            actual = _read_joint_feedback(robot)
            error = float(np.max(np.abs(actual - target)))
            if error > TRACKING_ABORT_ERROR:
                raise RuntimeError(
                    f"回放时间 {elapsed:.3f} 秒跟踪误差 {error:.3f} rad，已中止"
                )
            if cycle_started - anchor_time >= STALL_WINDOW_S:
                if _feedback_stalled(actual, target, feedback_anchor):
                    raise RuntimeError(
                        f"回放期间关节反馈持续 {STALL_WINDOW_S:.1f} 秒无进展，已停止发送"
                    )
                feedback_anchor = actual.copy()
                anchor_time = cycle_started
            if elapsed >= total_duration:
                break
            time.sleep(max(0.0, CONTROL_DT - (time.perf_counter() - cycle_started)))
        print("轨迹发送完成，开始安全回零...")
        replay.return_to_zero(robot, max_torque)
    except BaseException:
        _stop_robot(robot)
        print("回放中断，已发送电机停止命令；异常情况下不自动回零。", file=sys.stderr)
        raise


def main() -> int:
    args = parse_args()
    trajectory = args.trajectory.expanduser().resolve()
    replay = load_sdk_replay_module(args.sdk_hdf5_script.expanduser().resolve())
    if args.format == "auto":
        fmt = "hdf5" if trajectory.is_file() and trajectory.suffix.lower() in {".hdf5", ".h5"} else "lerobot"
    else:
        fmt = args.format

    if fmt == "hdf5":
        source_pos, source_gripper = replay.load_hdf5_trajectory(trajectory)
        planner_path = resolve_planner_path(trajectory, args.planner_trajectory)
        planner_pos, planner_velocity, segment_offsets = replay.load_planner_trajectory(planner_path)
        matched_velocity, *_ = replay.match_planner_velocities(source_pos, planner_pos, planner_velocity, segment_offsets)
        lower, upper, _ = replay.load_joint_limits(args.config.expanduser().resolve())
        playback_pos, playback_gripper, playback_velocity, playback_dt, _ = replay.prepare_original_trajectory(
            source_pos, matched_velocity, source_gripper, lower, upper
        )
        playback_gripper = replay.map_gripper_to_radians(playback_gripper)
        print(f"HDF5 轨迹检查通过：{trajectory}")
    else:
        repo_id = args.repo_id or f"local/{trajectory.name}"
        actions, fps = read_lerobot_dataset(trajectory, args.episode, args.lerobot_python.expanduser().resolve(), repo_id)
        config_path = args.config.expanduser().resolve()
        positions, gripper, velocity_limits = validate_lerobot_trajectory(actions, replay, config_path)
        acceleration_limits = load_acceleration_limits(config_path)
        playback_pos, playback_gripper, playback_velocity, playback_dt, time_scale = prepare_lerobot_trajectory(
            actions, fps, velocity_limits, acceleration_limits, args.speed_scale
        )
        print_lerobot_preflight(
            actions, fps, playback_velocity, playback_dt, time_scale,
            velocity_limits, acceleration_limits,
        )

    if args.dry_run:
        print("dry-run 完成：未连接机械臂，未发送任何电机命令。")
        return 0
    if not args.yes and input("确认现场安全后输入 REPLAY 开始真机回放：").strip() != "REPLAY":
        print("未收到 REPLAY，已取消；未连接机械臂。")
        return 0

    from Panthera_lib import Panthera

    robot = Panthera(str(args.config.expanduser().resolve()))
    try:
        play_trajectory_safely(
            playback_pos,
            playback_velocity,
            playback_gripper,
            playback_dt,
            robot,
            replay,
        )
    finally:
        _stop_robot(robot)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (FileNotFoundError, ImportError, RuntimeError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        print(f"错误：{error}", file=sys.stderr)
        raise SystemExit(1)

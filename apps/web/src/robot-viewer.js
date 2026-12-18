import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import URDFLoader from "urdf-loader";

const URDF_URL = "/models/panthera-ht-v1.1.0/panthera_ht_v1_1_0.urdf";
const URDF_PACKAGES = {
  "Panthera-HT_description_V1.1.0": "/models/panthera-ht-v1.1.0",
};
const GRIPPER_MAX_OFFSET = 0.041;

// V1.1.0 URDF 夹爪原点位于张开位置（L=+0.041m, R=-0.041m），闭合向中心移动 0.041m：
// 数据中的 gripper.pos ∈ [0, 2]（0=闭合, 2=全开）。
const gripperCloseShift = (value) => {
  const openOffset = Math.max(0, Math.min(GRIPPER_MAX_OFFSET, Number(value) * (GRIPPER_MAX_OFFSET / 2)));
  return GRIPPER_MAX_OFFSET - openOffset;
};

const sharedGltfLoader = new GLTFLoader();
const glbSceneCache = new Map();

const loadGlbScene = (path) => {
  if (!glbSceneCache.has(path)) {
    const promise = new Promise((resolve, reject) => {
      sharedGltfLoader.load(
        path,
        (gltf) => {
          gltf.scene.traverse((child) => {
            if (child.isMesh) {
              child.castShadow = false;
              child.receiveShadow = false;
            }
          });
          resolve(gltf.scene);
        },
        undefined,
        (error) => {
          glbSceneCache.delete(path);
          reject(error);
        },
      );
    });
    glbSceneCache.set(path, promise);
  }
  return glbSceneCache.get(path);
};

const loadRobotModel = () => new Promise((resolveRobot, rejectRobot) => {
  const manager = new THREE.LoadingManager();
  const loader = new URDFLoader(manager);
  loader.packages = URDF_PACKAGES;
  loader.loadMeshCb = (path, meshManager, material, done) => {
    if (/\.(glb|gltf)$/i.test(path)) {
      meshManager.itemStart(path);
      loadGlbScene(path).then(
        (scene) => {
          done(scene.clone(true));
          meshManager.itemEnd(path);
        },
        (error) => {
          done(null, error);
          meshManager.itemError(path);
          meshManager.itemEnd(path);
        },
      );
      return;
    }
    loader.defaultMeshLoader(path, meshManager, material, done);
  };

  let parsedRobot = null;
  let allLoaded = false;
  let settled = false;
  const finish = () => {
    if (settled || !parsedRobot || !allLoaded) return;
    settled = true;
    resolveRobot(parsedRobot);
  };

  manager.onLoad = () => {
    allLoaded = true;
    finish();
  };
  loader.load(
    URDF_URL,
    (robot) => {
      parsedRobot = robot;
      finish();
    },
    undefined,
    (error) => {
      if (settled) return;
      settled = true;
      rejectRobot(error);
    },
  );
});

const createViewerBackground = () => {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 256;
  const context = canvas.getContext("2d");
  const gradient = context.createLinearGradient(0, 0, 0, canvas.height);
  gradient.addColorStop(0, "#1d2530");
  gradient.addColorStop(1, "#0f141c");
  context.fillStyle = gradient;
  context.fillRect(0, 0, canvas.width, canvas.height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
};

export const createPantheraViewer = async (container) => {
  const scene = new THREE.Scene();
  const backgroundTexture = createViewerBackground();
  scene.background = backgroundTexture;
  const camera = new THREE.PerspectiveCamera(42, 1, 0.01, 20);
  camera.position.set(0.75, 0.55, 0.55);
  const isSoftwareRenderer = (() => {
    try {
      const probe = document.createElement("canvas");
      const gl = probe.getContext("webgl2") || probe.getContext("webgl");
      if (!gl) return false;
      const debugExt = gl.getExtension("WEBGL_debug_renderer_info");
      const info = String(debugExt ? gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || "");
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      return /swiftshader|llvmpipe|software|basic render/i.test(info);
    } catch {
      return false;
    }
  })();
  const renderer = new THREE.WebGLRenderer({
    antialias: !isSoftwareRenderer,
    alpha: false,
    powerPreference: "high-performance",
  });
  renderer.setPixelRatio(isSoftwareRenderer ? 0.75 : Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  container.replaceChildren(renderer.domElement);

  // 为高金属度（metalness=0.85）的加工银色与缎面黑 GLB 提供 Studio 环境反射。
  const pmremGenerator = new THREE.PMREMGenerator(renderer);
  const roomEnv = new RoomEnvironment();
  const envTarget = pmremGenerator.fromScene(roomEnv, 0.04);
  roomEnv.dispose();
  scene.environment = envTarget.texture;

  scene.add(new THREE.HemisphereLight(0xf1f5f9, 0x334155, 1.1));
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.9);
  keyLight.position.set(2.2, 2.8, 2.6);
  scene.add(keyLight);
  const rimLight = new THREE.DirectionalLight(0xcbd5e1, 0.9);
  rimLight.position.set(-2.0, 1.4, -2.2);
  scene.add(rimLight);
  const grid = new THREE.GridHelper(1.6, 24, 0x3b4a5c, 0x222c38);
  scene.add(grid);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.target.set(0, 0, 0.25);
  let needsRender = true;
  let lastRenderAt = 0;
  const minFrameMs = isSoftwareRenderer ? 160 : 0;
  controls.addEventListener("change", () => {
    needsRender = true;
  });

  let leftRobot = null;
  let rightRobot = null;
  const robotGroup = new THREE.Group();
  let trajectoryLine = null;
  let trajectoryMarker = null;
  let animationFrame = null;
  let lastAnimationAt = performance.now();
  let currentJointValues = {};
  let targetJointValues = {};
  let smoothJoints = false;
  let poseFitPending = true;
  const resize = () => {
    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (leftRobot) fitView();
    needsRender = true;
  };
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  resize();

  [leftRobot, rightRobot] = await Promise.all([loadRobotModel(), loadRobotModel()]);
  for (const robot of [leftRobot, rightRobot]) {
    // Match RoboTwin's world convention: the exported URDF is z-up, while
    // the viewer is y-up; the RoboTwin root pose adds a 90 degree z rotation.
    robot.rotation.set(-Math.PI / 2, 0, Math.PI / 2);
    robot.traverse((object) => {
      if (object.isMesh) {
        object.castShadow = false;
        object.receiveShadow = false;
        if (isSoftwareRenderer) {
          const baseColor = object.material?.color?.clone?.() || new THREE.Color(0x687277);
          object.material = new THREE.MeshLambertMaterial({ color: baseColor });
        }
      }
    });
    robotGroup.add(robot);
  }
  rightRobot.visible = false;
  scene.add(robotGroup);
  const trajectoryMaterial = new THREE.LineBasicMaterial({ color: 0x57e5ae, transparent: true, opacity: 0.9 });
  const markerMaterial = new THREE.MeshBasicMaterial({ color: 0xffc857 });
  trajectoryMarker = new THREE.Mesh(new THREE.SphereGeometry(0.018, 16, 10), markerMaterial);
  trajectoryMarker.visible = false;
  scene.add(trajectoryMarker);
  const bounds = new THREE.Box3();
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();
  const viewDirection = new THREE.Vector3(1, 0.62, 1).normalize();
  let fitDistance = 1;
  const fitView = () => {
    bounds.setFromObject(rightRobot?.visible ? robotGroup : leftRobot);
    bounds.getCenter(center);
    bounds.getSize(size);
    const sphere = bounds.getBoundingSphere(new THREE.Sphere());
    const verticalFov = THREE.MathUtils.degToRad(camera.fov);
    const horizontalFov = 2 * Math.atan(Math.tan(verticalFov / 2) * Math.max(camera.aspect, 0.1));
    fitDistance = Math.max(
      sphere.radius / Math.tan(verticalFov / 2),
      sphere.radius / Math.tan(horizontalFov / 2),
      0.5,
    ) * 1.5;
    grid.position.y = bounds.min.y - 0.002;
    const gridSpan = Math.max(size.x, size.z, 1.6) * 1.5;
    grid.scale.setScalar(gridSpan / 1.6);
    controls.target.copy(center);
    camera.position.copy(center).addScaledVector(viewDirection, fitDistance);
    camera.near = Math.max(0.005, fitDistance / 100);
    camera.far = Math.max(20, fitDistance * 20);
    camera.updateProjectionMatrix();
    controls.update();
  };
  fitView();

  const applyArmJointValues = (robot, joints, prefix = "") => {
    if (!robot) return;
    for (let index = 1; index <= 6; index += 1) {
      const value = joints[`${prefix}joint${index}`];
      if (Number.isFinite(value)) robot.setJointValue(`joint${index}`, value);
    }
    const gripper = joints[`${prefix}gripper`];
    if (Number.isFinite(gripper)) {
      const closeShift = gripperCloseShift(gripper);
      robot.setJointValue("gripper_L_joint", -closeShift);
      robot.setJointValue("gripper_R_joint", closeShift);
    }
  };

  const applyJointValues = (joints) => {
    applyArmJointValues(leftRobot, joints, "left.");
    applyArmJointValues(rightRobot, joints, "right.");
    applyArmJointValues(leftRobot, joints);
  };

  const normalizeJointValues = (joints = {}) => {
    const values = {};
    for (const arm of ["left", "right"]) {
      for (let index = 1; index <= 6; index += 1) {
        const value = Number(joints[`${arm}.joint${index}.pos`]);
        if (Number.isFinite(value)) values[`${arm}.joint${index}`] = value;
      }
      const gripper = Number(joints[`${arm}.gripper.pos`] ?? joints[`${arm}.joint7.pos`]);
      if (Number.isFinite(gripper)) values[`${arm}.gripper`] = gripper;
    }
    for (let index = 1; index <= 6; index += 1) {
      const value = Number(joints[`joint${index}.pos`]);
      if (Number.isFinite(value)) values[`joint${index}`] = value;
    }
    const gripper = Number(joints["gripper.pos"] ?? joints["joint7.pos"]);
    if (Number.isFinite(gripper)) values.gripper = gripper;
    if (Object.keys(values).some((name) => name.startsWith("right."))) rightRobot.visible = true;
    const dual = rightRobot.visible;
    leftRobot.position.x = dual ? -0.30 : 0;
    rightRobot.position.x = dual ? 0.30 : 0;
    return values;
  };

  const animate = () => {
    const now = performance.now();
    const deltaSeconds = Math.min(0.1, Math.max(0, (now - lastAnimationAt) / 1000));
    lastAnimationAt = now;
    if (smoothJoints && Object.keys(targetJointValues).length) {
      const alpha = 1 - Math.exp(-18 * deltaSeconds);
      const next = { ...currentJointValues };
      let moving = false;
      for (const [name, target] of Object.entries(targetJointValues)) {
        const current = Number.isFinite(next[name]) ? next[name] : target;
        const updated = current + (target - current) * alpha;
        if (Math.abs(target - updated) > 1e-4) {
          next[name] = updated;
          moving = true;
        } else {
          next[name] = target;
        }
      }
      currentJointValues = next;
      applyJointValues(next);
      needsRender = true;
      if (!moving) smoothJoints = false;
    }
    controls.update();
    if (needsRender && now - lastRenderAt >= minFrameMs) {
      renderer.render(scene, camera);
      lastRenderAt = now;
      needsRender = false;
    }
    animationFrame = requestAnimationFrame(animate);
  };
  animate();

  return {
    setJoints(joints = {}, { smooth = false } = {}) {
      if (!leftRobot) return;
      const values = normalizeJointValues(joints);
      let changed = false;
      for (const [name, value] of Object.entries(values)) {
        if (!Number.isFinite(targetJointValues[name]) || Math.abs(targetJointValues[name] - value) > 1e-3) {
          changed = true;
          break;
        }
      }
      if (!changed && !poseFitPending) return;
      if (smooth) {
        targetJointValues = { ...targetJointValues, ...values };
        if (!Object.keys(currentJointValues).length) currentJointValues = { ...targetJointValues };
        if (poseFitPending) applyJointValues(currentJointValues);
        smoothJoints = true;
      } else {
        currentJointValues = { ...currentJointValues, ...values };
        targetJointValues = { ...targetJointValues, ...values };
        smoothJoints = false;
        applyJointValues(currentJointValues);
      }
      if (poseFitPending && Object.keys(values).length) {
        poseFitPending = false;
        robotGroup.updateMatrixWorld(true);
        fitView();
      }
      needsRender = true;
    },
    setTrajectory(points = []) {
      trajectoryLine?.geometry?.dispose?.();
      if (trajectoryLine) scene.remove(trajectoryLine);
      const vectors = points.map((point) => new THREE.Vector3(Number(point.x) || 0, Number(point.y) || 0, Number(point.z) || 0)).filter((point) => point.length() > 0);
      if (vectors.length < 2) {
        trajectoryLine = null;
        trajectoryMarker.visible = false;
        return;
      }
      trajectoryLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints(vectors), trajectoryMaterial);
      scene.add(trajectoryLine);
      trajectoryMarker.visible = true;
      trajectoryMarker.position.copy(vectors[0]);
      needsRender = true;
    },
    setFrame(frame = 0) {
      if (!trajectoryLine?.geometry?.attributes?.position) return;
      const positions = trajectoryLine.geometry.attributes.position;
      const index = Math.max(0, Math.min(positions.count - 1, Number(frame) || 0));
      trajectoryMarker.visible = true;
      trajectoryMarker.position.set(positions.getX(index), positions.getY(index), positions.getZ(index));
      needsRender = true;
    },
    resetView() {
      poseFitPending = false;
      fitView();
      needsRender = true;
    },
    dispose() {
      observer.disconnect();
      if (animationFrame) cancelAnimationFrame(animationFrame);
      controls.dispose();
      envTarget.dispose();
      pmremGenerator.dispose();
      renderer.dispose();
      leftRobot = null;
      rightRobot = null;
      trajectoryLine?.geometry?.dispose?.();
      trajectoryMaterial.dispose();
      markerMaterial.dispose();
      backgroundTexture.dispose();
      container.replaceChildren();
    },
  };
};

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import URDFLoader from "urdf-loader";

const gripperPosition = (value) => Math.max(0, Math.min(0.04, Number(value) * 0.02));

export const createPantheraViewer = async (container) => {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x07100d);
  const camera = new THREE.PerspectiveCamera(42, 1, 0.01, 20);
  camera.position.set(0.75, 0.55, 0.55);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  container.replaceChildren(renderer.domElement);

  scene.add(new THREE.HemisphereLight(0xd8fff1, 0x142019, 2.2));
  const keyLight = new THREE.DirectionalLight(0xffffff, 2.4);
  keyLight.position.set(2, 2, 3);
  scene.add(keyLight);
  const grid = new THREE.GridHelper(1.6, 24, 0x2a6b56, 0x16382d);
  scene.add(grid);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.target.set(0, 0, 0.25);

  let robot = null;
  let animationFrame = null;
  const resize = () => {
    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  resize();

  const loader = new URDFLoader();
  robot = await new Promise((resolveRobot, rejectRobot) => {
    loader.load("/models/panthera-6dof/panthera_6dof.urdf", resolveRobot, undefined, rejectRobot);
  });
  robot.rotation.x = -Math.PI / 2;
  robot.traverse((object) => {
    if (object.isMesh) {
      object.castShadow = false;
      object.receiveShadow = false;
      object.material = object.material?.clone?.() || object.material;
      if (object.material) {
        object.material.color.setHex(0x87938f);
        object.material.roughness = 0.58;
        object.material.metalness = 0.22;
      }
    }
  });
  scene.add(robot);
  const bounds = new THREE.Box3().setFromObject(robot);
  const center = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  const radius = Math.max(size.x, size.y, size.z, 0.5);
  grid.position.y = bounds.min.y - 0.002;
  controls.target.copy(center);
  camera.position.set(center.x + radius * 1.45, center.y + radius * 0.85, center.z + radius * 1.45);
  camera.near = Math.max(0.005, radius / 100);
  camera.far = radius * 20;
  camera.updateProjectionMatrix();

  const animate = () => {
    controls.update();
    renderer.render(scene, camera);
    animationFrame = requestAnimationFrame(animate);
  };
  animate();

  return {
    setJoints(joints = {}) {
      if (!robot) return;
      for (let index = 1; index <= 6; index += 1) {
        const value = joints[`joint${index}.pos`];
        if (Number.isFinite(Number(value))) robot.setJointValue(`joint${index}`, Number(value));
      }
      const gripper = joints["gripper.pos"] ?? joints["joint7.pos"];
      if (Number.isFinite(Number(gripper))) robot.setJointValue("gripper_L_joint", gripperPosition(gripper));
    },
    resetView() {
      camera.position.set(center.x + radius * 1.45, center.y + radius * 0.85, center.z + radius * 1.45);
      controls.target.copy(center);
      controls.update();
    },
    dispose() {
      observer.disconnect();
      if (animationFrame) cancelAnimationFrame(animationFrame);
      controls.dispose();
      renderer.dispose();
      container.replaceChildren();
    },
  };
};

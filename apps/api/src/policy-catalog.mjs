const imageFeature = /^observation\.images\./;

const supportedLerobotFormats = ["lerobot-v2.1", "lerobot-v3"];

const policies = [
  {
    id: "lerobot_v21",
    label: "LeRobot v2.1",
    lerobotPolicy: "lerobot-v2.1",
    description: "通用 LeRobot v2.1 格式（兼容 OpenPi / FluxVLA / ACT / Diffusion / SmolVLA）",
    requirements: { format: "lerobot-v2.1", formats: supportedLerobotFormats, features: ["action", "observation.state"], image: true, tasks: false },
  },
  {
    id: "act",
    label: "ACT",
    lerobotPolicy: "act",
    description: "Action Chunking with Transformer",
    requirements: { format: "lerobot-v2.1", formats: supportedLerobotFormats, features: ["action", "observation.state"], image: true, tasks: false },
  },
  {
    id: "diffusion",
    label: "Diffusion",
    lerobotPolicy: "diffusion",
    description: "Diffusion Policy",
    requirements: { format: "lerobot-v2.1", formats: supportedLerobotFormats, features: ["action", "observation.state"], image: true, tasks: false },
  },
  {
    id: "smolvla",
    label: "SmolVLA",
    lerobotPolicy: "smolvla",
    description: "SmolVLA vision-language-action policy",
    requirements: { format: "lerobot-v2.1", formats: supportedLerobotFormats, features: ["action", "observation.state"], image: true, tasks: true },
  },
  {
    id: "pi0",
    label: "π0",
    lerobotPolicy: "pi0",
    description: "π0 flow-matching VLA policy",
    requirements: { format: "lerobot-v2.1", formats: supportedLerobotFormats, features: ["action", "observation.state"], image: true, tasks: true },
  },
  {
    id: "pi05",
    label: "π0.5",
    lerobotPolicy: "pi05",
    description: "π0.5 vision-language-action policy",
    requirements: { format: "lerobot-v2.1", formats: supportedLerobotFormats, features: ["action", "observation.state"], image: true, tasks: true },
  },
  {
    id: "pi0_fast",
    label: "π0_fast",
    lerobotPolicy: "pi0_fast",
    description: "π0 FAST action-token policy",
    requirements: { format: "lerobot-v2.1", formats: supportedLerobotFormats, features: ["action", "observation.state"], image: true, tasks: true },
  },
];

const byId = new Map(policies.map((policy) => [policy.id, policy]));

export const listPolicies = () => policies.map((policy) => structuredClone(policy));

export const getPolicy = (id) => {
  const policy = byId.get(String(id || "").trim());
  return policy ? structuredClone(policy) : null;
};

export const policyFeatureNames = (info = {}) => Object.keys(info?.features || {});

export const checkPolicyRequirements = (policyId, { format = null, info = {}, files = [] } = {}) => {
  const policy = getPolicy(policyId);
  if (!policy) {
    return { status: "unsupported", code: "POLICY_NOT_SUPPORTED", message: `当前版本未登记策略：${policyId}`, missing: [], warnings: [] };
  }
  const featureNames = policyFeatureNames(info);
  const filePaths = files.map((file) => typeof file === "string" ? file : file.path).filter(Boolean);
  const missing = [];
  const warnings = [];
  const allowedFormats = policy.requirements.formats || [policy.requirements.format];
  if (!allowedFormats.includes(format)) missing.push(`数据格式 ${policy.requirements.format}`);
  for (const feature of policy.requirements.features) {
    if (!featureNames.includes(feature)) missing.push(`特征 ${feature}`);
  }
  if (policy.requirements.image && !featureNames.some((feature) => imageFeature.test(feature))) {
    missing.push("至少一路 observation.images.* 图像特征");
  }
  if (format === "lerobot-v2.1") {
    if (!filePaths.some((path) => /(?:^|\/)meta\/episodes\.jsonl$/.test(path))) {
      missing.push("meta/episodes.jsonl");
    }
    if (!filePaths.some((path) => /(?:^|\/)meta\/episodes_stats\.jsonl$/.test(path))) {
      missing.push("meta/episodes_stats.jsonl");
    }
    if (policy.requirements.tasks && !filePaths.some((path) => /(?:^|\/)meta\/tasks\.jsonl$/.test(path))) {
      missing.push("meta/tasks.jsonl 任务文本文件");
    }
  } else if (policy.requirements.tasks && !filePaths.some((path) => /(?:^|\/)meta\/tasks\.(?:parquet|jsonl)$/.test(path))) {
    missing.push("meta/tasks.parquet 任务文本文件");
  }
  if (!filePaths.some((path) => /(?:^|\/)meta\/info\.json$/.test(path))) {
    missing.push("meta/info.json");
  }
  if (featureNames.some((feature) => /point.?cloud|pointcloud/i.test(feature))) {
    warnings.push("检测到点云特征，但当前策略不会使用点云输入");
  }
  return {
    status: missing.length ? "unsupported" : "compatible",
    code: missing.length ? "MISSING_POLICY_DATA" : null,
    message: missing.length ? `当前数据不能转换为 ${policy.label}` : `当前数据满足 ${policy.label} 的基础数据契约`,
    missing,
    warnings,
    policy,
    detectedFeatures: featureNames,
  };
};

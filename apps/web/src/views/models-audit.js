import { api } from "../api.js";
import { state } from "../state.js";
import { auditStatusLabel, closeModal, escapeHtml, icon, openModal, showToast } from "../ui-helpers.js";

const applySelectedCheckpoint = (form, selectedPath, meta = null) => {
  if (!form || !selectedPath) return;
  const pathInput = form.querySelector("input[name=checkpointPath]");
  if (pathInput) pathInput.value = meta?.suggestedCheckpointPath || selectedPath;
  const nameInput = form.querySelector("input[name=name]");
  if (nameInput && !nameInput.value.trim() && meta?.suggestedName) {
    nameInput.value = meta.suggestedName;
  }
  const stepInput = form.querySelector("input[name=checkpointStep]");
  if (stepInput && !stepInput.value.trim() && Number.isInteger(meta?.suggestedStep)) {
    stepInput.value = String(meta.suggestedStep);
  }
  const frameworkSelect = form.querySelector("select[name=framework]");
  if (frameworkSelect && meta?.suggestedFramework) {
    frameworkSelect.value = meta.suggestedFramework;
  }
  frameworkSelect?.dispatchEvent(new Event("change"));
  for (const key of ["modelConfig", "normStatsPath"]) {
    const suggestion = meta?.suggestedFluxvlaSpec?.[key];
    form.elements[key].placeholder = suggestion || (key === "modelConfig" ? "config.py" : "dataset_statistics.json");
  }
  const hint = form.querySelector("[data-checkpoint-detect-hint]");
  if (hint) {
    if (meta?.detected) {
      hint.className = "checkpoint-detect-hint ok";
      hint.textContent = `已识别权重目录：${meta.markers.join(" · ")}${meta.policyType ? `（策略：${meta.policyType}）` : ""}`;
    } else {
      hint.className = "checkpoint-detect-hint";
      hint.textContent = "已选择目录（未检测到 config.json / safetensors / norm_stats.json，若为远端或自定义格式可直接登记）";
    }
  }
};

export const renderModelsAuditPage = () => {
  const modelAssets = state.modelAssets || [];
  const audits = state.modelAudits || [];
  const canManage = ["admin", "operator"].includes(state.currentUser?.role);
  const frozenAlertCount = audits.reduce((sum, item) => sum + Number(item.frozenViolations || 0), 0);

  return `<div class="training-page">
    <div class="page-heading training-page-heading">
      <div><span class="eyebrow">MODEL REGISTRY & AUDIT</span><h1>模型资产与权重审计</h1><p>登记外部训练集群产出的 Checkpoint，绑定数据集血缘并核验模块级 Weight Diff / 导出 Parity。</p></div>
      <div class="page-heading-actions"><button class="secondary-button" data-overview-route="eval">${icon("activity")}进入评测与 DAgger</button></div>
    </div>
    <section class="metrics training-overview" aria-label="模型资产概览">
      <article><span class="metric-icon green">${icon("flask")}</span><div><small>已登记模型</small><strong>${modelAssets.length}</strong></div><span class="trend">Checkpoint</span></article>
      <article><span class="metric-icon cyan">${icon("activity")}</span><div><small>权重审计报告</small><strong>${audits.length}</strong></div><span class="trend cyan">Weight Diff</span></article>
      <article><span class="metric-icon orange">${icon("layers")}</span><div><small>冻结层告警</small><strong>${frozenAlertCount}</strong></div><span class="trend">SigLIP / Backbone</span></article>
    </section>

    <section class="panel training-list-panel">
      <div class="panel-heading"><div><span>模型资产与血缘</span><small>支持 FluxVLA / LeRobot / OpenPI 外部训练权重登记</small></div></div>
      ${modelAssets.length ? `<div class="table-wrap"><table class="training-table"><thead><tr><th>模型版本 / 路径</th><th>框架 / 策略</th><th>基座与步数</th><th>审计状态</th><th>登记时间</th><th>操作</th></tr></thead><tbody>${modelAssets.map((asset) => `<tr><td><strong>${escapeHtml(asset.name)}</strong><small>${escapeHtml(asset.purpose || asset.taskName || asset.checkpointPath || "--")}</small><small>${escapeHtml(asset.id)}</small></td><td><span class="training-model-tag">${escapeHtml(asset.lineage?.framework || asset.lerobotPolicy || asset.strategy || "--")}</span></td><td><strong>${escapeHtml(asset.lineage?.baseModel || "--")}</strong><small>${asset.lineage?.checkpointStep ? `Step ${asset.lineage.checkpointStep}` : escapeHtml(asset.datasetName || asset.datasetId || "--")}</small></td><td><span class="training-status ${asset.auditStatus === "passed" ? "completed" : asset.auditStatus === "failed" ? "failed" : "queued"}"><i></i>${escapeHtml(auditStatusLabel(asset.auditStatus))}</span></td><td>${escapeHtml(asset.createdAt ? new Date(asset.createdAt).toLocaleString("zh-CN", { hour12: false }) : "--")}</td><td>${asset.status === "ready" ? `<button class="table-action" data-open-cockpit="${escapeHtml(asset.id)}">去推理执行舱</button>` : ""}${canManage ? `<button class="table-action danger" data-model-delete="${escapeHtml(asset.id)}">${icon("trash")}删除</button>` : ""}</td></tr>`).join("")}</tbody></table></div>` : `<div class="training-empty"><span>${icon("layers")}</span><h2>暂无已登记模型</h2><p>可通过下方表单选择本地权重目录或填写远端 URI，也可以通过训练机 CLI 自动上报。</p></div>`}
    </section>

    ${canManage ? `<section class="panel training-list-panel">
      <div class="panel-heading"><div><span>登记外部模型资产</span><small>支持直接选择本机目录、浏览文件系统或填写远端 URI，自动识别 Checkpoint 信息</small></div></div>
      <form id="model-register-form" class="training-form">
        <label>
          <span>权重路径 / URI</span>
          <div class="path-picker-row">
            <input name="checkpointPath" placeholder="点击右侧按钮选择电脑上的权重目录，或输入远端 URI（如 s3://...）" required />
            <button type="button" class="secondary-button" data-pick-checkpoint-dir>${icon("archive")}选择本地目录</button>
            <button type="button" class="ghost-button" data-browse-checkpoint-dir>${icon("search")}浏览目录</button>
          </div>
          <small class="checkpoint-detect-hint" data-checkpoint-detect-hint>选择目录后会自动检测 config.json / safetensors / norm_stats.json 并尝试填充名称、框架和步数。</small>
        </label>
        <div class="training-params-grid">
          <label><span>模型名称</span><input name="name" placeholder="例如：pi05-fruit-20k" required /></label>
          <label><span>训练框架</span><select name="framework"><option value="fluxvla">FluxVLA</option><option value="lerobot">LeRobot</option><option value="openpi">OpenPI</option><option value="other">其他</option></select></label>
          <label><span>策略 / 基座模型</span><input name="baseModel" placeholder="例如：pi05_base" /></label>
          <label><span>Checkpoint 步数</span><input name="checkpointStep" type="number" min="0" placeholder="例如：20000" /></label>
        </div>
        <div data-fluxvla-fields>
          <label><span>部署 Profile (YAML)</span><input name="profile" list="fluxvla-profiles" placeholder="deploy/configs/openpi_panthera_15000_async.yaml" /></label>
          <datalist id="fluxvla-profiles">${["openpi_panthera_15000_async_kernel", "openpi_panthera_15000_async", "lingbot_v2_panthera_30k_local", "openpi_panthera_15000_dagger"].map((name) => `<option value="deploy/configs/${name}.yaml"></option>`).join("")}</datalist>
          <details data-fluxvla-overrides><summary>高级参数覆盖（可选，留空则完全跟随 YAML Profile）</summary><div class="training-params-grid">
            <label><span>模型类型（policy.model）</span><input name="modelClass" list="fluxvla-model-classes" placeholder="自动识别" /></label>
            <datalist id="fluxvla-model-classes"><option value="PI05FlowMatchingRTCInference"></option><option value="PI05FlowMatchingInference"></option><option value="LingBotVLAInference"></option></datalist>
            <label><span>默认 RTC VJP</span><select name="defaultRtcUseVjp"><option value="">使用 Profile</option><option value="true">开启</option><option value="false">关闭</option></select></label>
            <label><span>模型配置</span><input name="modelConfig" placeholder="config.py" /></label>
            <label><span>归一化统计量</span><input name="normStatsPath" placeholder="dataset_statistics.json" /></label>
            <label><span>Tokenizer 目录</span><input name="tokenizerRoot" /></label>
            <label><span>Kernel 后端</span><select name="kernelBackend"><option value="">跟随 YAML</option>${["cublas", "triton_legacy", "fp8", "fp8_prefill", "mxfp8", "nvfp4"].map((name) => `<option value="${name}">${name}</option>`).join("")}</select></label>
            <label><span>推理服务位置</span><select name="serveMode"><option value="">跟随 YAML / 平台默认</option><option value="remote_tcp">远程推理（TCP）</option><option value="local_ipc">本机推理（IPC）</option></select></label>
            <label><span>TCP 推理地址（可选）</span><input name="endpoint" placeholder="tcp://gpu-host:15550" /></label>
          </div></details>
        </div>
        <label><span>用途说明</span><input name="purpose" placeholder="例如：水果抓放 18 组 Sim+Real 混合微调" /></label>
        <footer><button type="submit" class="primary-button">${icon("plus")}登记模型</button></footer>
      </form>
    </section>` : ""}

    ${audits.length ? `<section class="panel training-list-panel">
      <div class="panel-heading"><div><span>权重审计报告</span><small>模块级漂移与导出一致性检查摘要</small></div></div>
      <div class="table-wrap"><table class="training-table"><thead><tr><th>报告 ID</th><th>模型 ID</th><th>基座</th><th>冻结层违规</th><th>告警数</th><th>状态</th></tr></thead><tbody>${audits.map((audit) => `<tr><td><strong>${escapeHtml(audit.id)}</strong></td><td>${escapeHtml(audit.modelId)}</td><td>${escapeHtml(audit.baseModel || "--")}</td><td>${audit.frozenViolations || 0}</td><td>${audit.alertCount || 0}</td><td><span class="training-status ${audit.status === "passed" ? "completed" : audit.status === "failed" ? "failed" : "queued"}"><i></i>${escapeHtml(auditStatusLabel(audit.status))}</span></td></tr>`).join("")}</tbody></table></div>
    </section>` : ""}

    <div class="modal-backdrop hidden" id="dir-browser-modal" role="dialog" aria-modal="true" aria-label="浏览权重目录">
      <section class="modal dir-browser-modal">
        <header>
          <div><span class="eyebrow">CHECKPOINT BROWSER</span><h2>选择权重目录</h2><p>浏览本机目录并定位包含 config.json / safetensors / norm_stats.json 的 Checkpoint 文件夹。</p></div>
          <button type="button" class="modal-close" data-close="dir-browser-modal">${icon("x")}</button>
        </header>
        <div class="dir-browser-body">
          <div class="dir-browser-shortcuts" data-dir-shortcuts></div>
          <div class="dir-browser-bar">
            <button type="button" class="ghost-button" data-dir-up disabled>${icon("chevron")}上级目录</button>
            <input type="text" data-dir-path-input placeholder="/home/..." />
            <button type="button" class="secondary-button" data-dir-go>跳转</button>
          </div>
          <div class="dir-browser-status" data-dir-status></div>
          <div class="dir-browser-list" data-dir-list></div>
        </div>
        <footer>
          <span class="dir-browser-selected" data-dir-current>当前目录：--</span>
          <div class="dir-browser-footer-actions">
            <button type="button" class="secondary-button" data-close="dir-browser-modal">取消</button>
            <button type="button" class="primary-button" data-dir-confirm>${icon("plus")}选择此目录</button>
          </div>
        </footer>
      </section>
    </div>
  </div>`;
};

export const bindModelsAuditEvents = ({ refreshData, navigateToView }) => {
  document.querySelectorAll("[data-open-cockpit]").forEach((button) => button.onclick = () => {
    sessionStorage.setItem(`htstation.explicitDeploymentModel.${state.currentUser.id}`, button.dataset.openCockpit);
    navigateToView("eval");
  });
  const form = document.querySelector("#model-register-form");
  if (form && state.currentUser) {
    api.getFluxvlaProfiles().catch(() => ({ profiles: [] })).then(({ profiles }) => {
      const list = form.querySelector("#fluxvla-profiles");
      const paths = new Set([...list.options].map((item) => item.value));
      for (const { profile } of profiles) {
        if (!paths.has(profile)) list.append(new Option("", profile));
        paths.add(profile);
      }
    });
  }
  form?.elements.framework.addEventListener("change", () => {
    form.querySelector("[data-fluxvla-fields]").hidden = form.elements.framework.value !== "fluxvla";
  });
  let currentBrowseData = null;

  const renderBrowseListing = (data) => {
    currentBrowseData = data;
    const shortcutsEl = document.querySelector("[data-dir-shortcuts]");
    const pathInput = document.querySelector("[data-dir-path-input]");
    const upButton = document.querySelector("[data-dir-up]");
    const statusEl = document.querySelector("[data-dir-status]");
    const listEl = document.querySelector("[data-dir-list]");
    const currentEl = document.querySelector("[data-dir-current]");
    if (!listEl) return;

    if (shortcutsEl) {
      shortcutsEl.innerHTML = (data.shortcuts || []).map((item) => `<button type="button" class="dir-shortcut-chip" data-dir-jump="${escapeHtml(item.path)}">${escapeHtml(item.label)}</button>`).join("");
      shortcutsEl.querySelectorAll("[data-dir-jump]").forEach((btn) => btn.addEventListener("click", () => void loadDirectory(btn.dataset.dirJump)));
    }
    if (pathInput) pathInput.value = data.path || "";
    if (upButton) {
      upButton.disabled = !data.parent;
      upButton.dataset.parentPath = data.parent || "";
    }
    if (currentEl) currentEl.textContent = `当前目录：${data.path || "--"}`;
    if (statusEl) {
      if (data.checkpointMeta?.detected) {
        statusEl.className = "dir-browser-status ok";
        statusEl.textContent = `当前目录包含权重标记：${data.checkpointMeta.markers.join(" · ")}，可直接点击右下角「选择此目录」`;
      } else {
        statusEl.className = "dir-browser-status";
        statusEl.textContent = `共 ${data.directories?.length || 0} 个子目录${data.files?.length ? `，${data.files.length} 个权重相关文件` : ""}。双击或点击进入子目录。`;
      }
    }

    const dirRows = (data.directories || []).map((entry) => `<button type="button" class="dir-browser-item ${entry.isCheckpoint ? "is-checkpoint" : ""}" data-dir-open="${escapeHtml(entry.path)}"><span class="dir-browser-item-main">${icon("archive")}<strong>${escapeHtml(entry.name)}</strong></span>${entry.isCheckpoint ? `<span class="dir-checkpoint-badge">Checkpoint · ${escapeHtml(entry.markers.slice(0, 2).join(", "))}</span>` : `<span class="dir-browser-chevron">${icon("chevron")}</span>`}</button>`).join("");
    const fileRows = (data.files || []).map((entry) => `<div class="dir-browser-file">${icon("layers")}<span>${escapeHtml(entry.name)}</span></div>`).join("");
    listEl.innerHTML = (dirRows || fileRows)
      ? `${dirRows}${fileRows}`
      : `<div class="dir-browser-empty">当前目录为空或无可浏览子目录</div>`;

    listEl.querySelectorAll("[data-dir-open]").forEach((btn) => btn.addEventListener("click", () => void loadDirectory(btn.dataset.dirOpen)));
  };

  const loadDirectory = async (targetPath = "") => {
    const listEl = document.querySelector("[data-dir-list]");
    if (listEl) listEl.innerHTML = `<div class="dir-browser-empty">正在读取目录…</div>`;
    try {
      const data = await api.browseLocalDirectory(targetPath);
      renderBrowseListing(data);
    } catch (error) {
      if (listEl) listEl.innerHTML = `<div class="dir-browser-empty">读取失败：${escapeHtml(error.message)}</div>`;
    }
  };

  const openDirectoryBrowser = async (initialPath = "") => {
    openModal("dir-browser-modal");
    await loadDirectory(initialPath);
  };

  document.querySelector("[data-browse-checkpoint-dir]")?.addEventListener("click", () => {
    const existing = form?.querySelector("input[name=checkpointPath]")?.value?.trim() || "";
    void openDirectoryBrowser(existing.startsWith("/") || existing.startsWith("~") ? existing : "");
  });

  document.querySelector("[data-pick-checkpoint-dir]")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    const existing = form?.querySelector("input[name=checkpointPath]")?.value?.trim() || "";
    const initialPath = existing.startsWith("/") || existing.startsWith("~") ? existing : "";
    button.disabled = true;
    try {
      const result = await api.pickLocalDirectory({ initialPath, title: "选择模型权重目录" });
      if (result?.cancelled) return;
      if (result?.path) {
        applySelectedCheckpoint(form, result.path, result.checkpointMeta);
        showToast("已选择本地权重目录");
      }
    } catch {
      // 原生文件选择器不可用时（如远端或无桌面环境），自动降级打开内置目录浏览器。
      await openDirectoryBrowser(initialPath);
    } finally {
      button.disabled = false;
    }
  });

  document.querySelector("[data-dir-up]")?.addEventListener("click", (event) => {
    const parent = event.currentTarget.dataset.parentPath;
    if (parent) void loadDirectory(parent);
  });

  document.querySelector("[data-dir-go]")?.addEventListener("click", () => {
    const path = document.querySelector("[data-dir-path-input]")?.value?.trim() || "";
    void loadDirectory(path);
  });

  document.querySelector("[data-dir-path-input]")?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void loadDirectory(event.currentTarget.value.trim());
  });

  document.querySelector("[data-dir-confirm]")?.addEventListener("click", () => {
    if (!currentBrowseData?.path) return;
    applySelectedCheckpoint(form, currentBrowseData.path, currentBrowseData.checkpointMeta);
    closeModal("dir-browser-modal");
    showToast("已填入权重目录");
  });

  document.querySelectorAll("[data-model-delete]").forEach((button) => button.addEventListener("click", async () => {
    const modelId = button.dataset.modelDelete;
    if (!modelId || !window.confirm("确认删除这个模型资产？若为本地权重目录会先移入回收目录。")) return;
    button.disabled = true;
    try {
      await api.deleteModel(modelId);
      await refreshData({ silent: true, forceRender: true });
      showToast("模型资产已删除");
    } catch (error) {
      showToast(`删除模型资产失败：${error.message}`);
      button.disabled = false;
    }
  }));

  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const submit = form.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const stepValue = String(data.get("checkpointStep") || "").trim();
      const flux = data.get("framework") === "fluxvla";
      const fields = ["profile", "modelClass", "modelConfig", "tokenizerRoot", "kernelBackend", "serveMode", "endpoint"];
      const statistics = String(data.get("normStatsPath") || "").trim() || null;
      const created = await api.registerModel({
        name: String(data.get("name") || "").trim(),
        checkpointPath: String(data.get("checkpointPath") || "").trim(),
        purpose: String(data.get("purpose") || "").trim(),
        storageMode: "external",
        ...(flux && { executor: "fluxvla", fluxvlaSpec: {
          ...Object.fromEntries(fields.map((name) => [name, String(data.get(name) || "").trim() || null])), statistics,
          defaultRtcUseVjp: data.get("defaultRtcUseVjp") ? data.get("defaultRtcUseVjp") === "true" : null,
        } }),
        lineage: {
          ...(flux && { normStatsPath: statistics }),
          framework: String(data.get("framework") || "fluxvla"),
          baseModel: String(data.get("baseModel") || "").trim() || null,
          checkpointStep: stepValue ? Number(stepValue) : null,
        },
      });
      await refreshData({ silent: true, forceRender: true });
      showToast(`模型 ${created.id} 已登记`);
    } catch (error) {
      showToast(`登记模型失败：${error.message}`);
      submit.disabled = false;
    }
  });
};

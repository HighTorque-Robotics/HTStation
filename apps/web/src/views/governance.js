import { state } from "../state.js";
import {
  deviceLabel,
  escapeHtml,
  formatSessionTime,
  icon,
  roleLabel,
} from "../ui-helpers.js";

export const renderCatalogSettingsPage = () => {
  if (state.currentUser?.role !== "admin") {
    return `<div class="panel empty-task"><span>${icon("settings")}</span><h2>无权访问采集配置</h2><p>只有管理员可以修改采集方式、仿真场景和任务配置。</p></div>`;
  }
  const tasks = state.catalog.collection?.tasks || [];
  return `
    <div class="page-heading"><div><span class="eyebrow">COLLECTION CATALOG</span><h1>采集配置</h1><p>维护 RoboTwin 仿真场景与任务配置（支持工位自动同步并保留手动覆盖）。</p></div><button class="primary-button" id="save-catalog">${icon("archive")}保存配置</button></div>
    <form id="catalog-form" class="catalog-editor">
      <section class="panel settings-panel"><div class="panel-heading"><div><span>仿真场景与任务配置</span><small>每个场景至少保留一个任务配置</small></div><button type="button" class="ghost-button" id="add-catalog-task">${icon("plus")}新增场景</button></div><div id="catalog-tasks" class="catalog-tasks">${tasks.map((task, index) => `<div class="catalog-task-row" data-task-index="${index}"><label><span>场景标识</span><input data-task-name value="${escapeHtml(task.taskName)}" required /></label><label><span>场景名称</span><input data-task-label value="${escapeHtml(task.label)}" required /></label><label><span>任务配置（逗号分隔）</span><input data-task-configs value="${escapeHtml(task.configs.join(","))}" required /></label><button type="button" class="danger-button" data-remove-catalog-task>删除</button></div>`).join("")}</div></section>
    </form>
  `;
};

export const renderAccountManagementPage = () => {
  if (state.currentUser?.role !== "admin") {
    return `<div class="panel empty-task"><span>${icon("user")}</span><h2>无权访问账户管理</h2><p>只有管理员可以处理注册申请和用户状态。</p></div>`;
  }
  const pendingRequests = state.registrationRequests.filter((item) => item.status === "pending");
  const statusText = { active: "正常", disabled: "已停用", pending: "待审核", rejected: "已拒绝" };
  return `
    <div class="page-heading"><div><span class="eyebrow">SYSTEM GOVERNANCE</span><h1>系统治理与账户管理</h1><p>处理注册申请，维护用户角色、在线会话和账户状态；工位在登录会话中自动匹配。</p></div><button class="ghost-button" id="refresh-accounts">${icon("activity")}刷新</button></div>
    <div class="settings-grid">
      <section class="panel settings-panel settings-sessions-panel">
        <div class="panel-heading"><div><span>在线会话</span><small>${state.sessions.length} 个登录终端 · 用于确认谁从哪台电脑访问平台</small></div></div>
        <div class="settings-list">${state.sessions.length ? state.sessions.map((session) => {
          const station = state.stations.find((item) => item.id === session.stationId);
          const location = station ? `${station.name} · ${station.id}` : "管理终端 · 未绑定工位";
          return `<div class="user-row session-row"><div><strong>${escapeHtml(session.displayName || session.username)} · ${escapeHtml(deviceLabel(session.deviceType))}</strong><small>${escapeHtml(session.username)} · IP ${escapeHtml(session.loginIp || "未知")} · 登录于 ${escapeHtml(formatSessionTime(session.createdAt))}</small></div><span class="session-location">${escapeHtml(location)}</span><span class="status-pill active"><i></i>在线</span></div>`;
        }).join("") : `<div class="settings-empty"><span>${icon("monitor")}</span><strong>暂无在线会话</strong><small>用户登录后会显示设备、IP 和当前工位。</small></div>`}</div>
      </section>
      <section class="panel settings-panel settings-accounts-panel">
        <div class="panel-heading"><div><span>注册申请</span><small>${pendingRequests.length} 个待审核</small></div></div>
        <div class="settings-list">${pendingRequests.length ? pendingRequests.map((item) => `<div class="registration-row" data-request-id="${escapeHtml(item.id)}"><div><strong>${escapeHtml(item.displayName)}</strong><small>${escapeHtml(item.username)} · ${escapeHtml(item.createdAt)}</small></div><select data-review-role aria-label="审核角色"><option value="viewer">查看者</option><option value="operator">操作员</option><option value="admin">管理员</option></select><button class="secondary-button" data-review="approve">通过</button><button class="danger-button" data-review="reject">拒绝</button></div>`).join("") : `<div class="settings-empty"><span>${icon("user")}</span><strong>暂无待审核申请</strong><small>新用户提交注册后会显示在这里。</small></div>`}</div>
      </section>
      <section class="panel settings-panel settings-accounts-panel">
        <div class="panel-heading"><div><span>用户账户</span><small>角色和状态由服务端数据库管理</small></div></div>
        <div class="settings-list">${state.users.length ? state.users.map((user) => `<div class="user-row" data-user-manage-id="${escapeHtml(user.id)}" data-user-role="${escapeHtml(user.role)}"><div><strong>${escapeHtml(user.displayName || user.username)}</strong><small>${escapeHtml(user.username)} · ${escapeHtml(roleLabel(user.role))} · ${user.role === "operator" ? "工位由登录会话自动匹配" : "不绑定固定工位"}</small></div><span class="status-pill ${user.status}"><i></i>${statusText[user.status] || user.status}</span>${user.role === "admin" ? "" : `<button class="ghost-button" data-user-status="${escapeHtml(user.id)}" data-status="${user.status === "disabled" ? "active" : "disabled"}">${user.status === "disabled" ? "启用" : "停用"}</button>`}</div>`).join("") : `<div class="settings-empty"><span>${icon("user")}</span><strong>暂无账户</strong><small>账户数据由服务端返回。</small></div>`}</div>
      </section>
    </div>
  `;
};

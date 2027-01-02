// 设备 Worker 的「工作区根目录」设置：下拉选择默认 / 自定义 / 关闭，自定义时可直接输入或从建议里选。
// 保存后由设备守护在本机校验并写入 workers.json 的 workspace_root。
import { api } from "../api.js";
import { isEn, tr } from "../i18n.js";
import { getAgentById } from "../state.js";
import { escapeHtml, formatRelativeTime, showToast } from "../utils.js";

const CODE_TEXT_ZH = {
  invalid_request: "请求格式不正确",
  invalid_path: "路径格式不合法",
  missing_path: "请填写目录路径",
  env_var_forbidden: "路径不能含环境变量",
  relative_path_forbidden: "路径必须是绝对路径或以 ~/ 开头，且不能含 ..",
  path_not_found: "目录不存在",
  path_not_directory: "不是目录",
  path_inaccessible: "目录不可访问",
  path_realpath_failed: "无法解析目录真实路径",
  trailing_symlink_forbidden: "目录是符号链接，已拒绝",
  root_forbidden: "不能使用文件系统根目录",
  home_forbidden: "不能使用用户主目录本身，请选其下的子目录",
  t3_trusted_override: "该电脑存在 T3 可信清单，它优先于根目录",
  write_failed: "写入本机 workers.json 失败",
  remote_edit_disabled: "该电脑未开启远程修改",
  worker_not_found: "找不到该 Worker",
};
const CODE_TEXT_EN = {
  invalid_request: "Invalid request format",
  invalid_path: "Invalid directory path",
  missing_path: "Please enter a directory path",
  env_var_forbidden: "Environment variables are not allowed in the path",
  relative_path_forbidden: "Path must be absolute or start with ~/ and cannot contain ..",
  path_not_found: "Directory does not exist",
  path_not_directory: "Path is not a directory",
  path_inaccessible: "Directory is not accessible",
  path_realpath_failed: "Could not resolve the real directory path",
  trailing_symlink_forbidden: "Symlink directories are not allowed",
  root_forbidden: "Filesystem root cannot be used",
  home_forbidden: "Home directory itself cannot be used — choose a subfolder instead",
  t3_trusted_override: "A T3 trusted folders list exists on this device and takes precedence",
  write_failed: "Failed to write local workers.json",
  remote_edit_disabled: "Remote editing is disabled on this device",
  worker_not_found: "Worker not found",
};
const codeText = (c) => (isEn() ? CODE_TEXT_EN[c] : CODE_TEXT_ZH[c]) || c || tr("未知原因", "Unknown error");

const TRUSTED_TEXT_ZH = {
  list: "该电脑存在 T3 可信清单（trusted-folders.json），派单可用的目录以清单为准，这里设置的根目录不生效。",
  empty: "该电脑的 T3 可信清单是空的，工作区已关闭，这里设置的根目录不生效。",
  fail_closed: "该电脑的 T3 可信清单不可用或全部无效，工作区已按安全策略关闭，这里设置的根目录不生效。",
};
const TRUSTED_TEXT_EN = {
  list: "A T3 trusted list (trusted-folders.json) exists on this device and controls allowed directories, overriding this workspace root.",
  empty: "The T3 trusted list on this device is empty, so workspaces are disabled and this root has no effect.",
  fail_closed: "The T3 trusted list on this device is unreadable or invalid; workspaces are disabled by fail-closed policy and this root has no effect.",
};
const trustedText = (k) => {
  const map = isEn() ? TRUSTED_TEXT_EN : TRUSTED_TEXT_ZH;
  return map[k] || map.fail_closed;
};

export function isWorkspaceRootAgent(agent) {
  return agent?.kind === "device-worker" && Boolean(agent?.metadata?.workspace_state);
}

function summarizeApplied(a) {
  if (!a) return "";
  const en = isEn();
  const when = formatRelativeTime(a.at);
  if (a.ok) return en ? `Last updated (${when}): active` : `最近一次修改（${when}）：已生效`;
  return en
    ? `Last updated (${when}): <span style="color:var(--danger)">not applied</span> · ${escapeHtml(codeText(a.code))}`
    : `最近一次修改（${when}）：<span style="color:var(--danger)">未生效</span> · ${escapeHtml(codeText(a.code))}`;
}

export function renderWorkspaceRootSection(agent) {
  const en = isEn();
  const state = agent.metadata.workspace_state;
  const remoteEdit = agent.metadata.workspace_edit?.remote_edit === true;
  const overridden = Boolean(state.trusted_override);
  const canEdit = remoteEdit && !overridden;
  const disabled = canEdit ? "" : "disabled";
  const mode = state.root_mode || "default";
  const customValue = mode === "custom" ? state.configured_path || state.root_path || "" : state.root_path || "";
  const defaultLabel = mode === "default" && state.root_path
    ? en
      ? `System default (${state.root_path})`
      : `系统默认（${state.root_path}）`
    : tr("系统默认（文稿目录）", "System default (Documents)");
  const names = agent.workspaces || [];
  const opt = (v, label) => `<option value="${v}" ${mode === v ? "selected" : ""}>${escapeHtml(label)}</option>`;

  return `
    <div class="section-header" style="margin-top:22px">
      <h3 style="margin:0;font-size:14px">${tr("工作区根目录", "Workspace Root")}</h3>
      <button type="button" class="btn btn-ghost btn-sm" id="ws-root-refresh" style="padding:1px 6px;font-size:11px;height:auto">${tr("刷新", "Refresh")}</button>
    </div>
    <div class="card" style="padding:12px;background:var(--bg)" id="ws-root-box">
      <div class="muted" style="font-size:12px;margin-bottom:8px">${tr("派单时可以指定这个目录下的一级文件夹作为工作目录。", "When dispatching tasks, you can pick any top-level subfolder inside this directory as the workspace.")}</div>
      ${overridden ? `<div class="muted" style="font-size:12px;margin-bottom:8px">${escapeHtml(trustedText(state.trusted_override))}</div>` : ""}
      ${
        !remoteEdit
          ? `<div class="muted" style="font-size:12px;margin-bottom:8px">${
              en
                ? `On legacy devices without local grant locking, add <span class="mono">AH_REMOTE_DEVICE_SETTINGS=1</span> (or legacy <span class="mono">AH_REMOTE_WORKSPACE_EDIT=1</span>) to app.env in that device's config directory (no restart needed; enabled by default for legacy unlocked local Hub devices). Grant-locked devices manage folders locally via <span class="mono">ah ui</span>.`
                : `仅未启用本机授权锁定的传统设备支持在该电脑配置目录的 app.env 里加入 <span class="mono">AH_REMOTE_DEVICE_SETTINGS=1</span>（兼容旧键 <span class="mono">AH_REMOTE_WORKSPACE_EDIT=1</span>），保存后无需重启（未锁定的传统本机 Hub 设备默认开启）；启用本机授权锁定的设备请在本地 <span class="mono">ah ui</span> 管理。`
            }</div>`
          : ""
      }
      <div class="stack-sm">
        <select id="ws-root-mode" ${disabled}>
          ${opt("default", defaultLabel)}
          ${opt("custom", tr("自定义目录…", "Custom directory…"))}
          ${opt("disabled", tr("关闭工作区", "Disable workspaces"))}
        </select>
        <input type="text" id="ws-root-path" list="ws-root-suggest" value="${escapeHtml(customValue)}"
          placeholder="${tr("/Users/you/Downloads/agent-icons 或 ~/Projects", "/Users/you/Projects or ~/Projects")}" ${disabled}
          style="${mode === "custom" ? "" : "display:none"}" />
        <datalist id="ws-root-suggest">${(state.suggestions || []).map((p) => `<option value="${escapeHtml(p)}"></option>`).join("")}</datalist>
      </div>
      <details style="margin-top:10px;font-size:12px">
        <summary class="muted" style="cursor:pointer">${
          mode === "disabled"
            ? tr("工作区已关闭", "Workspaces disabled")
            : state.root_path
              ? en
                ? `${names.length} selectable ${names.length === 1 ? "folder" : "folders"}`
                : `当前可选 ${names.length} 个文件夹`
              : tr("目录不存在或不可读，当前没有可选文件夹", "Directory missing or unreadable — no folders available")
        }</summary>
        ${names.length ? `<div class="muted" style="margin-top:6px;line-height:1.7">${names.map(escapeHtml).join(en ? ", " : "、")}</div>` : ""}
      </details>
      <div class="row-between" style="margin-top:12px;gap:8px">
        <div class="muted" style="font-size:11px" id="ws-root-status">${summarizeApplied(agent.metadata.workspace_edit?.applied)}</div>
        <button type="button" class="btn btn-primary btn-sm" id="ws-root-save" disabled>${tr("保存根目录", "Save root")}</button>
      </div>
    </div>
  `;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function bindWorkspaceRoot(root, agent, refreshFn, rerender) {
  const box = root.querySelector("#ws-root-box");
  if (!box) return;
  const modeEl = box.querySelector("#ws-root-mode");
  const pathEl = box.querySelector("#ws-root-path");
  const saveBtn = box.querySelector("#ws-root-save");
  const statusEl = box.querySelector("#ws-root-status");
  const state = agent.metadata.workspace_state;
  const initial = { mode: modeEl.value, path: modeEl.value === "custom" ? pathEl.value.trim() : "" };
  const current = () => ({ mode: modeEl.value, path: modeEl.value === "custom" ? pathEl.value.trim() : "" });
  const sync = () => {
    pathEl.style.display = modeEl.value === "custom" ? "" : "none";
    const c = current();
    saveBtn.disabled = modeEl.disabled || (c.mode === initial.mode && c.path === initial.path) || (c.mode === "custom" && !c.path);
  };
  modeEl.addEventListener("change", () => {
    // 切到自定义时带上当前生效的目录，方便在原路径上微调
    if (modeEl.value === "custom" && !pathEl.value.trim()) pathEl.value = state.root_path || "";
    sync();
    if (modeEl.value === "custom") pathEl.focus();
  });
  pathEl.addEventListener("input", sync);

  root.querySelector("#ws-root-refresh")?.addEventListener("click", async (e) => {
    e.currentTarget.disabled = true;
    try {
      await api.refreshDeviceCapabilities(agent.device_id, { workerKey: agent.worker_key });
      showToast(tr("已请求刷新，几秒后自动更新", "Refresh requested; updating in a few seconds"));
      await sleep(1500);
      await refreshFn();
      rerender();
    } catch (err) {
      showToast(err.message, true);
      e.currentTarget.disabled = false;
    }
  });

  saveBtn.addEventListener("click", async () => {
    const c = current();
    if (c.mode === "disabled" && !confirm(tr("关闭后，带工作区的派单都会被拒绝。确定继续？", "Once disabled, tasks specifying a workspace will be rejected. Continue?"))) return;
    saveBtn.disabled = true;
    try {
      const { request_id: requestId } = await api.setWorkspaceRoot(agent.device_id, agent.worker_key, c.mode === "custom" ? c : { mode: c.mode });
      statusEl.textContent = tr("已提交，等待设备确认……", "Submitted, waiting for device confirmation…");
      for (let i = 0; i < 40; i++) {
        await sleep(1500);
        await refreshFn();
        const applied = getAgentById(agent.id)?.metadata?.workspace_edit?.applied;
        if (applied?.request_id === requestId) {
          showToast(
            applied.ok
              ? tr("工作区根目录已生效", "Workspace root updated")
              : isEn()
                ? `Not applied: ${codeText(applied.code)}`
                : `未生效：${codeText(applied.code)}`,
            !applied.ok
          );
          rerender();
          return;
        }
      }
      statusEl.textContent = tr("设备暂未确认（可能刚离线）。设备恢复后请点「刷新」查看实际状态。", "No confirmation from device yet (it may have gone offline). Click Refresh once it's back online.");
      sync();
    } catch (err) {
      showToast(err.message, true);
      statusEl.textContent = "";
      sync();
    }
  });
}

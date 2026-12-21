// 设备 Worker 的「工作区根目录」设置：下拉选择默认 / 自定义 / 关闭，自定义时可直接输入或从建议里选。
// 保存后由设备守护在本机校验并写入 workers.json 的 workspace_root。
import { api } from "../api.js";
import { getAgentById } from "../state.js";
import { escapeHtml, formatRelativeTime, showToast } from "../utils.js";

const CODE_TEXT = {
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
const codeText = (c) => CODE_TEXT[c] || c || "未知原因";

const TRUSTED_TEXT = {
  list: "该电脑存在 T3 可信清单（trusted-folders.json），派单可用的目录以清单为准，这里设置的根目录不生效。",
  empty: "该电脑的 T3 可信清单是空的，工作区已关闭，这里设置的根目录不生效。",
  fail_closed: "该电脑的 T3 可信清单不可用或全部无效，工作区已按安全策略关闭，这里设置的根目录不生效。",
};

export function isWorkspaceRootAgent(agent) {
  return agent?.kind === "device-worker" && Boolean(agent?.metadata?.workspace_state);
}

function summarizeApplied(a) {
  if (!a) return "";
  const when = formatRelativeTime(a.at);
  if (a.ok) return `最近一次修改（${when}）：已生效`;
  return `最近一次修改（${when}）：<span style="color:var(--danger)">未生效</span> · ${escapeHtml(codeText(a.code))}`;
}

export function renderWorkspaceRootSection(agent) {
  const state = agent.metadata.workspace_state;
  const remoteEdit = agent.metadata.workspace_edit?.remote_edit === true;
  const overridden = Boolean(state.trusted_override);
  const canEdit = remoteEdit && !overridden;
  const disabled = canEdit ? "" : "disabled";
  const mode = state.root_mode || "default";
  const customValue = mode === "custom" ? state.configured_path || state.root_path || "" : state.root_path || "";
  const defaultLabel = mode === "default" && state.root_path ? `系统默认（${state.root_path}）` : "系统默认（文稿目录）";
  const names = agent.workspaces || [];
  const opt = (v, label) => `<option value="${v}" ${mode === v ? "selected" : ""}>${escapeHtml(label)}</option>`;

  return `
    <div class="section-header" style="margin-top:22px">
      <h3 style="margin:0;font-size:14px">工作区根目录</h3>
      <button type="button" class="btn btn-ghost btn-sm" id="ws-root-refresh" style="padding:1px 6px;font-size:11px;height:auto">刷新</button>
    </div>
    <div class="card" style="padding:12px;background:var(--bg)" id="ws-root-box">
      <div class="muted" style="font-size:12px;margin-bottom:8px">派单时可以指定这个目录下的一级文件夹作为工作目录。</div>
      ${overridden ? `<div class="muted" style="font-size:12px;margin-bottom:8px">${escapeHtml(TRUSTED_TEXT[state.trusted_override] || TRUSTED_TEXT.fail_closed)}</div>` : ""}
      ${
        !remoteEdit
          ? `<div class="muted" style="font-size:12px;margin-bottom:8px">要在这里修改，请在该电脑配置目录的 app.env 里加入 <span class="mono">AH_REMOTE_DEVICE_SETTINGS=1</span>（兼容旧键 <span class="mono">AH_REMOTE_WORKSPACE_EDIT=1</span>），保存后无需重启（本机 Hub 设备默认已开启）。</div>`
          : ""
      }
      <div class="stack-sm">
        <select id="ws-root-mode" ${disabled}>
          ${opt("default", defaultLabel)}
          ${opt("custom", "自定义目录…")}
          ${opt("disabled", "关闭工作区")}
        </select>
        <input type="text" id="ws-root-path" list="ws-root-suggest" value="${escapeHtml(customValue)}"
          placeholder="/Users/you/Downloads/agent-icons 或 ~/Projects" ${disabled}
          style="${mode === "custom" ? "" : "display:none"}" />
        <datalist id="ws-root-suggest">${(state.suggestions || []).map((p) => `<option value="${escapeHtml(p)}"></option>`).join("")}</datalist>
      </div>
      <details style="margin-top:10px;font-size:12px">
        <summary class="muted" style="cursor:pointer">${
          mode === "disabled" ? "工作区已关闭" : state.root_path ? `当前可选 ${names.length} 个文件夹` : "目录不存在或不可读，当前没有可选文件夹"
        }</summary>
        ${names.length ? `<div class="muted" style="margin-top:6px;line-height:1.7">${names.map(escapeHtml).join("、")}</div>` : ""}
      </details>
      <div class="row-between" style="margin-top:12px;gap:8px">
        <div class="muted" style="font-size:11px" id="ws-root-status">${summarizeApplied(agent.metadata.workspace_edit?.applied)}</div>
        <button type="button" class="btn btn-primary btn-sm" id="ws-root-save" disabled>保存根目录</button>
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
      showToast("已请求刷新，几秒后自动更新");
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
    if (c.mode === "disabled" && !confirm("关闭后，带工作区的派单都会被拒绝。确定继续？")) return;
    saveBtn.disabled = true;
    try {
      const { request_id: requestId } = await api.setWorkspaceRoot(agent.device_id, agent.worker_key, c.mode === "custom" ? c : { mode: c.mode });
      statusEl.textContent = "已提交，等待设备确认……";
      for (let i = 0; i < 40; i++) {
        await sleep(1500);
        await refreshFn();
        const applied = getAgentById(agent.id)?.metadata?.workspace_edit?.applied;
        if (applied?.request_id === requestId) {
          showToast(applied.ok ? "工作区根目录已生效" : `未生效：${codeText(applied.code)}`, !applied.ok);
          rerender();
          return;
        }
      }
      statusEl.textContent = "设备暂未确认（可能刚离线）。设备恢复后请点「刷新」查看实际状态。";
      sync();
    } catch (err) {
      showToast(err.message, true);
      statusEl.textContent = "";
      sync();
    }
  });
}

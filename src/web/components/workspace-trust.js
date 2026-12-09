// T3 节点「可信工作区」多选设置：勾选候选目录并保存，由设备守护在本机校验后写入 trusted-folders.json。
// 控制台与 Hub 只处理目录名称，完整路径始终留在设备本机。
import { api } from "../api.js";
import { getAgentById } from "../state.js";
import { escapeHtml, formatRelativeTime, showToast } from "../utils.js";

const MODE_TEXT = {
  scan: "尚未启用可信清单：目前按文稿目录下的所有一级文件夹授权。勾选并保存后，只授权你勾选的目录。",
  list: "只授权下面勾选的目录。",
  empty: "已关闭：当前不向派单暴露任何工作区（不会回退到扫描文稿目录）。",
  fail_closed: "本机可信清单不可用或全部无效，工作区已按安全策略关闭。",
};

const CODE_TEXT = {
  invalid_name: "名称不合法",
  duplicate_name: "名称重复",
  name_conflict: "本机清单已有同名条目",
  no_workspace_root: "该电脑没有可用的工作区根目录",
  path_not_found: "目录不存在",
  path_not_directory: "不是目录",
  path_inaccessible: "目录不可访问",
  path_realpath_failed: "无法解析真实路径",
  trailing_symlink_forbidden: "是符号链接，已拒绝",
  too_many: "数量超出上限",
  trusted_file_unusable: "本机清单文件不可用，请先在该电脑运行 ah doctor",
  trusted_file_symlink: "本机清单文件是符号链接",
  write_failed: "写入失败",
  remote_edit_disabled: "该电脑未开启远程修改",
  worker_not_found: "找不到该 Worker",
  invalid_request: "未做任何修改",
  invalid_entry: "不是有效对象",
  missing_name: "缺少名称",
  missing_path: "缺少路径",
  invalid_path: "路径格式不合法",
  env_var_forbidden: "路径含环境变量",
  relative_path_forbidden: "路径不是绝对路径",
};
const codeText = (c) => CODE_TEXT[c] || c || "未知原因";

export function isWorkspaceTrustAgent(agent) {
  return agent?.kind === "device-worker" && Boolean(agent?.metadata?.workspace_state);
}

function summarizeApplied(a) {
  if (!a) return "";
  const when = formatRelativeTime(a.at);
  if (a.ok) {
    const parts = [];
    if (a.added?.length) parts.push(`新增 ${a.added.map(escapeHtml).join("、")}`);
    if (a.removed?.length) parts.push(`移除 ${a.removed.map(escapeHtml).join("、")}`);
    return `最近一次修改（${when}）：已生效${parts.length ? "，" + parts.join("；") : "，无变化"}`;
  }
  const errs = (a.errors || []).map((e) => `${escapeHtml(e.name || "-")}（${escapeHtml(codeText(e.code))}）`);
  return `最近一次修改（${when}）：<span style="color:var(--danger)">未生效</span> · ${escapeHtml(codeText(a.code))}${errs.length ? "：" + errs.join("、") : ""}`;
}

export function renderWorkspaceTrustSection(agent) {
  const state = agent.metadata.workspace_state;
  const remoteEdit = agent.metadata.workspace_edit?.remote_edit === true;
  const canEdit = remoteEdit && !state.file_error;
  const selected = new Set(agent.workspaces || []);
  const candidates = new Set(state.candidates || []);
  const names = [...new Set([...candidates, ...selected])].sort((a, b) => a.localeCompare(b));
  const disabled = canEdit ? "" : "disabled";
  const skipped = state.skipped || [];

  return `
    <div class="section-header" style="margin-top:22px">
      <h3 style="margin:0;font-size:14px">可信工作区</h3>
      <button type="button" class="btn btn-ghost btn-sm" id="ws-trust-refresh" style="padding:1px 6px;font-size:11px;height:auto">刷新候选</button>
    </div>
    <div class="card" style="padding:12px;background:var(--bg)" id="ws-trust-box">
      <div class="muted" style="font-size:12px;margin-bottom:8px">${escapeHtml(MODE_TEXT[state.mode] || "")}${state.file_error ? " 请先在该电脑运行 ah doctor 修复清单文件后再回来勾选。" : ""}</div>
      ${
        remoteEdit
          ? ""
          : `<div class="muted" style="font-size:12px;margin-bottom:8px">要在这里修改，请在该电脑配置目录的 app.env 里加入 <span class="mono">AH_REMOTE_WORKSPACE_EDIT=1</span> 并重启 ah（本机 Hub 设备默认已开启）。</div>`
      }
      ${
        names.length
          ? `<div class="stack-sm" id="ws-trust-list">${names
              .map(
                (n) => `
          <label class="row" style="gap:8px;cursor:${canEdit ? "pointer" : "default"}">
            <input type="checkbox" data-ws="${escapeHtml(n)}" ${selected.has(n) ? "checked" : ""} ${disabled} />
            <span class="truncate">${escapeHtml(n)}</span>
            ${candidates.has(n) ? "" : `<span class="chip">其它位置</span>`}
          </label>`
              )
              .join("")}</div>`
          : `<div class="muted" style="font-size:12px">没有可勾选的目录：该电脑的工作区根目录下没有一级文件夹，或未开启工作区。</div>`
      }
      ${
        skipped.length
          ? `<div style="margin-top:10px;font-size:12px"><div style="font-weight:550">被跳过的条目（需在该电脑上手动处理）</div>${skipped
              .map((s) => `<div class="muted">${escapeHtml(s.name || `第 ${s.index ?? "?"} 项`)} · ${escapeHtml(codeText(s.code))}</div>`)
              .join("")}</div>`
          : ""
      }
      <div class="row-between" style="margin-top:12px;gap:8px">
        <div class="muted" style="font-size:11px" id="ws-trust-status">${summarizeApplied(agent.metadata.workspace_edit?.applied)}</div>
        <button type="button" class="btn btn-primary btn-sm" id="ws-trust-save" disabled>保存可信工作区</button>
      </div>
    </div>
  `;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function bindWorkspaceTrust(root, agent, refreshFn, rerender) {
  const box = root.querySelector("#ws-trust-box");
  if (!box) return;
  const saveBtn = box.querySelector("#ws-trust-save");
  const statusEl = box.querySelector("#ws-trust-status");
  const initial = [...(agent.workspaces || [])].sort();
  const boxes = () => [...box.querySelectorAll("input[data-ws]")];
  const picked = () => boxes().filter((b) => b.checked).map((b) => b.getAttribute("data-ws")).sort();
  const sync = () => {
    saveBtn.disabled = JSON.stringify(picked()) === JSON.stringify(initial);
  };
  boxes().forEach((b) => b.addEventListener("change", sync));

  root.querySelector("#ws-trust-refresh")?.addEventListener("click", async (e) => {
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
    const names = picked();
    if (!names.length && !confirm("将取消全部勾选并关闭所有工作区暴露，之后带工作区的派单都会被拒绝。确定继续？")) return;
    saveBtn.disabled = true;
    try {
      const { request_id: requestId } = await api.setWorkspaceTrust(agent.device_id, agent.worker_key, names);
      statusEl.textContent = "已提交，等待设备确认……";
      for (let i = 0; i < 40; i++) {
        await sleep(1500);
        await refreshFn();
        const applied = getAgentById(agent.id)?.metadata?.workspace_edit?.applied;
        if (applied?.request_id === requestId) {
          showToast(applied.ok ? "可信工作区已生效" : "未生效：请查看原因", !applied.ok);
          rerender();
          return;
        }
      }
      statusEl.textContent = "设备暂未确认（可能刚离线）。设备恢复后请点「刷新候选」查看实际状态。";
      saveBtn.disabled = false;
    } catch (err) {
      showToast(err.message, true);
      statusEl.textContent = "";
      sync();
    }
  });
}

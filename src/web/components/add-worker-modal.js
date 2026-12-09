import { api } from "../api.js";
import { setState, store } from "../state.js";
import { bindBackdropClose, copyText, escapeHtml, resolveThinkingControlState, showToast } from "../utils.js";

let remoteCliCommand = "";

export function resetAddWorkerModalState() {
  remoteCliCommand = "";
}

export function renderAddWorkerModal(root, refreshFn) {
  const deviceId = store.showAddWorkerDeviceId;
  if (!deviceId) {
    root.innerHTML = "";
    return;
  }

  const device = (store.state?.devices || []).find((d) => d.id === deviceId);
  const presets = store.workerPresets || [];
  const isLocal = Boolean(device?.is_local);

  root.innerHTML = `
    <div class="modal-backdrop" data-worker-modal-backdrop>
      <div class="modal-card">
        <div class="row-between" style="margin-bottom:14px">
          <div>
            <h2 style="margin:0;font-size:18px">为「${escapeHtml(device?.name || deviceId)}」添加 Worker</h2>
            <div class="muted" style="font-size:12px">
              ${isLocal ? "本机设备：保存后立即写入 workers.json 并上线为可调度卡片。" : "远端电脑：安全边界禁止远程写执行命令，将为你生成一条本地命令行指令。"}
            </div>
          </div>
          <button class="btn btn-ghost btn-sm" id="worker-modal-close">关闭</button>
        </div>

        ${
          remoteCliCommand
            ? `
          <div class="stack-md">
            <div class="pill pill-primary">远端电脑接入命令已生成</div>
            <div class="muted" style="font-size:12px">请到「${escapeHtml(device?.name || deviceId)}」终端运行下面命令，电脑连接程序会自动检测并上线：</div>
            <div class="code-box">${escapeHtml(remoteCliCommand)}</div>
            <div class="row-between">
              <button type="button" class="btn btn-primary" id="btn-copy-worker-cli">复制命令</button>
              <button type="button" class="btn btn-secondary" id="btn-close-worker-cli">完成</button>
            </div>
          </div>
        `
            : `
          <form id="form-add-worker" class="stack-md">
            <label class="field">
              <span>选择内置工具预设（选好后会自动填好命令）</span>
              <select id="select-worker-preset">
                <option value="">自定义命令 / 脚本（自行填写启动指令）</option>
                ${presets
                  .map(
                    (p) => `
                  <option value="${escapeHtml(p.key)}">
                    ${escapeHtml(p.name)}${p.installed ? "（本机已检测到）" : ""}
                  </option>
                `
                  )
                  .join("")}
              </select>
            </label>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <label class="field">
                <span>工具名称 *</span>
                <input type="text" name="name" placeholder="例如：前端专用 Claude / 构建脚本" required />
              </label>
              <label class="field">
                <span>简短英文代号 *</span>
                <input type="text" name="key" placeholder="如 claude-web（同电脑内不重名）" required />
              </label>
            </div>

            <label class="field">
              <span>擅长做什么（直接显示在卡片上）</span>
              <textarea name="summary" rows="2" placeholder="用大白话说明它负责哪个目录、项目或特长..."></textarea>
            </label>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <label class="field">
                <span>启动命令 *</span>
                <input type="text" name="command" placeholder="例如：claude -p --dangerously-skip-permissions {model_args} {prompt}" required />
              </label>
              <label class="field">
                <span>安全确认策略</span>
                <select name="approval_policy">
                  <option value="never">直接执行（不额外确认）</option>
                  <option value="risk">敏感操作先问我</option>
                  <option value="always">每次执行前都问我</option>
                </select>
              </label>
            </div>

            <details class="adv-details">
              <summary>${isLocal ? "高级运行选项（工作目录 / 默认模型 / 思考等级 / 技能标签）" : "高级运行选项（工作目录 / 继续对话命令 / 技能标签）"}</summary>
              <div class="stack-md">
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                  <label class="field">
                    <span>工作目录</span>
                    <input type="text" name="cwd" value="~" placeholder="/Users/.../repo" />
                  </label>
                  <label class="field">
                    <span>继续对话命令（可选）</span>
                    <input type="text" name="resume_command" placeholder="含 {session} 占位符" />
                  </label>
                </div>
                ${
                  isLocal
                    ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                        <label class="field">
                          <span>默认模型</span>
                          <input type="text" name="default_model" list="add-worker-model-list" placeholder="跟随终端默认" />
                          <datalist id="add-worker-model-list"></datalist>
                        </label>
                        <label id="add-worker-thinking-box" class="field hidden">
                          <span>默认思考等级</span>
                          <select name="default_thinking">
                            <option value="">跟随默认</option>
                            <option value="off">off</option>
                            <option value="low">low</option>
                            <option value="medium">medium</option>
                            <option value="high">high</option>
                            <option value="max">max</option>
                          </select>
                        </label>
                      </div>`
                    : `<div class="muted" style="font-size:12px">默认模型与思考等级由中台统一管理，远端 Worker 上线后可在 Agent 详情抽屉中配置。</div>`
                }
                <label class="field">
                  <span>擅长领域标签（逗号分隔）</span>
                  <input type="text" name="skills" placeholder="coding, git" />
                </label>
              </div>
            </details>
            <input type="hidden" name="model_flag" value="" />
            <input type="hidden" name="platform" value="cli" />

            <div class="row-between">
              <span class="muted" style="font-size:12px">生成后标识形如 <span class="mono">${escapeHtml(deviceId)}--&lt;代号&gt;</span></span>
              <button type="submit" class="btn btn-primary">${isLocal ? "保存并立即上线" : "生成接入命令"}</button>
            </div>
          </form>
        `
        }
      </div>
    </div>
  `;

  const closeModal = () => {
    remoteCliCommand = "";
    setState({ showAddWorkerDeviceId: null });
  };

  bindBackdropClose(root.querySelector("[data-worker-modal-backdrop]"), closeModal);
  root.querySelector("#worker-modal-close")?.addEventListener("click", closeModal);
  root.querySelector("#btn-close-worker-cli")?.addEventListener("click", closeModal);
  root.querySelector("#btn-copy-worker-cli")?.addEventListener("click", () => {
    copyText(remoteCliCommand, "已复制 Worker 添加命令");
  });

  const formEl = root.querySelector("#form-add-worker");
  if (!formEl) return;

  let selectedPreset = null;
  const syncThinkingVisibility = (modelVal) => {
    const box = formEl.querySelector("#add-worker-thinking-box");
    const thinkingSel = formEl.querySelector('select[name="default_thinking"]');
    const previewModel = String(modelVal || "").trim() || String(selectedPreset?.detected_model || "").trim();
    const pseudoAgent = selectedPreset
      ? {
          kind: "device-worker",
          platform: selectedPreset.platform || selectedPreset.key || "cli",
          worker_key: selectedPreset.key || "",
          thinking_levels: Array.isArray(selectedPreset.thinking_levels) ? selectedPreset.thinking_levels : [],
          thinking_supported: Array.isArray(selectedPreset.thinking_levels)
            ? selectedPreset.thinking_levels.length > 0
            : true,
        }
      : null;
    const state = resolveThinkingControlState(pseudoAgent, previewModel);
    const show = Boolean(state.visible && state.supported);
    box?.classList?.toggle("hidden", !show);
    if (!show && thinkingSel) thinkingSel.value = "";
  };

  formEl.querySelector('input[name="default_model"]')?.addEventListener("input", (e) => {
    syncThinkingVisibility(e.target?.value);
  });

  const presetSel = formEl.querySelector("#select-worker-preset");
  presetSel?.addEventListener("change", () => {
    const p = presets.find((x) => x.key === presetSel.value);
    selectedPreset = p || null;
    if (!p) {
      const modelInput = formEl.querySelector('input[name="default_model"]');
      if (modelInput) modelInput.placeholder = "跟随终端默认";
      syncThinkingVisibility(modelInput?.value || "");
      return;
    }
    formEl.querySelector('input[name="name"]').value = p.name || p.key;
    formEl.querySelector('input[name="key"]').value = p.key;
    formEl.querySelector('input[name="command"]').value = p.command || "";
    formEl.querySelector('input[name="resume_command"]').value = p.resume_command || "";
    const cwdInput = formEl.querySelector('input[name="cwd"]');
    if (cwdInput) cwdInput.value = p.cwd || "~";
    formEl.querySelector('textarea[name="summary"]').value = p.summary || "";
    const modelInput = formEl.querySelector('input[name="default_model"]');
    // 选择内置预设时默认留空，只用 placeholder 提示当前终端默认模型，避免静默锁死。
    if (modelInput) {
      modelInput.value = "";
      modelInput.placeholder = p.detected_model ? `跟随终端默认（当前：${p.detected_model}）` : "跟随终端默认";
    }
    syncThinkingVisibility("");
    const modelList = formEl.querySelector("#add-worker-model-list");
    if (modelList) {
      const candidates = [
        ...new Set(
          [p.detected_model, ...(Array.isArray(p.models) ? p.models : [])]
            .map((m) => String(m || "").trim())
            .filter(Boolean)
        ),
      ];
      modelList.innerHTML = candidates.map((m) => `<option value="${escapeHtml(m)}"></option>`).join("");
    }
    const thinkingSel = formEl.querySelector('select[name="default_thinking"]');
    if (thinkingSel) {
      thinkingSel.value = p.default_thinking || "";
    }
    formEl.querySelector('input[name="skills"]').value = (p.skills || []).join(", ");
    formEl.querySelector('input[name="model_flag"]').value = p.model_flag || "";
    formEl.querySelector('input[name="platform"]').value = p.platform || "cli";
  });

  formEl.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const res = await api.addDeviceWorker(deviceId, {
        key: String(fd.get("key") || "").trim(),
        name: String(fd.get("name") || "").trim(),
        command: String(fd.get("command") || "").trim(),
        resume_command: String(fd.get("resume_command") || "").trim(),
        cwd: String(fd.get("cwd") || "").trim() || "~",
        summary: String(fd.get("summary") || "").trim(),
        default_model: String(fd.get("default_model") || "").trim(),
        default_thinking: String(fd.get("default_thinking") || "").trim(),
        model_flag: String(fd.get("model_flag") || "").trim(),
        platform: String(fd.get("platform") || "cli").trim(),
        skills: String(fd.get("skills") || ""),
        approval_policy: String(fd.get("approval_policy") || "never"),
      });
      if (res.local) {
        showToast("Worker 已保存到本机并立即上线");
        closeModal();
        await refreshFn();
      } else {
        remoteCliCommand = res.cli_command || "";
        renderAddWorkerModal(root, refreshFn);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

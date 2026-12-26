import { api } from "../api.js";
import { isEn, tr } from "../i18n.js";
import { setState, store } from "../state.js";
import { bindBackdropClose, copyText, escapeHtml, showToast } from "../utils.js";

let remoteCliCommand = "";
let workerKindDraft = "agent";

export function resetAddWorkerModalState(initialKind = "agent") {
  remoteCliCommand = "";
  workerKindDraft = initialKind === "script" ? "script" : "agent";
}

function slugFromName(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || "";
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
  const isScript = workerKindDraft === "script";
  const scriptGuideTarget = isLocal
    ? tr("本机", "this computer")
    : isEn()
      ? `computer "${device?.name || deviceId}"`
      : `电脑「${device?.name || deviceId}」`;
  const scriptAiGuidePrompt = isEn()
    ? `Please help me connect "<describe the action or script to automate>" as an a2a-hub Quick Command on ${scriptGuideTarget}: 1) If sensitive fields should be trimmed or row counts limited, write a thin wrapper script under ~/.a2a-hub/scripts/; 2) Use "ah workers add --kind script ... --test" to dry-run and verify before saving; 3) Set --approval never for read-only queries and --approval always for write or outbound actions.`
    : `请帮我在${scriptGuideTarget}把「<描述你要自动化的操作或脚本>」接入 a2a-hub 快捷命令：1) 如需裁剪敏感字段或限制条数，先在 ~/.a2a-hub/scripts/ 写薄包装脚本；2) 用 ah workers add --kind script ... --test 试跑校验通过后再写入配置；3) 只读查询设 --approval never，写操作/外发提醒设 --approval always。`;

  root.innerHTML = `
    <div class="modal-backdrop" data-worker-modal-backdrop>
      <div class="modal-card">
        <div class="row-between" style="margin-bottom:14px">
          <div>
            <h2 style="margin:0;font-size:18px">${
              isEn()
                ? `Add ${isScript ? "Quick Command" : "AI Tool"} for "${escapeHtml(device?.name || deviceId)}"`
                : `为「${escapeHtml(device?.name || deviceId)}」添加${isScript ? "快捷命令" : " AI 工具"}`
            }</h2>
            <div class="muted" style="font-size:12px">
              ${
                isScript
                  ? (isLocal
                      ? tr("把常用命令行动作做成零 Token 快捷卡片，保存后即可随时一键运行。", "Turn a recurring command into a zero-token quick card that runs in one click once saved.")
                      : tr("远端电脑的快捷命令建议复制下方引导语让本机 AI 助手帮你建好并试跑。", "For remote computers, copy the prompt below and ask a local AI assistant on that machine to create and test the quick command."))
                  : (isLocal
                      ? tr("本机设备：保存后立即写入 workers.json 并上线为可调度卡片。", "Local device: saved directly to workers.json and brought online immediately.")
                      : tr("远端电脑：安全边界禁止远程写执行命令，将为你生成一条本地命令行指令。", "Remote computer: for security, remote command writes are disabled—a local CLI command will be generated instead."))
              }
            </div>
          </div>
          <button class="btn btn-ghost btn-sm" id="worker-modal-close">${tr("关闭", "Close")}</button>
        </div>

        ${
          remoteCliCommand
            ? `
          <div class="stack-md">
            <div class="pill pill-primary">${tr("远端电脑接入命令已生成", "Remote Setup Command Ready")}</div>
            <div class="muted" style="font-size:12px">${
              isEn()
                ? `Run the command below in the terminal on "${escapeHtml(device?.name || deviceId)}". The device daemon will detect and bring it online automatically:`
                : `请到「${escapeHtml(device?.name || deviceId)}」终端运行下面命令，电脑连接程序会自动检测并上线：`
            }</div>
            <div class="code-box">${escapeHtml(remoteCliCommand)}</div>
            <div class="row-between">
              <button type="button" class="btn btn-primary" id="btn-copy-worker-cli">${tr("复制命令", "Copy Command")}</button>
              <button type="button" class="btn btn-secondary" id="btn-close-worker-cli">${tr("完成", "Done")}</button>
            </div>
          </div>
        `
            : `
          <div class="row" style="gap:6px;margin-bottom:12px">
            <button type="button" class="btn btn-sm ${!isScript ? "btn-primary" : "btn-secondary"}" data-worker-kind-tab="agent">${tr("AI 工具", "AI Tool")}</button>
            <button type="button" class="btn btn-sm ${isScript ? "btn-primary" : "btn-secondary"}" data-worker-kind-tab="script">${tr("快捷命令（固定脚本 · 零 Token）", "Quick Command (Fixed Script · Zero Token)")}</button>
          </div>
          <form id="form-add-worker" class="stack-md">
            ${
              isScript
                ? `
              <div class="card stack-sm" style="padding:10px 12px;background:var(--bg)">
                <div class="row-between" style="gap:8px">
                  <strong style="font-size:12px">${tr("不懂命令行？复制这句话让本机 AI 助手帮你建", "Not sure about CLI flags? Copy this prompt for your local AI assistant")}</strong>
                  <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-script-ai-guide">${tr("复制引导语", "Copy Prompt")}</button>
                </div>
                <div class="muted" style="font-size:11px">${tr("可自动编写薄脚本、设置参数并试跑验通，不用自己研究配置格式；也可以直接在下方表单手动填写。", "It can write a wrapper script, set parameters, and test-run it for you—or fill out the form below manually.")}</div>
                <div class="code-box" style="font-size:11px;user-select:all">${escapeHtml(scriptAiGuidePrompt)}</div>
              </div>

              <label class="field">
                <span>${tr("命令名称 *", "Command Name *")}</span>
                <input type="text" name="name" placeholder="${escapeHtml(tr("例如：查企业微信打卡 / 发 Bark 提醒", "e.g. Check Attendance / Send Bark Alert"))}" required />
              </label>

              <label class="field">
                <span>${tr("要运行的脚本或命令（禁用 shell 管道） *", "Script or command to run (no shell pipes) *")}</span>
                <input type="text" name="command" placeholder="${escapeHtml(tr("例如：/opt/homebrew/bin/uv run ~/.a2a-hub/scripts/checkin.py", "e.g. /opt/homebrew/bin/uv run ~/.a2a-hub/scripts/checkin.py"))}" required />
              </label>

              <label class="field">
                <span>${tr("执行前要不要问我", "Approval before running")}</span>
                <select name="approval_policy">
                  <option value="never">${tr("直接执行（推荐用于只读查询/通知）", "Run directly (recommended for read-only checks / alerts)")}</option>
                  <option value="always">${tr("每次执行前都问我（推荐用于修改/重启/发送等写操作）", "Ask me every time (recommended for writes, restarts, or sends)")}</option>
                </select>
              </label>

              <details class="adv-details">
                <summary>${tr("高级选项（输出格式 / 代号 / 工作目录 / 说明）", "Advanced options (output format / ID / working dir / description)")}</summary>
                <div class="stack-md">
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                    <label class="field">
                      <span>${tr("英文代号（留空按名称生成）", "ID slug (auto-generated from name if blank)")}</span>
                      <input type="text" name="key" placeholder="${escapeHtml(tr("如 wecom-checkin", "e.g. wecom-checkin"))}" />
                    </label>
                    <label class="field">
                      <span>${tr("输出格式", "Output format")}</span>
                      <select name="output_mode">
                        <option value="json">${tr("JSON 对象（严格校验，保留完整结构）", "JSON object (strict validation, full structure)")}</option>
                        <option value="text">${tr("纯文本", "Plain text")}</option>
                      </select>
                    </label>
                  </div>
                  <div class="muted" style="font-size:11px">${tr("如需配置输入参数（args_schema）与自动试跑校验，推荐直接复制上方引导语交给本机 AI 助手完成。", "To configure input parameters (args_schema) and dry-run checks, copy the prompt above for your local AI assistant.")}</div>
                  <label class="field">
                    <span>${tr("用途说明（给 Muse 或你自己看）", "Description (for your Leader or yourself)")}</span>
                    <textarea name="summary" rows="2" placeholder="${escapeHtml(tr("用大白话说明它干什么、返回什么...", "Describe what it does and what it returns..."))}"></textarea>
                  </label>
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                    <label class="field">
                      <span>${tr("工作目录", "Working directory")}</span>
                      <input type="text" name="cwd" value="~" placeholder="/Users/..." />
                    </label>
                    <label class="field">
                      <span>${tr("超时秒数", "Timeout (seconds)")}</span>
                      <input type="number" name="timeout_sec" min="10" max="3600" value="120" />
                    </label>
                  </div>
                </div>
              </details>
              <input type="hidden" name="model_flag" value="" />
              <input type="hidden" name="resume_command" value="" />
              <input type="hidden" name="platform" value="script" />
            `
                : `
              <label class="field">
                <span>${tr("选择内置工具预设（选好后会自动填好命令）", "Built-in tool preset (auto-fills command)")}</span>
                <select id="select-worker-preset">
                  <option value="">${tr("自定义命令 / 脚本（自行填写启动指令）", "Custom command / script (enter manually)")}</option>
                  ${presets
                    .map(
                      (p) => `
                    <option value="${escapeHtml(p.key)}">
                      ${escapeHtml(p.name)}${p.installed ? tr("（本机已检测到）", " (detected locally)") : ""}
                    </option>
                  `
                    )
                    .join("")}
                </select>
              </label>

              <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                <label class="field">
                  <span>${tr("工具名称 *", "Tool Name *")}</span>
                  <input type="text" name="name" placeholder="${escapeHtml(tr("例如：前端专用 Claude / 构建脚本", "e.g. Frontend Claude / Build Script"))}" required />
                </label>
                <label class="field">
                  <span>${tr("简短英文代号 *", "Short ID Slug *")}</span>
                  <input type="text" name="key" placeholder="${escapeHtml(tr("如 claude-web（同电脑内不重名）", "e.g. claude-web (unique on this device)"))}" required />
                </label>
              </div>

              <label class="field">
                <span>${tr("擅长做什么（直接显示在卡片上）", "What it's good at (shown on the card)")}</span>
                <textarea name="summary" rows="2" placeholder="${escapeHtml(tr("用大白话说明它负责哪个目录、项目或特长...", "Describe which repo, folder, or specialty this tool handles..."))}"></textarea>
              </label>

              <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                <label class="field">
                  <span>${tr("启动命令 *", "Launch Command *")}</span>
                  <input type="text" name="command" placeholder="${escapeHtml(tr("例如：claude -p --dangerously-skip-permissions {model_args} {prompt}", "e.g. claude -p --dangerously-skip-permissions {model_args} {prompt}"))}" required />
                </label>
                <label class="field">
                  <span>${tr("安全确认策略", "Approval Policy")}</span>
                  <select name="approval_policy">
                    <option value="never">${tr("直接执行（不额外确认）", "Run directly (no extra approval)")}</option>
                    <option value="risk">${tr("敏感操作先问我", "Ask before risky actions")}</option>
                    <option value="always">${tr("每次执行前都问我", "Ask before every run")}</option>
                  </select>
                </label>
              </div>

              <details class="adv-details">
                <summary>${tr("高级运行选项（工作目录 / 继续对话命令）", "Advanced runtime options (working dir / resume command)")}</summary>
                <div class="stack-md">
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                    <label class="field">
                      <span>${tr("工作目录", "Working directory")}</span>
                      <input type="text" name="cwd" value="~" placeholder="/Users/.../repo" />
                    </label>
                    <label class="field">
                      <span>${tr("继续对话命令（可选）", "Resume command (optional)")}</span>
                      <input type="text" name="resume_command" placeholder="${escapeHtml(tr("含 {session} 占位符", "Must include {session} placeholder"))}" />
                    </label>
                  </div>
                  <div class="muted" style="font-size:12px">${
                    isLocal
                      ? tr("默认模型与思考等级由中台统一管理，上线采集能力卡后可在 Agent 详情抽屉中配置。", "Default model and thinking level are managed by the Hub; configure them in Agent Details once online.")
                      : tr("默认模型与思考等级由中台统一管理，远端 Worker 上线后可在 Agent 详情抽屉中配置。", "Default model and thinking level are managed by the Hub; configure them in Agent Details once the remote worker comes online.")
                  }</div>
                </div>
              </details>
              <input type="hidden" name="model_flag" value="" />
              <input type="hidden" name="platform" value="cli" />
            `
            }

            <div class="row-between">
              <span class="muted" style="font-size:12px">${
                isEn()
                  ? `Generated ID format: <span class="mono">${escapeHtml(deviceId)}--&lt;slug&gt;</span>`
                  : `生成后标识形如 <span class="mono">${escapeHtml(deviceId)}--&lt;代号&gt;</span>`
              }</span>
              <button type="submit" class="btn btn-primary">${isLocal ? tr("保存并立即上线", "Save & Bring Online") : tr("生成接入命令", "Generate Join Command")}</button>
            </div>
          </form>
        `
        }
      </div>
    </div>
  `;

  const closeModal = () => {
    remoteCliCommand = "";
    workerKindDraft = "agent";
    setState({ showAddWorkerDeviceId: null });
  };

  bindBackdropClose(root.querySelector("[data-worker-modal-backdrop]"), closeModal);
  root.querySelector("#worker-modal-close")?.addEventListener("click", closeModal);
  root.querySelector("#btn-close-worker-cli")?.addEventListener("click", closeModal);
  root.querySelector("#btn-copy-worker-cli")?.addEventListener("click", () => {
    copyText(
      remoteCliCommand,
      isScript
        ? tr("已复制快捷命令添加命令", "Quick Command setup command copied")
        : tr("已复制 Worker 添加命令", "Worker setup command copied")
    );
  });
  root.querySelector("#btn-copy-script-ai-guide")?.addEventListener("click", () => {
    copyText(scriptAiGuidePrompt, tr("已复制本机 AI 引导语，发给本机 AI 助手即可", "Prompt copied—paste it to your local AI assistant"));
  });
  root.querySelectorAll("[data-worker-kind-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      workerKindDraft = btn.getAttribute("data-worker-kind-tab") === "script" ? "script" : "agent";
      renderAddWorkerModal(root, refreshFn);
    });
  });

  const formEl = root.querySelector("#form-add-worker");
  if (!formEl) return;

  const presetSel = formEl.querySelector("#select-worker-preset");
  presetSel?.addEventListener("change", () => {
    const p = presets.find((x) => x.key === presetSel.value);
    if (!p) return;
    formEl.querySelector('input[name="name"]').value = p.name || p.key;
    formEl.querySelector('input[name="key"]').value = p.key;
    formEl.querySelector('input[name="command"]').value = p.command || "";
    formEl.querySelector('input[name="resume_command"]').value = p.resume_command || "";
    const cwdInput = formEl.querySelector('input[name="cwd"]');
    if (cwdInput) cwdInput.value = p.cwd || "~";
    formEl.querySelector('textarea[name="summary"]').value = p.summary || "";
    formEl.querySelector('input[name="model_flag"]').value = p.model_flag || "";
    formEl.querySelector('input[name="platform"]').value = p.platform || "cli";
  });

  formEl.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const name = String(fd.get("name") || "").trim();
    const rawKey = String(fd.get("key") || "").trim();
    const key = rawKey || slugFromName(name) || `cmd-${Date.now().toString(36)}`;
    try {
      const payload = {
        key,
        name,
        ...(isScript ? { kind: "script" } : {}),
        command: String(fd.get("command") || "").trim(),
        resume_command: isScript ? "" : String(fd.get("resume_command") || "").trim(),
        cwd: String(fd.get("cwd") || "").trim() || "~",
        summary: String(fd.get("summary") || "").trim(),
        model_flag: isScript ? "" : String(fd.get("model_flag") || "").trim(),
        platform: isScript ? "script" : String(fd.get("platform") || "cli").trim(),
        approval_policy: String(fd.get("approval_policy") || "never"),
        ...(isScript ? { output_mode: String(fd.get("output_mode") || "json") } : {}),
        ...(isScript && fd.get("timeout_sec") ? { timeout_sec: Number(fd.get("timeout_sec")) } : {}),
      };
      const res = await api.addDeviceWorker(deviceId, payload);
      if (res.local) {
        showToast(
          isScript
            ? tr("快捷命令已保存到本机并立即上线", "Quick Command saved and brought online")
            : tr("Worker 已保存到本机并立即上线", "Worker saved and brought online")
        );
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

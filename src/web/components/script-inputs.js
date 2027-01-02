import { tr } from "../i18n.js";
import { escapeHtml, isScriptAgent } from "../utils.js";

// 共享快捷命令动态参数表单渲染（供 dispatch-modal.js 与 schedule-form.js 复用）。
export function renderScriptInputsFields(
  agent,
  values = {},
  {
    namePrefix = "script_input__",
    stepIndex = null,
    allowFromBinding = false,
    emptyText = null,
    headerText = null,
  } = {}
) {
  if (!isScriptAgent(agent)) return { isScript: false, html: "" };
  const effectiveEmptyText =
    emptyText ??
    tr(
      "此快捷命令无需参数，零 Token 直跑；点击「立即运行」即可执行。",
      'This shortcut takes no parameters and runs directly with zero tokens. Click "Run now" to execute.'
    );
  const effectiveHeaderText =
    headerText ??
    tr("快捷命令参数（按白名单校验 · 零 shell 传参）", "Shortcut parameters (schema-validated · shell-free)");
  const schema = agent.args_schema && typeof agent.args_schema === "object" ? agent.args_schema : {};
  const entries = Object.entries(schema);
  const vals = values && typeof values === "object" && !Array.isArray(values) ? values : {};
  const hasStepIdx = Number.isInteger(stepIndex) && stepIndex >= 0;

  if (!entries.length) {
    return {
      isScript: true,
      html: `<div class="card" style="padding:10px 12px;background:var(--bg);font-size:12px">${escapeHtml(effectiveEmptyText)}</div>`,
    };
  }

  return {
    isScript: true,
    html: `<div class="card stack-sm" style="padding:12px;background:var(--bg)" ${hasStepIdx ? `data-sch-step-inputs-box="${stepIndex}"` : ""}>
      <div style="font-size:12px;font-weight:600">${escapeHtml(effectiveHeaderText)}</div>
      ${entries
        .map(([name, spec]) => {
          const fieldName = `${namePrefix}${name}`;
          const label = spec?.description ? `${name} — ${spec.description}` : name;
          const reqMark = spec?.required ? " *" : "";
          const reqAttr = !allowFromBinding && spec?.required ? "required" : "";
          const hasOwn = Object.prototype.hasOwnProperty.call(vals, name) && vals[name] !== undefined;
          const curVal = hasOwn ? vals[name] : spec?.default;
          const isFromVal = Boolean(
            allowFromBinding &&
              hasOwn &&
              vals[name] &&
              typeof vals[name] === "object" &&
              !Array.isArray(vals[name]) &&
              typeof vals[name].$from === "string"
          );
          const stepInputAttrs = hasStepIdx
            ? `data-sch-step-input="${stepIndex}" data-sch-input-name="${escapeHtml(name)}"`
            : "";

          if (isFromVal) {
            return `<div class="field" style="gap:4px">
              <div class="row-between" style="gap:6px">
                <span>${escapeHtml(label)}${reqMark} <span class="tag-subtle">${tr("$from 动态绑定", "$from binding")}</span></span>
                <button type="button" class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:11px" data-sch-step-input-toggle-from="${stepIndex}:${escapeHtml(name)}">${tr("切回静态值", "Switch to static")}</button>
              </div>
              <input
                type="text"
                class="mono"
                name="${escapeHtml(fieldName)}"
                ${stepInputAttrs}
                data-sch-input-mode="from"
                value="${escapeHtml(vals[name].$from)}"
                placeholder="${tr("trigger.payload.shift 或 steps.0.data.date", "trigger.payload.shift or steps.0.data.date")}"
              />
            </div>`;
          }

          const fromToggleBtn =
            allowFromBinding && hasStepIdx
              ? `<button type="button" class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:11px;margin-left:auto" data-sch-step-input-toggle-from="${stepIndex}:${escapeHtml(name)}">${tr("绑定 $from", "Bind $from")}</button>`
              : "";

          if (spec?.type === "boolean") {
            const checked = curVal === true ? "checked" : "";
            return `<div class="row-between" style="gap:8px;font-size:13px">
              <label class="row" style="gap:8px;flex:1">
                <input type="checkbox" name="${escapeHtml(fieldName)}" ${stepInputAttrs} data-sch-input-type="boolean" value="1" ${checked} />
                <span>${escapeHtml(label)}</span>
              </label>
              ${fromToggleBtn}
            </div>`;
          }
          if (Array.isArray(spec?.enum) && spec.enum.length > 0) {
            return `<label class="field">
              <div class="row-between" style="gap:6px">
                <span>${escapeHtml(label)}${reqMark}</span>
                ${fromToggleBtn}
              </div>
              <select name="${escapeHtml(fieldName)}" ${stepInputAttrs} data-sch-input-type="${escapeHtml(spec?.type || "string")}" ${reqAttr}>
                ${!spec?.required ? `<option value="">${tr("（不指定）", "(Not set)")}</option>` : ""}
                ${spec.enum
                  .map(
                    (opt) =>
                      `<option value="${escapeHtml(String(opt))}" ${curVal === opt ? "selected" : ""}>${escapeHtml(String(opt))}</option>`
                  )
                  .join("")}
              </select>
            </label>`;
          }
          const isNum = spec?.type === "integer" || spec?.type === "number";
          const defVal = curVal !== undefined && curVal !== null ? String(curVal) : "";
          return `<label class="field">
            <div class="row-between" style="gap:6px">
              <span>${escapeHtml(label)}${reqMark}</span>
              ${fromToggleBtn}
            </div>
            <input
              type="${isNum ? "number" : "text"}"
              name="${escapeHtml(fieldName)}"
              ${stepInputAttrs}
              data-sch-input-type="${escapeHtml(spec?.type || "string")}"
              value="${escapeHtml(defVal)}"
              ${isNum && spec?.type === "integer" ? 'step="1"' : ""}
              ${reqAttr}
            />
          </label>`;
        })
        .join("")}
    </div>`,
  };
}

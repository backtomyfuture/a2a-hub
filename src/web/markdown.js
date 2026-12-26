// 零依赖轻量 Markdown 渲染与纯文本摘要清洗模块（浏览器与 Node ESM 通用）。
// 安全原则：先过滤危险协议、全部普通文本与属性严格 HTML 转义、禁止原始 HTML 注入；
// 专为多 Agent 回复设计，保留标识符中的下划线（如 AH_API_TOKEN、to_agent_id）不被误判为斜体。

import { tr } from "./i18n.js";

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// 仅放行 http / https / mailto 协议，杜绝 javascript: / data: 等 XSS 向量
export function sanitizeUrl(rawUrl) {
  const cleaned = String(rawUrl ?? "").trim();
  if (!cleaned) return "";
  // 拒绝控制字符与换行混淆
  if (/[\u0000-\u001f\u007f\s]/.test(cleaned)) return "";
  if (/^(?:https?:\/\/|mailto:)/i.test(cleaned)) return cleaned;
  return "";
}

function applyEmphasis(escapedText) {
  let s = escapedText;
  // 粗斜体 ***text***
  s = s.replace(/(?<!\*)\*\*\*(?!\s|\*)([^*\n]+?)(?<!\s|\*)\*\*\*(?!\*)/g, "<strong><em>$1</em></strong>");
  // 粗体 **text**
  s = s.replace(/(?<!\*)\*\*(?!\s|\*)([^*\n]+?)(?<!\s|\*)\*\*(?!\*)/g, "<strong>$1</strong>");
  // 粗体 __text__（限定词边界，并跳过 __init__ / __dirname__ 这类小写双下划线标识符）
  s = s.replace(/(?<![A-Za-z0-9_])__(?!\s|_)([^_\n]+?)(?<!\s|_)__(?![A-Za-z0-9_])/g, (m, inner) =>
    /^[a-z][a-z0-9]*$/.test(inner) ? m : `<strong>${inner}</strong>`
  );
  // 删除线 ~~text~~
  s = s.replace(/~~(?!\s|~)([^~\n]+?)(?<!\s|~)~~/g, "<del>$1</del>");
  // 斜体 *text*
  s = s.replace(/(?<!\*)\*(?!\s|\*)([^*\n]+?)(?<!\s|\*)\*(?!\*)/g, "<em>$1</em>");
  // 斜体 _text_（限定词边界，避免 snake_case 标识符被误判）
  s = s.replace(/(?<![A-Za-z0-9_])_(?!\s|_)([^_\n]+?)(?<!\s|_)_(?![A-Za-z0-9_])/g, "<em>$1</em>");
  return s;
}

// 解析单行内联 Markdown：代码片段 -> 图片/链接 -> 裸 URL -> HTML 转义 -> 强调语法 -> 回填占位符
export function renderInline(raw) {
  const src = String(raw ?? "").replace(/\u0000/g, "");
  if (!src) return "";

  const tokens = [];
  const stash = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000MD${idx}\u0000`;
  };
  const restore = (text) => {
    let out = text;
    // 链接文案内部可能包含行内代码占位符，最多展开两轮即可彻底还原
    for (let round = 0; round < 3 && out.includes("\u0000MD"); round++) {
      out = out.replace(/\u0000MD(\d+)\u0000/g, (_, n) => tokens[Number(n)] ?? "");
    }
    return out;
  };

  // 1) 行内代码（支持多反引号包裹，如 ``a ` b``）
  let s = src.replace(/(`+)([^\n]*?)\1/g, (match, ticks, inner) => {
    if (!inner || inner.startsWith("`") || inner.endsWith("`")) return match;
    // CommonMark 规则：首尾各有一个空格且不全为空格时剥掉一对空格
    const content = inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && inner.trim()
      ? inner.slice(1, -1)
      : inner;
    return stash(`<code class="md-code">${escapeHtml(content)}</code>`);
  });

  // 2) 图片 ![alt](url) 与链接 [label](url)（支持 URL 内含一层成对括号）
  s = s.replace(/(!?)\[([^\]\n]+)\]\(([^)\s\n]+(?:\([^)\s\n]*\)[^)\s\n]*)*)\)/g, (match, bang, label, rawUrl) => {
    const safeUrl = sanitizeUrl(rawUrl);
    if (!safeUrl) return match;
    if (bang === "!") {
      const alt = label.trim() || safeUrl;
      return stash(
        `<a class="md-link md-img-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">[${tr("图片", "Image")}: ${escapeHtml(alt)}]</a>`
      );
    }
    const renderedLabel = applyEmphasis(escapeHtml(label));
    return stash(
      `<a class="md-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${renderedLabel}</a>`
    );
  });

  // 3) 裸 URL 自动链接（排除已经在占位符里的内容，剥离末尾常见标点）
  s = s.replace(/(https?:\/\/[^\s<>\u0000"'`]+)/gi, (match) => {
    let url = match;
    let tail = "";
    while (url.length > 0) {
      const last = url[url.length - 1];
      if (/[.,;:!?。，；：！？》】」』]/.test(last)) {
        tail = last + tail;
        url = url.slice(0, -1);
        continue;
      }
      if (last === ")") {
        const opens = (url.match(/\(/g) || []).length;
        const closes = (url.match(/\)/g) || []).length;
        if (closes > opens) {
          tail = last + tail;
          url = url.slice(0, -1);
          continue;
        }
      }
      break;
    }
    const safeUrl = sanitizeUrl(url);
    if (!safeUrl) return match;
    return `${stash(`<a class="md-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(safeUrl)}</a>`)}${tail}`;
  });

  // 4) 转义剩余纯文本并应用粗体/斜体/删除线
  s = applyEmphasis(escapeHtml(s));
  return restore(s);
}

// 切分 GFM 表格行，保留行内代码与转义 \| 中的竖线
function splitTableRow(line) {
  let trimmed = String(line || "").trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(sepLine) {
  if (!sepLine || !sepLine.includes("|")) return null;
  const cells = splitTableRow(sepLine);
  if (!cells.length) return null;
  const aligns = [];
  for (const c of cells) {
    if (!/^:?-{3,}:?$/.test(c)) return null;
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    if (left && right) aligns.push("center");
    else if (right) aligns.push("right");
    else if (left) aligns.push("left");
    else aligns.push("");
  }
  return aligns;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
const HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^ {0,3}>\s?(.*)$/;
const LIST_ITEM_RE = /^( *)([-*+]|(\d{1,9})[.)])\s+(.*)$/;
const TASK_ITEM_RE = /^\[([ xX])\]\s+(.*)$/;

function isBlockStart(lines, idx) {
  const line = lines[idx];
  if (line === undefined) return false;
  if (!line.trim()) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (QUOTE_RE.test(line)) return true;
  if (LIST_ITEM_RE.test(line)) return true;
  if (line.includes("|") && idx + 1 < lines.length && parseTableAlignments(lines[idx + 1])) return true;
  return false;
}

function renderListItems(items) {
  // 按缩进栈构建嵌套 <ul> / <ol>
  const out = [];
  const stack = []; // { type: 'ul'|'ol', indent: number }

  const closeTop = () => {
    const top = stack.pop();
    if (!top) return;
    out.push(`</li></${top.type}>`);
  };

  for (const item of items) {
    const type = item.ordered ? "ol" : "ul";
    const indent = item.indent;

    if (!stack.length) {
      stack.push({ type, indent });
      out.push(`<${type} class="md-list">`);
    } else if (indent > stack[stack.length - 1].indent) {
      stack.push({ type, indent });
      out.push(`<${type} class="md-list">`);
    } else {
      while (stack.length > 1 && indent < stack[stack.length - 1].indent) {
        closeTop();
      }
      if (stack[stack.length - 1].type !== type) {
        closeTop();
        stack.push({ type, indent });
        out.push(`<${type} class="md-list">`);
      } else {
        out.push("</li>");
      }
    }

    const taskMatch = !item.ordered ? TASK_ITEM_RE.exec(item.text) : null;
    if (taskMatch) {
      const checked = taskMatch[1].toLowerCase() === "x";
      out.push(
        `<li class="md-task-item"><span class="md-check${checked ? " is-checked" : ""}" aria-hidden="true">${checked ? "✓" : ""}</span><span>${renderInline(taskMatch[2])}</span>`
      );
    } else {
      out.push(`<li>${renderInline(item.text)}`);
    }
    if (item.extraLines.length) {
      out.push(`<br />${item.extraLines.map((l) => renderInline(l)).join("<br />")}`);
    }
  }

  while (stack.length) closeTop();
  return out.join("");
}

function renderBlocks(text, depth = 0) {
  const lines = text.split("\n");
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 1) 空行
    if (!line.trim()) {
      i++;
      continue;
    }

    // 2) 围栏代码块（``` 或 ~~~）
    const fence = FENCE_OPEN_RE.exec(line);
    if (fence) {
      const fenceStr = fence[1];
      const fenceChar = fenceStr[0];
      const fenceLen = fenceStr.length;
      const lang = fence[2].trim().split(/\s+/)[0] || "";
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}\\s*$`);
      const codeLines = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const codeText = codeLines.join("\n");
      const safeLang = escapeHtml(lang);
      html.push(
        `<div class="md-code-block"><div class="md-code-head"><span class="md-code-lang">${safeLang || "code"}</span><button type="button" class="md-code-copy" data-md-copy-code>${tr("复制", "Copy")}</button></div><pre class="md-pre"><code>${escapeHtml(codeText)}</code></pre></div>`
      );
      continue;
    }

    // 3) 标题
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      html.push(`<h${level} class="md-h md-h${level}">${renderInline(heading[2])}</h${level}>`);
      i++;
      continue;
    }

    // 4) 分割线
    if (HR_RE.test(line)) {
      html.push(`<hr class="md-hr" />`);
      i++;
      continue;
    }

    // 5) 引用块
    const quote = QUOTE_RE.exec(line);
    if (quote) {
      const qLines = [];
      while (i < lines.length) {
        const m = QUOTE_RE.exec(lines[i]);
        if (!m) break;
        qLines.push(m[1]);
        i++;
      }
      const inner = depth < 4 ? renderBlocks(qLines.join("\n"), depth + 1) : `<p class="md-p">${escapeHtml(qLines.join("\n"))}</p>`;
      html.push(`<blockquote class="md-quote">${inner}</blockquote>`);
      continue;
    }

    // 6) GFM 表格
    if (line.includes("|") && i + 1 < lines.length) {
      const aligns = parseTableAlignments(lines[i + 1]);
      if (aligns) {
        const headers = splitTableRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|") && !FENCE_OPEN_RE.test(lines[i])) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        const colCount = Math.max(headers.length, aligns.length);
        const alignAttr = (idx) => (aligns[idx] ? ` style="text-align:${aligns[idx]}"` : "");
        const ths = Array.from({ length: colCount }, (_, idx) => `<th${alignAttr(idx)}>${renderInline(headers[idx] || "")}</th>`).join("");
        const trs = rows
          .map(
            (r) =>
              `<tr>${Array.from({ length: colCount }, (_, idx) => `<td${alignAttr(idx)}>${renderInline(r[idx] || "")}</td>`).join("")}</tr>`
          )
          .join("");
        html.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${ths}</tr></thead>${trs ? `<tbody>${trs}</tbody>` : ""}</table></div>`);
        continue;
      }
    }

    // 7) 有序 / 无序列表（支持缩进嵌套与任务复选框）
    const listMatch = LIST_ITEM_RE.exec(line);
    if (listMatch) {
      const items = [];
      while (i < lines.length) {
        const cur = lines[i];
        if (!cur.trim()) {
          // 若空行后紧跟同类缩进列表项，允许宽松列表连续
          if (i + 1 < lines.length && LIST_ITEM_RE.test(lines[i + 1])) {
            i++;
            continue;
          }
          break;
        }
        const m = LIST_ITEM_RE.exec(cur);
        if (m) {
          items.push({
            indent: m[1].length,
            ordered: Boolean(m[3]),
            text: m[4],
            extraLines: [],
          });
          i++;
          continue;
        }
        // 缩进续行归属上一个列表项
        if (items.length && /^ {2,}\S/.test(cur) && !FENCE_OPEN_RE.test(cur)) {
          items[items.length - 1].extraLines.push(cur.trim());
          i++;
          continue;
        }
        break;
      }
      html.push(renderListItems(items));
      continue;
    }

    // 8) 普通段落（块内单换行保留为 <br />，契合 Agent 逐行回复习惯）
    const paraLines = [line];
    i++;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    html.push(`<p class="md-p">${paraLines.map((l) => renderInline(l)).join("<br />")}</p>`);
  }

  return html.join("");
}

export function renderMarkdown(raw) {
  const normalized = String(raw ?? "").replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  if (!normalized.trim()) return "";
  return renderBlocks(normalized, 0);
}

// 清洗 Markdown 符号，用于单行摘要、任务列表预览、Tooltip 等纯文本展示位
export function stripMarkdown(raw) {
  let s = String(raw ?? "").replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  if (!s.trim()) return "";
  // 去掉围栏代码标记，保留内容
  s = s.replace(/^ {0,3}(?:`{3,}|~{3,})[^\n]*$/gm, " ");
  // 去掉水平分割线与表格分隔行
  s = s.replace(/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/gm, " ");
  s = s.replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, " ");
  // 去掉行首标题、引用、任务复选框与列表符号
  s = s.replace(/^ {0,3}#{1,6}\s+/gm, "");
  s = s.replace(/^ {0,3}>\s?/gm, "");
  s = s.replace(/^ {0,6}[-*+]\s+\[[ xX]\]\s+/gm, "");
  s = s.replace(/^ {0,6}(?:[-*+]|\d{1,9}[.)])\s+/gm, "");
  // 表格竖线压成空格
  s = s.replace(/\|/g, " ");
  // 图片与链接保留可读文案
  s = s.replace(/!\[([^\]\n]*)\]\([^)\s\n]+(?:\([^)\s\n]*\)[^)\s\n]*)*\)/g, "$1");
  s = s.replace(/\[([^\]\n]+)\]\([^)\s\n]+(?:\([^)\s\n]*\)[^)\s\n]*)*\)/g, "$1");
  // 行内代码去反引号
  s = s.replace(/(`+)([^\n]*?)\1/g, "$2");
  // 粗体 / 斜体 / 删除线（同样保护标识符下划线）
  s = s.replace(/(?<!\*)\*\*\*(?!\s|\*)([^*\n]+?)(?<!\s|\*)\*\*\*(?!\*)/g, "$1");
  s = s.replace(/(?<!\*)\*\*(?!\s|\*)([^*\n]+?)(?<!\s|\*)\*\*(?!\*)/g, "$1");
  s = s.replace(/(?<![A-Za-z0-9_])__(?!\s|_)([^_\n]+?)(?<!\s|_)__(?![A-Za-z0-9_])/g, (m, inner) =>
    /^[a-z][a-z0-9]*$/.test(inner) ? m : inner
  );
  s = s.replace(/~~(?!\s|~)([^~\n]+?)(?<!\s|~)~~/g, "$1");
  s = s.replace(/(?<!\*)\*(?!\s|\*)([^*\n]+?)(?<!\s|\*)\*(?!\*)/g, "$1");
  s = s.replace(/(?<![A-Za-z0-9_])_(?!\s|_)([^_\n]+?)(?<!\s|_)_(?![A-Za-z0-9_])/g, "$1");
  // 压平多行与多余空白
  return s.replace(/\s+/g, " ").trim();
}

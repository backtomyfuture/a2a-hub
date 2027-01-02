// 守护进程共享任务准备工具（供 DeviceDaemon 与 AgentDaemon 共用，消除 ~240 行重复代码）。
// 负责附件去重下载落盘、运行目录 input.json / prompt.txt 生成与防串名 Prompt 拼装。

import fs from "node:fs";
import path from "node:path";
import { sanitizeSlug } from "../core/config.mjs";
import { trustedTaskTitle } from "../core/event-hooks.mjs";
import { extractHubFileId } from "../store/files.mjs";

export function collectTaskAttachments(task) {
  const all = [];
  if (Array.isArray(task?.attachments)) {
    for (const att of task.attachments) {
      if (att) all.push(att);
    }
  }
  if (Array.isArray(task?.messages)) {
    for (const m of task.messages) {
      if (!Array.isArray(m?.attachments)) continue;
      for (const att of m.attachments) {
        if (att) all.push(att);
      }
    }
  }
  const seen = new Set();
  const deduped = [];
  for (const att of all) {
    const fid = extractHubFileId(att);
    const key = fid
      ? `hub:${fid}`
      : typeof att === "string"
        ? `str:${att.trim()}`
        : String(att?.uri || att?.url || JSON.stringify(att));
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(att);
  }
  return deduped;
}

export function sleepAbortable(ms, signal, { unref = false } = {}) {
  if (!ms || ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    // 默认保持 ref，避免守护进程在退避重试/暂停等待且无其他活跃句柄时被 Node 静默以退出码 0 终止；
    // 调用 stop() 时会通过 signal.abort() 立刻 clearTimeout 放行，仅 stop() 自身竞态兜底显式传 unref=true。
    if (unref && typeof timer.unref === "function") timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const REMOTE_TERMINAL_STATES = new Set(["canceled", "rejected", "failed", "completed"]);
const CLAIM_CONFLICT_CODES = new Set(["stale_claim", "claim_ownership_mismatch", "invalid_state", "lease_expired"]);

// 仅认定认领冲突 / 状态冲突类错误，避免把其他业务 409（如 agent_paused）误当成过时回执静默吞掉。
export const isClaimConflictError = (err) =>
  CLAIM_CONFLICT_CODES.has(err?.code) ||
  (err?.status === 409 && (!err?.code || err.code === "http_409"));

// 权威租约剩余毫秒数：统一基于 Hub 同刻 server_now 与 task.lease_until，并用单调时钟保守扣除请求耗时。
export function computeAuthoritativeLeaseRemainingMs(res, sentMonoMs, nowMonoMs = performance.now()) {
  const leaseUntil = res?.task?.lease_until;
  const serverNow = res?.server_now;
  if (
    typeof leaseUntil !== "number" ||
    !Number.isFinite(leaseUntil) ||
    leaseUntil <= 0 ||
    typeof serverNow !== "number" ||
    !Number.isFinite(serverNow) ||
    serverNow <= 0 ||
    !Number.isFinite(sentMonoMs) ||
    !Number.isFinite(nowMonoMs)
  ) {
    return NaN;
  }
  const elapsedMs = Math.max(0, nowMonoMs - sentMonoMs);
  return leaseUntil - serverNow - elapsedMs;
}

// 共享任务心跳守卫：claimTask 已刚设置 lease_until，等待首个 intervalMs 后周期续约，远端终态或认领失效（409/404）时立刻中止本地子进程。
export function startTaskHeartbeat({ client, taskId, leaseSec, claimToken = undefined, intervalMs, baseSignal, onSteers = null, nowFn = () => performance.now() }) {
  const execAbort = new AbortController();
  const signal = baseSignal ? AbortSignal.any([baseSignal, execAbort.signal]) : execAbort.signal;
  let cancelled = false, settled = false, hbTimer = null;
  let leaseTimer = null, leaseDeadline = null;
  const stop = () => {
    settled = true;
    if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
    clearTimeout(leaseTimer);
  };
  const abort = (reason) => {
    if (settled || cancelled) return;
    cancelled = true;
    stop();
    execAbort.abort(reason ? new Error(reason) : undefined);
  };
  // 仅发送前确认成功的任务启用。断网时收不到 Hub 的 409，设备也必须自行中止该任务。
  const checkLease = () => {
    if (leaseDeadline !== null && nowFn() >= leaseDeadline) abort("lease_expired");
    return !settled && !signal.aborted;
  };
  const trackLease = (task, sentMono, serverNow) => {
    if (!checkLease() || task?.id !== taskId || task.state !== "working") return;
    if (typeof task.updated_at === "number" && Number.isFinite(task.updated_at) && serverNow < task.updated_at) return;
    const nowMono = nowFn();
    const remaining = computeAuthoritativeLeaseRemainingMs({ task, server_now: serverNow }, sentMono, nowMono);
    if (!Number.isFinite(remaining)) return;
    if (remaining <= 0) {
      if (leaseDeadline === null) abort("lease_expired");
      return;
    }
    // 用单调时钟发包时刻 + Hub 权威租约时长（lease_until - server_now）计算截止点，免疫跨机时钟偏差与本机墙钟回拨。
    const deadline = sentMono + (task.lease_until - serverNow);
    if (leaseDeadline !== null && deadline <= leaseDeadline) return;
    leaseDeadline = deadline;
    clearTimeout(leaseTimer);
    const timerMs = deadline - nowMono;
    if (timerMs <= 0) return abort("lease_expired");
    leaseTimer = setTimeout(() => abort("lease_expired"), timerMs);
    leaseTimer.unref?.();
  };
  const beat = () => {
    if (!checkLease()) return Promise.resolve();
    const sentMono = nowFn();
    try {
      return Promise.resolve(client.heartbeat(taskId, { progress: { stage: "running" }, leaseSec, signal, ...(claimToken ? { claimToken } : {}) }))
        .then((res) => {
          if (!checkLease()) return res;
          if (leaseDeadline !== null) {
            if (res?.ok !== true || res.task?.id !== taskId) return res;
            trackLease(res.task, sentMono, res.server_now);
          }
          const s = res?.task?.state;
          if (s && REMOTE_TERMINAL_STATES.has(s)) {
            abort(`任务已在服务端变为 ${s}`);
            return res;
          }
          const steers = res?.pending_steers ?? res?.task?.pending_steers;
          if (Array.isArray(steers) && steers.length > 0 && typeof onSteers === "function") {
            try { onSteers(steers); } catch {}
          }
          return res;
        })
        .catch((err) => {
          if (isClaimConflictError(err) || err?.status === 404 || err?.code === "task_not_found") {
            abort(`心跳收到服务端终态响应 (${err?.status || err?.code})`);
          }
        });
    } catch {
      /* 心跳发送异常不打断任务 */
      return Promise.resolve();
    }
  };
  hbTimer = setInterval(beat, intervalMs);
  if (typeof hbTimer.unref === "function") hbTimer.unref();
  return { signal, isAborted: () => cancelled, settle: stop, stop, abort, flush: beat, trackLease, checkLease };
}

export function collectAnswersSinceLastQuestion(messages) {
  const msgs = Array.isArray(messages) ? messages : [];
  let lastQIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.kind === "question") {
      lastQIdx = i;
      break;
    }
  }
  if (lastQIdx < 0) return [];
  return msgs
    .slice(lastQIdx + 1)
    .filter(
      (m) =>
        m &&
        (m.kind === "answer" ||
          (m.kind === "auth_decision" && typeof m.body === "string" && m.body.trim() !== ""))
    );
}

export function buildTaskPrompt(
  task,
  {
    agentId = "",
    deviceId = "",
    downloaded = [],
    failedDownloads = [],
    externalAttachments = [],
    inputPath = "",
    executionHint = "",
    resumeAfterQuestion = false,
    resumeAfterReclaim = false,
    isResumingSession = false,
    lastSeenSeq = 0,
    seenTaskIds = null,
  } = {}
) {
  const parts = [];
  // 在指令开头固定写入当前执行节点的真实身份，防止同 Thread 多节点并发扇出时自报身份错位。
  parts.push("### 当前执行节点身份");
  parts.push(`- 你的 Agent ID：${task.to_agent_id || agentId}`);
  if (deviceId) parts.push(`- 所属设备：${deviceId}`);
  parts.push(`- 任务 ID：${task.id}`);
  parts.push(`- 线程 ID：${task.context_id}`);
  parts.push(`- 发起方：${task.from_node}`);
  const cleanHint = String(executionHint || "").trim();
  if (cleanHint) {
    parts.push(`- 执行边界：${cleanHint}`);
  }
  parts.push("");

  const msgs = Array.isArray(task.messages) ? task.messages : [];
  const resumeAnswers = resumeAfterQuestion ? collectAnswersSinceLastQuestion(msgs) : [];

  if (resumeAnswers.length > 0) {
    // 追问续接时仅发送新增回复与身份边界，避免向已存在的本地线程会话重复投喂整篇初始指令。
    parts.push("### 续接回复（回答上一轮追问，继续当前任务）");
    for (const n of resumeAnswers) {
      const bodyText = String(n.body || "").trim() || "(见附件)";
      parts.push(`- [${n.kind}] ${bodyText}`);
    }
  } else if (resumeAfterReclaim) {
    // 守护进程在保存会话后、提交回执前发生中断并被中台重新认领时，发轻量续接确认避免在原线程重复投递整篇首条指令。
    parts.push("### 续接确认（任务因异常中断后重新认领）");
    parts.push("上一轮执行已在本线程创建会话但回执未成功提交中台；请检查本线程既有进度，若已完成请直接输出最终结论，若未完成请继续完成当前任务。");
  } else {
    // 本地 CLI 已通过 --resume 持有自身对话历史，续聊时不再重复拼入整段 context_history 避免叠罗汉；
    // 但若期间有其他 Agent 产出了新任务进展（如 Claude -> Codex -> Claude），仍需注入增量摘要防止上下文断档。
    if (!isResumingSession && Array.isArray(task.context_history) && task.context_history.length > 0) {
      parts.push("### 同线程其他/前序任务记录（仅供参考，非你本节点身份）");
      for (const h of task.context_history) {
        const rawInput = String(h.input_text || "");
        const inputFallback = rawInput.length > 1200 ? `${rawInput.slice(0, 1200)}…` : rawInput;
        parts.push(`- [${h.to_agent_id} | ${h.state}] ${h.title}: ${h.summary || inputFallback}`);
      }
      parts.push("");
    } else if (isResumingSession && Array.isArray(task.context_history) && task.context_history.length > 0) {
      const selfAgentId = String(task.to_agent_id || agentId || "").trim();
      const seenSet = seenTaskIds instanceof Set
        ? seenTaskIds
        : new Set(Array.isArray(seenTaskIds) ? seenTaskIds : []);
      const deltaHistory = task.context_history.filter((h) => {
        if (!h || typeof h !== "object") return false;
        // 绝不把当前 Agent 自己的前序任务重复注入到「其他 Agent 增量进展」中
        if (selfAgentId && h.to_agent_id === selfAgentId) return false;
        if (seenSet.size > 0 && h.task_id && seenSet.has(h.task_id)) return false;
        const hSeq = Number(h.changed_seq);
        if (Number.isFinite(hSeq) && hSeq > 0 && lastSeenSeq > 0) {
          return hSeq > lastSeenSeq;
        }
        return Boolean(h.to_agent_id && h.to_agent_id !== selfAgentId);
      });
      if (deltaHistory.length > 0) {
        parts.push("### 【其他 Agent 增量进展】（自你上次会话后的新输出，非你本节点身份）");
        for (const h of deltaHistory) {
          const rawInput = String(h.input_text || "");
          const inputFallback = rawInput.length > 600 ? `${rawInput.slice(0, 600)}…` : rawInput;
          const body = String(h.summary || inputFallback || "");
          const clipped = body.length > 1600 ? `${body.slice(0, 1600)}…` : body;
          parts.push(`- [${h.to_agent_id} | ${h.state}] ${h.title}: ${clipped}`);
        }
        parts.push("");
      }
    }

    const extraNotes = msgs.filter((m) => m.kind === "answer" || m.kind === "auth_decision");
    parts.push("### 当前任务目标");
    if (task.title) {
      // 仅剔除外部事件动态标题后缀，保留中台自身前后缀（如 [第2轮]、· 步骤名），防提示词注入绕过 <external-check-data> 围栏
      const safeTitle = trustedTaskTitle(task);
      if (safeTitle) parts.push(`标题：${safeTitle}`);
    }
    if (task.input_text) {
      parts.push(task.input_text);
    } else if (!task.title) {
      parts.push("(未提供具体任务文本)");
    }

    if (extraNotes.length > 0) {
      parts.push("");
      parts.push("### 机主/发起方最新补充说明");
      for (const n of extraNotes) {
        parts.push(`- [${n.kind}] ${n.body}`);
      }
    }
  }

  if (downloaded.length > 0 || failedDownloads.length > 0 || externalAttachments.length > 0) {
    parts.push("");
    parts.push("### 任务附件");
    for (const d of downloaded) {
      const sizePart = Number.isFinite(Number(d.size)) ? `${d.size} bytes` : "未知大小";
      const mimePart = d.mime ? `, ${d.mime}` : "";
      parts.push(`- [已下载] ${d.name} (${sizePart}${mimePart}) | URI: ${d.uri} | 本机绝对路径: ${d.local_path}`);
    }
    for (const f of failedDownloads) {
      parts.push(`- [下载失败] ${f.name} | URI: ${f.uri} | 原因: ${f.error}（如任务依赖该附件，请在回执中如实说明读取失败及原因）`);
    }
    for (const ex of externalAttachments) {
      parts.push(`- [外部附件] ${ex.name} | URL: ${ex.uri}`);
    }
    if (downloaded.length > 0) {
      parts.push("提示：以上 [已下载] 附件已自动落盘到本机上述绝对路径，请直接使用本地文件读取工具查看内容。");
    }
    if (inputPath) {
      parts.push(`完整任务输入元数据 JSON：${inputPath}`);
    }
  }
  if (task?.params?.receipt_schema && typeof task.params.receipt_schema === "object") {
    parts.push("");
    parts.push("### 回执结构要求 (receipt_schema)");
    parts.push("本任务已声明回执结构契约，提交回执时 `receipt.data` 必须符合以下 JSON Schema：");
    parts.push("```json");
    parts.push(JSON.stringify(task.params.receipt_schema, null, 2));
    parts.push("```");
  }
  return parts.join("\n");
}

export function saveTaskRunLogs(runDir, { stdout = "", stderr = "", maxBytes = 2 * 1024 * 1024 } = {}) {
  if (!runDir) return;
  const writeBounded = (filename, content) => {
    const buf = Buffer.from(String(content || ""), "utf8");
    const safeBuf = buf.byteLength > maxBytes ? buf.subarray(buf.byteLength - maxBytes) : buf;
    const target = path.join(runDir, filename);
    fs.writeFileSync(target, safeBuf, { mode: 0o600 });
    try { fs.chmodSync(target, 0o600); } catch {}
  };
  try {
    writeBounded("stdout.log", stdout);
    writeBounded("stderr.log", stderr);
  } catch { /* 日志落盘失败不影响任务主流程 */ }
}

export async function prepareTaskRunDir(
  task,
  {
    configDir,
    client,
    agentId = "",
    deviceId = "",
    executionHint = "",
    resumeAfterQuestion = false,
    resumeAfterReclaim = false,
    isResumingSession = false,
    lastSeenSeq = 0,
    seenTaskIds = null,
    signal = null,
    logTag = "daemon",
    logger = console,
  } = {}
) {
  const runDir = path.join(configDir, "runs", sanitizeSlug(task.id, "task"));
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });

  const inputPath = path.join(runDir, "input.json");
  const prevDownloadedById = new Map();
  try {
    if (fs.existsSync(inputPath)) {
      const prevInput = JSON.parse(fs.readFileSync(inputPath, "utf8"));
      for (const prev of Array.isArray(prevInput?.downloaded_files) ? prevInput.downloaded_files : []) {
        if (prev?.id && prev?.local_path) {
          prevDownloadedById.set(String(prev.id), prev);
        }
      }
    }
  } catch {}

  const downloaded = [];
  const failedDownloads = [];
  const externalAttachments = [];
  const attachments = collectTaskAttachments(task);
  if (attachments.length > 0) {
    const filesDir = path.join(runDir, "files");
    fs.mkdirSync(filesDir, { recursive: true });
    const usedNames = new Set();
    for (let idx = 0; idx < attachments.length; idx++) {
      const att = attachments[idx];
      const fileId = extractHubFileId(att);
      if (fileId) {
        const uri = (typeof att === "object" && att?.uri) || `hub://files/${fileId}`;
        const displayName = path.basename(String((typeof att === "object" && att?.name) || `${fileId}.bin`)).slice(0, 200) || `${fileId}.bin`;
        const fname = usedNames.has(displayName) ? `${idx + 1}_${displayName}` : displayName;
        const dest = path.join(filesDir, fname);
        const expectedSize = typeof att === "object" && Number.isFinite(Number(att?.size)) ? Number(att.size) : null;
        try {
          // 同任务重试/再认领时，若目标文件已落盘且文件 ID / 大小一致，跳过重复下载
          let reusedSize = null;
          const prevEntry = prevDownloadedById.get(fileId);
          if (prevEntry && prevEntry.local_path === dest && fs.existsSync(dest)) {
            const st = fs.statSync(dest);
            if (st.isFile() && st.size === Number(prevEntry.size) && (expectedSize === null || st.size === expectedSize)) {
              reusedSize = st.size;
            }
          } else if (expectedSize !== null && expectedSize >= 0 && fs.existsSync(dest)) {
            const st = fs.statSync(dest);
            if (st.isFile() && st.size === expectedSize) {
              reusedSize = st.size;
            }
          }

          if (reusedSize !== null) {
            usedNames.add(fname);
            downloaded.push({
              id: fileId,
              uri,
              name: displayName,
              mime: (typeof att === "object" && att?.mime) || "",
              size: reusedSize,
              local_path: dest,
            });
            continue;
          }

          let fileSize = 0;
          if (typeof client?.downloadFileToPath === "function") {
            const dlRes = await client.downloadFileToPath(fileId, dest, { signal });
            usedNames.add(fname);
            if (dlRes && Number.isFinite(Number(dlRes.size))) {
              fileSize = Number(dlRes.size);
            } else {
              try { fileSize = fs.statSync(dest).size; } catch { fileSize = 0; }
            }
          } else {
            const buf = await client.downloadFile(fileId, { signal });
            usedNames.add(fname);
            fs.writeFileSync(dest, buf, { mode: 0o600 });
            fileSize = buf.byteLength;
          }
          downloaded.push({
            id: fileId,
            uri,
            name: displayName,
            mime: (typeof att === "object" && att?.mime) || "",
            size: fileSize,
            local_path: dest,
          });
        } catch (err) {
          const errMsg = err?.message || String(err);
          logger?.warn?.(`[${logTag}] 下载任务 ${task.id} 附件 ${fileId} 失败: ${errMsg}`);
          failedDownloads.push({ id: fileId, uri, name: displayName, error: errMsg });
        }
      } else {
        const extUri = typeof att === "string" ? att.trim() : String(att?.uri || att?.url || "").trim();
        if (extUri) {
          externalAttachments.push({
            uri: extUri,
            name: (typeof att === "object" && att?.name) || extUri.split("/").pop() || "attachment",
            ...(typeof att === "object" && att?.mime ? { mime: att.mime } : {}),
            ...(typeof att === "object" && Number.isFinite(Number(att?.size)) ? { size: Number(att.size) } : {}),
          });
        }
      }
    }
  }

  const inputObj = {
    task_id: task.id,
    context_id: task.context_id,
    from_node: task.from_node,
    to_agent_id: task.to_agent_id || agentId,
    ...(deviceId ? { device_id: deviceId } : {}),
    run_dir: runDir,
    title: task.title,
    input_text: task.input_text,
    model: task.model || "",
    thinking_level: task.thinking_level || "",
    workspace: task.workspace || "",
    params: task.params || {},
    attachments,
    downloaded_files: downloaded,
    failed_downloads: failedDownloads,
    external_attachments: externalAttachments,
    context_history: task.context_history || [],
    messages: task.messages || [],
  };
  fs.writeFileSync(inputPath, JSON.stringify(inputObj, null, 2), { mode: 0o600 });
  try { fs.chmodSync(inputPath, 0o600); } catch {}

  const promptText = buildTaskPrompt(task, {
    agentId,
    deviceId,
    downloaded,
    failedDownloads,
    externalAttachments,
    inputPath,
    executionHint,
    resumeAfterQuestion,
    resumeAfterReclaim,
    isResumingSession,
    lastSeenSeq,
    seenTaskIds,
  });
  const promptPath = path.join(runDir, "prompt.txt");
  fs.writeFileSync(promptPath, promptText, { mode: 0o600 });
  try { fs.chmodSync(promptPath, 0o600); } catch {}

  return { runDir, inputPath, promptPath, promptText };
}

// 电脑设备守护进程（DeviceDaemon，v2.0）。
// 核心改进：
// 1. 真正的多 Worker 并发调度池（maxConcurrent，默认 4）：不同 Worker 或不同 Thread 并行执行，互不阻塞。
// 2. 同 (context_id, worker_key) 严格串行，防止同一 CLI --resume 会话并发冲突。
// 3. 本地 workers.json 变动自动同步到 Hub，且高危/预检任务执行前校验机主审批放行状态。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clampTimeoutSec,
  enrichWorkerSyncEntry,
  findCliSpec,
  loadConfigJson,
  loadWorkersJson,
  resolveClientToken,
  sanitizeCommandError,
  sanitizeSlug,
  taskHeartbeatIntervalMs,
  taskLivenessLeaseSec,
  validateWorkerCommand,
} from "../core/config.mjs";
import { markHubReceipt, recordActiveWorker } from "../core/active-task.mjs";
import { extractLastAuthRequest, isTaskApproved } from "../core/server-secret.mjs";
import { runDetachedCommand } from "../core/proc.mjs";
import { formatCliFailure, parseCliOutput, renderWorkerCommand } from "../core/receipt.mjs";
import { pruneLocalArtifacts } from "../core/retention.mjs";
import { SessionStore } from "../core/session-store.mjs";
import { buildThinkingArgs, normalizeThinkingLevel } from "../core/thinking.mjs";
import { GatewayClient } from "./gateway-client.mjs";
import { buildTaskPrompt, isClaimConflictError, prepareTaskRunDir, sleepAbortable, startTaskHeartbeat } from "./task-runner.mjs";

const DEFAULT_RISK_PATTERNS = [
  /\brm\s+-[a-z]*r[a-z]*f\b/i,
  /\brm\s+-[a-z]*f[a-z]*r\b/i,
  /\bsudo\b/i,
  /\bgit\s+push\b[^\n]*(?:\s--force(?:-with-lease)?\b|\s-f\b)/i,
  /\bdrop\s+(?:table|database)\b/i,
  /\b(?:curl|wget)\b[\s\S]*?\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i,
  /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=)\b/i,
];

export class DeviceDaemon {
  constructor({
    configDir,
    deviceId,
    hubUrl,
    token = "",
    client = null,
    maxConcurrent = undefined,
    runner = runDetachedCommand,
    validateWorker = undefined,
    pollTimeoutSec = 35,
    heartbeatIntervalMs = undefined,
    maintenanceIntervalMs = 3600 * 1000,
    manageLocalRetention = true,
    logger = console,
  } = {}) {
    this.configDir = configDir;
    const cfg = loadConfigJson(configDir);
    this.deviceId = sanitizeSlug(deviceId || cfg.deviceId || os.hostname(), "device");
    this.hubUrl = String(hubUrl || cfg.hubUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
    this.token = resolveClientToken(configDir, { explicitToken: token, prefer: "device" });
    this.client = client || new GatewayClient(this.hubUrl, { token: this.token });
    // 未显式传参时优先以本机 config.json 为唯一权威，缺失则回落默认 4
    this.maxConcurrent = Math.max(Number(maxConcurrent ?? cfg.maxConcurrent ?? 4) || 4, 1);
    this.runner = runner;
    // 默认对真实运行器启用本地命令可执行性校验；单测注入 mock runner 时可通过 validateWorker 显式开启。
    this.validateWorker = validateWorker !== undefined
      ? validateWorker
      : (runner === runDetachedCommand ? validateWorkerCommand : null);
    this.pollTimeoutSec = pollTimeoutSec;
    this.heartbeatIntervalMs = heartbeatIntervalMs !== undefined
      ? Math.max(Number(heartbeatIntervalMs) || 0, 20)
      : taskHeartbeatIntervalMs();
    this.maintenanceIntervalMs = Math.max(Number(maintenanceIntervalMs) || 3600 * 1000, 1000);
    this.manageLocalRetention = Boolean(manageLocalRetention);
    this.logger = logger;

    this.sessionStore = new SessionStore(configDir);
    this.workers = [];
    this._workersMtime = -1;
    this._warnedCommandErrors = new Map(); // workerKey -> lastReason
    this._activeTasks = new Map(); // taskId -> Promise
    this._contextTail = new Map(); // `${context_id}::${worker_key}` -> Promise
    this._running = false;
    this._seq = 0;
    this._pollAbort = new AbortController();
    this._taskAbort = new AbortController();
    this._maintenanceTimer = null;
  }

  getActiveTaskIds() {
    return [...this._activeTasks.keys()];
  }

  async _pruneArtifacts({ nowMs = Date.now() } = {}) {
    const activeIds = new Set(this.getActiveTaskIds());
    const activeContextIds = new Set();
    // 独立 Edge 节点在清理前向 Hub 拉取本设备全部非终态任务（含 submitted / input-required / auth-required）及其线程，
    // 若 Hub 暂不可达则只做日志轮转、跳过 runs/ 与 sessions/ 删除，防止断网期间误删挂起任务目录。
    let canPruneDirs = true;
    if (typeof this.client?.listTasks === "function") {
      canPruneDirs = false;
      try {
        const res = await this.client.listTasks({
          states: "submitted,working,input-required,auth-required",
          summary: "1",
          limit: 1000,
        });
        if (Array.isArray(res?.tasks)) {
          for (const t of res.tasks) {
            if (t?.id) activeIds.add(t.id);
            if (t?.context_id) activeContextIds.add(t.context_id);
          }
          canPruneDirs = true;
        }
      } catch {}
    }
    try {
      return pruneLocalArtifacts(this.configDir, {
        activeTaskIds: activeIds,
        activeContextIds,
        ...(canPruneDirs ? {} : { runsMaxAgeDays: 0, sessionsMaxAgeDays: 0 }),
        nowMs,
      });
    } catch {
      return null;
    }
  }

  _loadWorkersIfChanged() {
    const filePath = path.join(this.configDir, "workers.json");
    let mtime = 0;
    try {
      mtime = fs.statSync(filePath).mtimeMs;
    } catch {
      mtime = 0;
    }
    // workers 为空时也要比较 mtime，否则每轮都判定“已变更”并重复同步，形成热循环
    if (mtime === this._workersMtime) return false;
    this._workersMtime = mtime;
    this.workers = loadWorkersJson(this.configDir);
    return true;
  }

  async syncNow() {
    this._loadWorkersIfChanged();
    const payload = this.workers
      .filter((w) => w && w.key)
      .map((w) => {
        let commandError = "";
        if (w.enabled !== false && typeof this.validateWorker === "function") {
          const check = this.validateWorker(w);
          if (check && check.ok === false && check.blocking !== false) {
            commandError = sanitizeCommandError(check.reason || "本地命令不可执行");
            if (this._warnedCommandErrors.get(w.key) !== commandError) {
              this._warnedCommandErrors.set(w.key, commandError);
              this.logger.warn?.(`[device-daemon] Worker ${w.key} 不可执行: ${commandError}`);
            }
          } else {
            this._warnedCommandErrors.delete(w.key);
          }
        }
        return enrichWorkerSyncEntry(w, { commandError });
      });

    const res = await this.client.syncDevice(
      this.deviceId,
      payload,
      {
        platform: os.platform(),
        os_info: `${os.type()} ${os.release()} (${os.arch()})`,
        transport: "longpoll",
        max_concurrent: this.maxConcurrent,
      },
      { signal: this._pollAbort.signal }
    );
    return res;
  }

  _findWorkerByAgentId(agentId) {
    const prefix = `${this.deviceId}--`;
    const key = agentId.startsWith(prefix) ? agentId.slice(prefix.length) : agentId;
    return this.workers.find((w) => w.key === key) || null;
  }

  _buildPrompt(task, opts = {}) {
    return buildTaskPrompt(task, { ...opts, deviceId: this.deviceId });
  }

  async _prepareRunDir(task) {
    return await prepareTaskRunDir(task, {
      configDir: this.configDir,
      client: this.client,
      deviceId: this.deviceId,
      logTag: "device-daemon",
      logger: this.logger,
    });
  }

  async executeTask(task) {
    const claimToken = task.claim_token || undefined;
    const claimTokenOpt = claimToken ? { claimToken } : {};
    const worker = this._findWorkerByAgentId(task.to_agent_id);
    if (!worker) {
      await this.client.fail(task.id, {
        error: `本地未找到 Worker 配置: ${task.to_agent_id}`,
        retryable: false,
        ...claimTokenOpt,
      });
      return;
    }

    // 校验高危审批或预检放行
    const authReq = extractLastAuthRequest(task);
    const needApproval = worker.approval_policy === "always" || Boolean(authReq);
    let lastApprovedDecisionIdx = -1;

    if (needApproval) {
      if (!authReq) {
        await this.client.requestAuth(task.id, {
          reason: `本地 Worker「${worker.name || worker.key}」要求机主确认后执行`,
          riskLevel: "preflight",
          ...claimTokenOpt,
        });
        return;
      }
      const verdict = isTaskApproved(task);
      if (!verdict.ok) {
        await this.client.fail(task.id, { error: verdict.error, retryable: false, ...claimTokenOpt });
        return;
      }
      lastApprovedDecisionIdx = verdict.approvedIndex;
    }

    if (worker.approval_policy === "risk") {
      // 独立检查未覆盖在已批准签名之后的新增文本：
      // 1) 首次未审批时扫描原始指令与全部追问补答；
      // 2) 曾经审批过但后续（如机主或发起方补答）又追加了新的高危指令时，也必须重新发起审批。
      const msgs = Array.isArray(task.messages) ? task.messages : [];
      const unscannedMsgs = lastApprovedDecisionIdx >= 0 ? msgs.slice(lastApprovedDecisionIdx + 1) : msgs;
      const answerTexts = unscannedMsgs.filter((m) => m.kind === "answer" && m.body).map((m) => String(m.body));
      const riskTexts = lastApprovedDecisionIdx >= 0 ? answerTexts : [String(task.input_text || ""), ...answerTexts];
      const hitText = riskTexts.find((txt) => DEFAULT_RISK_PATTERNS.some((re) => re.test(txt)));
      if (hitText) {
        await this.client.requestAuth(task.id, {
          reason: "任务文本或补充回复命中高危命令关键词，等待机主确认放行",
          commandPreview: hitText.slice(0, 200),
          riskLevel: "high",
          ...claimTokenOpt,
        });
        return;
      }
    }

    const { runDir, promptPath, promptText } = await this._prepareRunDir(task);
    const prevSess = this.sessionStore.get(task.context_id, worker.key);
    const activeTpl = prevSess?.session_id && worker.resume_command ? worker.resume_command : worker.command;
    // 命令模板已通过参数传入提示词时，不再向 stdin 重复注入 promptText
    const usesPromptArg = /\{prompt(?:_file)?\}/.test(String(activeTpl || ""));
    const requestedModel = String(task.model || worker.default_model || "").trim();
    const requestedThinking = normalizeThinkingLevel(task.thinking_level || worker.default_thinking || "");
    const thinkingSpec =
      worker.thinking ||
      findCliSpec(worker.platform)?.thinking ||
      findCliSpec(worker.key)?.thinking ||
      null;
    const { effectiveLevel: effectiveThinking } = buildThinkingArgs(thinkingSpec, requestedThinking);
    const cmd = renderWorkerCommand({
      worker,
      prompt: promptText,
      promptFile: promptPath,
      sessionId: prevSess?.session_id || "",
      model: requestedModel,
      thinkingLevel: requestedThinking,
    });
    const timeoutSec = clampTimeoutSec(worker.timeout_sec || task.timeout_sec);
    const cwd = worker.cwd && fs.existsSync(worker.cwd) ? worker.cwd : os.homedir();

    // 租约只表示守护进程还活着，和任务超时分开。超时仍由 runner 到点杀进程。
    const hb = startTaskHeartbeat({
      client: this.client,
      taskId: task.id,
      leaseSec: taskLivenessLeaseSec(),
      claimToken,
      intervalMs: this.heartbeatIntervalMs,
      baseSignal: this._taskAbort.signal,
    });
    const rememberReceipt = () => {
      markHubReceipt({ configDir: this.configDir, taskId: task.id, runDir });
    };

    try {
      const res = await this.runner(
        cmd,
        usesPromptArg ? null : promptText,
        timeoutSec,
        cwd,
        {
          AH_AGENT_ID: task.to_agent_id,
          AH_DEVICE_ID: this.deviceId,
          AH_WORKER_KEY: worker.key,
          AH_TASK_ID: task.id,
          AH_CONTEXT_ID: task.context_id,
          AH_RUN_DIR: runDir,
        },
        {
          signal: hb.signal,
          onSpawn: (child) => {
            recordActiveWorker({ configDir: this.configDir, taskId: task.id, runDir, pid: child?.pid });
          },
        }
      );
      // runner 已返回结果：立刻停掉心跳并锁定 settle，防止在途 409 心跳回调吞掉合法完成结果。
      hb.settle();
      if (hb.isAborted()) {
        rememberReceipt();
        return;
      }
      const parsed = parseCliOutput(res.stdout, res.stderr);
      if (parsed.sessionId) {
        this.sessionStore.save(task.context_id, worker.key, {
          sessionId: parsed.sessionId,
          taskId: task.id,
          model: task.model || worker.default_model || "",
        });
      }

      if (res.code === 0 && !parsed.isError) {
        const text = parsed.text || "(执行完成，无输出文本)";
        await this.client.complete(task.id, {
          summary: text.slice(0, 240),
          text,
          usage: parsed.usage,
          data: {
            worker_key: worker.key,
            session_id: parsed.sessionId || prevSess?.session_id || "",
            requested_model: requestedModel,
            actual_model: parsed.actualModel || "",
            thinking_level: requestedThinking,
            effective_thinking: effectiveThinking,
          },
          ...claimTokenOpt,
        });
      } else {
        const errMsg = formatCliFailure(parsed, res.stderr, res.code);
        await this.client.fail(task.id, {
          error: errMsg,
          retryable: false,
          data: { code: res.code, signal: res.signal },
          ...claimTokenOpt,
        });
      }
      rememberReceipt();
    } catch (err) {
      hb.settle();
      if (hb.isAborted() || isClaimConflictError(err)) {
        if (!hb.isAborted()) {
          this.logger.warn?.(`[device-daemon] 丢弃过时任务回执 ${task.id}: ${err?.code || err?.message}`);
        }
        rememberReceipt();
        return;
      }
      try {
        await this.client.fail(task.id, {
          error: err?.message || String(err),
          retryable: false,
          ...claimTokenOpt,
        });
        rememberReceipt();
      } catch { /* 回执没交上，留给短租约回收 */ }
    } finally {
      hb.stop();
    }
  }

  _enqueueExecution(task) {
    if (this._activeTasks.has(task.id)) return;
    const workerKey = task.to_agent_id;
    const lockKey = `${task.context_id}::${workerKey}`;
    const prevChain = this._contextTail.get(lockKey) || Promise.resolve();

    const p = prevChain
      .catch(() => {})
      .then(() => this.executeTask(task))
      .catch((err) => {
        this.logger.error?.(`[device-daemon] 任务 ${task.id} 异常:`, err?.message || err);
      })
      .finally(() => {
        this._activeTasks.delete(task.id);
        if (this._contextTail.get(lockKey) === p) {
          this._contextTail.delete(lockKey);
        }
      });

    this._contextTail.set(lockKey, p);
    this._activeTasks.set(task.id, p);
  }

  async drainPendingTasks(candidates = []) {
    const capacity = this.maxConcurrent - this._activeTasks.size;
    if (capacity <= 0) return 0;

    const enabledAgentIds = this.workers
      .filter((w) => w && w.enabled !== false)
      .map((w) => `${this.deviceId}--${w.key}`);
    if (enabledAgentIds.length === 0) return 0;

    const list = Array.isArray(candidates) ? candidates : [];
    if (list.length === 0) return 0;

    let started = 0;
    // 仅认领 poll 返回的候选任务，避免空轮询或短队列末尾多打一次无意义的 POST /tasks/claim。
    for (const candidate of list) {
      if (started >= capacity) break;
      if (!candidate?.id) continue;
      try {
        const r = await this.client.claimTask(candidate.id, { leaseSec: taskLivenessLeaseSec() });
        if (r?.task) {
          started += 1;
          this._enqueueExecution(r.task);
        }
      } catch {
        // 已被并发认领或状态已变化时跳过，继续尝试下一条候选任务
      }
    }

    // 仅当服务端单次 /poll 返回达到上限（50 条）且仍有空闲槽位时，再兜底 claimNext 补抓余量。
    if (started < capacity && list.length >= 50) {
      while (started < capacity) {
        const r = await this.client.claimNext({ agentIds: enabledAgentIds, leaseSec: taskLivenessLeaseSec() });
        if (!r?.task) break;
        started += 1;
        this._enqueueExecution(r.task);
      }
    }
    return started;
  }

  // 轮询期低成本复检曾报错的 Worker，确保外部装好 CLI 或修好 PATH 后无需改 workers.json 即可自动清除异常；
  // 正常 Worker 仅在启动或 workers.json mtime 变化时校验，避免每轮高频扫盘。
  _hasCommandErrorChanged() {
    if (typeof this.validateWorker !== "function") return false;
    for (const w of this.workers) {
      if (!w || !w.key || w.enabled === false) continue;
      if (!this._warnedCommandErrors.has(w.key)) continue;
      const check = this.validateWorker(w);
      const isBlocking = Boolean(check && check.ok === false && check.blocking !== false);
      const nextErr = isBlocking ? sanitizeCommandError(check.reason || "本地命令不可执行") : "";
      if (nextErr !== (this._warnedCommandErrors.get(w.key) || "")) {
        return true;
      }
    }
    return false;
  }

  async runOnce() {
    if (this._loadWorkersIfChanged() || (this._warnedCommandErrors.size > 0 && this._hasCommandErrorChanged())) {
      await this.syncNow();
    }
    const pollRes = await this.client.pollDevice(this.deviceId, {
      since: this._seq,
      timeout: this.pollTimeoutSec,
      signal: this._pollAbort.signal,
    });
    if (pollRes?.seq) this._seq = Math.max(this._seq, Number(pollRes.seq));
    if (pollRes?.paused) return 0;
    return this.drainPendingTasks(pollRes?.tasks || []);
  }

  async start() {
    if (this._running) return;
    if (this._pollAbort.signal.aborted) this._pollAbort = new AbortController();
    if (this._taskAbort.signal.aborted) this._taskAbort = new AbortController();
    this._running = true;

    // 启动期等待 Hub 就绪并完成首次名片同步（不因暂时连不上而崩溃退出）
    while (this._running) {
      try {
        await this.syncNow();
        break;
      } catch (err) {
        if (!this._running || this._pollAbort.signal.aborted) break;
        this.logger.warn?.(`[device-daemon] 同步失败，3s 后重试: ${err?.message || err}`);
        await sleepAbortable(3000, this._pollAbort.signal);
      }
    }

    if (this._running && this.manageLocalRetention) {
      void this._pruneArtifacts();
      if (this._maintenanceTimer) clearInterval(this._maintenanceTimer);
      this._maintenanceTimer = setInterval(() => {
        void this._pruneArtifacts();
      }, this.maintenanceIntervalMs);
      if (typeof this._maintenanceTimer.unref === "function") this._maintenanceTimer.unref();
    }

    while (this._running) {
      try {
        await this.runOnce();
      } catch (err) {
        if (!this._running || this._pollAbort.signal.aborted) break;
        this.logger.warn?.(`[device-daemon] 轮询异常，3s 后重试: ${err?.message || err}`);
        await sleepAbortable(3000, this._pollAbort.signal);
      }
    }
  }

  async stop({ graceMs = 3000 } = {}) {
    this._running = false;
    if (this._maintenanceTimer) {
      clearInterval(this._maintenanceTimer);
      this._maintenanceTimer = null;
    }
    // 立刻中止挂起中的长轮询和重试退避，避免系统关机或服务重启卡死 35 秒。
    this._pollAbort.abort();
    const pending = [...this._activeTasks.values()];
    if (pending.length === 0) return;

    const allDone = Promise.allSettled(pending);
    if (!Number.isFinite(graceMs) || graceMs <= 0) {
      this._taskAbort.abort();
      await Promise.race([allDone, sleepAbortable(500)]);
      return;
    }

    let timedOut = false;
    await Promise.race([
      allDone,
      sleepAbortable(graceMs).then(() => {
        timedOut = true;
      }),
    ]);
    if (timedOut && this._activeTasks.size > 0) {
      this._taskAbort.abort();
      await Promise.race([allDone, sleepAbortable(500)]);
    }
  }
}

// 独立常驻 Agent 守护进程（mode=agent）。
// 适合云端/容器或单独运行某个可执行命令的 Agent，通过 40s HTTP 长轮询接单并回报结果。

import os from "node:os";
import path from "node:path";
import { isTaskApproved } from "../core/server-secret.mjs";
import { isCodeBuddyEnterpriseBinary } from "../core/cli-catalog.mjs";
import { clampTimeoutSec, extractLeadingCommandToken, findCliSpec, loadConfigJson, resolveClientToken, resolveWorkerCliSpec, resolveWorkerOutputMode, taskHeartbeatIntervalMs, taskLivenessLeaseSec, whichBinary } from "../core/config.mjs";
import { markHubReceipt, recordActiveWorker } from "../core/active-task.mjs";
import { classifyFailure, isBareWrapperErrorText, NON_RETRYABLE_FAILURE_CLASSES, normalizeCliFailureMeta } from "../core/failure-classify.mjs";
import { runDetachedCommand } from "../core/proc.mjs";
import { buildSafeStrictStreamFailure, createEventStreamState, formatCliFailure, isStrictCliStream, isTransientCliFailure, renderWorkerCommand, resolveStrictStreamResult, validateCliStreamCompletion } from "../core/receipt.mjs";
import { buildThinkingArgs, isThinkingEmbeddedInModel, normalizeThinkingLevel } from "../core/thinking.mjs";
import { WARM_STDOUT_MAX_LINE_BYTES } from "../core/worker-transport.mjs";
import { GatewayClient } from "./gateway-client.mjs";
import { buildTaskPrompt, isClaimConflictError, prepareTaskRunDir, saveTaskRunLogs, sleepAbortable, startTaskHeartbeat } from "./task-runner.mjs";

export const AGENT_RECONNECT_DELAYS_MS = [1000, 3000, 8000, 30_000];

export class AgentDaemon {
  constructor({
    configDir,
    agentId,
    hubUrl,
    token = "",
    command = "",
    cwd = "",
    platform = "",
    modelFlag = "",
    client = null,
    runner = runDetachedCommand,
    pollTimeoutSec = 35,
    heartbeatIntervalMs = undefined,
    idleWaitMs = 2000,
    reconnectDelaysMs = AGENT_RECONNECT_DELAYS_MS,
    logger = console,
  } = {}) {
    this.configDir = configDir;
    const cfg = loadConfigJson(configDir);
    this.agentId = agentId || cfg.agentId || "";
    // 外部注入自定义 client 且未显式给出 hubUrl/baseUrl 时留空，避免“已连接”日志误拼本机默认地址
    this.hubUrl = String(hubUrl || cfg.hubUrl || client?.baseUrl || (client ? "" : "http://127.0.0.1:8787")).replace(/\/+$/, "");
    this.token = resolveClientToken(configDir, { explicitToken: token, prefer: "agent" });
    this.command = command || cfg.command || "";
    this.cwd = cwd || cfg.cwd || os.homedir();
    this.platform = platform || cfg.platform || "";
    this.modelFlag = modelFlag || cfg.modelFlag || cfg.model_flag || "";
    this.client = client || new GatewayClient(this.hubUrl, { token: this.token });
    this.runner = runner;
    this.pollTimeoutSec = pollTimeoutSec;
    this.heartbeatIntervalMs = heartbeatIntervalMs !== undefined
      ? Math.max(Number(heartbeatIntervalMs) || 0, 20)
      : taskHeartbeatIntervalMs();
    this.idleWaitMs = idleWaitMs;
    this.reconnectDelaysMs = Array.isArray(reconnectDelaysMs) && reconnectDelaysMs.length
      ? reconnectDelaysMs
      : AGENT_RECONNECT_DELAYS_MS;
    this.logger = logger;
    this._running = false;
    this._seq = 0;
    this._lastPendingIdsKey = "";
    this._knownPendingIds = [];
    this._keepaliveStreak = 0;
    this._claimSkipStreak = 0;
    this._lastPollPaused = false;
    this._pollAbort = new AbortController();
    this._taskAbort = new AbortController();
    this._activeTaskPromise = null;
  }

  async registerOnline() {
    const res = await this.client.registerAgent(
      {
        id: this.agentId,
        metadata: { host: os.hostname(), mode: "agent-daemon" },
      },
      { signal: this._pollAbort.signal }
    );
    if (!this.platform && res?.agent?.platform) {
      this.platform = String(res.agent.platform);
    }
    return res;
  }

  _buildPrompt(task, opts = {}) {
    return buildTaskPrompt(task, { ...opts, agentId: this.agentId });
  }

  async _prepareRunDir(task, { signal = null } = {}) {
    return await prepareTaskRunDir(task, {
      configDir: this.configDir,
      client: this.client,
      agentId: this.agentId,
      signal,
      logTag: "agent-daemon",
      logger: this.logger,
    });
  }

  async runOnce() {
    const pollRes = await this.client.pollAgent(this.agentId, {
      since: this._seq,
      timeout: this.pollTimeoutSec,
      ...(!this.command && this._knownPendingIds.length > 0 ? { excludeIds: this._knownPendingIds } : {}),
      signal: this._pollAbort.signal,
    });
    const prevSeq = this._seq;
    if (pollRes?.seq) this._seq = Math.max(this._seq, Number(pollRes.seq));
    if (pollRes?.paused) {
      this._lastPollPaused = true;
      this._lastPendingIdsKey = "";
      this._knownPendingIds = [];
      this._keepaliveStreak = 0;
      this._claimSkipStreak = 0;
      return 0;
    }
    this._lastPollPaused = false;
    if (!pollRes?.tasks?.length) {
      this._lastPendingIdsKey = "";
      if (this.command) this._claimSkipStreak = 0;
      this._keepaliveStreak = 0;
      return 0;
    }

    // 收件箱保活模式（无 command，如 Muse VM）：仅长轮询维持在线，不抢单也不误标记 fail；
    // 通过 exclude_ids 告知服务端已见过的待办 ID，避免同一旧单反复立即唤醒打满服务端。
    if (!this.command) {
      const seenIds = pollRes.tasks.map((t) => String(t?.id || "")).filter(Boolean);
      const merged = new Set([...this._knownPendingIds, ...seenIds]);
      this._knownPendingIds = [...merged].slice(-50);
      const pendingKey = pollRes.tasks
        .map((t) => `${t?.id || ""}:${t?.updated_at || t?.changed_seq || ""}`)
        .sort()
        .join(",");
      if (pendingKey && pendingKey === this._lastPendingIdsKey && Number(pollRes?.seq || 0) <= prevSeq) {
        this._keepaliveStreak = Math.min(this._keepaliveStreak + 1, 3);
      } else {
        this._lastPendingIdsKey = pendingKey;
        this._keepaliveStreak = 0;
      }
      if (this.idleWaitMs > 0) {
        const waitMs = Math.min(15_000, this.idleWaitMs * Math.pow(2, this._keepaliveStreak));
        await sleepAbortable(waitMs, this._pollAbort.signal);
      }
      return 0;
    }

    const candidate = pollRes.tasks[0];
    let claimed;
    try {
      const r = await this.client.claimTask(candidate.id, { leaseSec: taskLivenessLeaseSec() });
      claimed = r?.task;
    } catch {
      this._claimSkipStreak = Math.min(this._claimSkipStreak + 1, 4);
      const waitMs = Math.min(4000, 250 * Math.pow(2, this._claimSkipStreak - 1));
      await sleepAbortable(waitMs, this._pollAbort.signal);
      return 0;
    }
    if (!claimed) {
      this._claimSkipStreak = Math.min(this._claimSkipStreak + 1, 4);
      const waitMs = Math.min(4000, 250 * Math.pow(2, this._claimSkipStreak - 1));
      await sleepAbortable(waitMs, this._pollAbort.signal);
      return 0;
    }
    this._claimSkipStreak = 0;

    const claimToken = claimed.claim_token || undefined;
    const claimTokenOpt = claimToken ? { claimToken } : {};

    // 与 DeviceDaemon 同一条边界：进入过 auth-required 的任务，没有机主放行记录就不执行。
    const verdict = isTaskApproved(claimed);
    if (!verdict.ok) {
      await this.client.fail(claimed.id, { error: verdict.error, retryable: false, ...claimTokenOpt });
      return 1;
    }

    const usesPromptArg = /\{prompt(?:_file)?\}/.test(String(this.command || ""));
    // 复用共享命令首词解析，正确保留带引号含空格的绝对路径。
    const cmdFirstTok = extractLeadingCommandToken(this.command)?.value || "";
    const cmdBinBase = cmdFirstTok ? path.basename(cmdFirstTok.replace(/\\/g, "/")).replace(/\.(?:exe|cmd|bat)$/i, "") : "";
    // 中台侧 Agent id 常带设备前缀（mac-1--cli）。platform=codebuddy 会先落到公开版，
    // 只有命令本身能自证是企业版 cli 时才改用企业版目录，避免凭 id 后缀误认。
    const namedSpec = resolveWorkerCliSpec({ platform: this.platform, key: this.agentId });
    let spec = namedSpec;
    if (cmdBinBase.toLowerCase() === "cli" && namedSpec?.key !== "cli") {
      const binPath = path.isAbsolute(cmdFirstTok) ? cmdFirstTok : whichBinary(cmdFirstTok);
      if (binPath && isCodeBuddyEnterpriseBinary(binPath)) spec = findCliSpec("cli");
    } else if (!spec && cmdBinBase && cmdBinBase.toLowerCase() !== "cli") {
      spec = findCliSpec(cmdBinBase);
    }
    const effectivePlatform = (spec && spec.platform) || this.platform || "";
    const outputMode = resolveWorkerOutputMode(
      { key: this.agentId, platform: effectivePlatform, command: this.command },
      { commandTemplate: this.command, cliSpec: spec }
    );
    const requestedModel = String(claimed.model || "").trim();
    const rawThinking = normalizeThinkingLevel(claimed.thinking_level || "");
    const requestedThinking = isThinkingEmbeddedInModel(requestedModel, effectivePlatform || this.agentId)
      ? ""
      : rawThinking;
    const { effectiveLevel: effectiveThinking } = buildThinkingArgs(spec?.thinking || null, requestedThinking);
    const timeoutSec = clampTimeoutSec(claimed.timeout_sec);
    // 每轮独立流式有界状态机（不保留原始帧）：锁存工具/阶段/溢出与被省略的早期错误、损坏或跨协议帧。
    const isStrictAgentStream = isStrictCliStream({
      outputMode,
      workerPlatform: effectivePlatform,
      cliKey: spec?.key || "",
    });
    const streamState = createEventStreamState({
      outputMode,
      workerPlatform: effectivePlatform,
      cliKey: spec?.key || "",
      retainDetails: false,
      ...(isStrictAgentStream ? { maxLineBytes: WARM_STDOUT_MAX_LINE_BYTES } : {}),
    });
    let sawLineOverflow = false;
    const handleStdoutLine = (line, meta = null) => {
      streamState.pushLine(line, meta);
    };
    const hb = startTaskHeartbeat({
      client: this.client,
      taskId: claimed.id,
      leaseSec: taskLivenessLeaseSec(),
      claimToken,
      intervalMs: this.heartbeatIntervalMs,
      baseSignal: this._taskAbort.signal,
    });
    let runDir = "";
    const taskPromise = (async () => {
      try {
        let res;
        try {
          const prepared = await this._prepareRunDir(claimed, { signal: hb.signal });
          runDir = prepared.runDir;
          const { promptPath, promptText } = prepared;
          if (hb.isAborted()) {
            markHubReceipt({ configDir: this.configDir, taskId: claimed.id, runDir });
            return;
          }
          const cmd = renderWorkerCommand({
            worker: {
              key: this.agentId,
              platform: effectivePlatform,
              model_flag: this.modelFlag || spec?.modelFlag || "",
              command: this.command,
              cwd: this.cwd,
            },
            prompt: promptText,
            promptFile: promptPath,
            model: requestedModel,
            thinkingLevel: requestedThinking,
          });
          res = await this.runner(
            cmd,
            usesPromptArg ? null : promptText,
            timeoutSec,
            this.cwd,
            {
              AH_AGENT_ID: claimed.to_agent_id || this.agentId,
              AH_TASK_ID: claimed.id,
              AH_CONTEXT_ID: claimed.context_id,
              AH_RUN_DIR: runDir,
            },
            {
              signal: hb.signal,
              ...(isStrictAgentStream ? { stdoutMaxLineBytes: WARM_STDOUT_MAX_LINE_BYTES } : {}),
              onSpawn: (child) => {
                recordActiveWorker({ configDir: this.configDir, taskId: claimed.id, runDir, pid: child?.pid });
              },
              onStdoutLine: handleStdoutLine,
              onStdoutLineOverflow: () => {
                streamState.markOverflow();
                if (isStrictAgentStream) sawLineOverflow = true;
              },
            }
          );
        } catch (runErr) {
          hb.settle();
          if (hb.isAborted() || isClaimConflictError(runErr)) {
            if (runDir) markHubReceipt({ configDir: this.configDir, taskId: claimed.id, runDir });
            return;
          }
          // 仅对准备/启动 runner 异常回报 fail，避免把后续回执提交的网络抖动误标为执行失败
          try {
            await this.client.fail(claimed.id, {
              error: runErr?.message || String(runErr),
              retryable: false,
              ...claimTokenOpt,
            });
            if (runDir) markHubReceipt({ configDir: this.configDir, taskId: claimed.id, runDir });
          } catch { /* 回执提交失败，留给租约过期回收 */ }
          return;
        }
        saveTaskRunLogs(runDir, res);
        hb.settle();
        if (hb.isAborted()) {
          markHubReceipt({ configDir: this.configDir, taskId: claimed.id, runDir });
          return;
        }
        if (res.stdoutLineOverflow) {
          streamState.markOverflow();
          if (isStrictAgentStream) sawLineOverflow = true;
        }
        const streamSnap = streamState.snapshot();
        const parseOpts = {
          outputMode,
          workerPlatform: effectivePlatform,
          cliKey: spec?.key || "",
          strictFinalOnly: res.code !== 0 || Boolean(res.timedOut || res.signal || res.stdinError),
          ...(res.stdoutTruncation ? { stdoutTruncation: res.stdoutTruncation } : {}),
        };
        const parsed = resolveStrictStreamResult(streamState, res, parseOpts);
        const streamCompletion = validateCliStreamCompletion(parsed, {
          outputMode,
          workerPlatform: effectivePlatform,
          cliKey: spec?.key || "",
        });
        if (res.code === 0 && !res.stdinError && !parsed.isError && !parsed.invalidJson && streamCompletion.ok) {
          const text = parsed.text || "(完成)";
          await this.client.complete(claimed.id, {
            summary: text.slice(0, 240),
            text,
            usage: parsed.usage,
            data: {
              requested_model: requestedModel,
              actual_model: parsed.actualModel || "",
              thinking_level: requestedThinking,
              effective_thinking: effectiveThinking,
            },
            ...claimTokenOpt,
          });
        } else {
          const strictFailureSurface =
            isStrictCliStream({ outputMode, workerPlatform: effectivePlatform, cliKey: spec?.key || "" }) ||
            Boolean(parsed.invalidJson);
          const normErrMeta = normalizeCliFailureMeta(parsed.errorMeta);
          const stdinErrText = res.stdinError
            ? `stdin 写入中断（${res.stdinError.code}）：${res.stdinError.message}`
            : "";
          const streamFailMsg =
            !streamCompletion.ok && !parsed.isError && res.code === 0 && !res.stdinError
              ? streamCompletion.message
              : ((parsed.invalidJsonl || parsed.invalidJson || parsed.corruptJsonl || parsed.mixedProtocol || parsed.lateFinalAnswer)
                  ? streamCompletion.message
                  : "");
          const formattedFailure = streamFailMsg || formatCliFailure(parsed, res.stderr, res.code, {
            signal: res.signal,
            timedOut: Boolean(res.timedOut),
          });
          const parsedHumanText = parsed.hasExtractedText ? String(parsed.text || "").trim() : "";
          const stderrClean = String(res.stderr || "").trim();
          // 本地分类保留真实 stderr，避免固定文案掩盖 401/429/503。
          const rawErrorCandidates = [
            parsed.isError && !parsed.invalidJsonl && !parsed.invalidJson && parsedHumanText ? parsedHumanText : "",
            normErrMeta.errorText,
            stdinErrText,
            stderrClean,
            parsedHumanText,
            streamFailMsg,
            formattedFailure,
          ].filter((s) => s && !isBareWrapperErrorText(s));
          const rawErrorText = rawErrorCandidates[0] || "";
          const localTz = (() => {
            try {
              return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
            } catch {
              return "";
            }
          })();
          const classified = classifyFailure({
            error: rawErrorText || formattedFailure,
            errorText: rawErrorText,
            stderr: res.stderr,
            errorClass: normErrMeta.errorClass,
            resetAt: normErrMeta.resetAt,
            actualModel: String(parsed.actualModel || "").trim(),
            model: requestedModel,
            platform: effectivePlatform || this.agentId || "",
            timezone: localTz,
            code: res.code,
            signal: res.signal,
            timedOut: Boolean(res.timedOut),
          });
          const safeStrict = strictFailureSurface
            ? buildSafeStrictStreamFailure({
                classified,
                streamCompletion,
                parsed,
                code: res.code,
                signal: res.signal,
                timedOut: Boolean(res.timedOut),
                stdinError: res.stdinError,
              })
            : null;
          const agentHasPotentialSideEffects = Boolean(
            streamSnap.sawTool ||
            streamSnap.sawStageOutput ||
            (isStrictAgentStream &&
              (sawLineOverflow ||
                Boolean(res.stdoutLineOverflow) ||
                Boolean(streamSnap.sawLineOverflow) ||
                Boolean(streamSnap.sawSoftLineOverflow))) ||
            parsed.sawTool ||
            parsed.stageText ||
            (!parsed.isError && parsed.hasExtractedText && String(parsed.text || "").trim())
          );
          const hasCorruptOrNonRetryableProtocol = Boolean(
            res.stdinError ||
            res.code === 0 ||
            parsed.invalidJsonl ||
            parsed.invalidJson ||
            parsed.corruptJsonl ||
            parsed.lineOverflow ||
            parsed.mixedProtocol ||
            parsed.lateFinalAnswer
          );
          const retryable =
            agentHasPotentialSideEffects || hasCorruptOrNonRetryableProtocol || NON_RETRYABLE_FAILURE_CLASSES.has(classified.error_class)
              ? false
              : isTransientCliFailure({
                  parsed,
                  stderr: res.stderr,
                  code: res.code,
                  signal: res.signal,
                  timedOut: Boolean(res.timedOut),
                });
          await this.client.fail(claimed.id, {
            error: safeStrict ? safeStrict.error : (streamFailMsg || stdinErrText || formattedFailure),
            retryable,
            error_class: classified.error_class,
            error_text: safeStrict ? safeStrict.error_text : classified.error_text,
            reset_at: classified.reset_at,
            error_provider: classified.error_provider,
            actual_model: classified.actual_model,
            timezone: localTz,
            ...claimTokenOpt,
          });
        }
        markHubReceipt({ configDir: this.configDir, taskId: claimed.id, runDir });
      } catch (err) {
        hb.settle();
        if (hb.isAborted() || isClaimConflictError(err)) {
          if (!hb.isAborted()) {
            this.logger.warn?.(`[agent-daemon] 丢弃过时任务回执 ${claimed.id}: ${err?.code || err?.message}`);
          }
          if (runDir) markHubReceipt({ configDir: this.configDir, taskId: claimed.id, runDir });
          return;
        }
        throw err;
      } finally {
        hb.stop();
      }
    })();
    this._activeTaskPromise = taskPromise;
    try {
      await taskPromise;
    } finally {
      if (this._activeTaskPromise === taskPromise) this._activeTaskPromise = null;
    }
    return 1;
  }

  async start() {
    if (this._pollAbort.signal.aborted) this._pollAbort = new AbortController();
    if (this._taskAbort.signal.aborted) this._taskAbort = new AbortController();
    this._running = true;
    let delayIdx = 0;
    let needRegister = true;
    let hasConnected = false;
    let hadDisconnect = false;
    while (this._running) {
      try {
        if (needRegister) {
          await this.registerOnline();
          needRegister = false;
          if (!hasConnected) {
            // 仅在首次上线注册真正成功后输出“已连接”，避免 Hub 不可达时误导
            hasConnected = true;
            hadDisconnect = false;
            const targetSuffix = this.hubUrl ? ` -> ${this.hubUrl}` : "";
            (this.logger.info || this.logger.log)?.(`✓ Agent 节点 ${this.agentId} 已连接${targetSuffix}`);
          } else if (hadDisconnect) {
            hadDisconnect = false;
            (this.logger.info || this.logger.log)?.(`[agent-daemon] Agent 节点 ${this.agentId} 连接已恢复`);
          }
        }
        await this.runOnce();
        delayIdx = 0;
        if (this._lastPollPaused) {
          await sleepAbortable(2000, this._pollAbort.signal);
        }
      } catch (err) {
        if (!this._running || this._pollAbort.signal.aborted) break;
        hadDisconnect = true;
        const waitMs = this.reconnectDelaysMs[Math.min(delayIdx, this.reconnectDelaysMs.length - 1)] || 3000;
        delayIdx = Math.min(delayIdx + 1, this.reconnectDelaysMs.length - 1);
        needRegister = true;
        this.logger.warn?.(`[agent-daemon] 轮询异常，${Math.round(waitMs / 1000)}s 后重试: ${err?.message || err}`);
        await sleepAbortable(waitMs, this._pollAbort.signal);
      }
    }
  }

  async stop({ graceMs = 3000 } = {}) {
    this._running = false;
    this._pollAbort.abort();
    const pending = this._activeTaskPromise;
    if (!pending) return;

    let timedOut = false;
    if (!Number.isFinite(graceMs) || graceMs <= 0) {
      this._taskAbort.abort();
      await Promise.race([pending.catch(() => {}), sleepAbortable(500, null, { unref: true })]);
      return;
    }
    await Promise.race([
      pending.catch(() => {}),
      sleepAbortable(graceMs, null, { unref: true }).then(() => {
        timedOut = true;
      }),
    ]);
    if (timedOut && this._activeTaskPromise) {
      this._taskAbort.abort();
      await Promise.race([pending.catch(() => {}), sleepAbortable(500, null, { unref: true })]);
    }
  }
}

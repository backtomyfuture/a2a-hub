// 最小统一执行接口内核与薄适配器（Issue #255 PR6 提交 A）。
// 仅管理设备进程内的本轮执行生命周期、纠偏 FIFO 去重与关门屏障、启动前模式降级与幂等中止清理，
// 不新增数据库列、不引入新 A2A 状态、不接管认领/审批/租约/工作区锁/回执/防重放。

import { runDetachedCommand } from "./proc.mjs";
import {
  normalizeSteerResultReason,
  STEER_RESULT_STATUSES,
  STEER_RESULT_VIAS,
} from "./receipt.mjs";
import { killEntryProcess } from "./worker-transport.mjs";

export const EXECUTION_PHASES = Object.freeze({
  STARTING: "starting",
  RUNNING: "running",
  SETTLING: "settling",
  ENDED: "ended",
});

export const ACTUAL_EXECUTION_MODES = Object.freeze(
  new Set([
    "cold_cli",
    "warm_pool",
    "t3_mcp",
    "codex_app_server",
    "claude_stream",
  ])
);

export const ACTUAL_STEER_MODES = Object.freeze(
  new Set(["none", "restart", "native"])
);

const PHASE_ORDER = Object.freeze({
  [EXECUTION_PHASES.STARTING]: 0,
  [EXECUTION_PHASES.RUNNING]: 1,
  [EXECUTION_PHASES.SETTLING]: 2,
  [EXECUTION_PHASES.ENDED]: 3,
});

const CONFIRMED_DELIVERED_STATUSES = new Set(["steered", "queued", "started"]);
const DEFAULT_MAX_QUEUED_STEERS = 64;
const DEFAULT_MAX_SEEN_STEERS = 256;
const DEFAULT_STEER_GRACE_MS = 3000;
const DEFAULT_INTERRUPT_GRACE_MS = 1500;
const DEFAULT_KILL_CONFIRM_MS = 1000;

export function normalizeActualExecutionMode(raw, fallback = "cold_cli") {
  const safeFallback = ACTUAL_EXECUTION_MODES.has(fallback) ? fallback : "cold_cli";
  if (typeof raw !== "string") return safeFallback;
  const val = raw.trim().toLowerCase();
  return ACTUAL_EXECUTION_MODES.has(val) ? val : safeFallback;
}

export function normalizeActualSteerMode(raw, fallback = "none") {
  const safeFallback = ACTUAL_STEER_MODES.has(fallback) ? fallback : "none";
  if (typeof raw !== "string") return safeFallback;
  const val = raw.trim().toLowerCase();
  return ACTUAL_STEER_MODES.has(val) ? val : safeFallback;
}

function safeReasonToken(raw, fallback = "canceled") {
  if (typeof raw !== "string") return fallback;
  const clean = raw.trim().toLowerCase();
  if (/^[a-z0-9._-]{1,48}$/.test(clean)) return clean;
  if (clean.includes("timeout") || clean.includes("timed out")) return "timeout";
  if (clean.includes("cancel") || clean.includes("abort")) return "canceled";
  if (clean.includes("steer_restart")) return "steer_restart";
  return fallback;
}

function makeExecutionError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function safeCall(fn, ...args) {
  if (typeof fn !== "function") return;
  try {
    fn(...args);
  } catch {
    // 回调异常不得破坏本轮执行状态机与清理流程。
  }
}

function isChildAlreadyExited(child, explicitExited = false) {
  if (!child) return true;
  return Boolean(explicitExited || child.exitCode !== null || child.signalCode !== null);
}

// 统一归一化底层适配器返回的纠偏结果：严禁仅凭写管道成功上报 steered，绝不透传原始 RPC/路径/凭据。
function normalizeSteerOutcome(raw) {
  if (!raw || typeof raw !== "object") {
    return { delivered: false, status: "unknown", reason: "steer_unconfirmed" };
  }
  const hasExplicitStatus = typeof raw.status === "string" && raw.status.trim() !== "";
  const rawStatus = hasExplicitStatus ? raw.status.trim().toLowerCase() : "";
  const rawVia = typeof raw.via === "string" ? raw.via.trim().toLowerCase() : "";
  const safeVia = rawVia && STEER_RESULT_VIAS.has(rawVia) ? rawVia : "";
  const rawRunId = typeof raw.runId === "string" && raw.runId.trim() ? raw.runId.trim().slice(0, 128) : "";
  const rawDelivery =
    typeof raw.delivery === "string" && CONFIRMED_DELIVERED_STATUSES.has(raw.delivery.trim().toLowerCase())
      ? raw.delivery.trim().toLowerCase()
      : (raw.delivery === "restarted" ? "restarted" : "");

  if (raw.delivered === true) {
    if (!hasExplicitStatus || !CONFIRMED_DELIVERED_STATUSES.has(rawStatus)) {
      // 未经底层适配器显式确认状态枚举（例如仅写完 stdin 管道）一律不得上报 steered。
      return { delivered: false, status: "unknown", reason: "steer_unconfirmed" };
    }
    return {
      delivered: true,
      status: rawStatus,
      ...(safeVia ? { via: safeVia } : {}),
      ...(rawDelivery ? { delivery: rawDelivery } : {}),
      ...(rawRunId ? { runId: rawRunId } : {}),
      ...(raw.read !== undefined ? { read: raw.read } : {}),
      ...(raw.tracked === false ? { tracked: false } : {}),
    };
  }

  let failStatus = "unknown";
  if (hasExplicitStatus && STEER_RESULT_STATUSES.has(rawStatus) && !CONFIRMED_DELIVERED_STATUSES.has(rawStatus)) {
    failStatus = rawStatus;
  } else if (raw.reason === "too_late" || raw.reason === "task_finished" || raw.reason === "interrupted") {
    failStatus = "too_late";
  } else if (raw.delivered === false && typeof raw.reason === "string" && raw.reason.trim()) {
    const normReason = normalizeSteerResultReason(raw.reason, "unknown");
    failStatus = normReason === "unknown" || normReason === "timeout" || normReason === "network_error" || normReason === "steer_unconfirmed"
      ? "unknown"
      : "failed";
  }
  const fallbackReason = failStatus === "too_late" ? "too_late" : (failStatus === "unknown" ? "unknown" : "steer_failed");
  const safeReason = normalizeSteerResultReason(raw.reason, fallbackReason);
  return {
    delivered: false,
    status: failStatus,
    reason: safeReason,
  };
}

function waitWithTimeout(promise, timeoutMs) {
  const safeMs = Math.max(0, Number.isFinite(Number(timeoutMs)) ? Math.floor(Number(timeoutMs)) : 0);
  if (safeMs <= 0) {
    return Promise.resolve({ timedOut: true });
  }
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (timedOut) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ timedOut });
    };
    timer = setTimeout(() => finish(true), safeMs);
    if (typeof timer.unref === "function") timer.unref();
    Promise.resolve(promise).then(
      () => finish(false),
      () => finish(false)
    );
  });
}

// 统一创建本轮执行句柄（立即返回）：
// - 暴露唯一 result Promise、steer、interrupt 及只读状态与关门/降级方法；
// - 维护 starting -> running -> settling -> ended 设备内部单调状态机；
// - 所有拒绝结果与日志仅使用白名单枚举和短原因码，不泄露原始 RPC、路径、凭据或环境变量。
export function startExecution(ctx = {}) {
  const adapter = ctx?.adapter && typeof ctx.adapter === "object" ? ctx.adapter : null;
  const taskId = typeof ctx?.taskId === "string" ? ctx.taskId.trim() : "";
  const maxQueuedSteers = Math.max(1, Math.trunc(Number(ctx?.maxQueuedSteers) || DEFAULT_MAX_QUEUED_STEERS));
  const maxSeenSteers = Math.max(16, Math.trunc(Number(ctx?.maxSeenSteers) || DEFAULT_MAX_SEEN_STEERS));
  const defaultSteerGraceMs = Math.max(
    0,
    Number.isFinite(Number(ctx?.steerGraceMs)) ? Math.floor(Number(ctx.steerGraceMs)) : DEFAULT_STEER_GRACE_MS
  );
  const interruptGraceMs = Math.max(
    0,
    Number.isFinite(Number(ctx?.interruptGraceMs))
      ? Math.floor(Number(ctx.interruptGraceMs))
      : DEFAULT_INTERRUPT_GRACE_MS
  );
  const killConfirmMs = Math.max(
    0,
    Number.isFinite(Number(ctx?.killConfirmMs))
      ? Math.floor(Number(ctx.killConfirmMs))
      : DEFAULT_KILL_CONFIRM_MS
  );
  const killTreePlatform = typeof ctx?.platform === "string" ? ctx.platform : process.platform;
  const killTreeExecFileFn = typeof ctx?.execFileFn === "function" ? ctx.execFileFn : undefined;
  const logger = ctx?.logger || null;

  let phase = EXECUTION_PHASES.STARTING;
  let actualMode = normalizeActualExecutionMode(ctx?.mode ?? adapter?.mode, "cold_cli");
  let actualSteerMode = normalizeActualSteerMode(ctx?.steerMode ?? adapter?.steerMode, "none");
  let businessAttempted = false;
  let interrupted = false;
  let earlyCanceled = false;
  let interruptReason = "";
  let interruptPromise = null;
  let steerClosed = false;
  let resultSettled = false;
  let cleanupFailed = false;
  let sessionId = "";
  let runId = "";

  const internalAbort = new AbortController();
  const combinedSignal = ctx?.signal
    ? AbortSignal.any([ctx.signal, internalAbort.signal])
    : internalAbort.signal;

  const steerQueue = [];
  const steerRecords = new Map(); // steerId -> { promise, settled, result }
  const inFlightSteerPromises = new Set();
  const steerReadyWaiters = new Set();
  let inFlightSteerCount = 0;
  let draining = false;
  let steerDrainPromise = null;
  let anonymousSteerSeq = 0;

  let activeChild = null;
  let activeChildOwned = true;
  let childExited = false;
  let childExitPromise = null;
  let resolveChildExit = null;

  const logMeta = () => `task=${taskId || "unknown"} mode=${actualMode}`;

  const transitionPhase = (nextPhase) => {
    if (!(nextPhase in PHASE_ORDER)) return phase;
    if (PHASE_ORDER[nextPhase] <= PHASE_ORDER[phase]) return phase;
    const previousPhase = phase;
    phase = nextPhase;
    safeCall(ctx?.onPhaseChange, { phase, previousPhase });
    return phase;
  };

  const wakeSteerReadyWaiters = () => {
    if (steerReadyWaiters.size === 0) return;
    const waiters = [...steerReadyWaiters];
    steerReadyWaiters.clear();
    for (const fn of waiters) {
      try { fn(); } catch {}
    }
  };

  const pruneSteerRecords = () => {
    if (steerRecords.size <= maxSeenSteers) return;
    for (const [key, rec] of steerRecords) {
      if (steerRecords.size <= maxSeenSteers) break;
      if (rec.settled) steerRecords.delete(key);
    }
  };

  const recordImmediateSteer = (steerId, result) => {
    const promise = Promise.resolve(result);
    steerRecords.set(steerId, { promise, settled: true, result });
    pruneSteerRecords();
    return promise;
  };

  const settleSteerItem = (item, result) => {
    item.rec.settled = true;
    item.rec.result = result;
    item.resolve(result);
    pruneSteerRecords();
  };

  const settleQueuedSteers = (result) => {
    if (steerQueue.length === 0) return 0;
    const items = steerQueue.splice(0, steerQueue.length);
    for (const item of items) {
      settleSteerItem(item, { ...result });
    }
    return items.length;
  };

  const isAdapterSteerReady = () => {
    if (typeof adapter?.isSteerReady === "function") {
      try {
        return Boolean(adapter.isSteerReady());
      } catch {
        return false;
      }
    }
    return true;
  };

  const waitSteerReadyOrWake = () => {
    if (
      interrupted ||
      steerClosed ||
      phase === EXECUTION_PHASES.SETTLING ||
      phase === EXECUTION_PHASES.ENDED ||
      resultSettled ||
      isAdapterSteerReady()
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        steerReadyWaiters.delete(done);
        resolve();
      };
      steerReadyWaiters.add(done);
    });
  };

  const invokeAdapterSteer = (text, steerId) => {
    if (actualSteerMode === "none" || typeof adapter?.steer !== "function") {
      return Promise.resolve({ delivered: false, status: "failed", reason: "unsupported" });
    }
    try {
      // 同步进入适配器 steer，确保适配器内部在途计数器与关门屏障同 tick 生效。
      return Promise.resolve(adapter.steer(text, { steerId, execution: handle })).then(
        (raw) => normalizeSteerOutcome(raw),
        (err) => {
          const code = typeof err?.code === "string" ? err.code : "";
          const norm = normalizeSteerResultReason(code, "unknown");
          return {
            delivered: false,
            status: norm === "too_late" || norm === "interrupted" ? "too_late" : (norm === "unknown" || norm === "timeout" || norm === "network_error" ? "unknown" : "failed"),
            reason: norm,
          };
        }
      );
    } catch (err) {
      const code = typeof err?.code === "string" ? err.code : "";
      const norm = normalizeSteerResultReason(code, "unknown");
      return Promise.resolve({
        delivered: false,
        status: norm === "too_late" || norm === "interrupted" ? "too_late" : (norm === "unknown" || norm === "timeout" || norm === "network_error" ? "unknown" : "failed"),
        reason: norm,
      });
    }
  };

  const kickSteerDrain = () => {
    if (draining || steerQueue.length === 0) return steerDrainPromise;
    if (phase === EXECUTION_PHASES.STARTING) return null;
    draining = true;

    let activeLoop = null;
    const runLoop = async () => {
      try {
        while (steerQueue.length > 0) {
          if (interrupted) {
            settleQueuedSteers({ delivered: false, status: "too_late", reason: "interrupted" });
            break;
          }
          if (steerClosed || phase === EXECUTION_PHASES.SETTLING || phase === EXECUTION_PHASES.ENDED || resultSettled) {
            settleQueuedSteers({ delivered: false, status: "too_late", reason: "too_late" });
            break;
          }
          if (phase === EXECUTION_PHASES.STARTING) break;
          if (!isAdapterSteerReady()) {
            await waitSteerReadyOrWake();
            continue;
          }
          const item = steerQueue.shift();
          if (!item) continue;
          if (interrupted) {
            settleSteerItem(item, { delivered: false, status: "too_late", reason: "interrupted" });
            continue;
          }
          if (steerClosed || phase === EXECUTION_PHASES.SETTLING || phase === EXECUTION_PHASES.ENDED || resultSettled) {
            settleSteerItem(item, { delivered: false, status: "too_late", reason: "too_late" });
            continue;
          }
          inFlightSteerCount += 1;
          const p = invokeAdapterSteer(item.text, item.steerId).then((res) => {
            inFlightSteerCount = Math.max(0, inFlightSteerCount - 1);
            inFlightSteerPromises.delete(p);
            settleSteerItem(item, res);
            return res;
          });
          inFlightSteerPromises.add(p);
          if (!(typeof adapter?.isCoalescingSteer === "function" && adapter.isCoalescingSteer())) {
            await p;
          }
        }
      } finally {
        draining = false;
        if (activeLoop && steerDrainPromise === activeLoop) steerDrainPromise = null;
        if (
          steerQueue.length > 0 &&
          (phase === EXECUTION_PHASES.RUNNING || interrupted || steerClosed || resultSettled)
        ) {
          kickSteerDrain();
        }
      }
    };

    activeLoop = runLoop();
    steerDrainPromise = draining ? activeLoop : null;
    return steerDrainPromise;
  };

  const attachChild = (child, { owned = true } = {}) => {
    if (!child || typeof child !== "object") return;
    activeChild = child;
    activeChildOwned = owned !== false;
    childExited = isChildAlreadyExited(child, false);
    if (childExited) {
      childExitPromise = Promise.resolve();
      resolveChildExit = null;
      return;
    }
    childExitPromise = new Promise((resolve) => {
      resolveChildExit = resolve;
    });
    const onDone = () => {
      childExited = true;
      if (resolveChildExit) {
        const fn = resolveChildExit;
        resolveChildExit = null;
        fn();
      }
    };
    if (typeof child.once === "function") {
      child.once("close", onDone);
      child.once("exit", onDone);
    }
  };

  const markChildExited = () => {
    childExited = true;
    if (resolveChildExit) {
      const fn = resolveChildExit;
      resolveChildExit = null;
      fn();
    }
  };

  const markBusinessSendAttempted = () => {
    businessAttempted = true;
    if (phase === EXECUTION_PHASES.STARTING && !interrupted && !steerClosed) {
      transitionPhase(EXECUTION_PHASES.RUNNING);
      kickSteerDrain();
    }
    return businessAttempted;
  };

  const markRunning = () => {
    if (phase === EXECUTION_PHASES.STARTING && !interrupted && !steerClosed) {
      transitionPhase(EXECUTION_PHASES.RUNNING);
      kickSteerDrain();
    }
    return phase;
  };

  const beginSettling = () => {
    steerClosed = true;
    if (phase !== EXECUTION_PHASES.ENDED) {
      transitionPhase(EXECUTION_PHASES.SETTLING);
    }
    wakeSteerReadyWaiters();
    settleQueuedSteers({
      delivered: false,
      status: "too_late",
      reason: interrupted ? "interrupted" : "too_late",
    });
    return phase;
  };

  const closeSteerWindow = async ({ graceMs = defaultSteerGraceMs } = {}) => {
    beginSettling();
    if (typeof adapter?.closeSteerWindow === "function") {
      safeCall(() => adapter.closeSteerWindow({ graceMs }));
    }
    const safeGraceMs = Math.max(
      0,
      Number.isFinite(Number(graceMs)) ? Math.floor(Number(graceMs)) : defaultSteerGraceMs
    );
    const waiters = [];
    if (inFlightSteerPromises.size > 0) waiters.push(...inFlightSteerPromises);
    if (steerDrainPromise) waiters.push(steerDrainPromise);
    let timedOut = false;
    if (waiters.length > 0) {
      const waited = await waitWithTimeout(Promise.allSettled(waiters), safeGraceMs);
      timedOut = waited.timedOut;
    }
    return {
      closed: true,
      timedOut,
      inFlightRemaining: inFlightSteerCount,
    };
  };

  const transitionModeBeforeSend = (nextMode, nextSteerMode, reason = "") => {
    if (businessAttempted) {
      throw makeExecutionError("业务已尝试发送，禁止切换执行模式", "mode_transition_forbidden");
    }
    if (
      interrupted ||
      phase === EXECUTION_PHASES.SETTLING ||
      phase === EXECUTION_PHASES.ENDED ||
      resultSettled
    ) {
      throw makeExecutionError("当前执行阶段不允许切换执行模式", "mode_transition_forbidden");
    }
    if (typeof nextMode !== "string" || !ACTUAL_EXECUTION_MODES.has(nextMode.trim().toLowerCase())) {
      throw makeExecutionError("非法的执行模式", "invalid_execution_mode");
    }
    if (typeof nextSteerMode !== "string" || !ACTUAL_STEER_MODES.has(nextSteerMode.trim().toLowerCase())) {
      throw makeExecutionError("非法的纠偏模式", "invalid_steer_mode");
    }
    const previousMode = actualMode;
    const previousSteerMode = actualSteerMode;
    actualMode = nextMode.trim().toLowerCase();
    actualSteerMode = nextSteerMode.trim().toLowerCase();
    const defaultReason = actualMode === "cold_cli" ? "fallback_to_cold" : "unsupported";
    const settleReason = normalizeSteerResultReason(reason || defaultReason, "fallback_to_cold");
    // 初始化期间排队的纠偏逐条确定性结算，绝不挂起在已销毁句柄上，也不擅自转成中断重跑。
    const settledSteers = settleQueuedSteers({
      delivered: false,
      status: "failed",
      reason: settleReason,
    });
    wakeSteerReadyWaiters();
    safeCall(ctx?.onModeChange, {
      executionMode: actualMode,
      actualSteerMode,
      previousMode,
      previousSteerMode,
      reason: settleReason,
    });
    return {
      executionMode: actualMode,
      actualSteerMode,
      settledSteers,
    };
  };

  const steer = (text, { steerId } = {}) => {
    const rawId = steerId === undefined || steerId === null ? "" : String(steerId).trim();
    const sid = rawId || `ephemeral_${++anonymousSteerSeq}`;
    const existing = steerRecords.get(sid);
    if (existing) return existing.promise;

    if (interrupted) {
      return recordImmediateSteer(sid, { delivered: false, status: "too_late", reason: "interrupted" });
    }
    if (steerClosed || phase === EXECUTION_PHASES.SETTLING || phase === EXECUTION_PHASES.ENDED || resultSettled) {
      return recordImmediateSteer(sid, { delivered: false, status: "too_late", reason: "too_late" });
    }
    const cleanText = String(text ?? "");
    if (!cleanText.trim()) {
      return recordImmediateSteer(sid, { delivered: false, status: "failed", reason: "steer_failed" });
    }
    if (steerQueue.length >= maxQueuedSteers) {
      return recordImmediateSteer(sid, { delivered: false, status: "failed", reason: "limit_reached" });
    }

    let resolveItem;
    const promise = new Promise((resolve) => {
      resolveItem = resolve;
    });
    const rec = { promise, settled: false, result: null };
    steerRecords.set(sid, rec);
    steerQueue.push({
      steerId: sid,
      text: cleanText,
      rec,
      resolve: resolveItem,
    });

    if (phase === EXECUTION_PHASES.RUNNING) {
      kickSteerDrain();
    }
    return promise;
  };

  const runInterruptCleanup = async () => {
    let adapterCleanupErr = "";
    const wasEarly = !businessAttempted;
    if (wasEarly) earlyCanceled = true;

    try {
      internalAbort.abort(new Error(interruptReason));
    } catch {}

    if (typeof adapter?.interrupt === "function") {
      try {
        await adapter.interrupt(interruptReason, { early: wasEarly });
      } catch (err) {
        cleanupFailed = true;
        adapterCleanupErr = safeReasonToken(err?.code || err?.name || "interrupt_failed", "interrupt_failed");
      }
    }

    if (typeof adapter?.waitClosed === "function") {
      const closedWait = await waitWithTimeout(adapter.waitClosed({ graceMs: interruptGraceMs }), interruptGraceMs);
      if (closedWait.timedOut && !isChildAlreadyExited(activeChild, childExited)) {
        // 超出协议宽限后按平台升级终止进程树。
      } else if (closedWait.timedOut && !activeChild && businessAttempted) {
        cleanupFailed = true;
        logger?.warn?.(`[runtime-execution] 中止等待超时，未确认远端停止 ${logMeta()} reason=${interruptReason}`);
      }
    }

    if (activeChild && activeChildOwned && !isChildAlreadyExited(activeChild, childExited)) {
      if (childExitPromise) {
        const graceWait = await waitWithTimeout(childExitPromise, interruptGraceMs);
        if (graceWait.timedOut && !isChildAlreadyExited(activeChild, childExited)) {
          const termSent = killEntryProcess(activeChild, "SIGTERM", {
            exited: isChildAlreadyExited(activeChild, childExited),
            platform: killTreePlatform,
            ...(killTreeExecFileFn ? { execFileFn: killTreeExecFileFn } : {}),
          });
          if (termSent && !isChildAlreadyExited(activeChild, childExited)) {
            const sigtermWait = await waitWithTimeout(childExitPromise, Math.min(400, Math.max(50, Math.floor(killConfirmMs / 2))));
            if (sigtermWait.timedOut && !isChildAlreadyExited(activeChild, childExited)) {
              killEntryProcess(activeChild, "SIGKILL", {
                exited: isChildAlreadyExited(activeChild, childExited),
                platform: killTreePlatform,
                ...(killTreeExecFileFn ? { execFileFn: killTreeExecFileFn } : {}),
              });
              const sigkillWait = await waitWithTimeout(childExitPromise, killConfirmMs);
              if (sigkillWait.timedOut && !isChildAlreadyExited(activeChild, childExited)) {
                cleanupFailed = true;
                logger?.warn?.(`[runtime-execution] 进程树强杀后仍未确认退出 ${logMeta()} reason=${interruptReason}`);
              }
            }
          } else if (!isChildAlreadyExited(activeChild, childExited)) {
            cleanupFailed = true;
            logger?.warn?.(`[runtime-execution] 进程树清理未生效 ${logMeta()} reason=${interruptReason}`);
          }
        }
      }
    } else if (activeChild && !activeChildOwned && !isChildAlreadyExited(activeChild, childExited) && childExitPromise) {
      const waitOwned = await waitWithTimeout(childExitPromise, interruptGraceMs);
      if (waitOwned.timedOut && !isChildAlreadyExited(activeChild, childExited)) {
        cleanupFailed = true;
        logger?.warn?.(`[runtime-execution] 共享进程未在宽限内确认退出 ${logMeta()} reason=${interruptReason}`);
      }
    }

    if (adapterCleanupErr) {
      logger?.warn?.(`[runtime-execution] 远端中止未确认停止 ${logMeta()} reason=${adapterCleanupErr}`);
    }

    return {
      interrupted: true,
      earlyCanceled,
      cleanupFailed,
      reason: interruptReason,
    };
  };

  const interrupt = (reason = "canceled") => {
    if (interruptPromise) return interruptPromise;
    interrupted = true;
    steerClosed = true;
    interruptReason = safeReasonToken(reason, "canceled");
    if (!businessAttempted) earlyCanceled = true;
    if (phase !== EXECUTION_PHASES.ENDED) {
      transitionPhase(EXECUTION_PHASES.SETTLING);
    }
    wakeSteerReadyWaiters();
    settleQueuedSteers({ delivered: false, status: "too_late", reason: "interrupted" });
    interruptPromise = runInterruptCleanup();
    return interruptPromise;
  };

  // 若创建前外部 signal 已中止，先锁定早到取消状态，保证适配器同步启动时不会发首帧或拉起进程。
  if (ctx?.signal?.aborted) {
    interrupted = true;
    steerClosed = true;
    earlyCanceled = true;
    interruptReason = safeReasonToken(ctx.signal.reason?.message || ctx.signal.reason || "canceled", "canceled");
    transitionPhase(EXECUTION_PHASES.SETTLING);
  }

  const handle = {
    result: null,
    steer,
    interrupt,
    getPhase: () => phase,
    getActualMode: () => actualMode,
    getActualSteerMode: () => actualSteerMode,
    hasAttemptedBusinessSend: () => businessAttempted,
    isInterrupted: () => interrupted,
    markBusinessSendAttempted,
    beginSettling,
    closeSteerWindow,
    transitionModeBeforeSend,
  };

  const ctrl = {
    ...handle,
    signal: combinedSignal,
    markRunning,
    notifySteerReady: wakeSteerReadyWaiters,
    attachChild,
    markChildExited,
    emitProgress: (prog) => safeCall(ctx?.onProgress, prog),
    emitSessionId: (sid) => {
      const clean = typeof sid === "string" ? sid.trim() : "";
      if (!clean || clean === sessionId) return;
      sessionId = clean;
      safeCall(ctx?.onSessionId, clean);
    },
    emitRunId: (rid) => {
      const clean = typeof rid === "string" ? rid.trim() : "";
      if (!clean || clean === runId) return;
      runId = clean;
      safeCall(ctx?.onRunId, clean);
    },
    emitMilestone: (items) => safeCall(ctx?.onMilestone, items),
  };

  const finishResult = async (value, isError) => {
    beginSettling();
    if (value && typeof value === "object") {
      if (typeof value.sessionId === "string" && value.sessionId.trim()) {
        ctrl.emitSessionId(value.sessionId);
      }
      if (typeof value.runId === "string" && value.runId.trim()) {
        ctrl.emitRunId(value.runId);
      }
    }
    await closeSteerWindow({ graceMs: defaultSteerGraceMs });
    resultSettled = true;
    transitionPhase(EXECUTION_PHASES.ENDED);
    if (isError) throw value;
    return value;
  };

  let startPromise;
  if (!adapter || typeof adapter.start !== "function") {
    startPromise = Promise.reject(makeExecutionError("执行适配器缺少 start 方法", "invalid_adapter"));
  } else {
    try {
      startPromise = Promise.resolve(adapter.start(ctrl));
    } catch (err) {
      startPromise = Promise.reject(err);
    }
  }

  handle.result = startPromise.then(
    (res) => finishResult(res, false),
    (err) => finishResult(err, true)
  );

  return handle;
}

// 一次性冷执行薄适配器：支持早到取消阻止启动、confirmReplayGuard 钩子及退出确认。
export function createOneShotCliAdapter({
  command,
  stdinText = null,
  timeoutSec = 600,
  cwd,
  env = null,
  runner = runDetachedCommand,
  runnerOpts = null,
  signal = null,
  confirmReplayGuard = null,
  steerMode = "none",
  onSpawn = null,
  onStdoutLine = null,
  onStdoutLineOverflow = null,
  onStderrLine = null,
} = {}) {
  let localAbort = null;
  let runnerPromise = null;
  let settled = false;

  const abortedResult = () => ({
    code: null,
    signal: "SIGTERM",
    timedOut: false,
    stdout: "",
    stderr: "",
  });

  return {
    mode: "cold_cli",
    steerMode: normalizeActualSteerMode(steerMode, "none"),
    start(ctrl) {
      localAbort = new AbortController();
      const execSignal = signal
        ? AbortSignal.any([signal, ctrl.signal, localAbort.signal])
        : AbortSignal.any([ctrl.signal, localAbort.signal]);

      const run = async () => {
        if (ctrl.isInterrupted() || execSignal.aborted) {
          settled = true;
          return abortedResult();
        }
        if (typeof confirmReplayGuard === "function") {
          await confirmReplayGuard();
        }
        if (ctrl.isInterrupted() || execSignal.aborted) {
          settled = true;
          return abortedResult();
        }
        ctrl.markBusinessSendAttempted();
        try {
          return await runner(command, stdinText, timeoutSec, cwd, env, {
            ...(runnerOpts && typeof runnerOpts === "object" ? runnerOpts : {}),
            signal: execSignal,
            onSpawn: (child) => {
              ctrl.attachChild(child, { owned: true });
              safeCall(onSpawn, child);
            },
            ...(onStdoutLine ? { onStdoutLine } : {}),
            ...(onStdoutLineOverflow ? { onStdoutLineOverflow } : {}),
            ...(onStderrLine ? { onStderrLine } : {}),
          });
        } finally {
          settled = true;
          ctrl.markChildExited();
        }
      };

      runnerPromise = run();
      return runnerPromise;
    },
    steer() {
      return { delivered: false, status: "failed", reason: "unsupported" };
    },
    interrupt(reason = "canceled") {
      try {
        localAbort?.abort(new Error(reason));
      } catch {}
    },
    async waitClosed({ graceMs = DEFAULT_INTERRUPT_GRACE_MS } = {}) {
      if (settled || !runnerPromise) return { closed: true, timedOut: false };
      const waited = await waitWithTimeout(runnerPromise, graceMs);
      return { closed: !waited.timedOut, timedOut: waited.timedOut };
    },
  };
}

// 显式 WarmWorkerPool 薄适配器：保留启动前跳过与 PR5 发送后禁回退契约，绝不串接两套执行器。
export function createWarmPoolAdapter({
  warmPool,
  executeArgs = {},
  taskId = "",
  steerMode = "native",
  coldSteerMode = "none",
  signal = null,
  confirmReplayGuard = null,
  shouldFallbackToCold = null,
  onSpawn = null,
  onProgress = null,
  onStdoutLine = null,
  onStdoutLineOverflow = null,
  onStderrLine = null,
} = {}) {
  let localAbort = null;
  let poolPromise = null;
  let settled = false;

  const abortedResult = () => ({
    fallbackToCold: false,
    code: null,
    signal: "SIGTERM",
    timedOut: false,
    stdout: "",
    stderr: "",
  });

  return {
    mode: "warm_pool",
    steerMode: normalizeActualSteerMode(steerMode, "native"),
    start(ctrl) {
      localAbort = new AbortController();
      const execSignal = signal
        ? AbortSignal.any([signal, ctrl.signal, localAbort.signal])
        : AbortSignal.any([ctrl.signal, localAbort.signal]);

      const run = async () => {
        if (ctrl.isInterrupted() || execSignal.aborted) {
          settled = true;
          return abortedResult();
        }
        if (typeof confirmReplayGuard === "function") {
          await confirmReplayGuard();
        }
        if (ctrl.isInterrupted() || execSignal.aborted) {
          settled = true;
          return abortedResult();
        }
        try {
          const warmRes = await warmPool.execute({
            ...executeArgs,
            signal: execSignal,
            onSpawn: (child) => {
              ctrl.attachChild(child, { owned: false });
              ctrl.markRunning();
              safeCall(onSpawn, child);
            },
            ...(onProgress
              ? {
                  onProgress: (prog) => {
                    ctrl.markBusinessSendAttempted();
                    if (prog?.sessionId) ctrl.emitSessionId(prog.sessionId);
                    ctrl.emitProgress(prog);
                    safeCall(onProgress, prog);
                  },
                }
              : {}),
            ...(onStdoutLine
              ? {
                  onStdoutLine: (line, meta) => {
                    const trimmed = String(line || "").trim();
                    if (trimmed.startsWith("{")) ctrl.markBusinessSendAttempted();
                    safeCall(onStdoutLine, line, meta);
                  },
                }
              : {}),
            ...(onStdoutLineOverflow ? { onStdoutLineOverflow } : {}),
            ...(onStderrLine ? { onStderrLine } : {}),
          });
          if (warmRes?.fallbackToCold) {
            const allowFallback =
              typeof shouldFallbackToCold === "function"
                ? Boolean(shouldFallbackToCold(warmRes))
                : true;
            if (allowFallback && !ctrl.hasAttemptedBusinessSend() && !ctrl.isInterrupted()) {
              ctrl.transitionModeBeforeSend(
                "cold_cli",
                normalizeActualSteerMode(coldSteerMode, "none"),
                "fallback_to_cold"
              );
            } else {
              ctrl.markBusinessSendAttempted();
            }
          } else {
            ctrl.markBusinessSendAttempted();
          }
          return warmRes;
        } finally {
          settled = true;
          ctrl.markChildExited();
        }
      };

      poolPromise = run();
      return poolPromise;
    },
    steer(text, { steerId } = {}) {
      if (!warmPool || typeof warmPool.steerActiveTask !== "function") {
        return { delivered: false, status: "failed", reason: "unsupported" };
      }
      const raw = warmPool.steerActiveTask(taskId, { steerId, text });
      // 严禁在仅写完 stdin 管道（无显式确认 status）时上报 steered。
      return normalizeSteerOutcome(raw);
    },
    interrupt(reason = "canceled") {
      try {
        localAbort?.abort(new Error(reason));
      } catch {}
    },
    async waitClosed({ graceMs = DEFAULT_INTERRUPT_GRACE_MS } = {}) {
      if (settled || !poolPromise) return { closed: true, timedOut: false };
      const waited = await waitWithTimeout(poolPromise, graceMs);
      return { closed: !waited.timedOut, timedOut: waited.timedOut };
    },
  };
}

// 极薄 T3 MCP 适配器：严禁迁移 T3 内部线程归属、auto 软唤醒、settling 屏障与活动追踪逻辑。
export function createT3McpAdapter({
  transport,
  executeArgs = {},
  steerMode = "native",
  signal = null,
} = {}) {
  let localAbort = null;
  let execPromise = null;
  let settled = false;

  const abortedResult = () => ({
    code: null,
    signal: "SIGTERM",
    stdout: "",
    stderr: "aborted",
    sessionId: "",
    launched: false,
  });

  return {
    mode: "t3_mcp",
    steerMode: normalizeActualSteerMode(steerMode, "native"),
    isSteerReady() {
      return Boolean(transport?.activeThreadId && transport?.launched);
    },
    start(ctrl) {
      localAbort = new AbortController();
      const execSignal = signal
        ? AbortSignal.any([signal, ctrl.signal, localAbort.signal])
        : AbortSignal.any([ctrl.signal, localAbort.signal]);
      if (ctrl.isInterrupted() || execSignal.aborted) {
        settled = true;
        return Promise.resolve(abortedResult());
      }
      const origOnSessionId = executeArgs?.onSessionId;
      const origOnPulseSnapshot = executeArgs?.onPulseSnapshot;
      const origOnMilestones = executeArgs?.onMilestones;

      let inner;
      try {
        inner = Promise.resolve(
          transport.executeTask({
            ...executeArgs,
            signal: execSignal,
            onSessionId: (tid) => {
              if (tid) {
                ctrl.emitSessionId(tid);
                if (transport?.launched) {
                  ctrl.markBusinessSendAttempted();
                } else {
                  ctrl.markRunning();
                }
                ctrl.notifySteerReady();
              }
              safeCall(origOnSessionId, tid);
            },
            onPulseSnapshot: (pulse) => {
              const pulseThreadId = pulse?.thread?.threadId;
              if (pulseThreadId) {
                ctrl.emitSessionId(pulseThreadId);
                ctrl.notifySteerReady();
              }
              if (transport?.launched) ctrl.markBusinessSendAttempted();
              safeCall(origOnPulseSnapshot, pulse);
            },
            onMilestones: (items) => {
              if (transport?.launched) ctrl.markBusinessSendAttempted();
              ctrl.emitMilestone(items);
              safeCall(origOnMilestones, items);
            },
          })
        );
      } catch (err) {
        inner = Promise.reject(err);
      }

      execPromise = inner
        .catch((err) => {
          // 仅在 T3 明确返回未授权且确认未 launched 时执行启动前安全降级，并结算已排队纠偏。
          if (
            err?.code === "t3_mcp_unauthorized" &&
            !transport?.launched &&
            !ctrl.hasAttemptedBusinessSend() &&
            !ctrl.isInterrupted()
          ) {
            ctrl.transitionModeBeforeSend("cold_cli", "none", "fallback_to_cold");
          }
          throw err;
        })
        .finally(() => {
          if (transport?.launched) {
            ctrl.markBusinessSendAttempted();
          }
          settled = true;
        });
      return execPromise;
    },
    steer(text, { steerId } = {}) {
      if (!transport || typeof transport.steer !== "function") {
        return { delivered: false, status: "failed", reason: "unsupported" };
      }
      return transport.steer(text, { steerId });
    },
    async interrupt(reason = "canceled") {
      try {
        localAbort?.abort(new Error(reason));
      } catch {}
      if (transport && typeof transport.interrupt === "function") {
        await transport.interrupt(reason);
      }
    },
    async waitClosed({ graceMs = DEFAULT_INTERRUPT_GRACE_MS } = {}) {
      if (settled || !execPromise) return { closed: true, timedOut: false };
      const waited = await waitWithTimeout(execPromise, graceMs);
      return { closed: !waited.timedOut, timedOut: waited.timedOut };
    },
  };
}

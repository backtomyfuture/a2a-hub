import { publicAgentWorkspaceCapabilities, safeAgentWorkspaces } from "../core/capabilities.mjs";
// 控制台状态快照与 Agent 公开列表视图（供 HTTP 与 MCP 共用）。

import {
  CATALOG_MODES,
  resolveAgentCatalogMode,
  resolveCliThinkingFallbackLevels,
} from "../core/capability-card.mjs";
import {
  DAEMON_VERSION,
  isGatedBuiltinCliWorker,
  loadWorkersJsonCached,
  resolveWorkerCliSpec,
  resolveWorkerSteerMode,
} from "../core/config.mjs";
import { DEFAULT_TIMEZONE } from "../core/cron.mjs";
import { buildOwnerReviewContext, decorateWorkflowRunForOwnerReview } from "../core/workflow-review.mjs";
import { readonlyFieldsFor } from "../core/device-sync-fields.mjs";
import { getAgentQueueDepthMap } from "../core/hub-health.mjs";
import { hydrateTaskMessages, projectTaskReadableText } from "../core/task-present.mjs";
import { isScriptWorker, normalizeScriptApprovalPolicy } from "../core/script-worker.mjs";
import { serializeOAuthGrantSummary } from "../store/db.mjs";
import { parseJson, serializeMessage, serializeTaskSummary, TASK_SUMMARY_SELECT_COLS, serializeWorkflowRun } from "../store/serialize.mjs";

function resolveLocalWorkerSteerMode(agent, localCfg) {
  if (!agent?.device_id) return "none";
  if (!localCfg) return resolveWorkerSteerMode(agent);
  const localExplicit = String(localCfg.steer_mode || "").trim().toLowerCase();
  if (localExplicit === "native" && isGatedBuiltinCliWorker(localCfg)) {
    const syncedMode = agent.metadata && typeof agent.metadata === "object" ? agent.metadata.steer_mode : "";
    return resolveWorkerSteerMode({ ...agent, ...localCfg, steer_mode: syncedMode === "native" ? "native" : "" });
  }
  return resolveWorkerSteerMode({ ...agent, ...localCfg });
}

const THREAD_SNAPSHOT_CAP = 200;
const PENDING_ACTION_PER_STATE_CAP = 100;
const PENDING_CONFIRM_PER_STATE_CAP = 60;
const ACTIVE_TASKS_CAP = 100;
const ATTENTION_FAILED_CAP = 50;
const PENDING_PAGE_MAX_LIMIT = 100;

const SQL_JS_WS_CHARS = "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";

function _sqlJsonNonBlankText(col, jsonPath) {
  return `CASE
    WHEN json_type(${col}, '${jsonPath}') = 'text'
      THEN length(trim(json_extract(${col}, '${jsonPath}'), ${SQL_JS_WS_CHARS})) > 0
    WHEN json_type(${col}, '${jsonPath}') IN ('integer', 'real', 'true', 'false')
      THEN 1
    ELSE 0
  END`;
}

function _sqlJsonNonEmptyArray(col, jsonPath) {
  return `CASE
    WHEN json_type(${col}, '${jsonPath}') = 'array'
      THEN json_array_length(${col}, '${jsonPath}') > 0
    ELSE 0
  END`;
}

function _sqlTransferNonBlankArray(col, jsonPath) {
  return `CASE
    WHEN json_type(${col}, '${jsonPath}') = 'array'
      THEN EXISTS (
        SELECT 1 FROM json_each(${col}, '${jsonPath}') AS jt
        WHERE jt.type = 'text'
          AND length(trim(jt.value, ${SQL_JS_WS_CHARS})) > 0
      )
    ELSE 0
  END`;
}

// 与 task-present.mjs / thread-view-model.js 对齐的有效回执 SQL 判定（用于 has_effective_completion 与首页 empty_receipt_count）。
// 全部 JSON 函数均以显式 CASE WHEN 守卫，绝不依赖 AND / COALESCE 短路，避免合法字符串 Schema 数据或畸形 JSON 触发 malformed JSON。
export const EFFECTIVE_RECEIPT_SQL = `
  (
    CASE
      WHEN tasks.receipt_json IS NOT NULL THEN
        CASE
          WHEN json_valid(tasks.receipt_json) = 1 THEN
            CASE
              WHEN json_type(tasks.receipt_json) = 'object' THEN (
                (${_sqlJsonNonBlankText("tasks.receipt_json", "$.summary")}) = 1
                OR (${_sqlJsonNonBlankText("tasks.receipt_json", "$.text")}) = 1
                OR (${_sqlJsonNonEmptyArray("tasks.receipt_json", "$.attachments")}) = 1
                OR (${_sqlJsonNonEmptyArray("tasks.receipt_json", "$.deliverables")}) = 1
                OR (
                  CASE
                    WHEN json_type(tasks.receipt_json, '$.transfer') = 'object' THEN (
                      (${_sqlTransferNonBlankArray("tasks.receipt_json", "$.transfer.decisions")}) = 1
                      OR (${_sqlTransferNonBlankArray("tasks.receipt_json", "$.transfer.files")}) = 1
                      OR (${_sqlTransferNonBlankArray("tasks.receipt_json", "$.transfer.commands")}) = 1
                      OR (${_sqlTransferNonBlankArray("tasks.receipt_json", "$.transfer.conclusions")}) = 1
                      OR (${_sqlJsonNonBlankText("tasks.receipt_json", "$.transfer.summary")}) = 1
                      OR (${_sqlJsonNonEmptyArray("tasks.receipt_json", "$.transfer.artifacts")}) = 1
                      OR (${_sqlJsonNonEmptyArray("tasks.receipt_json", "$.transfer.open_questions")}) = 1
                      OR (
                        CASE
                          WHEN json_type(tasks.receipt_json, '$.transfer.data') = 'object'
                            THEN EXISTS (SELECT 1 FROM json_each(tasks.receipt_json, '$.transfer.data'))
                          ELSE 0
                        END
                      ) = 1
                    )
                    ELSE 0
                  END
                ) = 1
                OR (${_sqlJsonNonEmptyArray("tasks.receipt_json", "$.data")}) = 1
                OR (
                  CASE
                    WHEN json_type(tasks.receipt_json, '$.data') = 'object'
                      THEN EXISTS (
                        SELECT 1 FROM json_each(tasks.receipt_json, '$.data') AS je
                        WHERE je.key NOT IN ('worker_key', 'session_id', 'requested_model', 'actual_model', 'thinking_level', 'effective_thinking', 'workspace')
                          AND je.type != 'null'
                          AND NOT (je.type = 'text' AND length(trim(CAST(je.value AS TEXT), ${SQL_JS_WS_CHARS})) = 0)
                          AND NOT (
                            CASE
                              WHEN je.type = 'array' THEN
                                CASE
                                  WHEN json_valid(je.value) = 1 THEN json_array_length(je.value) = 0
                                  ELSE 0
                                END
                              ELSE 0
                            END
                          ) = 1
                          AND NOT (je.type = 'object' AND je.value = '{}')
                      )
                    ELSE 0
                  END
                ) = 1
                OR (
                  CASE
                    WHEN tasks.params_json IS NOT NULL THEN
                      CASE
                        WHEN json_valid(tasks.params_json) = 1 THEN
                          CASE
                            WHEN json_type(tasks.params_json, '$.receipt_schema') = 'object' THEN
                              CASE
                                WHEN json_type(tasks.receipt_json, '$.data') IS NULL THEN 0
                                WHEN json_type(tasks.receipt_json, '$.data') = 'object'
                                  THEN EXISTS (SELECT 1 FROM json_each(tasks.receipt_json, '$.data'))
                                WHEN json_type(tasks.receipt_json, '$.data') = 'array'
                                  THEN json_array_length(tasks.receipt_json, '$.data') > 0
                                ELSE 1
                              END
                            ELSE 0
                          END
                        ELSE 0
                      END
                    ELSE 0
                  END
                ) = 1
              )
              ELSE 0
            END
          ELSE 0
        END
      ELSE 0
    END
  ) = 1
  OR EXISTS (
    SELECT 1 FROM messages m_rec
    WHERE m_rec.task_id = tasks.id
      AND m_rec.kind = 'receipt'
      AND length(trim(m_rec.body, ${SQL_JS_WS_CHARS})) > 0
  )
`;

function _sqlSafeCoordRootId(tableAlias) {
  return `(
    CASE
      WHEN ${tableAlias}.params_json IS NOT NULL THEN
        CASE
          WHEN json_valid(${tableAlias}.params_json) = 1 THEN
            CASE
              WHEN json_type(${tableAlias}.params_json) = 'object'
                THEN COALESCE(json_extract(${tableAlias}.params_json, '$.coordinator.root_task_id'), ${tableAlias}.id)
              ELSE ${tableAlias}.id
            END
          ELSE ${tableAlias}.id
        END
      ELSE ${tableAlias}.id
    END
  )`;
}

function _queryEmptyReceiptCountsByContext(store, contextIds = []) {
  const counts = new Map();
  const ids = [...new Set(contextIds.filter(Boolean).map(String))];
  const CHUNK_SIZE = 100;
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const slice = ids.slice(i, i + CHUNK_SIZE);
    const ph = slice.map(() => "?").join(",");
    const rows = _storeStmtForIn(
      store,
      `SELECT context_id, COUNT(*) AS cnt
       FROM tasks
       WHERE context_id IN (${ph})
         AND state = 'completed'
         AND COALESCE((${EFFECTIVE_RECEIPT_SQL}), 0) = 0
         AND NOT (
           source = 'coordinator'
           AND (
             CASE
               WHEN tasks.params_json IS NOT NULL THEN
                 CASE
                   WHEN json_valid(tasks.params_json) = 1 THEN
                     CASE
                       WHEN json_type(tasks.params_json) = 'object'
                         THEN COALESCE(json_extract(tasks.params_json, '$.coordinator.enabled'), 0) = 1
                       ELSE 0
                     END
                   ELSE 0
                 END
               ELSE 0
             END
           ) = 1
           AND EXISTS (
             SELECT 1 FROM tasks t_later
             WHERE t_later.context_id = tasks.context_id
               AND t_later.source = 'coordinator'
               AND (
                 CASE
                   WHEN t_later.params_json IS NOT NULL THEN
                     CASE
                       WHEN json_valid(t_later.params_json) = 1 THEN 1
                       ELSE 0
                     END
                   ELSE 0
                 END
               ) = 1
               AND ${_sqlSafeCoordRootId("t_later")} = ${_sqlSafeCoordRootId("tasks")}
               AND (
                 t_later.created_at > tasks.created_at
                 OR (t_later.created_at = tasks.created_at AND t_later.rowid > tasks.rowid)
               )
           )
         )
       GROUP BY context_id`,
      slice.length
    ).all(...slice);
    for (const r of rows) {
      counts.set(r.context_id, Number(r.cnt || 0));
    }
  }
  return counts;
}

function _sqlSafeJsonExtract(col, jsonPath) {
  return `(CASE WHEN ${col} IS NOT NULL THEN CASE WHEN json_valid(${col}) = 1 THEN CASE WHEN json_type(${col}) = 'object' THEN json_extract(${col}, '${jsonPath}') ELSE NULL END ELSE NULL END ELSE NULL END)`;
}

// 过滤掉已被运行中/已完成负责人链吸收的子任务失败，以及已由 paused_error 流程卡片承接的步骤失败，保持与任务记录页一致。
const ATTENTION_FAILED_WHERE_SQL = `
  state IN ('failed', 'rejected')
  AND resolved_at IS NULL
  AND NOT (
    source = 'coordinator_subtask'
    AND EXISTS (
      SELECT 1 FROM tasks t_ca
      WHERE (
        (${_sqlSafeJsonExtract("tasks.params_json", "$._coord_subtask.root_task_id")} IS NOT NULL
          AND t_ca.id = ${_sqlSafeJsonExtract("tasks.params_json", "$._coord_subtask.root_task_id")})
        OR (${_sqlSafeJsonExtract("tasks.params_json", "$._coord_subtask.root_task_id")} IS NULL
          AND t_ca.context_id = tasks.context_id
          AND t_ca.source = 'coordinator'
          AND ${_sqlSafeJsonExtract("t_ca.params_json", "$.coordinator.enabled")} = 1
          AND ${_sqlSafeJsonExtract("t_ca.params_json", "$.coordinator.round")} = 1)
      )
      AND ${_sqlSafeJsonExtract("t_ca.params_json", "$.coordinator.status")} IN ('running', 'waiting_subtasks', 'completed')
    )
  )
  AND NOT (
    run_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM workflow_runs wr_pe
      WHERE wr_pe.id = tasks.run_id
        AND wr_pe.status = 'paused_error'
    )
  )
`;

function _encodePendingCursor(ts, id) {
  if (!id || !Number.isFinite(Number(ts))) return null;
  return Buffer.from(JSON.stringify({ t: Math.trunc(Number(ts)), i: String(id) }), "utf8").toString("base64url");
}

function _decodePendingCursor(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  try {
    const obj = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
    const t = Number(obj?.t);
    const i = String(obj?.i || "").trim();
    if (!Number.isFinite(t) || !i) return null;
    return { t: Math.trunc(t), i };
  } catch {
    return null;
  }
}

function _queryTaskSummaryRows(store, sql, args = []) {
  return _storeStmt(store, sql).all(...args).map((r) => serializeTaskSummary(r));
}

function _queryPendingActionTasks(store, state, { limit = PENDING_ACTION_PER_STATE_CAP, cursor = null } = {}) {
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit || PENDING_ACTION_PER_STATE_CAP)), 1), PENDING_PAGE_MAX_LIMIT);
  const decoded = _decodePendingCursor(cursor);
  const cursorClause = decoded ? "AND (created_at > ? OR (created_at = ? AND id > ?))" : "";
  const args = decoded ? [String(state), decoded.t, decoded.t, decoded.i, safeLimit + 1] : [String(state), safeLimit + 1];
  const rows = _queryTaskSummaryRows(
    store,
    `SELECT ${TASK_SUMMARY_SELECT_COLS} FROM tasks WHERE state = ? ${cursorClause} ORDER BY created_at ASC, id ASC LIMIT ?`,
    args
  );
  const hasMore = rows.length > safeLimit;
  const items = hasMore ? rows.slice(0, safeLimit) : rows;
  const last = items[items.length - 1] || null;
  return {
    items,
    hasMore,
    nextCursor: hasMore && last ? _encodePendingCursor(last.created_at, last.id) : null,
  };
}

function _hydratePendingActionTasks(store, pendingActionTasks = []) {
  if (!pendingActionTasks.length) return [];
  const CHUNK_SIZE = 100;
  const attByTaskId = new Map();
  const hydrateSourceByTaskId = new Map();
  const msgsByTaskId = new Map();
  for (let i = 0; i < pendingActionTasks.length; i += CHUNK_SIZE) {
    const slice = pendingActionTasks.slice(i, i + CHUNK_SIZE);
    const actionIds = slice.map((t) => t.id);
    const ph = actionIds.map(() => "?").join(",");
    const attRows = _storeStmtForIn(
      store,
      `SELECT id, attachments_json, input_text, receipt_json FROM tasks WHERE id IN (${ph})`,
      actionIds.length
    ).all(...actionIds);
    for (const r of attRows) {
      const parsed = parseJson(r.attachments_json, []);
      attByTaskId.set(r.id, Array.isArray(parsed) ? parsed : []);
      hydrateSourceByTaskId.set(r.id, {
        input_text: r.input_text || "",
        receipt: r.receipt_json ? parseJson(r.receipt_json, null) : null,
      });
    }
    const msgRows = _storeStmtForIn(
      store,
      `SELECT * FROM messages WHERE task_id IN (${ph}) ORDER BY id ASC`,
      actionIds.length
    ).all(...actionIds);
    for (const r of msgRows) {
      const m = serializeMessage(r);
      let arr = msgsByTaskId.get(m.task_id);
      if (!arr) {
        arr = [];
        msgsByTaskId.set(m.task_id, arr);
      }
      arr.push(m);
    }
  }
  return pendingActionTasks.map((t) => {
    const src = hydrateSourceByTaskId.get(t.id);
    const hydrateTask = src
      ? { ...t, input_text: src.input_text, receipt: src.receipt ?? t.receipt }
      : t;
    return {
      ...t,
      attachments: attByTaskId.get(t.id) || [],
      messages: hydrateTaskMessages(hydrateTask, msgsByTaskId.get(t.id) || []),
    };
  });
}

function _queryPendingConfirmRuns(store, status, { limit = PENDING_CONFIRM_PER_STATE_CAP, cursor = null } = {}) {
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit || PENDING_CONFIRM_PER_STATE_CAP)), 1), PENDING_PAGE_MAX_LIMIT);
  const decoded = _decodePendingCursor(cursor);
  const cursorClause = decoded ? "AND (updated_at > ? OR (updated_at = ? AND id > ?))" : "";
  const args = decoded ? [String(status), decoded.t, decoded.t, decoded.i, safeLimit + 1] : [String(status), safeLimit + 1];
  const rows = _storeStmt(
    store,
    `SELECT * FROM workflow_runs WHERE status = ? ${cursorClause} ORDER BY updated_at ASC, id ASC LIMIT ?`
  ).all(...args).map((r) => serializeWorkflowRun(r));
  const hasMore = rows.length > safeLimit;
  const items = hasMore ? rows.slice(0, safeLimit) : rows;
  const last = items[items.length - 1] || null;
  return {
    items,
    hasMore,
    nextCursor: hasMore && last ? _encodePendingCursor(last.updated_at, last.id) : null,
  };
}

function _hydratePendingConfirmRuns(
  store,
  confirmRuns = [],
  { agentMap, deviceMap } = {}
) {
  if (!confirmRuns.length) return [];
  // 收集当前步及全部 waiting_confirm 并行分支的任务，确保 DAG 多待办可同时预览并派生 review_ref。
  const confirmTaskIds = [
    ...new Set(
      confirmRuns.flatMap((r) => {
        const curIdx = Number(r.current_step_index ?? 0);
        const states = Array.isArray(r.step_states) ? r.step_states : [];
        return states.flatMap((ss, idx) =>
          (idx === curIdx || ss?.status === "waiting_confirm") && Array.isArray(ss?.task_ids) ? ss.task_ids : []
        );
      })
    ),
  ];
  const confirmTaskMap = new Map();
  const CHUNK_SIZE = 100;
  for (let i = 0; i < confirmTaskIds.length; i += CHUNK_SIZE) {
    const slice = confirmTaskIds.slice(i, i + CHUNK_SIZE);
    const ph = slice.map(() => "?").join(",");
    const rows = _storeStmtForIn(
      store,
      `SELECT id, run_id, step_index, to_agent_id, state, params_json, receipt_json, error_message, attachments_json FROM tasks WHERE id IN (${ph})`,
      slice.length
    ).all(...slice);
    for (const row of rows) {
      const parsedReceipt = parseJson(row.receipt_json, null);
      const parsedAtts = parseJson(row.attachments_json, []);
      const parsedParams = parseJson(row.params_json, null);
      confirmTaskMap.set(row.id, {
        id: row.id,
        run_id: row.run_id,
        step_index: row.step_index,
        params: parsedParams,
        to_agent_id: row.to_agent_id,
        state: row.state,
        receipt: parsedReceipt,
        error_message: row.error_message || null,
        attachments: Array.isArray(parsedAtts) ? parsedAtts : [],
      });
    }
  }

  // 分页请求没有首页快照，按页一次性加载助手与设备。
  const reviewContext = confirmRuns.some((r) => r.step_states?.some((ss) => ss?.status === "waiting_confirm"))
    ? buildOwnerReviewContext(confirmRuns, store, {
        taskMap: confirmTaskMap,
        agentMap: agentMap ?? new Map(store.listAgents({ includeControllers: true }).map((a) => [a.id, a])),
        deviceMap: deviceMap ?? new Map(store.listDevices().map((d) => [d.id, d])),
      })
    : null;

  return confirmRuns.map((r) => {
    const decorated = reviewContext
      ? decorateWorkflowRunForOwnerReview(r, store, reviewContext)
      : r;
    const curIdx = Number(decorated.current_step_index ?? 0);
    const states = Array.isArray(decorated.step_states) ? decorated.step_states : [];
    const previewTaskIds = [
      ...new Set(
        states.flatMap((ss, idx) =>
          (idx === curIdx || ss?.status === "waiting_confirm") && Array.isArray(ss?.task_ids) ? ss.task_ids : []
        )
      ),
    ];
    const stepTasks = previewTaskIds
      .map((id) => confirmTaskMap.get(id))
      .filter(Boolean)
      .map((t) => {
        const rawText = String(t.receipt?.text || "");
        const truncatedText = rawText.length > 2400 ? rawText.slice(0, 2400) : rawText;
        let displayFields = null;
        if (t.state === "completed" && t.receipt) {
          // 裁剪 text 前先基于完整回执投影人话，避免大 JSON 截断丢失末尾 notify，并兼容无 text 仅有 notify/summary。
          const projected = projectTaskReadableText(t);
          const hasRawText = Boolean(rawText.trim());
          const hasRawData = t.receipt?.data !== undefined && t.receipt?.data !== null;
          if (
            (projected.isJsonEcho === true || !hasRawText) &&
            (projected.source === "notify" || projected.source === "summary") &&
            projected.text
          ) {
            displayFields = {
              display_summary: projected.text.slice(0, 2400),
              display_summary_source: projected.source,
              ...(projected.text.length > 2400 ? { display_summary_truncated: true } : {}),
              has_raw_data: hasRawData || projected.isJsonEcho === true,
            };
          }
        }
        return {
          id: t.id,
          to_agent_id: t.to_agent_id,
          state: t.state,
          receipt: t.receipt
            ? {
                // 仅传递失败分类所需字段，完整技术证据保留在任务详情。
                ...(t.receipt.meta?.error_class ? { meta: {
                  error_class: t.receipt.meta.error_class,
                  error_provider: t.receipt.meta.error_provider,
                  reset_at: t.receipt.meta.reset_at,
                  estimated: t.receipt.meta.estimated === true,
                } } : {}),
                summary: String(t.receipt.summary || "").slice(0, 600),
                text: truncatedText,
                ...(rawText.length > 2400 ? { text_truncated: true } : {}),
                ...(displayFields || {}),
                attachments: t.receipt.attachments || [],
              }
            : null,
          error_message: t.error_message || null,
          attachments: t.attachments || [],
        };
      });
    return {
      id: decorated.id,
      context_id: decorated.context_id,
      playbook_id: decorated.playbook_id ?? null,
      playbook_name: decorated.playbook_name || "",
      title: decorated.title,
      status: decorated.status,
      current_step_index: curIdx,
      error_message: decorated.error_message || null,
      updated_at: decorated.updated_at,
      created_at: decorated.created_at,
      is_dag: (decorated.steps || []).some((step) => Array.isArray(step?.depends_on)),
      steps: (decorated.steps || []).map((s) => ({ key: s.key, name: s.name, mode: s.mode, agents: s.agents })),
      step_states: states.map((ss, idx) => ({
        index: ss.index ?? idx,
        key: ss.key,
        name: ss.name,
        status: ss.status,
        round: ss.round || 0,
        gate_blocked: Boolean(ss.gate_blocked),
        task_ids: ss.task_ids || [],
        error: ss.error || "",
        ...((idx === curIdx || ss.status === "waiting_confirm") && ss.summary
          ? { summary: String(ss.summary).slice(0, 2400) }
          : {}),
        ...(ss.status === "waiting_confirm"
          ? {
              ...(ss.review_ref ? { review_ref: ss.review_ref } : {}),
              can_revise: Boolean(ss.can_revise),
              ...(ss.revise_block_code ? { revise_block_code: ss.revise_block_code } : {}),
              ...(ss.revise_block_reason ? { revise_block_reason: ss.revise_block_reason } : {}),
            }
          : {}),
      })),
      step_tasks: stepTasks,
    };
  });
}

function _queryAttentionFailedTasks(store, { limit = ATTENTION_FAILED_CAP, cursor = null } = {}) {
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit || ATTENTION_FAILED_CAP)), 1), PENDING_PAGE_MAX_LIMIT);
  const decoded = _decodePendingCursor(cursor);
  const cursorClause = decoded ? "AND (updated_at < ? OR (updated_at = ? AND id < ?))" : "";
  const args = decoded ? [decoded.t, decoded.t, decoded.i, safeLimit + 1] : [safeLimit + 1];
  const rows = _queryTaskSummaryRows(
    store,
    `SELECT ${TASK_SUMMARY_SELECT_COLS} FROM tasks WHERE ${ATTENTION_FAILED_WHERE_SQL} ${cursorClause} ORDER BY updated_at DESC, id DESC LIMIT ?`,
    args
  );
  const hasMore = rows.length > safeLimit;
  const items = hasMore ? rows.slice(0, safeLimit) : rows;
  const last = items[items.length - 1] || null;
  return {
    items,
    hasMore,
    nextCursor: hasMore && last ? _encodePendingCursor(last.updated_at, last.id) : null,
  };
}

function _queryActiveTasks(store, { limit = ACTIVE_TASKS_CAP } = {}) {
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit || ACTIVE_TASKS_CAP)), 1), PENDING_PAGE_MAX_LIMIT);
  return _queryTaskSummaryRows(
    store,
    `SELECT ${TASK_SUMMARY_SELECT_COLS} FROM tasks WHERE state IN ('working', 'submitted') ORDER BY updated_at DESC, id DESC LIMIT ?`,
    [safeLimit]
  );
}

// 机主只读有界分页接口：当首页待办超过快照窗口时按游标继续查看，不改权限、不改状态、不触水位。
export function queryStatePendingPage(store, { kind = "", state = "", limit = 50, cursor = null } = {}) {
  const normKind = String(kind || "").trim().toLowerCase();
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit || 50)), 1), PENDING_PAGE_MAX_LIMIT);
  if (normKind === "actions") {
    const allowedState = state === "input-required" ? "input-required" : "auth-required";
    const total = Number(
      _storeStmt(store, "SELECT COUNT(*) AS cnt FROM tasks WHERE state = ?").get(allowedState)?.cnt || 0
    );
    const page = _queryPendingActionTasks(store, allowedState, { limit: safeLimit, cursor });
    return {
      kind: "actions",
      state: allowedState,
      items: _hydratePendingActionTasks(store, page.items),
      total,
      has_more: page.hasMore,
      next_cursor: page.nextCursor,
    };
  }
  if (normKind === "confirms") {
    const allowedStatus = state === "paused_error" ? "paused_error" : "waiting_confirm";
    const total = Number(
      _storeStmt(store, "SELECT COUNT(*) AS cnt FROM workflow_runs WHERE status = ?").get(allowedStatus)?.cnt || 0
    );
    const page = _queryPendingConfirmRuns(store, allowedStatus, { limit: safeLimit, cursor });
    return {
      kind: "confirms",
      state: allowedStatus,
      items: _hydratePendingConfirmRuns(store, page.items),
      total,
      has_more: page.hasMore,
      next_cursor: page.nextCursor,
    };
  }
  if (normKind === "unresolved_failed") {
    const total = Number(
      _storeStmt(store, `SELECT COUNT(*) AS cnt FROM tasks WHERE ${ATTENTION_FAILED_WHERE_SQL}`).get()?.cnt || 0
    );
    const page = _queryAttentionFailedTasks(store, { limit: safeLimit, cursor });
    return {
      kind: "unresolved_failed",
      state: "failed",
      items: page.items,
      total,
      has_more: page.hasMore,
      next_cursor: page.nextCursor,
    };
  }
  return null;
}

function _storeStmt(store, sql) {
  return typeof store.stmt === "function" ? store.stmt(sql) : store.db.prepare(sql);
}

function _storeStmtForIn(store, sql, argCount = 0) {
  if (typeof store.stmtForIn === "function") return store.stmtForIn(sql, argCount);
  if (Number(argCount) <= 16) return _storeStmt(store, sql);
  return store.db.prepare(sql);
}

function resolveAgentModelMeta(agent) {
  const detectedThinking = String(agent?.metadata?.detected_thinking || "").trim();
  const defaultModel = String(agent?.default_model || "").trim();
  const isT3 =
    String(agent?.platform || "").trim().toLowerCase() === "t3" ||
    String(agent?.worker_key || agent?.key || "").trim().toLowerCase() === "t3";
  const catalogMode = resolveAgentCatalogMode(agent);
  const isSuggested = agent?.kind === "device-worker" && !isT3 && catalogMode === CATALOG_MODES.SUGGESTED;
  const cliThinkingLevels = isSuggested ? resolveCliThinkingFallbackLevels(agent) : [];
  const available = Array.isArray(agent?.model_catalog)
    ? agent.model_catalog.map((m) => String(m?.id || "").trim()).filter(Boolean)
    : [];
  const defaultModelInvalid = Boolean(
    !isSuggested &&
      defaultModel &&
      available.length > 0 &&
      !available.includes(defaultModel)
  );
  return {
    detected_thinking: detectedThinking,
    default_model_invalid: defaultModelInvalid,
    can_refresh_models: agent?.kind === "device-worker",
    ...(catalogMode ? { catalog_mode: catalogMode } : {}),
    ...(cliThinkingLevels.length > 0 ? { cli_thinking_levels: cliThinkingLevels } : {}),
  };
}

// 思考原词只来自已同步的能力卡。建议目录可按本 CLI 明确支持的安全原词回退提示，不冒充 thinking_levels。
function resolveAgentThinkingView(agent, _localSpec = null) {
  const storedLevels = Array.isArray(agent?.thinking_levels) ? agent.thinking_levels : [];
  if (agent?.kind !== "device-worker") {
    return { thinking_levels: storedLevels, thinking_supported: true };
  }
  const isT3 =
    String(agent?.platform || "").trim().toLowerCase() === "t3" ||
    String(agent?.worker_key || agent?.key || "").trim().toLowerCase() === "t3";
  const catalogMode = resolveAgentCatalogMode(agent);
  const hasCliFallback =
    !isT3 && catalogMode === CATALOG_MODES.SUGGESTED && resolveCliThinkingFallbackLevels(agent).length > 0;
  return { thinking_levels: storedLevels, thinking_supported: storedLevels.length > 0 || hasCliFallback };
}

function buildScriptMetaFields(a) {
  const isScript = isScriptWorker(a);
  return {
    worker_kind: isScript ? "script" : "agent",
    ...(isScript && a?.metadata?.args_schema && typeof a.metadata.args_schema === "object"
      ? { args_schema: a.metadata.args_schema }
      : {}),
    ...(isScript && a?.metadata?.output_mode
      ? { output_mode: a.metadata.output_mode }
      : {}),
  };
}

export function enrichStateSnapshot(deps, now = Date.now()) {
  const {
    store, broker, wakeChannels = null, mcpEvents = null, configDir, hubDeviceId, taskService, schedules,
    getHubUrl, getOwnerToken, notifier, telemetry = null,
  } = deps;
  const telEngine = telemetry || store?._telemetry || null;
  const devicesRaw = store.listDevices();
  const agentsRaw = store.listAgents();
  const activeTaskByAgent = typeof store.listActiveTaskIdsByAgent === "function"
    ? store.listActiveTaskIdsByAgent()
    : new Map();
  const devMap = new Map(devicesRaw.map((d) => [d.id, d]));
  const agentsByDevice = new Map();
  for (const a of agentsRaw) {
    if (!a.device_id) continue;
    let list = agentsByDevice.get(a.device_id);
    if (!list) {
      list = [];
      agentsByDevice.set(a.device_id, list);
    }
    list.push(a);
  }
  const localWorkerMap = new Map(
    (loadWorkersJsonCached(configDir) || []).filter((w) => w && w.key).map((w) => [String(w.key), w])
  );

  const activeCountByDevice = new Map();
  const queueMap = getAgentQueueDepthMap(store);
  const devices = devicesRaw.map((d) => {
    const devAgents = agentsByDevice.get(d.id) || [];
    let activeCount = 0;
    for (const a of devAgents) {
      if (activeTaskByAgent.has(a.id)) activeCount += 1;
    }
    activeCountByDevice.set(d.id, activeCount);
    // 安全边界：capabilities（含 imessage_config.targets）与 doctor 摘要仅附在机主独占的 /state 快照中，
    // 绝不进入 formatAgentsPublicList 或任何非机主/MCP 公开接口。
    const rawCaps = typeof broker.getDeviceCapabilities === "function" ? broker.getDeviceCapabilities(d.id) : null;
    const settingsResult = typeof broker.getDeviceSettingsResult === "function" ? broker.getDeviceSettingsResult(d.id) : null;
    const deviceCaps = rawCaps || settingsResult
      ? {
          ...(rawCaps || {}),
          ...(settingsResult ? { settings_apply: settingsResult } : {}),
        }
      : null;
    const doctorReport = typeof broker.getDeviceDoctorReport === "function" ? broker.getDeviceDoctorReport(d.id) : null;
    const isLocal = Boolean(hubDeviceId && d.id === hubDeviceId);
    const needsReconnect = Boolean(!isLocal && !d.has_token);
    return {
      ...d,
      is_local: isLocal,
      needs_reconnect: needsReconnect,
      online: broker.isDeviceOnline(d, now),
      connected: broker.isDeviceConnected(d.id),
      ...(deviceCaps ? { capabilities: deviceCaps } : {}),
      ...(doctorReport
        ? {
            doctor: {
              checked_at: doctorReport.checked_at,
              platform: doctorReport.platform,
              request_id: doctorReport.request_id || "",
              summary: doctorReport.summary,
            },
          }
        : {}),
      worker_count: devAgents.length,
      active_count: activeCount,
    };
  });

  const activeAgentGrants = typeof store.listOAuthGrants === "function"
    ? store.listOAuthGrants({ actorKind: "agent" })
    : [];
  const grantsByAgentId = new Map();
  for (const g of activeAgentGrants) {
    if (!grantsByAgentId.has(g.actor_id)) grantsByAgentId.set(g.actor_id, []);
    grantsByAgentId.get(g.actor_id).push(serializeOAuthGrantSummary(g));
  }

  const agents = agentsRaw.map((a) => {
    const dev = a.device_id ? devMap.get(a.device_id) : null;
    const isLocalWorker = Boolean(hubDeviceId && a.kind === "device-worker" && a.device_id === hubDeviceId);
    const localCfg = isLocalWorker ? localWorkerMap.get(a.worker_key) : null;
    const cliSpec = resolveWorkerCliSpec({ platform: a.platform, worker_key: a.worker_key });
    const localSpec = localCfg ? resolveWorkerCliSpec(localCfg) : null;
    const thinkingView = resolveAgentThinkingView(a, localSpec);
    const commandError = String(a.metadata?.command_error || "").trim();
    const modelMeta = resolveAgentModelMeta(a);
    const rawTel = telEngine && typeof telEngine.getAgentTelemetry === "function" ? telEngine.getAgentTelemetry(a.id) : null;
    const byCategory =
      rawTel && rawTel.sample_count > 0 && typeof telEngine.getAgentCategoryBreakdown === "function"
        ? telEngine.getAgentCategoryBreakdown(a.id)
        : null;
    const agentTelemetry =
      rawTel && rawTel.sample_count > 0
        ? {
            ...rawTel,
            ...(byCategory && Object.keys(byCategory).length > 0 ? { by_category: byCategory } : {}),
          }
        : null;
    const deviceLoad = dev
      ? { active: activeCountByDevice.get(dev.id) || 0, max_concurrent: Number(dev.max_concurrent || 4) }
      : null;
    const providerCooldowns =
      telEngine && typeof telEngine.getAgentProviderCooldowns === "function"
        ? telEngine.getAgentProviderCooldowns(a.id, now)
        : [];
    const isStandaloneAgent = a.kind !== "device-worker" && a.kind !== "controller";
    const agentOAuthGrants = isStandaloneAgent ? (grantsByAgentId.get(a.id) || []) : [];
    const agentNeedsReconnect = isStandaloneAgent
      ? Boolean(a.metadata?.migrated_needs_reconnect === true && !a.has_token && agentOAuthGrants.length === 0)
      : false;
    return {
      ...a,
      needs_reconnect: agentNeedsReconnect,
      workspaces: safeAgentWorkspaces(a),
      ...publicAgentWorkspaceCapabilities(a),
      ...(isScriptWorker(a) ? { approval_policy: normalizeScriptApprovalPolicy(a.approval_policy) } : {}),
      ...modelMeta,
      active_task_id: activeTaskByAgent.get(a.id) ?? null,
      queue_depth: Number(queueMap.get(a.id) || 0),
      supports_resume: Boolean(cliSpec?.resumeCommand),
      // 非设备托管节点没有本机 steer 消费通道，与 task-service 鉴权口径一致固定为 none。
      steer_mode: resolveLocalWorkerSteerMode(a, localCfg),
      device_load: deviceLoad,
      telemetry: agentTelemetry,
      provider_cooldowns: providerCooldowns,
      ...buildScriptMetaFields(a),
      thinking_levels: thinkingView.thinking_levels,
      thinking_supported: thinkingView.thinking_supported,
      device_name: dev?.name || "",
      is_local_worker: isLocalWorker,
      readonly_fields: readonlyFieldsFor(a, hubDeviceId),
      ...(commandError ? { command_error: commandError } : {}),
      ...(a.kind !== "device-worker"
        ? { oauth_grants: agentOAuthGrants }
        : {}),
      ...(localCfg
        ? {
            worker_config: {
              command: localCfg.command || "",
              resume_command: localCfg.resume_command || "",
              cwd: localCfg.cwd || "",
              model_flag: localCfg.model_flag || "",
              default_thinking: localCfg.default_thinking || "",
              thinking_levels: Array.isArray(localCfg.thinking_levels) ? localCfg.thinking_levels : [],
              has_model_probe: Boolean(localSpec?.modelsCommand?.length),
              timeout_sec: Number(localCfg.timeout_sec || 600),
            },
          }
        : {}),
      online: broker.isAgentOnline(a, devMap, now),
      reachable: typeof broker.isAgentReachable === "function" ? broker.isAgentReachable(a, devMap, now, wakeChannels) : broker.isAgentOnline(a, devMap, now),
      ...(wakeChannels && typeof wakeChannels.getAgentWakeHealth === "function" ? { wake_health: wakeChannels.getAgentWakeHealth(a, now) } : {}),
      ...(mcpEvents && typeof mcpEvents.getAgentEventsHealth === "function" ? { mcp_events_health: mcpEvents.getAgentEventsHealth(a, now) } : {}),
      connected: a.kind === "device-worker" && a.device_id ? broker.isDeviceConnected(a.device_id) : broker.isAgentConnected(a.id),
    };
  });

  const controllersRaw = store.listAgents({ kind: "controller" });
  const controllers = controllersRaw.map((c) => ({
    id: c.id,
    name: c.name,
    revoked: !c.enabled || Boolean(c.metadata?.revoked_at),
  }));
  const reviewAgentMap = new Map([...agentsRaw, ...controllersRaw].map((a) => [a.id, a]));

  const tasks = store.listTasks({ limit: 300, summaryOnly: true });
  // 查询层分池 200 条快照：先拉取手动活跃/待办/异常线程，再补普通手动线程与定时线程，
  // 即使历史任务或定时任务超过 200/300 条也绝不把待审批、进行中或异常协作冲出主视图窗口；同时用全库 SQL 精确统计完整性标记。
  const isThreadActiveOrAbnormal = (th) => {
    const st = th.states || {};
    const hasActive = Boolean(
      (st.working || 0) + (st.submitted || 0) > 0 ||
      (th.workflow && th.workflow.status === "running") ||
      (th.coordinator && ["running", "waiting_subtasks"].includes(th.coordinator.status))
    );
    const hasPending = Boolean(
      Number(th.pending_action_count || 0) > 0 ||
      th.workflow?.status === "waiting_confirm"
    );
    const attentionFails = Number(
      th.needs_attention_fail_count !== undefined ? th.needs_attention_fail_count : (th.unresolved_failed_count || 0)
    );
    const capacityBlocked = Number(th.capacity_blocked_count || 0);
    const hasAbnormal = Boolean(
      attentionFails > 0 ||
      capacityBlocked > 0 ||
      th.workflow?.status === "paused_error" ||
      (th.coordinator && th.coordinator.status === "failed")
    );
    return { hasActive, hasPending, hasAbnormal };
  };

  const manualAttentionThreads = taskService.listThreads({
    limit: 100,
    includeTasks: false,
    scheduledFilter: "manual_attention",
  });
  const manualThreads = taskService.listThreads({
    limit: THREAD_SNAPSHOT_CAP,
    includeTasks: false,
    scheduledFilter: "manual",
  });
  const scheduledAttentionRaw = taskService.listThreads({
    limit: 101,
    includeTasks: false,
    scheduledFilter: "scheduled_attention",
  });
  const scheduledAttentionTruncated = scheduledAttentionRaw.length > 100;
  const scheduledAttentionList = scheduledAttentionTruncated ? scheduledAttentionRaw.slice(0, 100) : scheduledAttentionRaw;

  const priorityMap = new Map();
  for (const th of manualAttentionThreads) {
    priorityMap.set(th.context_id, th);
  }
  for (const th of manualThreads) {
    if (!priorityMap.has(th.context_id)) priorityMap.set(th.context_id, th);
  }
  let scheduledAbnormalCount = 0;
  for (const th of scheduledAttentionList) {
    const { hasActive, hasPending, hasAbnormal } = isThreadActiveOrAbnormal(th);
    if (hasActive || hasPending || hasAbnormal) {
      if (!priorityMap.has(th.context_id)) priorityMap.set(th.context_id, th);
      if (hasPending || hasAbnormal) scheduledAbnormalCount += 1;
    }
  }
  const priorityThreads = [...priorityMap.values()]
    .sort((a, b) => {
      const aUrgent = isThreadActiveOrAbnormal(a);
      const bUrgent = isThreadActiveOrAbnormal(b);
      const aRank = (aUrgent.hasPending ? 0 : aUrgent.hasActive ? 1 : aUrgent.hasAbnormal ? 2 : 3);
      const bRank = (bUrgent.hasPending ? 0 : bUrgent.hasActive ? 1 : bUrgent.hasAbnormal ? 2 : 3);
      if (aRank !== bRank) return aRank - bRank;
      return Number(b.updated_at || 0) - Number(a.updated_at || 0);
    })
    .slice(0, THREAD_SNAPSHOT_CAP);

  const remainingSlots = Math.max(0, THREAD_SNAPSHOT_CAP - priorityThreads.length);
  const routineScheduledThreads = [];
  if (remainingSlots > 0) {
    const schedCandidates = taskService.listThreads({
      limit: Math.min(300, remainingSlots + scheduledAttentionList.length),
      includeTasks: false,
      scheduledFilter: "scheduled",
    });
    const pickedIds = new Set(priorityThreads.map((t) => t.context_id));
    for (const th of schedCandidates) {
      if (pickedIds.has(th.context_id)) continue;
      routineScheduledThreads.push(th);
      if (routineScheduledThreads.length >= remainingSlots) break;
    }
  }

  const rawThreads = [...priorityThreads, ...routineScheduledThreads].sort(
    (a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0)
  );
  const emptyReceiptCountByCtx = _queryEmptyReceiptCountsByContext(
    store,
    rawThreads.map((th) => th.context_id)
  );
  const threads = rawThreads.map((th) => ({
    ...th,
    empty_receipt_count: emptyReceiptCountByCtx.get(th.context_id) || 0,
  }));

  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const todayStartMs = todayStart.getTime();
  // 先按 updated_at >= todayStartMs 筛出今日有变动的候选 context_id（与 MAX(updated_at) >= todayStartMs 充要等价），
  // 避免先对全库历史任务跑 4 层 EXISTS/NOT EXISTS。
  const scheduledTodayOkCount = Number(
    _storeStmt(
      store,
      `WITH recent_ctxs AS (
        SELECT DISTINCT context_id
        FROM tasks
        WHERE updated_at >= ?
      )
      SELECT COUNT(*) AS cnt
      FROM recent_ctxs t
      WHERE EXISTS (
        SELECT 1 FROM tasks t_s
        WHERE t_s.context_id = t.context_id
          AND ((t_s.schedule_id IS NOT NULL AND t_s.schedule_id != '') OR t_s.source IN ('hub_cron', 'edge_cron'))
      )
        AND NOT EXISTS (
          SELECT 1 FROM tasks t_a
          WHERE t_a.context_id = t.context_id
            AND (t_a.state IN ('submitted', 'working', 'input-required', 'auth-required')
              OR (t_a.state IN ('failed', 'rejected') AND t_a.resolved_at IS NULL
                AND NOT (
                  t_a.source = 'coordinator_subtask'
                  AND EXISTS (
                    SELECT 1 FROM tasks t_ca
                    WHERE t_ca.context_id = t_a.context_id
                      AND t_ca.source = 'coordinator'
                      AND ${_sqlSafeJsonExtract("t_ca.params_json", "$.coordinator.enabled")} = 1
                      AND ${_sqlSafeJsonExtract("t_ca.params_json", "$.coordinator.round")} = 1
                      AND ${_sqlSafeJsonExtract("t_ca.params_json", "$.coordinator.status")} IN ('running', 'waiting_subtasks', 'completed')
                  )
                )))
        )
        AND NOT EXISTS (
          SELECT 1 FROM workflow_runs wr
          WHERE wr.context_id = t.context_id
            AND wr.status IN ('running', 'waiting_confirm', 'paused_error')
        )
        AND NOT EXISTS (
          SELECT 1 FROM tasks t_c
          WHERE t_c.context_id = t.context_id
            AND t_c.source = 'coordinator'
            AND ${_sqlSafeJsonExtract("t_c.params_json", "$.coordinator.round")} = 1
            AND ${_sqlSafeJsonExtract("t_c.params_json", "$.coordinator.status")} IN ('running', 'waiting_subtasks', 'failed')
        )`
    ).get(todayStartMs)?.cnt || 0
  );
  const scheduledSummary = {
    today_ok_count: scheduledTodayOkCount,
    abnormal_count: scheduledAbnormalCount,
    ...(scheduledAttentionTruncated ? { attention_truncated: true } : {}),
  };

  // 全库精准 24h KPI 统计（走状态/部分覆盖索引，不受 300 条展示窗口截断影响）。
  const cutoff24h = now - 86_400_000;
  const activeStateRows = _storeStmt(
    store,
    "SELECT state, COUNT(*) AS cnt FROM tasks WHERE state IN ('submitted', 'working', 'input-required', 'auth-required') GROUP BY state"
  ).all();
  const activeMap = new Map(activeStateRows.map((r) => [r.state, Number(r.cnt || 0)]));
  const authTotal = activeMap.get("auth-required") || 0;
  const inputTotal = activeMap.get("input-required") || 0;
  const runningCount = (activeMap.get("working") || 0) + (activeMap.get("submitted") || 0);
  const activeCount = runningCount + authTotal + inputTotal;
  const completed24h = Number(
    _storeStmt(
      store,
      `SELECT (
        (SELECT COUNT(*) FROM tasks WHERE state = 'completed' AND completed_at >= ?) +
        (SELECT COUNT(*) FROM tasks WHERE state = 'completed' AND completed_at IS NULL AND updated_at >= ?)
      ) AS cnt`
    ).get(cutoff24h, cutoff24h)?.cnt || 0
  );
  const failedUnresolved24h = Number(
    _storeStmt(
      store,
      "SELECT COUNT(*) AS cnt FROM tasks WHERE state IN ('failed', 'rejected') AND resolved_at IS NULL AND updated_at >= ?"
    ).get(cutoff24h)?.cnt || 0
  );
  const failedUnresolvedTotal = Number(
    _storeStmt(
      store,
      "SELECT COUNT(*) AS cnt FROM tasks WHERE state IN ('failed', 'rejected') AND resolved_at IS NULL"
    ).get()?.cnt || 0
  );
  const taskStats = {
    active_count: activeCount,
    running_count: runningCount,
    completed_24h: completed24h,
    failed_unresolved_24h: failedUnresolved24h,
    failed_unresolved_total: failedUnresolvedTotal,
  };

  // 独立按状态读取待审批与待回复，避免被最近 300 条已完成任务挤出窗口，且两类状态互不抢占配额。
  const authPendingPage = _queryPendingActionTasks(store, "auth-required", { limit: PENDING_ACTION_PER_STATE_CAP });
  const inputPendingPage = _queryPendingActionTasks(store, "input-required", { limit: PENDING_ACTION_PER_STATE_CAP });
  const pendingActions = _hydratePendingActionTasks(store, [...authPendingPage.items, ...inputPendingPage.items]);

  // 独立查询未过窗口的进行中与需关注异常任务（已排除负责人链吸收的子任务和 paused_error 步骤重复项）。
  const activeTasks = _queryActiveTasks(store, { limit: ACTIVE_TASKS_CAP });
  const attentionFailedTotal = Number(
    _storeStmt(store, `SELECT COUNT(*) AS cnt FROM tasks WHERE ${ATTENTION_FAILED_WHERE_SQL}`).get()?.cnt || 0
  );
  const attentionFailedPage = _queryAttentionFailedTasks(store, { limit: ATTENTION_FAILED_CAP });

  const totalTasksCount = Number(_storeStmt(store, "SELECT COUNT(*) AS cnt FROM tasks").get()?.cnt || 0);
  const threadsTotalCount = Number(_storeStmt(store, "SELECT COUNT(DISTINCT context_id) AS cnt FROM tasks").get()?.cnt || 0);
  const hasWorkflowHistory = Boolean(_storeStmt(store, "SELECT 1 FROM workflow_runs LIMIT 1").get());
  const hasEffectiveCompletion = Boolean(
    _storeStmt(
      store,
      `SELECT 1 FROM tasks
       WHERE state = 'completed'
         AND (${EFFECTIVE_RECEIPT_SQL})
       LIMIT 1`
    ).get()
  );
  const completedSampleCount = Number(
    _storeStmt(store, "SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM tasks WHERE state = 'completed' LIMIT 2)").get()?.cnt || 0
  );
  const hasOlderHistory = Boolean(
    _storeStmt(store, "SELECT 1 FROM tasks WHERE created_at < ? LIMIT 1").get(cutoff24h)
  );
  const scheduleList = schedules
    ? schedules.listWithStatus(null, now, { devices: devicesRaw, agents: agentsRaw })
    : [];
  const rawWorkflowRuns = typeof store.listWorkflowRuns === "function" ? store.listWorkflowRuns({ limit: 60 }) : [];
  const workflowRuns = rawWorkflowRuns.map((r) => {
    const curIdx = Number(r.current_step_index ?? 0);
    const steps = Array.isArray(r.steps) ? r.steps : [];
    return {
      id: r.id,
      context_id: r.context_id,
      playbook_id: r.playbook_id ?? null,
      playbook_name: r.playbook_name || "",
      title: r.title,
      status: r.status,
      current_step_index: curIdx,
      is_dag: steps.some((step) => Array.isArray(step?.depends_on)),
      total_steps: steps.length,
      current_step_name: steps[curIdx]?.name || "",
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  });

  // 独立按 waiting_confirm / paused_error 分池查询，避免 60+ 历史已完成 run 或报错 run 互相挤占窗口。
  const wfPendingCountRows = _storeStmt(
    store,
    "SELECT status, COUNT(*) AS cnt FROM workflow_runs WHERE status IN ('waiting_confirm', 'paused_error') GROUP BY status"
  ).all();
  const wfPendingCountMap = new Map(wfPendingCountRows.map((r) => [r.status, Number(r.cnt || 0)]));
  const waitingConfirmTotal = wfPendingCountMap.get("waiting_confirm") || 0;
  const pausedErrorTotal = wfPendingCountMap.get("paused_error") || 0;
  const waitingConfirmPage = _queryPendingConfirmRuns(store, "waiting_confirm", { limit: PENDING_CONFIRM_PER_STATE_CAP });
  const pausedErrorPage = _queryPendingConfirmRuns(store, "paused_error", { limit: PENDING_CONFIRM_PER_STATE_CAP });
  const pendingConfirms = _hydratePendingConfirmRuns(
    store,
    [...waitingConfirmPage.items, ...pausedErrorPage.items],
    {
      agentMap: reviewAgentMap,
      deviceMap: devMap,
    }
  );

  const pendingContextTotal = Number(
    _storeStmt(
      store,
      `SELECT COUNT(*) AS cnt FROM (
        SELECT context_id FROM tasks WHERE state IN ('auth-required', 'input-required')
        UNION
        SELECT context_id FROM workflow_runs WHERE status IN ('waiting_confirm', 'paused_error')
      )`
    ).get()?.cnt || 0
  );

  const stateCompleteness = {
    tasks_window_limit: 300,
    tasks_returned: tasks.length,
    tasks_total: totalTasksCount,
    tasks_truncated: totalTasksCount > tasks.length,
    threads_window_limit: THREAD_SNAPSHOT_CAP,
    threads_returned: threads.length,
    threads_total: threadsTotalCount,
    threads_truncated: threadsTotalCount > threads.length,
    scheduled_attention_truncated: scheduledAttentionTruncated,
    pending_actions: {
      auth_total: authTotal,
      auth_returned: authPendingPage.items.length,
      auth_truncated: authPendingPage.hasMore || authTotal > authPendingPage.items.length,
      auth_next_cursor: authPendingPage.nextCursor,
      input_total: inputTotal,
      input_returned: inputPendingPage.items.length,
      input_truncated: inputPendingPage.hasMore || inputTotal > inputPendingPage.items.length,
      input_next_cursor: inputPendingPage.nextCursor,
      total: authTotal + inputTotal,
      returned: pendingActions.length,
      truncated: authTotal > authPendingPage.items.length || inputTotal > inputPendingPage.items.length,
      per_state_limit: PENDING_ACTION_PER_STATE_CAP,
    },
    pending_confirms: {
      waiting_confirm_total: waitingConfirmTotal,
      waiting_confirm_returned: waitingConfirmPage.items.length,
      waiting_confirm_truncated: waitingConfirmPage.hasMore || waitingConfirmTotal > waitingConfirmPage.items.length,
      waiting_confirm_next_cursor: waitingConfirmPage.nextCursor,
      paused_error_total: pausedErrorTotal,
      paused_error_returned: pausedErrorPage.items.length,
      paused_error_truncated: pausedErrorPage.hasMore || pausedErrorTotal > pausedErrorPage.items.length,
      paused_error_next_cursor: pausedErrorPage.nextCursor,
      total: waitingConfirmTotal + pausedErrorTotal,
      returned: pendingConfirms.length,
      truncated: waitingConfirmTotal > waitingConfirmPage.items.length || pausedErrorTotal > pausedErrorPage.items.length,
      per_state_limit: PENDING_CONFIRM_PER_STATE_CAP,
    },
    active_tasks: {
      total: runningCount,
      returned: activeTasks.length,
      truncated: runningCount > activeTasks.length,
      limit: ACTIVE_TASKS_CAP,
    },
    attention_failed: {
      total: attentionFailedTotal,
      returned: attentionFailedPage.items.length,
      truncated: attentionFailedPage.hasMore || attentionFailedTotal > attentionFailedPage.items.length,
      next_cursor: attentionFailedPage.nextCursor,
      limit: ATTENTION_FAILED_CAP,
    },
    pending_context_total: pendingContextTotal,
    has_history: totalTasksCount > 0 || hasWorkflowHistory || scheduleList.length > 0,
    has_effective_completion: hasEffectiveCompletion,
    has_workflow_history: hasWorkflowHistory,
    has_existing_usage: hasEffectiveCompletion || hasWorkflowHistory || completedSampleCount >= 2 || hasOlderHistory,
    schedules_total: scheduleList.length,
  };

  return {
    seq: broker.currentSeq(),
    version: DAEMON_VERSION,
    hub_url: getHubUrl(),
    hub_device_id: hubDeviceId,
    has_local_device: Boolean(hubDeviceId),
    hub_timezone: schedules ? schedules.defaultTimezone() : DEFAULT_TIMEZONE,
    auth_required: Boolean(getOwnerToken()),
    notifier: notifier ? notifier.configuredChannels() : { notify_on: "action", notify_muted: false, notify_on_source: "default" },
    devices,
    agents,
    controllers,
    tasks,
    task_stats: taskStats,
    threads,
    pending_actions: pendingActions,
    active_tasks: activeTasks,
    attention_failed_tasks: attentionFailedPage.items,
    state_completeness: stateCompleteness,
    workflow_runs: workflowRuns,
    pending_confirms: pendingConfirms,
    scheduled_summary: scheduledSummary,
    schedules: scheduleList,
  };
}

export function formatAgentsPublicList(deps, actor, optsOrNow = Date.now()) {
  const { store, broker, wakeChannels = null, mcpEvents = null, hubDeviceId, telemetry = null } = deps;
  const telEngine = telemetry || store?._telemetry || null;
  const opts = typeof optsOrNow === "object" && optsOrNow !== null ? optsOrNow : { now: optsOrNow };
  const now = Number(opts.now || Date.now());
  const devicesRaw = store.listDevices();
  const devMap = new Map(devicesRaw.map((d) => [d.id, d]));
  const queueMap = getAgentQueueDepthMap(store);
  const activeTaskByAgent = typeof store.listActiveTaskIdsByAgent === "function"
    ? store.listActiveTaskIdsByAgent()
    : new Map();
  const agentsRaw = store.listAgents();
  const activeCountByDevice = new Map();
  for (const ag of agentsRaw) {
    if (ag.device_id && activeTaskByAgent.has(ag.id)) {
      activeCountByDevice.set(ag.device_id, (activeCountByDevice.get(ag.device_id) || 0) + 1);
    }
  }
  const list = agentsRaw.map((a) => {
    const dev = a.device_id ? devMap.get(a.device_id) : null;
    const online = broker.isAgentOnline(a, devMap, now);
    const reachable = typeof broker.isAgentReachable === "function" ? broker.isAgentReachable(a, devMap, now, wakeChannels) : online;
    const wakeHealth = wakeChannels && typeof wakeChannels.getAgentWakeHealth === "function" ? wakeChannels.getAgentWakeHealth(a, now) : null;
    const mcpEventsHealth = mcpEvents && typeof mcpEvents.getAgentEventsHealth === "function" ? mcpEvents.getAgentEventsHealth(a, now) : null;
    const rawCommandError = String(a.metadata?.command_error || "").trim().slice(0, 240);
    const publicCommandError = rawCommandError ? "本地启动命令配置异常，请机主在所属电脑运行 ah doctor 检查修复" : "";
    const queue_depth = Number(queueMap.get(a.id) || 0);
    const activeTaskId = activeTaskByAgent.get(a.id) ?? null;
    const thinkingView = resolveAgentThinkingView(a);
    const modelMeta = resolveAgentModelMeta(a);
    const cliSpec = resolveWorkerCliSpec({ platform: a.platform, worker_key: a.worker_key });
    const supports_resume = Boolean(cliSpec?.resumeCommand);
    // 非设备托管节点即使声明了 resume / metadata.steer_mode 也不得对外表现为可运行中纠偏。
    const steer_mode = a.device_id ? resolveWorkerSteerMode(a) : "none";
    const device_load = dev
      ? { active: activeCountByDevice.get(dev.id) || 0, max_concurrent: Number(dev.max_concurrent || 4) }
      : null;
    const rawTel = telEngine && typeof telEngine.getAgentTelemetry === "function" ? telEngine.getAgentTelemetry(a.id) : null;
    const byCategory =
      rawTel && rawTel.sample_count > 0 && typeof telEngine.getAgentCategoryBreakdown === "function"
        ? telEngine.getAgentCategoryBreakdown(a.id)
        : null;
    const agentTelemetry =
      rawTel && rawTel.sample_count > 0
        ? {
            ...rawTel,
            ...(byCategory && Object.keys(byCategory).length > 0 ? { by_category: byCategory } : {}),
          }
        : null;
    const providerCooldowns =
      telEngine && typeof telEngine.getAgentProviderCooldowns === "function"
        ? telEngine.getAgentProviderCooldowns(a.id, now)
        : [];
    const scriptMetaFields = buildScriptMetaFields(a);
    const isScript = isScriptWorker(a);
    const manuallyPaused = Boolean(a.manually_paused ?? !a.enabled);
    if (isScript) {
      const cmdErr = actor.kind === "owner" ? rawCommandError : publicCommandError;
      const scriptWorkspaces = safeAgentWorkspaces(a);
      const scriptEntry = {
        id: a.id,
        kind: a.kind,
        ...scriptMetaFields,
        ...publicAgentWorkspaceCapabilities(a),
        device_id: a.device_id,
        device_name: dev?.name || "",
        worker_key: a.worker_key,
        name: a.name,
        role: a.role,
        platform: a.platform,
        summary: a.summary,
        approval_policy: normalizeScriptApprovalPolicy(a.approval_policy),
        tools: a.tools,
        ...(scriptWorkspaces.length ? { workspaces: scriptWorkspaces } : {}),
        constraints: Array.isArray(a.constraints) ? a.constraints : [],
        readonly_fields: readonlyFieldsFor(a, hubDeviceId),
        device_load,
        telemetry: agentTelemetry,
        provider_cooldowns: providerCooldowns,
        transport: a.transport,
        enabled: a.enabled,
        manually_paused: manuallyPaused,
        online,
        reachable,
        ...(cmdErr ? { command_error: cmdErr } : {}),
        queue_depth,
        active_task_id: activeTaskId,
        last_seen_at: a.last_seen_at,
        created_at: a.created_at,
      };
      if (actor.kind === "owner") {
        return {
          ...scriptEntry,
          note: a.note || "",
          poll_interval_min: a.poll_interval_min,
          metadata: a.metadata || {},
          updated_at: a.updated_at,
        };
      }
      return scriptEntry;
    }
    const base = {
      id: a.id,
      kind: a.kind,
      ...scriptMetaFields,
      ...publicAgentWorkspaceCapabilities(a),
      device_id: a.device_id,
      device_name: dev?.name || "",
      worker_key: a.worker_key,
      name: a.name,
      role: a.role,
      platform: a.platform,
      summary: a.summary,
      skills: a.skills,
      tools: a.tools,
      models: a.models,
      capabilities_reported: Boolean(a.capabilities_reported),
      model_catalog: Array.isArray(a.model_catalog) ? a.model_catalog : [],
      runtime_modes: Array.isArray(a.runtime_modes) ? a.runtime_modes : [],
      constraints: Array.isArray(a.constraints) ? a.constraints : [],
      default_model: a.default_model,
      detected_model: a.detected_model || "",
      default_thinking: a.default_thinking || "",
      readonly_fields: readonlyFieldsFor(a, hubDeviceId),
      ...modelMeta,
      thinking_levels: thinkingView.thinking_levels,
      thinking_supported: thinkingView.thinking_supported,
      supports_resume,
      steer_mode,
      device_load,
      telemetry: agentTelemetry,
      provider_cooldowns: providerCooldowns,
      workspaces: safeAgentWorkspaces(a),
      transport: a.transport,
      enabled: a.enabled,
      manually_paused: manuallyPaused,
      online,
      reachable,
      ...(publicCommandError ? { command_error: publicCommandError } : {}),
      queue_depth,
      active_task_id: activeTaskId,
      last_seen_at: a.last_seen_at,
      // 公开保留低敏不可变注册时间戳；updated_at 及其他机主私有字段继续仅对 owner 返回。
      created_at: a.created_at,
    };
    if (actor.kind === "owner") {
      return {
        ...a,
        manually_paused: manuallyPaused,
        workspaces: safeAgentWorkspaces(a),
        ...publicAgentWorkspaceCapabilities(a),
        ...scriptMetaFields,
        ...modelMeta,
        active_task_id: activeTaskId,
        thinking_levels: thinkingView.thinking_levels,
        thinking_supported: thinkingView.thinking_supported,
        supports_resume,
        steer_mode,
        device_load,
        telemetry: agentTelemetry,
        provider_cooldowns: providerCooldowns,
        device_name: dev?.name || "",
        online,
        reachable,
        ...(wakeHealth ? { wake_health: wakeHealth } : {}),
        ...(mcpEventsHealth ? { mcp_events_health: mcpEventsHealth } : {}),
        readonly_fields: readonlyFieldsFor(a, hubDeviceId),
        ...(rawCommandError ? { command_error: rawCommandError } : {}),
        queue_depth,
      };
    }
    return base;
  });
  return list.filter((a) => {
    if (opts.onlyEnabled && !a.enabled) return false;
    if (opts.onlyOnline && !a.online) return false;
    return true;
  });
}

// 与 executeMcpTool 实际返回对齐的 MCP outputSchema（20 个工具）。
// 只描述契约，不改变字段名或业务语义；保留顶层必填字段与核心类型约束，精简嵌套树体积以降低 tools/list Token 开销。

// JSON Schema 默认允许附加字段，省略冗余的 additionalProperties: true 以节省 tools/list wire 体积。
const objectOpen = (properties = {}, required = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
});

const nullable = (schema) => ({ anyOf: [schema, { type: "null" }] });

const stringOrNull = { type: ["string", "null"] };
const numberOrNull = { type: ["number", "null"] };

const taskObject = objectOpen({
  id: { type: "string" },
  context_id: { type: "string" },
  state: { type: "string" },
  receipt_quality: stringOrNull,
  deliverables: { type: "array" },
}, ["id", "context_id", "state"]);

const taskOrNull = nullable(taskObject);

// a2a_poll_inbox 的 tasks 是精简形态，没有 state，不能与完整 taskObject 共用。
const inboxTaskObject = objectOpen({
  id: { type: "string" },
  context_id: { type: "string" },
  from_node: { type: "string" },
}, ["id", "context_id", "from_node"]);

const threadObject = objectOpen({
  context_id: { type: "string" },
  from_node: { type: "string" },
  tasks: { type: "array", items: taskObject },
}, ["context_id", "from_node", "tasks"]);

const threadListItem = objectOpen({
  context_id: { type: "string" },
  from_node: { type: "string" },
  task_count: { type: "number" },
}, ["context_id", "from_node", "task_count"]);

const fileObject = objectOpen({
  id: { type: "string" },
  uri: { type: "string" },
  name: { type: "string" },
  size: { type: "number" },
}, ["id", "uri", "name", "size"]);

const scheduleObject = objectOpen({
  id: { type: "string" },
  agent_id: { type: "string" },
  enabled: { type: "boolean" },
  cadence_configured: { type: "boolean" },
  next_expected_at: numberOrNull,
  last_run: { type: ["object", "null"] },
  effective_steps: { type: "array" },
  has_invalid_model: { type: "boolean" },
  legacy_top_level_ignored: { type: "boolean" },
}, ["id"]);

const hookAccessObject = objectOpen({
  schedule_id: { type: "string" },
  key_version: { type: "number" },
  path: { type: "string" },
  url: { type: "string" },
  token: { type: "string" },
}, ["schedule_id", "key_version", "path", "token"]);

const workflowObject = objectOpen({
  id: { type: "string" },
  status: { type: "string" },
}, ["id"]);

export const MCP_OUTPUT_SCHEMAS = {
  a2a_register: objectOpen({
    ok: { type: "boolean" },
    agent_id: { type: "string" },
    name: { type: "string" },
    role: { type: "string" },
    online: { type: "boolean" },
    muted_schedules: { type: "array", items: { type: "string" } },
  }, ["ok", "agent_id", "name", "role", "online", "muted_schedules"]),

  a2a_list_agents: objectOpen({
    ok: { type: "boolean" },
    count: { type: "number" },
    agents: { type: "array", items: objectOpen({ id: { type: "string" } }, ["id"]) },
  }, ["ok", "count", "agents"]),

  a2a_dispatch_task: objectOpen({
    ok: { type: "boolean" },
    context_id: { type: "string" },
    tasks: { type: "array", items: taskObject },
    workflow_run: workflowObject,
    coordinator: { type: "object" },
    warnings: { type: "array" },
    relayed_from: { type: "string" },
    dropped_attachments: { type: "number" },
    dropped_attachment_names: { type: "array", items: { type: "string" } },
  }, ["ok", "context_id", "tasks"]),

  a2a_start_workflow: objectOpen({
    ok: { type: "boolean" },
    workflow_run: workflowObject,
    context_id: { type: "string" },
    tasks: { type: "array", items: taskObject },
    confirm_hint: { type: "string" },
  }, ["ok", "workflow_run", "context_id", "tasks"]),

  a2a_check_updates: objectOpen({
    ok: { type: "boolean" },
    actor_id: { type: "string" },
    since_seq: numberOrNull,
    watermark: { type: "number" },
    next_seq: { type: "number" },
    ack_required: { type: "boolean" },
    updates: { type: "array", items: taskObject },
    threads_summary: {
      type: "array",
      items: objectOpen({ context_id: { type: "string" }, total: { type: "number" }, brief: { type: "string" } }, ["context_id", "total", "brief"]),
    },
    thread: { type: ["object", "null"] },
  }, ["ok", "actor_id", "watermark", "next_seq", "updates"]),

  a2a_list_threads: objectOpen({
    ok: { type: "boolean" },
    scope: { type: "string" },
    count: { type: "number" },
    query: { type: "string" },
    threads: { type: "array", items: threadListItem },
    results: {
      type: "array",
      items: objectOpen({ context_id: { type: "string" }, matched_task_id: { type: "string" } }, ["context_id", "matched_task_id"]),
    },
    next_cursor: stringOrNull,
  }, ["ok", "scope", "count"]),

  a2a_get_thread: objectOpen({
    ok: { type: "boolean" },
    thread: threadObject,
    page: objectOpen({
      total_tasks: { type: "number" },
      returned_count: { type: "number" },
      start_index: numberOrNull,
      end_index: numberOrNull,
      has_more_before: { type: "boolean" },
      has_more_after: { type: "boolean" },
    }, ["total_tasks", "returned_count", "has_more_before", "has_more_after"]),
    item_chunk: objectOpen({
      task_id: { type: "string" },
      offset: { type: "number" },
      next_offset: numberOrNull,
      total_chars: { type: "number" },
      truncated: { type: "boolean" },
      text: { type: "string" },
    }, ["task_id", "offset", "total_chars", "truncated", "text"]),
  }, ["ok", "thread"]),

  a2a_inspect: {
    ...objectOpen({
      ok: { type: "boolean" },
      view: { type: "string", enum: ["overview", "task", "context", "workflow", "schedule_hook"] },
      summary: { type: "string" },
      healthy: { type: "boolean" },
      notify_on: { type: "string" },
      notify_muted: { type: "boolean" },
      notify_on_source: { type: "string" },
      counts: { type: "object" },
      attention_items: { type: "array" },
      checked_at: { type: "number" },
      agents: { type: "object" },
      devices: { type: "object" },
      active_tasks: { type: "array" },
      pending_approvals: { type: "array" },
      unread: { type: "object" },
      from_node: { type: "string" },
      mine: { type: "boolean" },
      state: { type: "string" },
      receipt_quality: stringOrNull,
      receipt_text: { type: "string" },
      attachments: { type: "array" },
      deliverables: { type: "array" },
      workflow_run: nullable(workflowObject),
      run: workflowObject,
      task: taskObject,
      approvals: { type: "array" },
      subtasks: { type: "array", items: taskObject },
      recent_activities: {
        type: "array",
        items: objectOpen({
          id: { type: "number" },
          kind: { type: "string" },
          source_type: { type: "string" },
          body: { type: "string" },
          created_at: { type: "string" },
        }, ["id", "kind", "source_type", "body", "created_at"]),
      },
      activity_count: { type: "number" },
      thread: threadObject,
      tasks: { type: "array", items: taskObject },
      timeline: { type: "array" },
      schedule_id: { type: "string" },
      hook: hookAccessObject,
      next_action_hint: { type: "string" },
    }, ["ok", "view"]),
    oneOf: [
      objectOpen({ view: { const: "overview" } }, ["view", "summary", "healthy", "counts", "agents", "devices", "active_tasks", "pending_approvals", "unread"]),
      objectOpen({ view: { const: "task" } }, ["view", "from_node", "mine", "state", "receipt_text", "attachments", "task", "recent_activities", "activity_count"]),
      objectOpen({ view: { const: "context" } }, ["view", "thread", "tasks", "timeline"]),
      objectOpen({ view: { const: "workflow" } }, ["view", "run", "workflow_run", "tasks"]),
      objectOpen({ view: { const: "schedule_hook" } }, ["view", "hook"]),
    ],
  },

  a2a_reply_task: objectOpen({
    ok: { type: "boolean" },
    task: taskObject,
  }, ["ok", "task"]),

  a2a_list_schedules: objectOpen({
    ok: { type: "boolean" },
    count: { type: "number" },
    schedules: { type: "array", items: scheduleObject },
    muted_schedules: { type: "array", items: { type: "string" } },
  }, ["ok", "count", "schedules"]),

  a2a_create_schedule: objectOpen({
    ok: { type: "boolean" },
    schedule: scheduleObject,
    hook: hookAccessObject,
    task: taskOrNull,
    tasks: { type: "array", items: taskObject },
    workflow_run: workflowObject,
  }, ["ok", "schedule"]),

  a2a_delete_schedule: objectOpen({
    ok: { type: "boolean" },
    deleted: { type: "boolean" },
    schedule_id: { type: "string" },
  }, ["ok"]),

  a2a_run_schedule_now: objectOpen({
    ok: { type: "boolean" },
    schedule: scheduleObject,
    context_id: { type: "string" },
    tasks: { type: "array", items: taskObject },
    task: taskOrNull,
    workflow_run: workflowObject,
  }, ["ok", "schedule"]),

  a2a_schedule_checkin: objectOpen({
    ok: { type: "boolean" },
    schedule_id: { type: "string" },
    outcome: { type: "string" },
    enabled: { type: "boolean" },
    cadence_configured: { type: "boolean" },
    next_expected_at: numberOrNull,
    muted: { type: "boolean" },
    idempotent: { type: "boolean" },
    task_id: { type: "string" },
  }, ["ok", "schedule_id", "outcome"]),

  a2a_poll_inbox: objectOpen({
    ok: { type: "boolean" },
    agent_id: { type: "string" },
    paused: { type: "boolean" },
    work: { type: "boolean" },
    pending_count: { type: "number" },
    leader_updates_count: { type: "number" },
    watermark: { type: "number" },
    muted_schedules: { type: "array", items: { type: "string" } },
    tasks: { type: "array", items: inboxTaskObject },
    claimed_task: taskObject,
  }, ["ok", "agent_id", "paused", "work", "pending_count", "tasks"]),

  a2a_claim_task: objectOpen({
    ok: { type: "boolean" },
    task: taskOrNull,
  }, ["ok", "task"]),

  a2a_submit_receipt: objectOpen({
    ok: { type: "boolean" },
    task: taskObject,
    pending_inbox_count: { type: "number" },
  }, ["ok", "task"]),

  a2a_report: objectOpen({
    ok: { type: "boolean" },
    activity_id: { type: "number" },
    activity: objectOpen({
      id: { type: "number" },
      task_id: { type: "string" },
      root_task_id: { type: "string" },
      context_id: { type: "string" },
      actor_id: { type: "string" },
      kind: { type: "string" },
      source_type: { type: "string" },
      body: { type: "string" },
      created_at: { type: "string" },
    }, ["id", "task_id", "root_task_id", "kind", "source_type", "body", "created_at"]),
    deduplicated: { type: "boolean" },
    pending_instructions: { type: "array" },
  }, ["ok", "activity_id", "activity", "deduplicated", "pending_instructions"]),

  a2a_upload_file: objectOpen({
    ok: { type: "boolean" },
    file: fileObject,
  }, ["ok", "file"]),

  a2a_read_file: objectOpen({
    ok: { type: "boolean" },
    file: fileObject,
    truncated: { type: "boolean" },
    max_bytes: { type: "number" },
    message: { type: "string" },
    encoding: { type: "string" },
    content: { type: "string" },
    content_base64: { type: "string" },
  }, ["ok", "file", "truncated"]),
};

export { fileObject, taskObject };

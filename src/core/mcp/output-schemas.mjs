// 与 executeMcpTool 实际返回对齐的 MCP outputSchema。
// 只描述契约，不改变字段名或业务语义。嵌套的任务/线程/流程对象允许附加字段，
// 顶层必填字段用于挡住返回值静默漂移。

const objectOpen = (properties = {}, required = []) => ({
  type: "object",
  additionalProperties: true,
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
}, ["id"]);

const taskOrNull = nullable(taskObject);

const fileObject = objectOpen({
  id: { type: "string" },
  uri: { type: "string" },
  name: { type: "string" },
  mime: { type: "string" },
  size: { type: "number" },
  sha256: { type: "string" },
  download_path: { type: "string" },
  download_url: { type: "string" },
  pending: { type: "boolean" },
}, ["id", "uri", "name", "size"]);

const scheduleObject = objectOpen({
  id: { type: "string" },
  agent_id: { type: "string" },
  enabled: { type: "boolean" },
  next_expected_at: numberOrNull,
  last_run: { type: ["object", "null"] },
}, ["id"]);

const workflowObject = objectOpen({
  id: { type: "string" },
  status: { type: "string" },
}, ["id"]);

const countsObject = objectOpen({
  pending_approvals: { type: "number" },
  pending_questions: { type: "number" },
  working: { type: "number" },
  submitted: { type: "number" },
  completed_24h: { type: "number" },
  failed_24h: { type: "number" },
  devices_online: { type: "number" },
  devices_total: { type: "number" },
  agents_online: { type: "number" },
  agents_total: { type: "number" },
  schedules_abnormal: { type: "number" },
  schedules_total: { type: "number" },
}, [
  "pending_approvals",
  "pending_questions",
  "working",
  "submitted",
  "completed_24h",
  "failed_24h",
  "devices_online",
  "devices_total",
  "agents_online",
  "agents_total",
  "schedules_abnormal",
  "schedules_total",
]);

const okTrue = objectOpen({ ok: { type: "boolean" } }, ["ok"]);

export const MCP_OUTPUT_SCHEMAS = {
  a2a_register: objectOpen({
    ok: { type: "boolean" },
    agent_id: { type: "string" },
    name: { type: "string" },
    role: { type: "string" },
    summary: { type: "string" },
    skills: { type: "array", items: { type: "string" } },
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
    warnings: { type: "array" },
  }, ["ok", "context_id", "tasks"]),

  a2a_list_playbooks: objectOpen({
    ok: { type: "boolean" },
    count: { type: "number" },
    playbooks: { type: "array", items: objectOpen({ id: { type: "string" } }, ["id"]) },
  }, ["ok", "count", "playbooks"]),

  a2a_start_workflow: objectOpen({
    ok: { type: "boolean" },
    workflow_run: workflowObject,
    context_id: { type: "string" },
    tasks: { type: "array", items: taskObject },
    confirm_hint: { type: "string" },
  }, ["ok"]),

  a2a_get_workflow: objectOpen({
    ok: { type: "boolean" },
    run: workflowObject,
    workflow_run: workflowObject,
    tasks: { type: "array", items: taskObject },
    next_action_hint: { type: "string" },
  }, ["ok", "run", "workflow_run", "tasks"]),

  a2a_relay_task: objectOpen({
    ok: { type: "boolean" },
    context_id: { type: "string" },
    tasks: { type: "array", items: taskObject },
    workflow_run: workflowObject,
  }, ["ok"]),

  a2a_check_updates: objectOpen({
    ok: { type: "boolean" },
    actor_id: { type: "string" },
    since_seq: { type: ["number", "null"] },
    watermark: { type: "number" },
    next_seq: { type: "number" },
    ack_required: { type: "boolean" },
    updates: { type: "array", items: taskObject },
    threads_summary: { type: "array" },
    thread: { type: ["object", "null"] },
  }, ["ok", "actor_id", "watermark", "next_seq", "updates"]),

  a2a_hub_status: objectOpen({
    ok: { type: "boolean" },
    healthy: { type: "boolean" },
    summary: { type: "string" },
    counts: countsObject,
    attention_items: { type: "array" },
    checked_at: { type: "number" },
  }, ["ok", "healthy", "summary", "counts", "attention_items", "checked_at"]),

  a2a_list_threads: objectOpen({
    ok: { type: "boolean" },
    scope: { type: "string" },
    count: { type: "number" },
    threads: { type: "array", items: objectOpen() },
  }, ["ok", "scope", "count", "threads"]),

  a2a_get_thread: objectOpen({
    ok: { type: "boolean" },
    thread: objectOpen(),
  }, ["ok", "thread"]),

  a2a_get_task: objectOpen({
    ok: { type: "boolean" },
    from_node: { type: "string" },
    mine: { type: "boolean" },
    state: { type: "string" },
    receipt_text: { type: "string" },
    attachments: { type: "array" },
    workflow_run: nullable(objectOpen()),
    task: taskObject,
  }, ["ok", "from_node", "mine", "state", "receipt_text", "attachments", "task"]),

  a2a_inspect: objectOpen({
    ok: { type: "boolean" },
    view: { type: "string", enum: ["overview", "task", "context"] },
    summary: { type: "string" },
    healthy: { type: "boolean" },
    counts: countsObject,
    agents: objectOpen(),
    devices: objectOpen(),
    active_tasks: { type: "array" },
    pending_approvals: { type: "array" },
    unread: objectOpen(),
    from_node: { type: "string" },
    mine: { type: "boolean" },
    state: { type: "string" },
    task: taskObject,
    thread: objectOpen(),
    tasks: { type: "array" },
    timeline: { type: "array" },
  }, ["ok", "view"]),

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
    task: taskOrNull,
    tasks: { type: "array", items: taskObject },
  }, ["ok", "schedule"]),

  a2a_delete_schedule: objectOpen({
    ok: { type: "boolean" },
  }, ["ok"]),

  a2a_run_schedule_now: objectOpen({
    ok: { type: "boolean" },
    schedule: scheduleObject,
    context_id: { type: "string" },
    tasks: { type: "array", items: taskObject },
    task: taskOrNull,
  }, ["ok", "schedule"]),

  a2a_poll_inbox: objectOpen({
    ok: { type: "boolean" },
    agent_id: { type: "string" },
    paused: { type: "boolean" },
    work: { type: "boolean" },
    pending_count: { type: "number" },
    leader_updates_count: { type: "number" },
    watermark: { type: "number" },
    muted_schedules: { type: "array", items: { type: "string" } },
    tasks: { type: "array" },
    claimed_task: taskObject,
  }, ["ok", "agent_id", "paused", "work", "pending_count", "tasks"]),

  a2a_claim_task: objectOpen({
    ok: { type: "boolean" },
    task: taskOrNull,
  }, ["ok", "task"]),

  a2a_submit_receipt: objectOpen({
    ok: { type: "boolean" },
    task: taskObject,
  }, ["ok", "task"]),

  a2a_upload_file: objectOpen({
    ok: { type: "boolean" },
    file: fileObject,
  }, ["ok", "file"]),

  a2a_prepare_upload: objectOpen({
    ok: { type: "boolean" },
    pending: { type: "boolean" },
    inline_max_bytes: { type: "number" },
    file: fileObject,
    upload_method: { type: "string" },
    upload_path: { type: "string" },
    upload_url: { type: "string" },
    upload_headers: objectOpen(),
    message: { type: "string" },
  }, ["ok", "pending", "inline_max_bytes", "file", "upload_method", "upload_path", "message"]),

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

export { okTrue, fileObject, taskObject };

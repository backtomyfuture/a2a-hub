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
  receipt_quality: stringOrNull,
  deliverables: { type: "array" },
}, ["id", "context_id", "state"]);

const taskOrNull = nullable(taskObject);

// a2a_poll_inbox 的 tasks 是精简形态，没有 state，不能与完整 taskObject 共用。
const inboxTaskObject = objectOpen({
  id: { type: "string" },
  context_id: { type: "string" },
  title: { type: "string" },
  from_node: { type: "string" },
  priority: { type: "number" },
  attachments: { type: "array" },
  attachment_count: { type: "number" },
  created_at: { type: "number" },
}, ["id", "context_id", "from_node"]);

const threadObject = objectOpen({
  context_id: { type: "string" },
  from_node: { type: "string" },
  tasks: { type: "array", items: taskObject },
  title: { type: "string" },
  mine: { type: "boolean" },
  agents: { type: "array" },
  updated_at: { type: "number" },
}, ["context_id", "from_node", "tasks"]);

const threadListItem = objectOpen({
  context_id: { type: "string" },
  from_node: { type: "string" },
  task_count: { type: "number" },
  title: { type: "string" },
  mine: { type: "boolean" },
}, ["context_id", "from_node", "task_count"]);

const threadsSummaryItem = objectOpen({
  context_id: { type: "string" },
  total: { type: "number" },
  states: { type: "object" },
  brief: { type: "string" },
}, ["context_id", "total", "brief"]);

const compactInspectTask = objectOpen({
  id: { type: "string" },
  context_id: { type: "string" },
  state: { type: "string" },
  from_node: { type: "string" },
  mine: { type: "boolean" },
  title: { type: "string" },
}, ["id", "context_id", "state"]);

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
  }, ["ok", "workflow_run", "context_id", "tasks"]),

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
    relayed_from: { type: "string" },
    dropped_attachments: { type: "number" },
    dropped_attachment_names: { type: "array", items: { type: "string" } },
  }, ["ok", "context_id", "tasks", "relayed_from", "dropped_attachments", "dropped_attachment_names"]),

  a2a_check_updates: objectOpen({
    ok: { type: "boolean" },
    actor_id: { type: "string" },
    since_seq: { type: ["number", "null"] },
    watermark: { type: "number" },
    next_seq: { type: "number" },
    ack_required: { type: "boolean" },
    updates: { type: "array", items: taskObject },
    threads_summary: { type: "array", items: threadsSummaryItem },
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
    threads: { type: "array", items: threadListItem },
    next_cursor: stringOrNull,
  }, ["ok", "scope", "count", "threads"]),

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

  a2a_search_threads: objectOpen({
    ok: { type: "boolean" },
    query: { type: "string" },
    scope: { type: "string" },
    count: { type: "number" },
    results: {
      type: "array",
      items: objectOpen({
        context_id: { type: "string" },
        title: { type: "string" },
        from_node: { type: "string" },
        mine: { type: "boolean" },
        match_in: { type: "string", enum: ["title", "task", "body"] },
        matched_task_id: { type: "string" },
        snippet: { type: "string" },
        updated_at: { type: "number" },
        task_count: { type: "number" },
        agents: { type: "array", items: { type: "string" } },
      }, ["context_id", "title", "from_node", "mine", "match_in", "matched_task_id", "snippet", "updated_at", "task_count", "agents"]),
    },
  }, ["ok", "query", "scope", "count", "results"]),

  a2a_get_task: objectOpen({
    ok: { type: "boolean" },
    from_node: { type: "string" },
    mine: { type: "boolean" },
    state: { type: "string" },
    receipt_quality: stringOrNull,
    receipt_text: { type: "string" },
    attachments: { type: "array" },
    deliverables: { type: "array" },
    workflow_run: nullable(objectOpen()),
    task: taskObject,
  }, ["ok", "from_node", "mine", "state", "receipt_text", "attachments", "task"]),

  a2a_inspect: {
    ...objectOpen({
      ok: { type: "boolean" },
      view: { type: "string", enum: ["overview", "task", "context"] },
    }, ["ok", "view"]),
    oneOf: [
      objectOpen({
        view: { const: "overview" },
        summary: { type: "string" },
        healthy: { type: "boolean" },
        counts: countsObject,
        agents: objectOpen({ online: { type: "number" }, total: { type: "number" } }, ["online", "total"]),
        devices: objectOpen({ online: { type: "number" }, total: { type: "number" } }, ["online", "total"]),
        active_tasks: { type: "array", items: compactInspectTask },
        pending_approvals: { type: "array", items: compactInspectTask },
        unread: objectOpen({
          actor_id: { type: "string" },
          count: { type: "number" },
          watermark: { type: "number" },
          next_seq: { type: "number" },
        }, ["actor_id", "count", "watermark", "next_seq"]),
      }, ["ok", "view", "summary", "healthy", "counts", "agents", "devices", "active_tasks", "pending_approvals", "unread"]),
      objectOpen({
        view: { const: "task" },
        from_node: { type: "string" },
        mine: { type: "boolean" },
        state: { type: "string" },
        receipt_quality: stringOrNull,
        receipt_text: { type: "string" },
        attachments: { type: "array" },
        deliverables: { type: "array" },
        workflow_run: nullable(objectOpen({ id: { type: "string" } }, ["id"])),
        task: taskObject,
        approvals: { type: "array" },
        subtasks: { type: "array", items: taskObject },
      }, ["ok", "view", "from_node", "mine", "state", "receipt_text", "attachments", "task"]),
      objectOpen({
        view: { const: "context" },
        thread: threadObject,
        tasks: { type: "array", items: taskObject },
        timeline: { type: "array" },
      }, ["ok", "view", "thread", "tasks", "timeline"]),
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

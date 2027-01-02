// 声明式 MCP 工具注册表：schema 与角色访问策略在同一份清单里，
// tools/list 的可见顺序和 tools/call 的准入都从这里派生，避免新增工具漏鉴权。

import { MCP_OUTPUT_SCHEMAS } from "./output-schemas.mjs";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MAX_MCP_WAIT_SEC = 25;
export const MAX_MCP_SSE_WAIT_SEC = 300;

const COORDINATOR_SCHEMA_PROP = {
  oneOf: [
    { type: "boolean" },
    {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        max_rounds: { type: "integer", minimum: 2, maximum: 20 },
        max_subtasks: { type: "integer", minimum: 1, maximum: 50 },
        max_proactive_wakes: { type: "integer", minimum: 0, maximum: 20 },
        wake_policy: { type: "string", enum: ["all", "on_blocker", "any_first"] },
        wake_on_failure: { type: "boolean" },
        wake_on_progress: { type: "boolean" },
        allowed_agents: { type: "array", items: { type: "string" } },
        deadline_sec: { type: "integer", minimum: 60, maximum: 604800 },
      },
      additionalProperties: false,
    },
  ],
  description: "负责人协作(单选leader,互斥summarize_by)",
};

const THINKING_LEVEL_PROP = {
  type: "string",
  description: "思考原词",
};

const WORKSPACE_PROP = {
  type: "string",
  description: "工作区名(唯一自动,多个必选)",
};

const ATTACHMENT_SCHEMA_PROP = {
  type: "array",
  description: "附件URI或对象",
  items: {
    oneOf: [
      { type: "string" },
      {
        type: "object",
        properties: {
          id: { type: "string" },
          file_id: { type: "string" },
          uri: { type: "string" },
          url: { type: "string" },
          name: { type: "string" },
          mime: { type: "string" },
        },
      },
    ],
  },
};

const TIMEOUT_SEC_PROP = {
  type: "number",
  description: "超时秒(10-3600)",
};

const MAX_RETRIES_PROP = {
  type: "number",
  description: "重试(0-5)",
};

// 为所有工具显式声明 MCP ToolAnnotations（避免部分客户端将未声明工具视为 destructiveHint=true）。
const TOOL_REGISTER = {
  name: "a2a_register",
  description: "签到上线并刷新名片/模型目录",
  annotations: {
    title: "签到并刷新 Agent 名片",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Agent ID" },
      name: { type: "string", description: "名称" },
      summary: { type: "string", description: "简介" },
      models: {
        type: "array",
        items: {
          oneOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                id: { type: "string" },
                label: { type: "string" },
                options: { type: "object" },
                defaults: { type: "object" },
              },
            },
          ],
        },
        description: "模型列表",
      },
      model_catalog: {
        type: "array",
        items: { type: "object" },
        description: "模型目录",
      },
      capabilities_reported: { type: "boolean", description: "已报能力" },
      runtime_modes: { type: "array", items: { type: "string" }, description: "运行模式" },
      constraints: {
        type: "array",
        items: {
          oneOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                code: { type: "string" },
                message: { type: "string" },
                severity: { type: "string", enum: ["warning", "blocking"] },
              },
            },
          ],
        },
        description: "约束",
      },
      detected_model: { type: "string", description: "本地默认模型" },
      detected_thinking: { type: "string" },
      default_model: { type: "string" },
      default_thinking: { type: "string" },
      thinking_levels: { type: "array", items: { type: "string" }, description: "思考原词集" },
    },
    additionalProperties: false,
  },
};

const FILE_TOOLS = [
  {
    name: "a2a_upload_file",
    description: "内联上传文件返hub://files/<id>。上限512KB(524288字节),超限走POST /api/v1/files",
    annotations: {
      title: "上传附件到中台",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "文件名" },
        content: { type: "string", description: "UTF-8文本(<=512KB)" },
        content_base64: { type: "string", description: "Base64(<=512KB)" },
        mime: { type: "string", description: "MIME" },
        task_id: { type: "string", description: "关联任务ID" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_read_file",
    description: "读已授权附件(file_id|uri),文本utf8,二进制base64",
    annotations: {
      title: "读取中台附件内容",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        file_id: { type: "string", description: "文件ID" },
        uri: { type: "string", description: "hub://files/<id>" },
        encoding: { type: "string", enum: ["auto", "utf8", "base64"], description: "编码" },
        max_bytes: { type: "number", description: "上限字节(<=2097152)" },
      },
      additionalProperties: false,
    },
  },
];

const LEADER_TOOLS = [
  {
    name: "a2a_list_agents",
    description: "查全网Agent(ID/role/summary/models/workspaces/在线),派单前调用",
    annotations: {
      title: "查看全网 Agent 节点",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        only_enabled: { type: "boolean", description: "仅enabled" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_dispatch_task",
    description: "派发/扇出任务,relay_from_task_id接力,wait_sec等待",
    annotations: {
      title: "派发或接力协作任务",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        to: {
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" }, minItems: 1 },
          ],
          description: "目标Agent",
        },
        title: { type: "string", description: "标题" },
        input_text: { type: "string", description: "指令" },
        inputs: { type: "object", description: "快捷命令参数(按args_schema校验)" },
        relay_from_task_id: { type: "string", description: "接力源ID" },
        context_id: { type: "string", description: "同事项续线程必填;新事项留空" },
        parent_task_id: { type: "string", description: "父任务ID" },
        claim_token: { type: "string", description: "协作追加子任务时传当前轮认领token" },
        triggered_by_activity_id: { type: "integer", description: "触发追加的finding动态ID" },
        notify_on_complete: { type: "boolean", description: "该子任务结束时提前唤醒总管" },
        coordinator: COORDINATOR_SCHEMA_PROP,
        idempotency_key: { type: "string", description: "幂等键" },
        priority: { type: "number", description: "优先级1-10" },
        model: { type: "string", description: "模型" },
        thinking_level: THINKING_LEVEL_PROP,
        workspace: WORKSPACE_PROP,
        isolation: { type: "string", enum: ["shared", "worktree"], description: "隔离模式" },
        base_ref: { type: "string", description: "worktree基准ref" },
        receipt_schema: { type: "object", description: "回执data的JSON Schema" },
        timeout_sec: TIMEOUT_SEC_PROP,
        max_retries: MAX_RETRIES_PROP,
        attachments: ATTACHMENT_SCHEMA_PROP,
        summarize_by: { type: "string", description: "汇总Agent" },
        summarize_prompt: { type: "string", description: "汇总指令" },
        summarize_model: { type: "string", description: "汇总模型" },
        summarize_thinking_level: THINKING_LEVEL_PROP,
        summarize_workspace: { type: "string", description: "汇总工作区" },
        wait_sec: { type: "number", description: "等待秒(<=25/SSE<=300)" },
      },
      required: ["to"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_start_workflow",
    description: "按显式steps发起多步协作",
    annotations: {
      title: "发起多步协作流程",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "标题" },
        goal_text: { type: "string", description: "目标" },
        steps: {
          type: "array",
          minItems: 1,
          description: "显式步骤(必填name及agents或branches)",
          items: { type: "object" },
        },
        context_id: { type: "string", description: "线程ID" },
        thinking_level: THINKING_LEVEL_PROP,
        workspace: WORKSPACE_PROP,
        timeout_sec: TIMEOUT_SEC_PROP,
        max_retries: MAX_RETRIES_PROP,
        attachments: ATTACHMENT_SCHEMA_PROP,
      },
      required: ["goal_text", "steps"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_check_updates",
    description: "拉取增量状态与回执,用ack_seq确认防丢",
    annotations: {
      title: "拉取任务增量回执",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        wait_sec: { type: "number", description: "等待秒(<=25/SSE<=300)" },
        ack_seq: { type: "number", description: "确认上次next_seq" },
        advance: { type: "boolean", description: "推水位" },
        full: { type: "boolean", description: "全量" },
        include_working: { type: "boolean", description: "含working" },
        context_id: { type: "string", description: "附带线程" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_list_threads",
    description: "只读列线程或query检索,不写水位",
    annotations: {
      title: "只读列出或检索协作线程",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索词" },
        limit: { type: "number", description: "上限" },
        scope: { type: "string", enum: ["all", "mine"], description: "all|mine" },
        state: { type: "string", description: "状态" },
        cursor: { type: "string", description: "游标" },
        title_contains: { type: "string", description: "标题过滤" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_get_thread",
    description: "只读看线程与分页/续读,不写水位",
    annotations: {
      title: "只读查看协作线程",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        context_id: { type: "string", description: "线程ID" },
        include_messages: { type: "boolean", description: "含消息" },
        after_index: { type: "number", description: "后翻索引" },
        before_index: { type: "number", description: "前翻索引" },
        limit: { type: "number", description: "上限(1-200)" },
        max_chars_per_item: { type: "number", description: "截断字符数" },
        item_task_id: { type: "string", description: "续读任务ID" },
        text_offset: { type: "number", description: "续读偏移" },
      },
      required: ["context_id"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_inspect",
    description: "只读巡检(不写水位):overview|task|context|workflow|schedule_hook",
    annotations: {
      title: "高频只读巡检",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        view: { type: "string", enum: ["overview", "task", "context", "workflow", "schedule_hook"], description: "视图" },
        task_id: { type: "string", description: "task必填" },
        context_id: { type: "string", description: "context必填" },
        run_id: { type: "string", description: "流程ID" },
        schedule_id: { type: "string", description: "schedule_hook必填" },
        id: { type: "string", description: "简写ID" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_reply_task",
    description: "回复(reply)/取消(cancel)/指示(instruct)/强纠偏(steer_task)/协作链(steer|stop|continue)",
    annotations: {
      title: "回复/取消/干预",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "任务ID" },
        context_id: { type: "string", description: "线程ID" },
        request_id: { type: "string", description: "提问ID" },
        idempotency_key: { type: "string", description: "幂等键" },
        action: { type: "string", enum: ["reply", "cancel", "steer_task", "instruct", "steer", "stop", "continue"], description: "动作" },
        body: { type: "string", description: "回复" },
        note: { type: "string", description: "指示" },
        reason: { type: "string", description: "原因" },
        max_rounds: { type: "integer", description: "continue轮次上限" },
        max_subtasks: { type: "integer", description: "continue子任务上限" },
        attachments: ATTACHMENT_SCHEMA_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_list_schedules",
    description: "只读查定时(hub|edge),不写水位",
    annotations: {
      title: "查看全网定时任务",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        agent_id: { type: "string", description: "Agent过滤" },
        driver: { type: "string", enum: ["all", "hub", "edge"], description: "驱动" },
        only_abnormal: { type: "boolean", description: "仅异常" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_create_schedule",
    description: "建/改定时或事件触发器;hub 1~6步,总管>=30m,禁改他人edge",
    annotations: {
      title: "建/改定时任务",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        agent_id: { type: "string", description: "Agent" },
        schedule_id: { type: "string", description: "定时ID" },
        name: { type: "string", description: "名称" },
        driver: { type: "string", enum: ["hub", "edge"] },
        cron_expr: { type: "string", description: "Cron" },
        every: { type: "string", description: "周期" },
        interval_min: { type: "number", description: "分钟" },
        timezone: { type: "string", description: "时区" },
        grace_sec: { type: "number", description: "宽限秒" },
        summary: { type: "string", description: "说明" },
        trigger: {
          type: ["object", "null"],
          description: '事件触发器(null转Cron):{type:"event",debounce_sec,debounce_mode,dedup_window_sec,max_wait_sec,allowed_actions}',
        },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 6,
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              agents: { type: "array", items: { type: "string" }, minItems: 1 },
              instruction: { type: "string" },
              gate: { type: "boolean" },
              model: { type: "string", description: "模型" },
              thinking_level: THINKING_LEVEL_PROP,
              workspace: WORKSPACE_PROP,
              receipt_schema: { type: "object", description: "步Schema" },
              gate_rule: { type: "object", description: "步门控" },
              inputs: { type: "object", description: "快捷命令参数" },
            },
            required: ["agents"],
            additionalProperties: false,
          },
        },
        to: {
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" }, minItems: 1 },
          ],
          description: "单步目标",
        },
        summarize_by: { type: "string", description: "汇总Agent" },
        summarize_prompt: { type: "string", description: "汇总指令" },
        summarize_model: { type: "string", description: "汇总模型" },
        summarize_thinking_level: THINKING_LEVEL_PROP,
        summarize_workspace: { type: "string", description: "汇总工作区" },
        summarize_receipt_schema: {
          type: ["object", "null"],
          description: "汇总回执Schema",
        },
        notify_mode: {
          type: ["string", "null"],
          enum: ["errors_only", "always", "receipt", "rule", null],
          description: "通知模式",
        },
        notify_rule: {
          type: ["object", "null"],
          description: "单条条件(null清空)",
        },
        coordinator: COORDINATOR_SCHEMA_PROP,
        title: { type: "string", description: "标题" },
        input_text: { type: "string", description: "指令" },
        model: { type: "string", description: "单步/edge模型" },
        thinking_level: THINKING_LEVEL_PROP,
        workspace: WORKSPACE_PROP,
        priority: { type: "number", description: "优先级1-10" },
        timeout_sec: TIMEOUT_SEC_PROP,
        max_retries: MAX_RETRIES_PROP,
        params: { type: "object", description: "参数" },
        inputs: { type: "object", description: "快捷命令参数" },
        context_mode: { type: "string", enum: ["per_run", "rolling"], description: "edge模式" },
        triggerable: { type: "boolean", description: "edge可触发" },
        enabled: { type: "boolean", description: "启用" },
        run_now: { type: "boolean", description: "立即运行" },
        rotate_hook_token: { type: "boolean", description: "轮换事件令牌(需schedule_id)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_delete_schedule",
    description: "删定时;禁删他人edge(403 edge_self_managed)",
    annotations: {
      title: "删除定时任务",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        agent_id: { type: "string", description: "Agent" },
        schedule_id: { type: "string", description: "定时ID" },
      },
      required: ["schedule_id"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_run_schedule_now",
    description: "立即运行定时;禁触发他人edge(403 edge_self_managed)",
    annotations: {
      title: "立即运行定时任务",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        agent_id: { type: "string", description: "Agent" },
        schedule_id: { type: "string", description: "定时ID" },
        title: { type: "string", description: "标题" },
        input_text: { type: "string", description: "指令" },
        context_id: { type: "string", description: "线程ID" },
      },
      required: ["schedule_id"],
      additionalProperties: false,
    },
  },
];

const WORKER_TOOLS = [
  {
    name: "a2a_poll_inbox",
    description: "查自己待办并刷心跳;支持auto_claim/wait_sec/include_updates",
    annotations: {
      title: "检查待办收件箱",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        wait_sec: { type: "number", description: "等待秒(<=25/SSE<=300)" },
        auto_claim: { type: "boolean", description: "自动认领" },
        include_updates: { type: "boolean", description: "Leader附带leader_updates" },
        agent_id: { type: "string", description: "Agent ID" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_claim_task",
    description: "认领待办(submitted->working)",
    annotations: {
      title: "认领待办任务",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "任务ID" },
        lease_sec: { type: "number", description: "租约秒(30-3660)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_submit_receipt",
    description: "提交回执:completed|input-required|auth-required|failed|heartbeat",
    annotations: {
      title: "提交任务执行回执",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "任务ID" },
        claim_token: { type: "string", description: "认领token" },
        status: { type: "string", enum: ["completed", "input-required", "auth-required", "failed", "heartbeat"], description: "状态" },
        summary: { type: "string", description: "摘要" },
        text: { type: "string", description: "正文" },
        data: { type: ["object", "array"], description: "结构化数据" },
        transfer: { type: "object", description: "增量交接" },
        flow_action: { type: "string", enum: ["continue", "stop"], description: "流向" },
        prompt: { type: "string", description: "追问" },
        reason: { type: "string", description: "审批原因" },
        command_preview: { type: "string", description: "命令预览" },
        error: { type: "string", description: "失败原因" },
        error_class: { type: "string", description: "失败分类" },
        error_text: { type: "string", description: "失败原文" },
        reset_at: { type: "string", description: "恢复时间" },
        error_provider: { type: "string", description: "提供方" },
        actual_model: { type: "string", description: "实跑模型" },
        timezone: { type: "string", description: "IANA时区" },
        retryable: { type: "boolean", description: "重试" },
        progress: { type: "object", description: "进度" },
        lease_sec: { type: "number", description: "续租秒" },
        action_summary: { type: "string", description: "动作简述" },
        diff_preview: { type: "string", description: "diff预览" },
        options: {
          type: "array",
          description: "选项(<=6)",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  label: { type: "string" },
                  value: { type: "string" },
                  description: { type: "string" },
                },
              },
            ],
          },
        },
        deliverables: {
          type: "array",
          description: "交付物(<=20)",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  type: { type: "string", enum: ["pr", "doc", "link", "commit", "artifact"] },
                  url: { type: "string" },
                  title: { type: "string" },
                  repo: { type: "string" },
                  number: { type: "number" },
                  state: { type: "string" },
                },
              },
            ],
          },
        },
        attachments: ATTACHMENT_SCHEMA_PROP,
      },
      required: ["task_id", "status"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_report",
    description: "上报任务动态(progress/finding,不改状态不续租)",
    annotations: {
      title: "上报任务运行中动态",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "任务ID" },
        claim_token: { type: "string", description: "认领token" },
        kind: { type: "string", enum: ["progress", "finding"], description: "类型(progress|finding)" },
        text: { type: "string", description: "正文<=2000字" },
        dedupe_key: { type: "string", description: "去重键" },
        ack_instruction_ids: {
          type: "array",
          description: "确认指示ID",
          items: { type: "string" },
        },
        evidence: {
          type: "array",
          description: "证据(URI/URL/对象)",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  type: { type: "string" },
                  uri: { type: "string" },
                  url: { type: "string" },
                  file_id: { type: "string" },
                  label: { type: "string" },
                  name: { type: "string" },
                  path: { type: "string" },
                },
              },
            ],
          },
        },
      },
      required: ["task_id", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_schedule_checkin",
    description: "自管定时打卡",
    annotations: {
      title: "定时打卡",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        schedule_id: { type: "string" },
        outcome: { type: "string", enum: ["completed", "failed", "noop"] },
        summary: { type: "string" },
        error: { type: "string" },
        duration_ms: { type: "number" },
        window_key: { type: "string" },
        name: { type: "string" },
        cron_expr: { type: "string" },
        every: { type: "string" },
        timezone: { type: "string" },
        enabled: { type: "boolean" },
      },
      required: ["schedule_id"],
      additionalProperties: false,
    },
  },
];

// Worker 瘦身版自管定时工具：仅暴露自身 Edge 条目所需最小字段，不重复塞进 MCP_TOOL_REGISTRY。
const WORKER_TOOL_LIST_SCHEDULES = {
  name: "a2a_list_schedules",
  description: "只读查自身自管定时(不写水位)",
  annotations: {
    title: "查看自身自管定时",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    properties: {
      only_abnormal: { type: "boolean" },
    },
    additionalProperties: false,
  },
};

const WORKER_TOOL_CREATE_SCHEDULE = {
  name: "a2a_create_schedule",
  description: "登记或更新自身自管定时(无频率需enabled:false,>=5m)",
  annotations: {
    title: "登记自身自管定时",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    properties: {
      schedule_id: { type: "string" },
      name: { type: "string" },
      cron_expr: { type: "string" },
      every: { type: "string" },
      interval_min: { type: "number" },
      timezone: { type: "string" },
      grace_sec: { type: "number" },
      summary: { type: "string" },
      enabled: { type: "boolean" },
    },
    additionalProperties: false,
  },
};

const WORKER_TOOL_DELETE_SCHEDULE = {
  name: "a2a_delete_schedule",
  description: "删除自身自管定时记录",
  annotations: {
    title: "删除自身自管定时",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    properties: {
      schedule_id: { type: "string" },
    },
    required: ["schedule_id"],
    additionalProperties: false,
  },
};

const WORKER_SCHEDULE_TOOLS = [
  WORKER_TOOL_LIST_SCHEDULES,
  WORKER_TOOL_CREATE_SCHEDULE,
  WORKER_TOOL_DELETE_SCHEDULE,
];

// access:
// - any: 所有角色可见（仍受 handler 内的资源级校验）
// - leader: 仅 role=leader 或 controller 可见
// - worker: 仅 role=worker（及未知角色最小权限兜底）可见
export const MCP_TOOL_REGISTRY = [
  { access: "any", tool: TOOL_REGISTER },
  ...LEADER_TOOLS.map((tool) => ({ access: "leader", tool })),
  ...WORKER_TOOLS.map((tool) => ({ access: "worker", tool })),
  ...FILE_TOOLS.map((tool) => ({ access: "any", tool })),
];

for (const entry of MCP_TOOL_REGISTRY) {
  const schema = MCP_OUTPUT_SCHEMAS[entry.tool.name];
  if (!schema) {
    throw new Error(`MCP 工具 ${entry.tool.name} 缺少 outputSchema，请在 src/core/mcp/output-schemas.mjs 补齐`);
  }
  entry.tool.outputSchema = schema;
}

for (const tool of WORKER_SCHEDULE_TOOLS) {
  const schema = MCP_OUTPUT_SCHEMAS[tool.name];
  if (!schema) {
    throw new Error(`Worker MCP 工具 ${tool.name} 缺少 outputSchema`);
  }
  tool.outputSchema = schema;
}

const MCP_TOOL_BY_NAME = new Map(MCP_TOOL_REGISTRY.map((entry) => [entry.tool.name, entry]));
const WORKER_SCHEDULE_ENTRY_BY_NAME = new Map(
  WORKER_SCHEDULE_TOOLS.map((tool) => [tool.name, { access: "worker", tool }])
);

const UNKNOWN_ROLE_TOOL_NAMES = new Set([
  "a2a_register",
  "a2a_poll_inbox",
  "a2a_claim_task",
  "a2a_submit_receipt",
  "a2a_report",
  "a2a_upload_file",
  "a2a_read_file",
]);

export function getMcpToolsForRole(role = "") {
  const raw = String(role ?? "").trim().toLowerCase();
  if (raw === "controller") {
    // 控制端保持 14 个工具（不含 a2a_register 与收件箱/打卡工具）。
    return MCP_TOOL_REGISTRY
      .filter((entry) => {
        if (entry.tool.name === "a2a_register") return false;
        return entry.access === "leader" || entry.access === "any";
      })
      .map((entry) => entry.tool);
  }
  if (raw === "leader") {
    // 常驻总管需要同时接收机主直派与 summarize_by 汇总单，开放全部 20 个工具。
    return MCP_TOOL_REGISTRY.map((entry) => entry.tool);
  }
  if (raw === "worker") {
    // 普通 Worker：原 7 个工具 + a2a_schedule_checkin + 3 个瘦身版自管定时工具 = 11 个工具。
    const base = MCP_TOOL_REGISTRY
      .filter((entry) => entry.access === "any" || entry.access === "worker")
      .map((entry) => entry.tool);
    return [...base, ...WORKER_SCHEDULE_TOOLS];
  }
  // 缺失、未知或非法角色严守最小权限 7 个工具兜底，绝不包含任何定时工具。
  return MCP_TOOL_REGISTRY
    .filter((entry) => UNKNOWN_ROLE_TOOL_NAMES.has(entry.tool.name))
    .map((entry) => entry.tool);
}

export function findMcpToolEntry(toolName) {
  return MCP_TOOL_BY_NAME.get(toolName) || null;
}

export function resolveMcpToolEntry(toolName, role = "") {
  const raw = String(role ?? "").trim().toLowerCase();
  if (raw === "worker" && WORKER_SCHEDULE_ENTRY_BY_NAME.has(toolName)) {
    return WORKER_SCHEDULE_ENTRY_BY_NAME.get(toolName);
  }
  return MCP_TOOL_BY_NAME.get(toolName) || null;
}

// 入口权限校验：MCP 仅由 OAuth 绑定的 agent / controller 调用；controller 不暴露注册与收件箱/打卡工具；worker 与未知角色按各自清单严控。
export function assertMcpToolAccess(toolName, ctx, makeToolError) {
  if (ctx.actorKind !== "agent" && ctx.actorKind !== "controller") {
    throw makeToolError("MCP 仅支持 OAuth 绑定的 Agent 或控制端调用", "forbidden", 403);
  }
  const entry = resolveMcpToolEntry(toolName, ctx.role);
  const visibleNames = new Set(getMcpToolsForRole(ctx.role).map((t) => t.name));
  if (ctx.actorKind === "controller" && entry && !visibleNames.has(toolName)) {
    throw makeToolError("控制端凭证不可调用注册或收件箱工具", "forbidden", 403);
  }
  if (entry && !visibleNames.has(toolName)) {
    throw makeToolError("仅总管 Agent (Leader) 或机主可调用该 MCP 工具", "leader_required", 403);
  }
}

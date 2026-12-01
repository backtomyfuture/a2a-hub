// 声明式 MCP 工具注册表：schema 与角色访问策略在同一份清单里，
// tools/list 的可见顺序和 tools/call 的准入都从这里派生，避免新增工具漏鉴权。

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MAX_MCP_WAIT_SEC = 25;

// 为所有工具显式声明 MCP ToolAnnotations（避免 Gemini 桌面端等 Swift MCP SDK 客户端默认将未声明工具视为 destructiveHint=true）。
const TOOL_REGISTER = {
  name: "a2a_register",
  description:
    "向 a2a-hub 编排中台签到上线并刷新当前 Agent 的名片信息（显示名称、一句话能力定位 summary、技能标签 skills、默认模型）。",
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
      id: {
        type: "string",
        description: "Agent ID（使用专属 Agent Token 连接时已自动绑定，无需传入；仅机主 Token 代操作时需指定）",
      },
      name: { type: "string", description: "显示名称（可选）" },
      summary: { type: "string", description: "一句话能力定位与擅长任务说明（可选）" },
      skills: {
        type: "array",
        items: { type: "string" },
        description: "技能标签列表，如 ['coding', 'search']（可选）",
      },
      default_model: { type: "string", description: "默认模型名称（可选）" },
    },
    additionalProperties: false,
  },
};

const ATTACHMENT_SCHEMA_PROP = {
  type: "array",
  description: "可选附件列表，元素可为 hub://files/<id> 字符串或 { uri, name, mime } 对象",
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
  description: "可选：任务执行超时秒数（10-3600，默认 600）；单轮长推理可调大，未显式传 lease_sec 认领时默认租约自动对齐 max(300s, timeout_sec + 60s)",
};

const MAX_RETRIES_PROP = {
  type: "number",
  description: "可选：最大自动重试次数（0-5，默认 2）；带外部副作用不希望重跑的任务请设为 0",
};

const FILE_TOOLS = [
  {
    name: "a2a_upload_file",
    description:
      "上传文件到 a2a-hub 中转存储，返回 uri（hub://files/<id>）、download_path 与 download_url。上传后可将 uri 或文件对象挂入 a2a_dispatch_task、a2a_reply_task 或 a2a_submit_receipt 的 attachments 参数。",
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
        name: { type: "string", description: "文件名（如 report.md）" },
        content: { type: "string", description: "UTF-8 文本内容（与 content_base64 二选一）" },
        content_base64: { type: "string", description: "二进制或任意文件的 Base64 编码内容（与 content 二选一）" },
        mime: { type: "string", description: "可选 MIME 类型；留空按扩展名自动推断" },
        task_id: { type: "string", description: "可选：立即关联到指定任务 ID" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_read_file",
    description:
      "读取 a2a-hub 上已授权给当前 Agent 的附件文件内容（支持按 file_id 或 hub://files/<id> uri 读取）。文本/JSON 自动以 utf8 返回，二进制文件以 base64 返回。",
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
        file_id: { type: "string", description: "文件 ID（16-64 位十六进制，与 uri 二选一）" },
        uri: { type: "string", description: "文件 URI，如 hub://files/<id>（与 file_id 二选一）" },
        encoding: {
          type: "string",
          enum: ["auto", "utf8", "base64"],
          description: "返回编码模式，默认 auto",
        },
        max_bytes: {
          type: "number",
          description: "最大直接读取字节数（1024-2097152，默认 524288）",
        },
      },
      additionalProperties: false,
    },
  },
];

const LEADER_TOOLS = [
  {
    name: "a2a_list_agents",
    description:
      "查看 a2a-hub 全网可用 Agent 节点（含本机 CLI Worker 与云端/独立 Agent）的 ID、能力定位 summary、技能、在线状态与当前负载。派单前请先调用此工具。",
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
        only_enabled: {
          type: "boolean",
          description: "是否仅返回已启用 (enabled=true) 的 Agent，默认 false（返回全量，兼容既有调度逻辑）",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_dispatch_task",
    description:
      "向单个或多个目标 Agent 派发协作任务（支持并发扇出 to: ['agent1', 'agent2']，自动共享同一 context_id 多轮对话上下文）。支持 wait_sec 原地等待快速任务结果。",
    annotations: {
      title: "派发协作任务",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        to: {
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" }, minItems: 1 },
          ],
          description: "目标 Agent ID 或 ID 数组（如 ['mac-mini--claude', 'grok-bot']）",
        },
        title: { type: "string", description: "简明任务标题" },
        input_text: { type: "string", description: "完整的任务指令、背景上下文与期望交付格式" },
        context_id: {
          type: "string",
          description:
            "同事项续线程必填：对同一执行方的追问、补充或复测若属同一事项（非 input-required 补答），必须传原 context_id 以续接会话与历史；仅真正的新事项留空自动新建线程",
        },
        priority: { type: "number", description: "优先级 1-10，默认 5" },
        model: { type: "string", description: "可选指定目标节点使用的模型" },
        timeout_sec: TIMEOUT_SEC_PROP,
        max_retries: MAX_RETRIES_PROP,
        attachments: ATTACHMENT_SCHEMA_PROP,
        summarize_by: {
          type: "string",
          description:
            "可选（多选 >= 2 个 Agent 时生效）：全部执行完成后，自动将各位的结果和附件交给哪位 Agent 综合汇总结论（如填写你自己的 ID 实现自动收口）",
        },
        summarize_prompt: {
          type: "string",
          description: "可选：自定义汇总环节的补充指令（仅在指定 summarize_by 时生效）",
        },
        wait_sec: {
          type: "number",
          description: "派单后原地挂起等待子任务回执的秒数（0-25 秒，默认 0 立即返回；设 15-25 可在快速任务完成时一次调用直接拿到结果）",
        },
      },
      required: ["to", "title", "input_text"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_list_playbooks",
    description:
      "查看预设的协作场景模板（如深度调研与汇总、软件功能开发、多视角方案评审、内容创作与润色），返回各模板步骤说明与推荐分配的 Agent。",
    annotations: {
      title: "查看协作场景模板",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "a2a_start_workflow",
    description:
      "按场景模板（playbook_id）或自定义多步骤清单发起多 Agent 横纵协作流程：支持某一步多节点并行、下一步自动带全量产出与附件接力，以及中间卡点等待机主确认。",
    annotations: {
      title: "发起场景协作流程",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        playbook_id: { type: "string", description: "可选：场景模板 ID（如 research-synth / feature-dev / multi-review / content-pipeline）" },
        title: { type: "string", description: "可选：协作主题标题" },
        goal_text: { type: "string", description: "协作总目标与核心需求描述" },
        step_agents: {
          type: "object",
          description: "可选：按步骤 key（如 gather、synthesize）或序号覆盖每步执行的 Agent ID 数组，如 {\"gather\":[\"grok-bot\",\"doubao\"],\"synthesize\":[\"muse\"]}",
        },
        skip_steps: {
          type: "array",
          items: { type: "string" },
          description: "可选：需要跳过的可选步骤 key 列表（如 [\"ui\"]）",
        },
        steps: {
          type: "array",
          description: "可选：不使用模板时，直接传入自定义步骤列表 [{name, mode, agents, instruction, confirm_after}]",
          items: { type: "object" },
        },
        context_id: { type: "string", description: "可选：在已有记录线程中启动该流程" },
        timeout_sec: TIMEOUT_SEC_PROP,
        max_retries: MAX_RETRIES_PROP,
        attachments: ATTACHMENT_SCHEMA_PROP,
      },
      required: ["goal_text"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_get_workflow",
    description:
      "查询协作流程的当前步骤进度、状态（running / waiting_confirm / paused_error / completed）、各步产出摘要及最终结论。",
    annotations: {
      title: "查看协作流程进度",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "协作流程 ID（wf_...），与 context_id 二选一" },
        context_id: { type: "string", description: "记录 Context ID（ctx_...），与 run_id 二选一" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_relay_task",
    description:
      "将一条已完成任务的结果正文与全部产出附件无缝接力交给下一位（或多位）Agent 继续处理；若选多位还可指定 summarize_by 自动汇总。",
    annotations: {
      title: "接力转交任务结果",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "源任务 ID（需已结束）" },
        to: {
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" }, minItems: 1 },
          ],
          description: "下一棒执行 Agent ID 或数组",
        },
        instruction: { type: "string", description: "给下一棒的具体接力要求" },
        title: { type: "string", description: "可选：新任务标题" },
        summarize_by: { type: "string", description: "可选：多选下一棒时指定汇总 Agent ID" },
        summarize_prompt: { type: "string", description: "可选：汇总补充要求" },
        timeout_sec: TIMEOUT_SEC_PROP,
        max_retries: MAX_RETRIES_PROP,
        attachments: ATTACHMENT_SCHEMA_PROP,
      },
      required: ["task_id", "to"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_check_updates",
    description:
      "增量拉取当前 Leader 已派发任务的最新进度、完成回执（completed）、失败原因（failed）或阻塞追问（input-required）。推荐通过 ack_seq 显式确认上一批回执（至少投递一次，防丢回执）。",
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
        wait_sec: {
          type: "number",
          description: "若当前无新回执，原地长轮询等待的秒数（0-25 秒，默认 0）",
        },
        ack_seq: {
          type: "number",
          description: "推荐：显式确认已安全处理的上一批回执序号（填入上次返回的 next_seq）；传入 ack_seq 时默认不预推进本次新回执水位，避免传输中断丢回执",
        },
        advance: {
          type: "boolean",
          description: "是否立刻将水位推进到本次返回末尾（未传 ack_seq 时默认 true；传入 ack_seq 时默认 false）",
        },
        full: {
          type: "boolean",
          description: "是否返回未精简的全量任务字段（默认 false，已去除重复副本并保留完整回执正文）",
        },
        include_working: {
          type: "boolean",
          description: "是否包含刚被认领但尚无产出的 working 状态变化（默认 false，减少噪音）",
        },
        context_id: {
          type: "string",
          description: "可选：附带读取指定 context_id 线程的完整任务列表",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_hub_status",
    description:
      "一跳查询整个 a2a-hub 中台的实时健康简报（在线/离线设备与助手数、待审批与追问阻塞项、异常/漏报定时任务及 24 小时统计），适合向机主汇报「中台现在怎么样」。",
    annotations: {
      title: "查询中台全局健康简报",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "a2a_list_threads",
    description:
      "只读列出协作线程。Leader 可看全局（scope=all，默认）或只看与自己有关的线程（scope=mine）。每条带 from_node 与 mine，标明是谁派出的。本调用不推进任何 Leader 的水位。",
    annotations: {
      title: "只读列出协作线程",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "返回条数，默认 20，最大 100",
        },
        scope: {
          type: "string",
          enum: ["all", "mine"],
          description: "all（默认）为 Leader 只读全局线程；mine 只返回当前身份参与的线程",
        },
        state: {
          type: "string",
          description: "可选：按任务状态过滤，如 completed、input-required、auth-required",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_get_thread",
    description:
      "只读查看一条协作线程及其任务。Leader 可查看其他总管派出的线程。每条任务带 from_node 与 mine。不推进任何水位，也不能据此回复或取消他人任务。",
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
        context_id: { type: "string", description: "线程 Context ID（ctx_...）" },
        include_messages: {
          type: "boolean",
          description: "是否附带每条任务的消息历史，默认 true",
        },
      },
      required: ["context_id"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_get_task",
    description:
      "只读查看单条任务：发起方 from_node、是否为自己派出（mine）、当前状态、回执正文、附件列表，以及关联协作流程摘要。Leader 可查看其他总管的任务。不推进水位。",
    annotations: {
      title: "只读查看单条任务",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "任务 ID" },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_inspect",
    description:
      "一次调用完成高频只读巡检，不推进水位。view=overview（默认）返回在线 Agent/设备摘要、当前活跃与待审批任务概览、以及当前调用方的未读回执计数；view=task 需 task_id，一次返回该任务详情、消息列表、审批记录与子任务；view=context 需 context_id，一次返回同一线程下的任务与关键时间线。权限、多 Leader 隔离与协作流脱敏与 a2a_get_task / a2a_get_thread 完全一致。",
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
        view: {
          type: "string",
          enum: ["overview", "task", "context"],
          description: "巡检视图：overview（默认）、task、context",
        },
        task_id: { type: "string", description: "view=task 时必填的任务 ID" },
        context_id: { type: "string", description: "view=context 时必填的线程 ID" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_reply_task",
    description:
      "当派发的子任务处于 input-required（追问待复）时补充回答使其恢复执行，或取消（cancel）未终结的子任务。",
    annotations: {
      title: "回复追问或取消任务",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "目标任务 ID" },
        action: {
          type: "string",
          enum: ["reply", "cancel"],
          description: "动作类型：reply（回答追问并恢复任务，默认）或 cancel（取消任务）",
        },
        body: { type: "string", description: "补充回复内容或取消原因" },
        attachments: ATTACHMENT_SCHEMA_PROP,
      },
      required: ["task_id", "body"],
      additionalProperties: false,
    },
  },
];

const WORKER_TOOLS = [
  {
    name: "a2a_poll_inbox",
    description:
      "检查当前 Worker Agent 的待办收件箱（同时自动刷新在线心跳）。支持 wait_sec 长轮询挂起等待新任务，空闲等待不消耗 Token，有新任务时立即唤醒返回。",
    annotations: {
      title: "检查待办收件箱",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        wait_sec: {
          type: "number",
          description: "若当前无待办任务，原地挂起等待新任务的秒数（0-25 秒，默认 0；交互式循环接单建议设 20-25）",
        },
        auto_claim: {
          type: "boolean",
          description: "发现 submitted 待办时是否自动认领第一条并直接返回完整上下文（默认 false）",
        },
        agent_id: {
          type: "string",
          description: "Agent ID（持专属 Agent Token 时已自动绑定，无需传入）",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_claim_task",
    description:
      "认领并锁定一条待办任务（状态由 submitted 转为 working），返回完整任务指令 input_text、追问消息列表 messages 与同线程历史前情 context_history。",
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
        task_id: {
          type: "string",
          description: "要认领的任务 ID；若留空则自动按优先级认领自己收件箱中的下一条 submitted 任务",
        },
        lease_sec: {
          type: "number",
          description: "可选：执行租约秒数（30-3660）；默认省略并自动对齐 max(300s, timeout_sec + 60s)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_submit_receipt",
    description:
      "提交任务执行结果或状态变更：完成交付（completed）、追问补充信息（input-required）、申请机主高危签名审批（auth-required）、报错（failed）或心跳续租（heartbeat）。",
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
        task_id: { type: "string", description: "任务 ID" },
        status: {
          type: "string",
          enum: ["completed", "input-required", "auth-required", "failed", "heartbeat"],
          description: "目标状态动作",
        },
        summary: {
          type: "string",
          description: "简短结论摘要（status='completed' 时必填）",
        },
        text: {
          type: "string",
          description: "完整详细交付内容或 Markdown 报告（status='completed' 时推荐填写，原生 JSON 传输无需转义）",
        },
        prompt: {
          type: "string",
          description: "需要向机主或 Leader 追问的问题（status='input-required' 时必填）",
        },
        reason: {
          type: "string",
          description: "高危操作申请机主签名审批的原因说明（status='auth-required' 时必填）",
        },
        command_preview: {
          type: "string",
          description: "可选：拟执行的高危命令或动作预览（status='auth-required' 时可用）",
        },
        error: {
          type: "string",
          description: "失败原因说明（status='failed' 时必填）",
        },
        retryable: {
          type: "boolean",
          description: "status='failed' 时是否允许自动重试（默认 false）",
        },
        progress: {
          type: "object",
          description: "可选：当前进度对象（status='heartbeat' 时可用，如 {\"text\":\"当前阶段\"}）",
        },
        lease_sec: {
          type: "number",
          description: "可选：心跳续租秒数（30-3660，status='heartbeat' 时可用；默认省略并自动对齐 max(300s, timeout_sec + 60s)）",
        },
        attachments: ATTACHMENT_SCHEMA_PROP,
      },
      required: ["task_id", "status"],
      additionalProperties: false,
    },
  },
];


// access:
// - any: 所有角色可见；device 亦可调用（仍受 handler 内的资源级校验）
// - leader: 仅 role=leader 或 role=all（机主）可见；device 调用在入口即 forbidden
// - worker: 仅 role=worker 或 role=all 可见
export const MCP_TOOL_REGISTRY = [
  { access: "any", tool: TOOL_REGISTER },
  ...LEADER_TOOLS.map((tool) => ({ access: "leader", tool })),
  ...WORKER_TOOLS.map((tool) => ({ access: "worker", tool })),
  ...FILE_TOOLS.map((tool) => ({ access: "any", tool })),
];

export function getMcpToolsForRole(role = "all") {
  const raw = String(role || "all").toLowerCase();
  // 未知角色（如历史数据里的 executor / assistant）按 "all" 兜底，与拆分前行为一致。
  const r = raw === "leader" || raw === "worker" || raw === "all" ? raw : "all";
  return MCP_TOOL_REGISTRY
    .filter((entry) => r === "all" || entry.access === "any" || entry.access === r)
    .map((entry) => entry.tool);
}

export function findMcpToolEntry(toolName) {
  return MCP_TOOL_REGISTRY.find((entry) => entry.tool.name === toolName) || null;
}

// 与拆分前 executeMcpTool 入口判定完全等价：
// device 调用总管工具或未知工具 -> forbidden；已知但当前角色不可见 -> leader_required。
export function assertMcpToolAccess(toolName, ctx, makeToolError) {
  const entry = findMcpToolEntry(toolName);
  const visibleNames = new Set(getMcpToolsForRole(ctx.role).map((t) => t.name));
  const deviceCanCall = Boolean(entry) && entry.access !== "leader";
  if (ctx.actorKind === "device" && !deviceCanCall) {
    throw makeToolError("电脑宿主凭据不可调用总管协作或派单工具", "forbidden", 403);
  }
  if (entry && !visibleNames.has(toolName)) {
    throw makeToolError("仅总管 Agent (Leader) 或机主可调用该 MCP 工具", "leader_required", 403);
  }
}

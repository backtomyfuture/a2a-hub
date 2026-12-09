// 声明式 MCP 工具注册表：schema 与角色访问策略在同一份清单里，
// tools/list 的可见顺序和 tools/call 的准入都从这里派生，避免新增工具漏鉴权。

import { MCP_OUTPUT_SCHEMAS } from "./output-schemas.mjs";


export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MAX_MCP_WAIT_SEC = 25;

const COORDINATOR_SCHEMA_PROP = {
  oneOf: [
    { type: "boolean" },
    {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        max_rounds: { type: "integer", minimum: 2, maximum: 20 },
        max_subtasks: { type: "integer", minimum: 1, maximum: 50 },
        allowed_agents: { type: "array", items: { type: "string" } },
        deadline_sec: { type: "integer", minimum: 60, maximum: 604800 },
      },
      additionalProperties: false,
    },
  ],
  description:
    "可选：开启负责人异步协作模式（仅限单选 1 位独立常驻 role=leader Agent，不可与 summarize_by 同时使用）",
};

// 为所有工具显式声明 MCP ToolAnnotations（避免 Gemini 桌面端等 Swift MCP SDK 客户端默认将未声明工具视为 destructiveHint=true）。
const TOOL_REGISTER = {
  name: "a2a_register",
  description:
    "向 a2a-hub 编排中台签到上线并刷新当前 Agent 的名片信息（显示名称、一句话能力定位 summary、默认模型与能力目录）。",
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
        description: "可选：当前 Agent 支持的模型名称列表或结构化模型目录 [{ id, label?, options?, defaults? }]",
      },
      model_catalog: {
        type: "array",
        items: { type: "object" },
        description: "可选：结构化模型目录 [{ id, label?, options?, defaults? }]，上报后将开启派前模型校验",
      },
      capabilities_reported: {
        type: "boolean",
        description: "可选：是否已显式上报能力目录（传 true 且模型目录非空时开启派前防错）",
      },
      runtime_modes: {
        type: "array",
        items: { type: "string" },
        description: "可选：支持的运行模式列表",
      },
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
        description: "可选：节点当前限制或约束说明（warning 提醒或 blocking 阻断派单）",
      },
      detected_model: { type: "string", description: "可选：节点当前观测到的本地默认模型（只读参考事实，不覆盖机主中台配置）" },
      detected_thinking: {
        type: "string",
        description: "兼容旧客户端。中台不再把它当作派单思考等级。",
      },
      default_model: { type: "string", description: "兼容旧客户端上报的本地默认模型参考（仅记入 detected_model，不覆盖机主在中台配置的默认模型）" },
      default_thinking: {
        type: "string",
        description: "兼容旧客户端上报的本地默认思考等级参考（仅记入 detected_thinking，不覆盖机主在中台配置的默认思考等级）",
      },
      thinking_levels: {
        type: "array",
        items: { type: "string" },
        description: "可选：该节点各模型思考原词的并集。电脑 Worker 以能力卡为准。",
      },
    },
    additionalProperties: false,
  },
};

const THINKING_LEVEL_PROP = {
  type: "string",
  description: "可选思考等级原词。留空表示不传该参数。电脑 Worker 必须使用该模型能力卡上的 id。",
};

const WORKSPACE_PROP = {
  type: "string",
  description:
    "可选：指定目标 Agent 工作区名称或子目录名（只传名称或别名，不传路径；如 T3 可信文件夹别名或根目录 ~/Documents 下的一级子目录名）；可用列表见 a2a_list_agents 返回的 workspaces 字段",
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
      "以 MCP 内联方式上传小文件到 a2a-hub 中转存储，返回 uri（hub://files/<id>）、download_path 与 download_url。内联上限为 512KB（524288 字节，按解码后的实际字节计）；超过此阈值会被拒绝，请拆分/压缩或改走 POST /api/v1/files 直传（上限 50MB）。上传后可将 uri 挂入派单、回复或回执的 attachments。",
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
        content: { type: "string", description: "UTF-8 文本内容（与 content_base64 二选一），解码后上限 512KB（524288 字节）" },
        content_base64: { type: "string", description: "Base64 编码内容（与 content 二选一），解码后上限 512KB（524288 字节）" },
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
      "查看 a2a-hub 全网可用 Agent 节点（含本机 CLI Worker 与云端/独立 Agent）的 ID、角色 role、能力定位 summary、模型目录、可用工作区列表 workspaces、在线状态与当前负载（响应中 skills 仅为兼容旧客户端保留的空数组，不参与派单）。派单前请先调用此工具。",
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
      "向单个或多个目标 Agent 派发协作任务并触发真实执行（支持并发扇出 to: ['agent1', 'agent2'] 与 summarize_by 自动汇总）；传入 relay_from_task_id 时自动进入接力模式，把已终态源任务的结果与附件转交给下一棒。支持 wait_sec 原地等待快速任务结果。",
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
          description: "目标 Agent ID 或 ID 数组（如 ['mac-mini--claude', 'grok-bot']）",
        },
        title: { type: "string", description: "简明任务标题（新派单建议填写；接力模式可选）" },
        input_text: { type: "string", description: "任务指令正文、背景上下文与期望交付格式（接力模式下作为本步具体要求）" },
        relay_from_task_id: {
          type: "string",
          description: "可选：接力模式源任务 ID（需已终态）；传入时将源任务产出正文与合法附件转交给 to，新任务记在当前调用方名下",
        },
        context_id: {
          type: "string",
          description:
            "同事项续线程必填：对同一执行方的追问、补充或复测若属同一事项（非 input-required 补答），必须传原 context_id 以续接会话与历史；仅真正的新事项留空自动新建线程",
        },
        parent_task_id: {
          type: "string",
          description:
            "可选：父级负责人轮次任务 ID（仅在负责人异步协作轮次中下发子任务时传入，需搭配同线程 context_id）",
        },
        coordinator: COORDINATOR_SCHEMA_PROP,
        priority: { type: "number", description: "优先级 1-10，默认 5" },
        model: { type: "string", description: "可选指定目标节点使用的模型" },
        thinking_level: THINKING_LEVEL_PROP,
        workspace: WORKSPACE_PROP,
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
        summarize_model: {
          type: "string",
          description: "可选：收尾汇总 Agent 单独使用的模型（仅在指定 summarize_by 时生效）",
        },
        summarize_thinking_level: {
          ...THINKING_LEVEL_PROP,
          description: "可选：收尾汇总 Agent 的思考等级（仅在指定 summarize_by 时生效）",
        },
        wait_sec: {
          type: "number",
          description: "派单后原地挂起等待子任务回执的秒数（0-25 秒，默认 0 立即返回；设 15-25 可在快速任务完成时一次调用直接拿到结果）",
        },
      },
      required: ["to"],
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
      "按场景模板（playbook_id）或自定义多步骤清单向目标节点触发真实多步协作执行：支持某一步多节点并行、下一步自动带全量产出与附件接力，以及中间卡点等待机主确认。",
    annotations: {
      title: "发起场景协作流程",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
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
          description: "可选：不使用模板时，直接传入自定义步骤列表 [{name, mode, agents, instruction, confirm_after, gate, model, thinking_level, workspace}]",
          items: { type: "object" },
        },
        context_id: { type: "string", description: "可选：在已有记录线程中启动该流程" },
        thinking_level: THINKING_LEVEL_PROP,
        workspace: WORKSPACE_PROP,
        timeout_sec: TIMEOUT_SEC_PROP,
        max_retries: MAX_RETRIES_PROP,
        attachments: ATTACHMENT_SCHEMA_PROP,
      },
      required: ["goal_text"],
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
    name: "a2a_list_threads",
    description:
      "只读列出或按关键词检索协作线程（不推进任何 Leader 水位）。传入 query 时触发全库关键词检索（标题优先、正文其次，返回 results）；未传 query 时分页列出线程（threads）。支持 scope=all（默认）与 scope=mine。",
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
        query: {
          type: "string",
          description: "可选：全库关键词检索（标题优先、正文其次，不承诺穷尽）；传入时返回 results",
        },
        limit: {
          type: "number",
          description: "返回条数上限（列出默认 20 最大 100；检索默认 20 最大 50）",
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
        cursor: {
          type: "string",
          description: "可选：翻页游标（传入上一页返回的 next_cursor，稳定不重不漏翻页）",
        },
        title_contains: {
          type: "string",
          description: "可选：按线程标题大小写不敏感子串过滤",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_get_thread",
    description:
      "只读查看一条协作线程及其任务（支持长线程 0-based 分页与超长正文分段续读）。Leader 可查看其他总管派出的线程。每条任务带 from_node 与 mine。不推进任何水位，也不能据此回复或取消他人任务。",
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
        after_index: {
          type: "number",
          description: "可选：非负整数，返回线程内 0-based 升序位置严格大于此索引的任务（向后翻页传上一页 page.end_index）",
        },
        before_index: {
          type: "number",
          description: "可选：非负整数，返回线程内 0-based 升序位置严格小于此索引的任务（向前翻页传 page.start_index）",
        },
        limit: {
          type: "number",
          description: "可选：单次返回任务数上限（1-200）",
        },
        max_chars_per_item: {
          type: "number",
          description: "可选：单条任务正文/消息截断字符数上限（如 2000）；超出时附加 text_truncated/next_text_offset/total_text_chars",
        },
        item_task_id: {
          type: "string",
          description: "可选：定向续读指定任务被截断的正文剩余部分（配合 text_offset 使用）",
        },
        text_offset: {
          type: "number",
          description: "可选：配合 item_task_id 使用的正文起始字符偏移量（非负整数，默认 0）",
        },
      },
      required: ["context_id"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_inspect",
    description:
      "一次调用完成高频只读巡检，不推进水位。view=overview（默认）返回中台健康简报、在线 Agent/设备摘要、活跃与待审批任务及未读回执计数；view=task 需 task_id，返回任务详情、回执、附件、消息、审批记录与子任务；view=context 需 context_id，返回线程任务与关键时间线；view=workflow 需 id/run_id 或 context_id，查看自己发起或中台定时触发的协作流进度。",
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
          enum: ["overview", "task", "context", "workflow"],
          description: "巡检视图：overview（默认）、task、context、workflow",
        },
        task_id: { type: "string", description: "view=task 时必填的任务 ID" },
        context_id: { type: "string", description: "view=context 时必填，view=workflow 时可选的线程 ID" },
        run_id: { type: "string", description: "view=workflow 时可选的协作流程 ID（wf_...）" },
        id: { type: "string", description: "view=workflow 时可选的流程 ID 或线程 ID 简写" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_reply_task",
    description:
      "当派发的子任务处于 input-required（追问待复）时补充回答使其恢复执行，或执行 action='cancel' 不可逆终止未终结的子任务（仅发起方或机主可操作）。",
    annotations: {
      title: "回复追问或取消任务",
      readOnlyHint: false,
      destructiveHint: true,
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
  {
    name: "a2a_list_schedules",
    description:
      "只读查看全网定时任务清单（含中台编排 driver='hub' 与外部自管 driver='edge'），支持按 agent_id、driver 与 only_abnormal 过滤，返回下次触发时间（next_expected_at）、健康状态与最近运行摘要。严禁修改状态，不刷新在线心跳，不写水位。",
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
        agent_id: {
          type: "string",
          description: "可选：按 Agent 过滤（含该 Agent 名下自管条目及目标包含该 Agent 的中台定时）；省略则返回全网定时",
        },
        driver: {
          type: "string",
          enum: ["all", "hub", "edge"],
          description: "可选：按驱动类型过滤，all（默认，全网）、hub（仅中台定时）、edge（仅外部自管定时）",
        },
        only_abnormal: {
          type: "boolean",
          description: "可选：是否仅返回异常（missed / failing / attention）定时，默认 false",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_create_schedule",
    description:
      "新建或更新定时任务（upsert，暂停传 enabled: false，恢复传 enabled: true）。中台定时（driver=hub，省略 agent_id 时默认归属 __hub__）统一为中台可见的分步协作流：支持 1~6 个自定义执行步骤 steps（或单步简写 to）+ 可选收尾 Agent（summarize_by / summarize_prompt）。编排时请拆清每步分工交给最合适的 Agent，需要汇总或通知机主时再指定收尾 Agent（summarize_by，可以是自己、其他 Agent 或不设），不要把整件事塞给自己做黑盒。总管 Agent 在 ≥30 分钟防刷护栏内可新建、修改、暂停或恢复全部 Hub 定时，严禁修改他人外部自管（driver=edge）定时（返回 403 edge_self_managed，请改用 a2a_dispatch_task 派单给对应 Agent 自改）。模板严禁包含 command/cwd/env 等执行控制字段。",
    annotations: {
      title: "新建或更新定时任务",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        agent_id: {
          type: "string",
          description: "可选：归属 Agent ID；中台定时省略时默认 __hub__；外部自管定时须指定对应 Agent ID",
        },
        schedule_id: {
          type: "string",
          description: "定时条目 ID（字母、数字、点、下划线、短横线；更新时必填，新建中台定时留空可自动生成）",
        },
        name: { type: "string", description: "显示名称（可选）" },
        driver: {
          type: "string",
          enum: ["hub", "edge"],
          description: "hub=中台按 Cron/周期派发（总管可在 ≥30 分钟护栏内管理）；edge=外部自管打卡（仅机主或该 Agent 自身）",
        },
        cron_expr: { type: "string", description: "5 段 Cron 表达式，如 '0 9 * * *'（总管设置中台定时相邻间隔须 ≥30 分钟）" },
        every: { type: "string", description: "周期简写，如 30m、1h、1d、6d（总管设置中台定时须 ≥30 分钟）" },
        interval_min: { type: "number", description: "周期分钟数；新建中台定时须提供 cron_expr、every 或 interval_min 之一" },
        timezone: { type: "string", description: "IANA 时区，默认 Asia/Shanghai" },
        grace_sec: { type: "number", description: "漏跑宽限秒数（30-7200，留空按周期 50% 计算）" },
        summary: { type: "string", description: "任务说明（中台派发也可作为默认指令）" },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 6,
          description: "可选：1~6 个执行步骤 [{ name?, agents, instruction?, gate?, model?, thinking_level?, workspace? }]；选多位自动并行",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              agents: { type: "array", items: { type: "string" }, minItems: 1 },
              instruction: { type: "string" },
              gate: { type: "boolean" },
              model: {
                type: "string",
                description: "可选：覆盖该步骤使用的模型（不填则自动跟随目标 Agent 的中台默认模型）",
              },
              thinking_level: THINKING_LEVEL_PROP,
              workspace: WORKSPACE_PROP,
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
          description: "单步简写：目标执行 Agent ID 或数组（传入后会规范化为 1 步 steps）",
        },
        summarize_by: { type: "string", description: "可选：收尾汇总 Agent ID" },
        summarize_prompt: { type: "string", description: "可选：收尾汇总要求" },
        summarize_model: { type: "string", description: "可选：覆盖收尾汇总步骤使用的模型" },
        summarize_thinking_level: THINKING_LEVEL_PROP,
        coordinator: COORDINATOR_SCHEMA_PROP,
        title: { type: "string", description: "可选：派发任务标题" },
        input_text: { type: "string", description: "任务目标指令正文" },
        model: {
          type: "string",
          description: "可选模型名称（仅用于单步简写 to（会自动下沉到第 1 步）或 edge 定时；多步 steps 请直接在对应步骤内填写 model / thinking_level）",
        },
        thinking_level: {
          ...THINKING_LEVEL_PROP,
          description: "可选思考等级原词（仅用于单步简写 to（会自动下沉到第 1 步）或 edge 定时；多步 steps 请直接在对应步骤内填写 thinking_level；留空跟随默认，电脑 Worker 须使用该模型能力卡上的 id）",
        },
        workspace: WORKSPACE_PROP,
        priority: { type: "number", description: "优先级 1-10，默认 5" },
        timeout_sec: TIMEOUT_SEC_PROP,
        max_retries: MAX_RETRIES_PROP,
        params: { type: "object", description: "可选附加参数（严禁包含执行控制字段）" },
        context_mode: {
          type: "string",
          enum: ["per_run", "rolling"],
          description: "仅 driver=edge 生效：rolling（默认）或 per_run；中台定时固定 per_run",
        },
        triggerable: { type: "boolean", description: "外部自管定时是否允许反向立即触发（edge 默认 false）" },
        enabled: { type: "boolean", description: "是否启用；传 false 暂停，传 true 恢复，默认 true" },
        run_now: { type: "boolean", description: "可选：保存后是否立即触发运行一次" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "a2a_delete_schedule",
    description:
      "删除一条定时条目。暂停请改用 a2a_create_schedule 并传 enabled: false。机主或总管可删除全部中台定时（省略 agent_id 时自动定位 Hub 定时；总管删除会通知机主）；严禁删除他人外部自管（driver=edge）定时（返回 403 edge_self_managed）。",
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
        agent_id: { type: "string", description: "可选：归属 Agent ID；删除中台定时可省略" },
        schedule_id: { type: "string", description: "定时条目 ID" },
      },
      required: ["schedule_id"],
      additionalProperties: false,
    },
  },
  {
    name: "a2a_run_schedule_now",
    description:
      "立即触发一次定时任务，向目标节点产生真实任务或协作流，回执链路与定时触发一致。机主或总管可立即触发全部中台定时（省略 agent_id 时自动定位 Hub 定时，from_node 记为真实操作者）；严禁触发他人外部自管（driver=edge）定时（返回 403 edge_self_managed）。",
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
        agent_id: { type: "string", description: "可选：归属 Agent ID；触发中台定时可省略" },
        schedule_id: { type: "string", description: "定时条目 ID" },
        title: { type: "string", description: "可选：覆盖本次派发标题" },
        input_text: { type: "string", description: "可选：覆盖本次派发指令" },
        context_id: { type: "string", description: "可选：指定本次使用的线程 ID" },
      },
      required: ["schedule_id"],
      additionalProperties: false,
    },
  },
];

const WORKER_TOOLS = [
  {
    name: "a2a_poll_inbox",
    description:
      "检查当前 Agent 自己的待办收件箱（不可查他人，同时自动刷新在线心跳；传 auto_claim=true 时会认领首条待办）。支持 wait_sec 长轮询挂起等待新任务，空闲等待不消耗 Token，有新任务时立即唤醒返回。",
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
      "提交任务执行结果或状态变更：完成交付（completed，可附带 deliverables）、追问补充信息（input-required）、挂起并触发机主审批（auth-required，仅机主可批）、报错（failed）或心跳续租（heartbeat）。",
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
        claim_token: {
          type: "string",
          description: "强烈建议原样回传认领任务（a2a_claim_task / a2a_poll_inbox auto_claim）返回的 claim_token，防止租约过期回收重领后旧会话误提交过时回执或心跳",
        },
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
        flow_action: {
          type: "string",
          enum: ["continue", "stop"],
          description: "可选（仅在 status='completed' 时生效）：协作流向控制；continue 表示明确放行后续步骤，stop 表示无需继续并提前结束本轮",
        },
        prompt: {
          type: "string",
          description: "需要向机主或 Leader 追问的问题（status='input-required' 时必填）",
        },
        reason: {
          type: "string",
          description: "高危操作申请机主审批的原因说明（status='auth-required' 时必填）",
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
        action_summary: {
          type: "string",
          description: "可选（input-required / auth-required）：一句话说明待确认动作与影响（限长 300）",
        },
        diff_preview: {
          type: "string",
          description: "可选（input-required / auth-required）：拟变更 diff 或命令预览（限长 4000）",
        },
        options: {
          type: "array",
          description: "可选（input-required）：最多 6 项快捷回复选项（字符串或 { label, value?, description? }）",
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
          description: "可选（status='completed'）：结构化交付物链接列表 [{ type: 'pr'|'doc'|'link'|'commit'|'artifact', url, title?, repo?, number?, state? }]（最多 20 项）",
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

export function getMcpToolsForRole(role = "worker") {
  const raw = String(role ?? "").trim().toLowerCase();
  if (raw === "controller") {
    return MCP_TOOL_REGISTRY
      .filter((entry) => {
        if (entry.tool.name === "a2a_register") return false;
        return entry.access === "leader" || entry.access === "any";
      })
      .map((entry) => entry.tool);
  }
  if (raw === "leader") {
    // 常驻总管（如 AutoClaw / 通用 MCP 总管）需要同时接收机主直派与 summarize_by 汇总单，
    // 因此开放全部 19 个工具（含 a2a_register、3 个收件箱工具及全部 Leader 与文件工具）。
    return MCP_TOOL_REGISTRY.map((entry) => entry.tool);
  }
  // 默认及未知/非法角色（含历史遗留或外部试探的 "all" / "executor" / "assistant"）一律按最小权限 "worker" 兜底，严禁提权。
  return MCP_TOOL_REGISTRY
    .filter((entry) => entry.access === "any" || entry.access === "worker")
    .map((entry) => entry.tool);
}

export function findMcpToolEntry(toolName) {
  return MCP_TOOL_REGISTRY.find((entry) => entry.tool.name === toolName) || null;
}

// 入口权限校验：MCP 仅由 OAuth 绑定的 agent / controller 调用；controller 不暴露注册与收件箱工具；worker 不可调总管工具。
export function assertMcpToolAccess(toolName, ctx, makeToolError) {
  if (ctx.actorKind !== "agent" && ctx.actorKind !== "controller") {
    throw makeToolError("MCP 仅支持 OAuth 绑定的 Agent 或控制端调用", "forbidden", 403);
  }
  const entry = findMcpToolEntry(toolName);
  const visibleNames = new Set(getMcpToolsForRole(ctx.role).map((t) => t.name));
  if (ctx.actorKind === "controller" && entry && !visibleNames.has(toolName)) {
    throw makeToolError("控制端凭证不可调用注册或收件箱工具", "forbidden", 403);
  }
  if (entry && !visibleNames.has(toolName)) {
    throw makeToolError("仅总管 Agent (Leader) 或机主可调用该 MCP 工具", "leader_required", 403);
  }
}

// 零外部依赖原生 MCP (Model Context Protocol) 服务端与 Stdio 桥接器（JSON-RPC 2.0）。
// 同时支撑：
// 1. 网关 Streamable HTTP 入口：`POST /api/v1/mcp`（由 Bearer Token 自动绑定 Agent 身份与角色，对大模型上下文零暴露凭据）
// 2. 本机 Stdio 子命令入口：`ah mcp`（从环境变量 AH_URL/AH_TOKEN 或本地 configDir 读取凭据转发至 Hub）

import readline from "node:readline";
import { DAEMON_VERSION, loadConfigJson, loadOwnerToken, readLiveHubUrl } from "./config.mjs";
import { suggestAgentsForPlaybook } from "./playbooks.mjs";
import { buildDispatchWarnings, buildHubBrief } from "./hub-health.mjs";
import { TERMINAL_STATES } from "./task-service.mjs";
import { GatewayClient } from "../client/gateway-client.mjs";
import { parseSimpleFlags } from "../client/inbox.mjs";
import { actorCanAccessFile, actorCanControlTaskAsSender, actorCanOperateTaskAsWorker, actorCanReadTask, actorCanSeeTask } from "../server/auth.mjs";
import { extractHubFileId, guessMimeByFilename } from "../store/files.mjs";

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
          description: "执行租约秒数（30-3600，默认 300）",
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
        attachments: ATTACHMENT_SCHEMA_PROP,
      },
      required: ["task_id", "status"],
      additionalProperties: false,
    },
  },
];

export function getMcpToolsForRole(role = "all") {
  const r = String(role || "all").toLowerCase();
  if (r === "leader") {
    return [TOOL_REGISTER, ...LEADER_TOOLS, ...FILE_TOOLS];
  }
  if (r === "worker") {
    return [TOOL_REGISTER, ...WORKER_TOOLS, ...FILE_TOOLS];
  }
  return [TOOL_REGISTER, ...LEADER_TOOLS, ...WORKER_TOOLS, ...FILE_TOOLS];
}

export function resolveMcpActorContext(actor, store, { requestedAgentId = "", requestedRole = "" } = {}) {
  const reqId = String(requestedAgentId || "").trim();
  const reqRole = String(requestedRole || "").trim().toLowerCase();

  if (actor.kind === "agent") {
    if (reqId && reqId !== actor.id) {
      const err = new Error(`禁止冒充其他 Agent (${reqId})`);
      err.statusCode = 403;
      err.code = "impersonation_forbidden";
      throw err;
    }
    return {
      actorKind: "agent",
      agentId: actor.id,
      role: actor.role || "worker",
      agent: actor.agent,
      rawActor: actor,
    };
  }

  if (actor.kind === "owner") {
    if (reqId && reqId !== "owner") {
      const ag = store.getAgent(reqId);
      const effectiveRole = ["leader", "worker", "all"].includes(reqRole)
        ? reqRole
        : ag?.role || "all";
      return {
        actorKind: "owner",
        agentId: reqId,
        role: effectiveRole,
        agent: ag || null,
        rawActor: actor,
      };
    }
    return {
      actorKind: "owner",
      agentId: "owner",
      role: ["leader", "worker", "all"].includes(reqRole) ? reqRole : "all",
      agent: null,
      rawActor: actor,
    };
  }

  if (actor.kind === "device") {
    // 设备凭据仅允许绑定归属本设备的 Agent；传入其他设备或独立 Agent ID 时一律忽略，防止冒充心跳或跨设备认领。
    const ownAgent = reqId ? store.getAgent(reqId) : null;
    const validOwnAgent = ownAgent && ownAgent.device_id === actor.id ? ownAgent : null;
    return {
      actorKind: "device",
      agentId: validOwnAgent ? validOwnAgent.id : "",
      role: "worker",
      agent: validOwnAgent,
      rawActor: actor,
    };
  }

  return {
    actorKind: actor.kind,
    agentId: "",
    role: "worker",
    agent: null,
    rawActor: actor,
  };
}

function clampWaitSec(val) {
  const n = Number(val || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.max(Math.round(n), 1), MAX_MCP_WAIT_SEC);
}

function makeToolError(message, code = "bad_request", statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

function assertLeaderReadTool(ctx, actionLabel) {
  if (ctx.actorKind === "device") {
    throw makeToolError("电脑宿主凭据不可调用总管协作或派单工具", "forbidden", 403);
  }
  if (ctx.actorKind === "agent" && ctx.role !== "leader") {
    throw makeToolError(`仅总管 Agent (Leader) 或机主可${actionLabel}`, "leader_required", 403);
  }
}

function readerActorId(ctx) {
  if (ctx.actorKind === "agent") return String(ctx.agentId || "");
  if (ctx.agentId && ctx.agentId !== "owner") return String(ctx.agentId);
  return "owner";
}

function tagTaskMine(task, actorId) {
  if (!task || typeof task !== "object") return task;
  const fromNode = task.from_node || "";
  return { ...task, from_node: fromNode, mine: fromNode === actorId };
}

function annotateThreadView(thread, actorId, { includeMessages = true, actor = null } = {}) {
  const tasks = (thread.tasks || []).map((task) => {
    const tagged = tagTaskMine(task, actorId);
    if (includeMessages) return tagged;
    const copy = { ...tagged };
    delete copy.messages;
    return copy;
  });
  const origin = thread.from_node || tasks.find((t) => t.from_node)?.from_node || "";
  let recent = origin;
  let recentAt = -1;
  for (const task of tasks) {
    const stamp = Number(task.updated_at || task.created_at || 0);
    if (task.from_node && stamp >= recentAt) {
      recentAt = stamp;
      recent = task.from_node;
    }
  }
  const fromNode = origin || recent || "";
  return presentThreadForReader({
    ...thread,
    from_node: fromNode,
    mine: fromNode === actorId,
    ...(tasks.length || Array.isArray(thread.tasks) ? { tasks } : {}),
  }, actor);
}

// 协作流全文只给机主和该 run 的发起方。其他总管走线程只读时只留进度摘要，
// 与 a2a_get_task 的 workflow_run、以及 a2a_get_workflow 的 from_node 限制对齐。
export function presentThreadForReader(thread, actor) {
  if (!thread || typeof thread !== "object") return thread;
  const canSeeFull = (run) => {
    if (!run) return true;
    if (actor?.kind === "owner") return true;
    return actor?.kind === "agent" && run.from_node === actor.id;
  };
  const next = { ...thread };
  if (Object.prototype.hasOwnProperty.call(thread, "workflow_run")) {
    next.workflow_run = !thread.workflow_run || canSeeFull(thread.workflow_run)
      ? thread.workflow_run
      : summarizeWorkflowRun(thread.workflow_run);
  }
  if (Array.isArray(thread.workflow_runs)) {
    next.workflow_runs = thread.workflow_runs.map((run) => (
      canSeeFull(run) ? run : summarizeWorkflowRun(run)
    ));
  }
  return next;
}

// 与 a2a_get_thread 同一套只读校验：不存在返回 null；存在但调用方一条都看不见则 403。
// 不读写 watermarks。
function readThreadForActor(ctx, contextId) {
  const id = String(contextId || "").trim();
  if (!id) throw makeToolError("缺少 context_id", "missing_context_id", 400);
  const thread = ctx.taskService.getThread(id);
  if (!thread) return null;
  const tasks = (thread.tasks || []).filter((t) => actorCanReadTask(ctx.rawActor, t, ctx.store));
  if (!tasks.length) {
    throw makeToolError("无权查看该 Thread", "forbidden", 403);
  }
  return { ...thread, tasks };
}

function collectTaskAttachments(task) {
  const input = Array.isArray(task?.attachments) ? task.attachments : [];
  const receipt = Array.isArray(task?.receipt?.attachments) ? task.receipt.attachments : [];
  return [...input, ...receipt];
}

function summarizeWorkflowRun(run) {
  if (!run) return null;
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const idx = Number(run.current_step_index ?? 0);
  const current = steps[idx] || null;
  return {
    id: run.id,
    context_id: run.context_id,
    status: run.status,
    playbook_id: run.playbook_id ?? null,
    playbook_name: run.playbook_name || "",
    from_node: run.from_node || "",
    title: run.title || "",
    current_step_index: idx,
    total_steps: steps.length,
    current_step_name: current?.name || "",
    final_summary: run.final_summary ? String(run.final_summary).slice(0, 800) : "",
  };
}

async function executeMcpTool(toolName, rawArgs, ctx) {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const { store, taskService, broker, formatAgentsPublicList, signal } = ctx;

  const visibleTools = getMcpToolsForRole(ctx.role);
  const visibleNames = new Set(visibleTools.map((t) => t.name));
  const allKnownNames = new Set([
    TOOL_REGISTER.name,
    ...LEADER_TOOLS.map((t) => t.name),
    ...WORKER_TOOLS.map((t) => t.name),
    ...FILE_TOOLS.map((t) => t.name),
  ]);
  if (ctx.actorKind === "device" && toolName !== "a2a_register" && !WORKER_TOOLS.some((t) => t.name === toolName) && !FILE_TOOLS.some((t) => t.name === toolName)) {
    throw makeToolError("电脑宿主凭据不可调用总管协作或派单工具", "forbidden", 403);
  }
  if (allKnownNames.has(toolName) && !visibleNames.has(toolName)) {
    throw makeToolError("仅总管 Agent (Leader) 或机主可调用该 MCP 工具", "leader_required", 403);
  }

  if (toolName === "a2a_register") {
    const requestedId = String(args.id || "").trim();
    if (ctx.actorKind === "agent" && requestedId && requestedId !== ctx.agentId) {
      throw makeToolError(`禁止冒充其他 Agent (${requestedId})`, "impersonation_forbidden", 403);
    }
    const targetId = ctx.actorKind === "agent" ? ctx.agentId : requestedId || (ctx.agentId !== "owner" ? ctx.agentId : "");
    if (!targetId) {
      throw makeToolError("请使用专属 Agent Token 连接，或在参数中提供 id", "missing_id", 400);
    }
    const existing = store.getAgent(targetId);
    if (!existing) {
      throw makeToolError(`Agent (${targetId}) 尚未在 Hub 创建，请先在控制台添加`, "not_found", 404);
    }
    if (ctx.actorKind === "device" && existing.device_id !== ctx.rawActor.id) {
      throw makeToolError(`设备凭据无权操作非本机 Agent (${targetId})`, "forbidden", 403);
    }
    const patch = {};
    if (args.name) patch.name = String(args.name).trim();
    if (args.summary !== undefined) patch.summary = String(args.summary).trim();
    if (Array.isArray(args.skills)) patch.skills = args.skills.map((s) => String(s).trim()).filter(Boolean);
    if (Array.isArray(args.tools)) patch.tools = args.tools.map((s) => String(s).trim()).filter(Boolean);
    if (args.default_model !== undefined) patch.default_model = String(args.default_model).trim();

    store.updateAgent(targetId, patch);
    store.touchAgentSeen(targetId, Date.now(), 0);
    const updated = store.getAgent(targetId);
    return {
      ok: true,
      agent_id: updated.id,
      name: updated.name,
      role: updated.role,
      summary: updated.summary,
      skills: updated.skills,
      online: true,
      muted_schedules: store.listMutedScheduleIds(targetId),
    };
  }

  if (toolName === "a2a_list_agents") {
    if (ctx.agentId && ctx.agentId !== "owner") {
      store.touchAgentSeen(ctx.agentId);
    }
    const allAgents = typeof formatAgentsPublicList === "function"
      ? formatAgentsPublicList(ctx.rawActor)
      : store.listAgents();
    const onlyEnabled = Boolean(args.only_enabled);
    const agents = onlyEnabled ? allAgents.filter((a) => a.enabled) : allAgents;
    return {
      ok: true,
      count: agents.length,
      agents,
    };
  }

  if (toolName === "a2a_dispatch_task") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅 Leader Agent 或机主可发起派单", "leader_required", 403);
    }
    const fromNode = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.agentId && ctx.agentId !== "owner"
        ? ctx.agentId
        : "owner";
    if (fromNode !== "owner") store.touchAgentSeen(fromNode);

    const rawTo = Array.isArray(args.to) ? args.to : args.to ? [args.to] : [];
    const uniqTo = [...new Set(rawTo.map((x) => String(x || "").trim()).filter(Boolean))];
    const summarizeBy = String(args.summarize_by || "").trim();

    if (summarizeBy && uniqTo.length < 2) {
      throw makeToolError("使用 summarize_by 自动汇总至少需要 2 位执行 Agent", "summarize_requires_multiple_targets", 400);
    }

    const dispatched = ctx.workflowService && summarizeBy && uniqTo.length >= 2
      ? ctx.workflowService.startParallelSummarize({
          fromNode,
          to: uniqTo,
          summarizeBy,
          summarizePrompt: args.summarize_prompt || "",
          title: args.title || "",
          inputText: args.input_text ?? args.prompt ?? "",
          params: args.params || {},
          attachments: Array.isArray(args.attachments) ? args.attachments : [],
          actor: ctx.rawActor,
          contextId: args.context_id || "",
          priority: args.priority,
          model: args.model || "",
        })
      : taskService.dispatchTasks({
          fromNode,
          to: args.to,
          title: args.title || "",
          inputText: args.input_text ?? args.prompt ?? "",
          contextId: args.context_id || "",
          priority: args.priority,
          model: args.model || "",
          params: args.params || {},
          attachments: Array.isArray(args.attachments) ? args.attachments : [],
          actor: ctx.rawActor,
        });

    const warnings = buildDispatchWarnings({ tasks: dispatched.tasks, store, broker });

    const waitSec = clampWaitSec(args.wait_sec);
    if (waitSec > 0 && broker) {
      const deadline = Date.now() + waitSec * 1000;
      const taskIds = dispatched.tasks.map((t) => t.id);
      const wfId = dispatched.workflow_run?.id || "";
      while (Date.now() < deadline) {
        if (wfId) {
          const wf = store.getWorkflowRun(wfId);
          if (wf && ["completed", "waiting_confirm", "paused_error", "canceled"].includes(wf.status)) break;
        } else {
          const latest = taskIds.map((id) => store.getTask(id)).filter(Boolean);
          const allSettledOrBlocked = latest.every(
            (t) => TERMINAL_STATES.has(t.state) || t.state === "input-required" || t.state === "auth-required"
          );
          if (allSettledOrBlocked) break;
        }
        const remainSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
        const waitRes = await broker.waitForChange({
          scope: "agent",
          sinceSeq: broker.currentSeq(),
          timeoutSec: remainSec,
          agentId: fromNode,
          signal,
        });
        if (waitRes.aborted || waitRes.timeout) break;
      }
      const refreshedTasks = dispatched.tasks.map((t) => taskService.getTaskDetail(t.id, { includeContextHistory: false }));
      return {
        ok: true,
        context_id: dispatched.context_id,
        tasks: refreshedTasks,
        ...(wfId ? { workflow_run: store.getWorkflowRun(wfId) } : {}),
        ...(warnings.length ? { warnings } : {}),
      };
    }

    return {
      ok: true,
      ...dispatched,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  if (toolName === "a2a_list_playbooks") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅 Leader Agent 或机主可查看场景协作模板", "leader_required", 403);
    }
    if (ctx.agentId && ctx.agentId !== "owner") {
      store.touchAgentSeen(ctx.agentId);
    }
    const allAgents = typeof formatAgentsPublicList === "function"
      ? formatAgentsPublicList(ctx.rawActor)
      : store.listAgents();
    const playbooks = store.listPlaybooks().map((p) => ({
      ...p,
      suggested_agents: suggestAgentsForPlaybook(p, allAgents),
    }));
    return {
      ok: true,
      count: playbooks.length,
      playbooks,
    };
  }

  if (toolName === "a2a_start_workflow") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅 Leader Agent 或机主可发起协作流程", "leader_required", 403);
    }
    if (!ctx.workflowService) throw makeToolError("WorkflowService 未就绪", "no_workflow_service", 500);
    const fromNode = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.agentId && ctx.agentId !== "owner"
        ? ctx.agentId
        : "owner";
    if (fromNode !== "owner") store.touchAgentSeen(fromNode);

    const resRun = ctx.workflowService.startRun({
      fromNode,
      playbookId: args.playbook_id || null,
      title: args.title || "",
      goalText: args.goal_text || "",
      steps: Array.isArray(args.steps) ? args.steps : null,
      stepAgents: args.step_agents && typeof args.step_agents === "object" ? args.step_agents : {},
      skipSteps: Array.isArray(args.skip_steps) ? args.skip_steps : [],
      attachments: Array.isArray(args.attachments) ? args.attachments : [],
      actor: ctx.rawActor,
      contextId: args.context_id || "",
    });
    const hasConfirmGate = Boolean(resRun.workflow_run?.steps?.some((s) => s.confirm_after));
    return {
      ok: true,
      ...resRun,
      ...(hasConfirmGate
        ? { confirm_hint: "此流程包含人工确认卡点，到达卡点后将暂停等待机主在控制台或手机通知中确认通过或退回修改。" }
        : {}),
    };
  }

  if (toolName === "a2a_get_workflow") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅总管 Agent (Leader) 或机主可查看协作流程", "leader_required", 403);
    }
    if (ctx.agentId && ctx.agentId !== "owner") {
      store.touchAgentSeen(ctx.agentId);
    }
    const runId = String(args.run_id || "").trim();
    const ctxId = String(args.context_id || "").trim();
    if (!runId && !ctxId) {
      throw makeToolError("请提供 run_id 或 context_id", "missing_id", 400);
    }
    const run = runId ? store.getWorkflowRun(runId) : store.getLatestWorkflowRunByContext(ctxId);
    if (!run) throw makeToolError("协作流程不存在", "not_found", 404);
    if (ctx.actorKind === "agent" && run.from_node !== ctx.agentId) {
      throw makeToolError("无权查看其他发起方的协作流程", "forbidden", 403);
    }
    const tasks = store
      .listTasks({ run_id: run.id, order: "asc", limit: 200 })
      .filter((t) => actorCanSeeTask(ctx.rawActor, t, store));
    return {
      ok: true,
      run,
      workflow_run: run,
      tasks,
      ...(run.status === "waiting_confirm"
        ? { next_action_hint: "当前停在人工确认卡点，请提醒机主在控制台或手机通知中确认通过或退回修改" }
        : {}),
    };
  }

  if (toolName === "a2a_relay_task") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅 Leader Agent 或机主可发起接力派单", "leader_required", 403);
    }
    if (!ctx.workflowService) throw makeToolError("WorkflowService 未就绪", "no_workflow_service", 500);
    const taskId = String(args.task_id || "").trim();
    if (!taskId) throw makeToolError("缺少 task_id", "missing_task_id", 400);
    const fromNode = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.agentId && ctx.agentId !== "owner"
        ? ctx.agentId
        : "owner";
    if (fromNode !== "owner") store.touchAgentSeen(fromNode);

    const resRelay = ctx.workflowService.relayFromTask(taskId, {
      fromNode,
      to: args.to,
      title: args.title || "",
      instruction: args.instruction || "",
      summarizeBy: args.summarize_by || "",
      summarizePrompt: args.summarize_prompt || "",
      attachments: Array.isArray(args.attachments) ? args.attachments : [],
      actor: ctx.rawActor,
    });
    return { ok: true, ...resRelay };
  }

  if (toolName === "a2a_hub_status") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅 Leader Agent 或机主可查看中台全局健康简报", "leader_required", 403);
    }
    if (ctx.agentId && ctx.agentId !== "owner") {
      store.touchAgentSeen(ctx.agentId);
    }
    return buildHubBrief({
      store,
      broker,
      schedules: ctx.schedules || null,
      hubUrlResolver: ctx.hubUrlResolver,
    });
  }

  if (toolName === "a2a_list_threads") {
    assertLeaderReadTool(ctx, "只读查看协作线程");
    if (ctx.agentId && ctx.agentId !== "owner") store.touchAgentSeen(ctx.agentId);
    const scope = String(args.scope || "all").trim().toLowerCase();
    if (scope !== "all" && scope !== "mine") {
      throw makeToolError("scope 只能是 all 或 mine", "invalid_scope", 400);
    }
    const rawLimit = args.limit === undefined || args.limit === null || args.limit === "" ? 20 : Number(args.limit);
    if (!Number.isFinite(rawLimit)) throw makeToolError("limit 必须是数字", "invalid_limit", 400);
    const limit = Math.min(Math.max(Math.trunc(rawLimit), 1), 100);
    const state = String(args.state || "").trim();
    const actorId = readerActorId(ctx);
    // scope=mine 传 visibleTo；scope=all 对 Leader 只读全局。两条路径都不写 watermarks。
    const threads = taskService.listThreads({
      limit,
      visibleTo: scope === "mine" ? actorId : null,
      state: state || null,
      includeTasks: true,
    }).map((thread) => annotateThreadView(thread, actorId, { actor: ctx.rawActor }));
    return { ok: true, scope, count: threads.length, threads };
  }

  if (toolName === "a2a_get_thread") {
    assertLeaderReadTool(ctx, "只读查看协作线程");
    if (ctx.agentId && ctx.agentId !== "owner") store.touchAgentSeen(ctx.agentId);
    const includeMessages = args.include_messages !== false;
    const thread = readThreadForActor(ctx, args.context_id);
    if (!thread) throw makeToolError("Thread 不存在", "not_found", 404);
    return {
      ok: true,
      thread: annotateThreadView(thread, readerActorId(ctx), { includeMessages, actor: ctx.rawActor }),
    };
  }

  if (toolName === "a2a_get_task") {
    assertLeaderReadTool(ctx, "只读查看任务");
    if (ctx.agentId && ctx.agentId !== "owner") store.touchAgentSeen(ctx.agentId);
    const taskId = String(args.task_id || "").trim();
    if (!taskId) throw makeToolError("缺少 task_id", "missing_task_id", 400);
    const detail = taskService.getTaskDetail(taskId);
    if (!detail) throw makeToolError("任务不存在", "not_found", 404);
    if (!actorCanReadTask(ctx.rawActor, detail, store)) {
      throw makeToolError("无权查看该任务", "forbidden", 403);
    }
    const actorId = readerActorId(ctx);
    const tagged = tagTaskMine(detail, actorId);
    const run = detail.run_id
      ? store.getWorkflowRun(detail.run_id)
      : (typeof store.getLatestWorkflowRunByContext === "function"
        ? store.getLatestWorkflowRunByContext(detail.context_id)
        : null);
    return {
      ok: true,
      from_node: tagged.from_node,
      mine: tagged.mine,
      state: tagged.state,
      receipt_text: String(tagged.receipt?.text || tagged.receipt?.summary || ""),
      attachments: collectTaskAttachments(tagged),
      workflow_run: summarizeWorkflowRun(run),
      task: tagged,
    };
  }

  if (toolName === "a2a_check_updates") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅 Leader 角色可使用 updates 水位增量拉取", "leader_required", 403);
    }
    // context_id 与 a2a_get_thread 用同一套只读校验，禁止无条件 getThread()。
    // 校验放在水位读写之前：无权时直接拒绝，不借这次调用推进任何 Leader 的水位。
    // 线程不存在时返回 thread: null，并且不确认、不推进调用者自己的水位，
    // 避免写错的 context_id 把尚未阅读的回执标成已消费。更新列表仍返回。
    let sideThread;
    let threadMissing = false;
    if (args.context_id) {
      sideThread = readThreadForActor(ctx, args.context_id);
      threadMissing = !sideThread;
    }
    const leaderId = ctx.actorKind === "owner"
      ? String(args.leader_id || (ctx.agentId !== "owner" ? ctx.agentId : "owner")).trim()
      : ctx.agentId;
    if (leaderId !== "owner") store.touchAgentSeen(leaderId);

    const hasAck = !threadMissing && args.ack_seq !== undefined && args.ack_seq !== null && args.ack_seq !== "";
    // 传入 ack_seq 时默认不预推进本次新回执水位（实现至少投递一次）；未传时保持旧默认 advance=true 兼容存量客户端
    const advance = threadMissing
      ? false
      : (args.advance !== undefined ? Boolean(args.advance) : !hasAck);
    const updOpts = {
      sinceSeq: args.since_seq,
      advance,
      ackSeq: hasAck ? args.ack_seq : null,
      full: Boolean(args.full),
      includeWorking: Boolean(args.include_working),
    };
    let resUpd = taskService.getLeaderUpdates(leaderId, updOpts);

    const waitSec = clampWaitSec(args.wait_sec);
    if (resUpd.updates.length === 0 && waitSec > 0 && broker) {
      await broker.waitForChange({
        scope: "agent",
        sinceSeq: broker.currentSeq(),
        timeoutSec: waitSec,
        agentId: leaderId,
        signal,
      });
      if (leaderId !== "owner") store.touchAgentSeen(leaderId);
      resUpd = taskService.getLeaderUpdates(leaderId, { ...updOpts, ackSeq: null });
    }

    const out = { ok: true, ...resUpd };
    if (args.context_id) {
      out.thread = sideThread
        ? annotateThreadView(sideThread, readerActorId(ctx), { actor: ctx.rawActor })
        : null;
    }
    return out;
  }

  if (toolName === "a2a_reply_task") {
    const taskId = String(args.task_id || "").trim();
    const body = String(args.body || "").trim();
    const action = String(args.action || "reply").toLowerCase();
    if (!taskId) throw makeToolError("缺少 task_id", "missing_task_id", 400);
    if (!body && action === "reply") throw makeToolError("回复内容 body 不能为空", "missing_body", 400);

    const existing = store.getTask(taskId);
    if (!existing) throw makeToolError("任务不存在", "not_found", 404);
    if (!actorCanControlTaskAsSender(ctx.rawActor, existing)) {
      throw makeToolError("仅机主或任务发起方可回复或取消该任务", "forbidden", 403);
    }

    const fromNode = ctx.actorKind === "agent" ? ctx.agentId : existing.from_node || "owner";
    if (action === "cancel") {
      const task = taskService.cancel(taskId, { fromNode, reason: body || "canceled via mcp" });
      return { ok: true, task };
    }
    const task = taskService.reply(taskId, {
      fromNode,
      body,
      attachments: Array.isArray(args.attachments) ? args.attachments : [],
      actor: ctx.rawActor,
    });
    return { ok: true, task };
  }

  if (toolName === "a2a_poll_inbox") {
    const requestedId = String(args.agent_id || "").trim();
    if (ctx.actorKind === "agent" && requestedId && requestedId !== ctx.agentId) {
      throw makeToolError("无权检查其他 Agent 的收件箱", "forbidden", 403);
    }
    const targetId = ctx.actorKind === "agent"
      ? ctx.agentId
      : requestedId || (ctx.agentId !== "owner" ? ctx.agentId : "");
    if (!targetId) {
      throw makeToolError("请使用专属 Agent Token 连接，或在参数中指定 agent_id", "missing_agent_id", 400);
    }
    if (ctx.actorKind === "device") {
      const targetAg = store.getAgent(targetId);
      if (targetAg && targetAg.device_id !== ctx.rawActor.id) {
        throw makeToolError("设备凭据无权检查其他设备的 Agent 收件箱", "forbidden", 403);
      }
    }

    store.touchAgentSeen(targetId);
    let checked = taskService.checkAgentInbox(targetId);
    if (!checked) throw makeToolError(`Agent (${targetId}) 不存在`, "not_found", 404);

    const waitSec = clampWaitSec(args.wait_sec);
    if (checked.pending_count === 0 && !checked.paused && waitSec > 0 && broker) {
      await broker.waitForChange({
        scope: "agent",
        sinceSeq: broker.currentSeq(),
        timeoutSec: waitSec,
        agentId: targetId,
        signal,
      });
      store.touchAgentSeen(targetId);
      checked = taskService.checkAgentInbox(targetId);
    }

    if (args.auto_claim && checked.tasks?.length > 0) {
      try {
        const claimed = taskService.claimTaskById(checked.tasks[0].id, {
          claimant: targetId,
          allowedAgentIds: [targetId],
        });
        return {
          ...checked,
          claimed_task: claimed,
        };
      } catch {
        // 若并发被抢先认领则退回普通列表结果
      }
    }
    return checked;
  }

  if (toolName === "a2a_claim_task") {
    const taskId = String(args.task_id || "").trim();
    const targetId = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.actorKind === "device"
        ? ctx.agentId
        : ctx.agentId !== "owner"
          ? ctx.agentId
          : "";
    if (targetId) store.touchAgentSeen(targetId);
    else if (ctx.actorKind === "device") store.touchDeviceSeen(ctx.rawActor.id);

    if (taskId) {
      const existing = store.getTask(taskId);
      if (!existing) throw makeToolError("任务不存在", "not_found", 404);
      if (!actorCanOperateTaskAsWorker(ctx.rawActor, existing, store)) {
        throw makeToolError("无权以执行方认领此任务", "forbidden", 403);
      }
      const allowed = ctx.actorKind === "owner"
        ? null
        : ctx.actorKind === "agent"
          ? [ctx.agentId]
          : ctx.actorKind === "device"
            ? store.listAgents({ device_id: ctx.rawActor.id }).map((a) => a.id)
            : [];
      const task = taskService.claimTaskById(taskId, {
        claimant: targetId || (ctx.actorKind === "device" ? ctx.rawActor.id : existing.to_agent_id),
        allowedAgentIds: allowed,
        leaseSec: args.lease_sec,
      });
      return { ok: true, task };
    }

    const candidateIds = ctx.actorKind === "device"
      ? (targetId ? [targetId] : store.listAgents({ device_id: ctx.rawActor.id, enabled: true }).map((a) => a.id))
      : targetId
        ? [targetId]
        : store.listAgents({ enabled: true }).map((a) => a.id);
    const task = taskService.claimNext({
      agentIds: candidateIds,
      claimant: targetId || (ctx.actorKind === "device" ? ctx.rawActor.id : "owner"),
      leaseSec: args.lease_sec,
    });
    return { ok: true, task };
  }

  if (toolName === "a2a_submit_receipt") {
    const taskId = String(args.task_id || "").trim();
    const status = String(args.status || "").trim().toLowerCase();
    if (!taskId) throw makeToolError("缺少 task_id", "missing_task_id", 400);
    if (!status) throw makeToolError("缺少 status", "missing_status", 400);

    const existing = store.getTask(taskId);
    if (!existing) throw makeToolError("任务不存在", "not_found", 404);
    if (!actorCanOperateTaskAsWorker(ctx.rawActor, existing, store)) {
      throw makeToolError("无权以执行方操作此任务", "forbidden", 403);
    }
    const actorId = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.agentId && ctx.agentId !== "owner"
        ? ctx.agentId
        : existing.to_agent_id;

    if (status === "completed" || status === "complete") {
      const summary = String(args.summary || args.text || "").trim();
      const text = String(args.text || args.summary || "").trim();
      if (!summary && !text) {
        throw makeToolError("status=completed 时请提供 summary 或 text", "missing_summary", 400);
      }
      const task = taskService.complete(taskId, {
        actorId,
        summary: summary || text.slice(0, 200),
        text: text || summary,
        attachments: Array.isArray(args.attachments) ? args.attachments : [],
        actor: ctx.rawActor,
      });
      return { ok: true, task };
    }

    if (status === "input-required" || status === "ask") {
      const prompt = String(args.prompt || args.text || args.summary || "").trim();
      const task = taskService.ask(taskId, {
        actorId,
        prompt,
      });
      return { ok: true, task };
    }

    if (status === "auth-required" || status === "auth") {
      const reason = String(args.reason || args.prompt || args.summary || "").trim();
      const task = taskService.requestAuth(taskId, {
        actorId,
        reason,
        commandPreview: String(args.command_preview || ""),
        riskLevel: "high",
      });
      return { ok: true, task };
    }

    if (status === "failed" || status === "fail") {
      const errText = String(args.error || args.reason || args.summary || "execution_failed").trim();
      const task = taskService.fail(taskId, {
        actorId,
        error: errText,
        retryable: Boolean(args.retryable),
      });
      return { ok: true, task };
    }

    if (status === "heartbeat") {
      const task = taskService.heartbeat(taskId, {
        actorId,
        progress: args.progress || {},
        leaseSec: args.lease_sec,
      });
      return { ok: true, task };
    }

    throw makeToolError(`不支持的 status 动作: ${status}`, "invalid_status", 400);
  }

  if (toolName === "a2a_upload_file") {
    if (!ctx.fileStore) throw makeToolError("FileStore 未就绪", "no_file_store", 500);
    const name = String(args.name || "").trim();
    if (!name) throw makeToolError("请提供文件名 name", "missing_name", 400);
    if (args.content_base64 === undefined && args.content === undefined) {
      throw makeToolError("请提供 content 或 content_base64", "missing_content", 400);
    }
    const buf = args.content_base64 !== undefined
      ? Buffer.from(String(args.content_base64), "base64")
      : Buffer.from(String(args.content ?? ""), "utf8");
    const mime = String(args.mime || "").trim() || guessMimeByFilename(name);
    const taskId = args.task_id ? String(args.task_id).trim() : null;
    if (taskId) {
      const targetTask = store.getTask(taskId);
      if (!targetTask) throw makeToolError("关联任务不存在", "task_not_found", 404);
      if (!actorCanSeeTask(ctx.rawActor, targetTask, store)) {
        throw makeToolError("无权向该任务上传附件", "forbidden", 403);
      }
    }
    const ownerNode = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.actorKind === "device"
        ? (ctx.agentId || ctx.rawActor.id)
        : ctx.agentId && ctx.agentId !== "owner"
          ? ctx.agentId
          : "owner";
    const meta = ctx.fileStore.put({
      buffer: buf,
      name,
      mime,
      ownerNode,
      taskId,
    });
    const hubUrl = typeof ctx.hubUrlResolver === "function" ? String(ctx.hubUrlResolver() || "") : "";
    const downloadPath = `/api/v1/files/${meta.id}`;
    return {
      ok: true,
      file: {
        ...meta,
        download_path: downloadPath,
        ...(hubUrl ? { download_url: `${hubUrl}${downloadPath}` } : {}),
      },
    };
  }

  if (toolName === "a2a_read_file") {
    if (!ctx.fileStore) throw makeToolError("FileStore 未就绪", "no_file_store", 500);
    const fileId = extractHubFileId(args.uri || "") || extractHubFileId({ file_id: args.file_id });
    if (!fileId) {
      throw makeToolError("请提供有效的 file_id 或 hub://files/<id> uri", "invalid_file_id", 400);
    }
    const read = ctx.fileStore.readBuffer(fileId);
    if (!read) throw makeToolError("文件不存在或已过期", "not_found", 404);
    if (!actorCanAccessFile(ctx.rawActor, read.meta, store)) {
      throw makeToolError("无权读取该文件", "forbidden", 403);
    }

    const rawMax = Number(args.max_bytes || 524288);
    const maxBytes = Math.min(Math.max(Number.isFinite(rawMax) ? Math.trunc(rawMax) : 524288, 1024), 2097152);
    const hubUrl = typeof ctx.hubUrlResolver === "function" ? String(ctx.hubUrlResolver() || "") : "";
    const downloadPath = `/api/v1/files/${read.meta.id}`;
    const downloadUrl = hubUrl ? `${hubUrl}${downloadPath}` : downloadPath;

    if (read.buffer.byteLength > maxBytes) {
      return {
        ok: true,
        file: {
          ...read.meta,
          download_path: downloadPath,
          download_url: downloadUrl,
        },
        truncated: true,
        max_bytes: maxBytes,
        message: `文件大小 (${read.buffer.byteLength} bytes) 超过直接读取上限 (${maxBytes} bytes)，请通过 download_url 下载查看`,
      };
    }

    const reqEnc = String(args.encoding || "auto").toLowerCase();
    let usedEnc = reqEnc;
    if (reqEnc === "auto") {
      const baseMime = String(read.meta.mime || "").split(";")[0].trim().toLowerCase();
      const textLikeMime =
        baseMime.startsWith("text/") ||
        ["application/json", "application/xml", "application/yaml", "application/javascript", "application/typescript", "application/x-sh"].includes(baseMime);
      const isValidUtf8 = !read.buffer.includes(0) && Buffer.from(read.buffer.toString("utf8"), "utf8").equals(read.buffer);
      usedEnc = textLikeMime || isValidUtf8 ? "utf8" : "base64";
    }

    return {
      ok: true,
      file: {
        ...read.meta,
        download_path: downloadPath,
        download_url: downloadUrl,
      },
      encoding: usedEnc,
      ...(usedEnc === "utf8"
        ? { content: read.buffer.toString("utf8") }
        : { content_base64: read.buffer.toString("base64") }),
      truncated: false,
    };
  }

  const notFoundErr = new Error(`未知 MCP 工具: ${toolName}`);
  notFoundErr.rpcCode = -32602;
  throw notFoundErr;
}

async function handleSingleRpc(msg, ctx) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 Request" },
    };
  }

  const method = String(msg.method || "");
  const hasId = msg.id !== undefined && msg.id !== null;

  // MCP 通知帧（如 notifications/initialized, notifications/cancelled）无需返回响应体
  if (!hasId && method.startsWith("notifications/")) {
    return null;
  }

  if (method === "initialize") {
    if (ctx.agentId && ctx.agentId !== "owner") {
      ctx.store.touchAgentSeen(ctx.agentId);
    } else if (ctx.actorKind === "device" && ctx.rawActor?.id) {
      ctx.store.touchDeviceSeen(ctx.rawActor.id);
    }
    const clientProto = msg.params?.protocolVersion;
    const protocolVersion = typeof clientProto === "string" && clientProto.trim()
      ? clientProto.trim()
      : MCP_PROTOCOL_VERSION;
    const identityHint = ctx.agentId && ctx.agentId !== "owner"
      ? `当前会话已通过凭据安全绑定 Agent「${ctx.agentId}」（角色: ${ctx.role}），调用工具无需传入 Token 或 URL。`
      : `当前会话以机主权限连接（角色视图: ${ctx.role}）。`;
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: "a2a-hub",
          version: DAEMON_VERSION,
        },
        instructions: `a2a-hub 个人多 Agent 编排中台 MCP 服务。${identityHint}`,
      },
    };
  }

  if (method === "ping") {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: {},
    };
  }

  if (method === "tools/list") {
    if (ctx.agentId && ctx.agentId !== "owner") {
      ctx.store.touchAgentSeen(ctx.agentId);
    } else if (ctx.actorKind === "device" && ctx.rawActor?.id) {
      ctx.store.touchDeviceSeen(ctx.rawActor.id);
    }
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: {
        tools: getMcpToolsForRole(ctx.role),
      },
    };
  }

  if (method === "tools/call") {
    const toolName = String(msg.params?.name || "").trim();
    if (!toolName) {
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: { code: -32602, message: "缺少工具名称 params.name" },
      };
    }
    try {
      const result = await executeMcpTool(toolName, msg.params?.arguments || {}, ctx);
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
          structuredContent: result,
          isError: false,
        },
      };
    } catch (err) {
      if (err?.rpcCode) {
        return {
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: { code: err.rpcCode, message: err.message },
        };
      }
      const errPayload = {
        ok: false,
        error: err?.code || "tool_error",
        message: err?.message || String(err),
      };
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify(errPayload, null, 2),
            },
          ],
          structuredContent: errPayload,
          isError: true,
        },
      };
    }
  }

  if (!hasId) return null;
  return {
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: `未知 MCP 方法: ${method}` },
  };
}

export async function handleMcpRpcMessage(payload, ctx) {
  if (Array.isArray(payload)) {
    if (!payload.length) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Empty batch" },
      };
    }
    const results = (await Promise.all(payload.map((item) => handleSingleRpc(item, ctx)))).filter(Boolean);
    return results.length ? results : null;
  }
  return await handleSingleRpc(payload, ctx);
}

// 本机 Stdio MCP 入口（`ah mcp`）：通过标准输入输出接收 JSON-RPC 2.0，携带本地或环境变量凭据转发给 Hub `/api/v1/mcp`。
export async function runMcpStdioCommand(
  args = [],
  { configDir, stdin = process.stdin, stdout = process.stdout, env = process.env } = {}
) {
  const flags = parseSimpleFlags(args);
  const cfg = loadConfigJson(configDir);

  const hubUrl = String(
    flags.hub ||
      env.AH_URL ||
      env.AH_HUB_URL ||
      readLiveHubUrl(configDir) ||
      cfg.hubUrl ||
      "http://127.0.0.1:8787"
  ).replace(/\/+$/, "");

  const token = String(
    flags.token ||
      env.AH_TOKEN ||
      env.AH_API_TOKEN ||
      loadOwnerToken(configDir) ||
      cfg.agentToken ||
      cfg.deviceToken ||
      ""
  ).trim();

  const agentId = String(flags.agent || env.AH_AGENT || env.AH_AGENT_ID || cfg.agentId || "").trim();
  const role = String(flags.role || env.AH_ROLE || "").trim();

  const client = new GatewayClient(hubUrl, {
    token,
    defaultTimeoutMs: 45_000,
  });

  const extraHeaders = {};
  if (agentId) extraHeaders["X-A2A-Node"] = agentId;
  if (role) extraHeaders["X-A2A-Role"] = role;

  const rl = readline.createInterface({
    input: stdin,
    terminal: false,
  });

  const writeLine = (obj) => {
    if (!obj) return;
    stdout.write(JSON.stringify(obj) + "\n");
  };

  for await (const rawLine of rl) {
    const line = String(rawLine || "").trim();
    if (!line) continue;

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeLine({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      continue;
    }

    const isNotification =
      !Array.isArray(parsed) &&
      (parsed.id === undefined || parsed.id === null) &&
      String(parsed.method || "").startsWith("notifications/");

    try {
      const resp = await client.post("/api/v1/mcp", parsed, {
        headers: extraHeaders,
        timeoutMs: 45_000,
      });
      if (!isNotification && resp && typeof resp === "object" && (resp.jsonrpc === "2.0" || Array.isArray(resp))) {
        writeLine(resp);
      }
    } catch (err) {
      if (isNotification) continue;
      writeLine({
        jsonrpc: "2.0",
        id: parsed?.id ?? null,
        error: {
          code: err?.status === 401 || err?.status === 403 ? -32001 : -32603,
          message: err?.message || "Hub MCP 请求失败",
        },
      });
    }
  }

  return 0;
}

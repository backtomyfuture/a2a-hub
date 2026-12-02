// 兼容层：独立平台模板库已抽离至 src/templates/ 目录，本文件仅做无损重导出，
// 保持既有 import 路径（http-server.mjs、hub-runtime.mjs、测试等）零破坏。

export {
  DEFAULT_AGENT_TEMPLATES,
  resolveTemplateConnectMode,
  loadAgentTemplates,
  findTemplate,
  buildAgentMcpPrompt,
  buildAgentMcpOnboarding,
  buildControllerMcpOnboarding,
  buildAgentOnboardingPrompt,
  buildDeviceJoinCommands,
  buildDeviceJoinCommand,
} from "../templates/index.mjs";

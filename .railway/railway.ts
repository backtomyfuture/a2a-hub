import { defineRailway, project, service, volume } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "a2a-hub";
export default defineRailway(() => {
  // 卷名使用中性的 a2a-hub-data。
  // 警告：旧版曾使用 lobe-a2a-hub-volume。现网实例在 railway config apply 前，
  // 须先在 Railway 控制台将旧卷改名为 a2a-hub-data，或把数据迁到新卷，否则会挂上空卷。
  // 区域与容量请按自己的项目修改，但必须保留下方 /data 挂载。
  const data = volume("a2a-hub-data", { region: "us-west2", sizeMB: 5000 });
  const a2aHub = service("a2a-hub", {
    build: { buildEnvironment: "V3", builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    healthcheck: "/api/v1/health",
    healthcheckTimeout: 60,
    replicas: { "us-west2": 1 },
    networking: { privateNetworkEndpoint: "a2a-hub" },
    // Hub 的 SQLite 与密钥都在 /data，漏掉挂载声明会让 IaC 把数据卷摘掉
    volumeMounts: { "/data": data },
  });

  return project("a2a-hub", {
    variables: { managed: false },
    resources: [a2aHub, data],
  });
});

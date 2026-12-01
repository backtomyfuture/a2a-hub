# 社区部署参考

仓库**持续维护并随 CI 验证**的部署路径只有两条：

1. 本机一行安装：见根目录 [README.md](../../README.md) 的「5 分钟上手」。
2. 容器 / 云端中台：根目录 [`Dockerfile`](../../Dockerfile)，以及作者用于 7×24 托管的 [`.railway/railway.ts`](../../.railway/railway.ts)。

下面三份配置是社区参考，方便把同一个 `Dockerfile` 放到 Fly.io、Render 或 Zeabur 上。它们**不随本仓库的 CI 持续验证**，字段和平台控制台选项可能会过时。使用前请对照平台当前文档检查持久化盘、健康检查与环境变量，并自行负责升级。

推荐环境变量与启动命令与官方容器相同：

- 启动：`node bin/ah.mjs up --config /data --skip-skill`
- `PORT` / `AH_LISTEN=0.0.0.0:8787`
- `AH_API_TOKEN`（强随机机主口令）
- `AH_PUBLIC_URL`（公网 HTTPS 基址）
- `AH_TIMEZONE=Asia/Shanghai`（可选）
- `AH_NO_DEVICE=1`（镜像默认值：只跑中台，不在容器里挂空的本机执行池）
- **必须把持久化卷挂到 `/data`**，否则 SQLite 与密钥会随容器一起丢掉

## Render

参考配置：[render.yaml](render.yaml)

可按平台「Deploy to Render」导入仓库，或把这份 Blueprint 复制到自己的仓库根目录后再部署。它会创建 1GB 磁盘挂到 `/data`，并尝试生成 `AH_API_TOKEN`。

## Fly.io

参考配置：[fly.toml](fly.toml)

在已安装 `fly` CLI 的机器上，可把该文件复制到要部署的应用目录后执行 `fly launch --copy-config`。默认将卷 `a2a_hub_data` 挂到 `/data`，健康检查走 `GET /api/v1/health`。

## Zeabur

参考配置：[zeabur.json](zeabur.json)

在 Zeabur 导入 GitHub 仓库后，可按这份模板识别 Dockerfile、把 `/data` 作为数据目录，并填写 `AH_API_TOKEN`。

## Railway（官方路径，不在本目录）

Railway 配置在仓库根目录 [`.railway/railway.ts`](../../.railway/railway.ts)。默认数据卷名为中性的 `a2a-hub-data`。部署到自己的项目前，请按实际情况修改区域和容量，**务必保留 `/data` 的卷挂载声明**，并在服务变量里显式设置 `PORT=8787` 与 `AH_API_TOKEN`。若现网实例仍在使用旧卷名 `lobe-a2a-hub-volume`，请在 `railway config apply` 前先于 Railway 控制台把卷改名为 `a2a-hub-data`，或把数据迁到新卷，避免切出空卷。改动前先用 `railway config plan` 预览，避免把数据卷从服务上摘掉。

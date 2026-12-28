<div align="center">

<img src="docs/images/banner.svg" alt="a2a-hub — Zero-dependency, self-hosted multi-agent orchestration hub" width="840" />

<p>
  <a href="README.md"><strong>English</strong></a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://github.com/backtomyfuture/a2a-hub/actions/workflows/check.yml"><img src="https://github.com/backtomyfuture/a2a-hub/actions/workflows/check.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/backtomyfuture/a2a-hub/releases"><img src="https://img.shields.io/github/v/release/backtomyfuture/a2a-hub?include_prereleases&sort=semver" alt="GitHub Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933.svg" alt="Node.js >= 24" />
  <img src="https://img.shields.io/badge/Cloud%20Templates-16%20Presets-0ea5e9.svg" alt="16 Cloud Templates" />
</p>

<p>
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="docs/mcp.md">MCP &amp; Attachments</a> ·
  <a href="docs/cli.md">CLI Reference</a> ·
  <a href="docs/ecosystem.md">Ecosystem</a> ·
  <a href="docs/configuration.md">Configuration</a> ·
  <a href="SECURITY.md">Security</a>
</p>

</div>

**Cloud leaders plan and dispatch. Local CLIs execute. You approve critical steps.**

`a2a-hub` is a self-hosted, zero-dependency multi-agent orchestration hub built on Node.js >= 24 and SQLite WAL. Connect Claude Code, Cursor, Codex, Gemini, and remote workstations into one unified task board — no orchestration glue code, no inbound ports, and no external npm runtime dependencies.

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/console-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/console-light.png" />
    <img src="docs/images/console-light.png" alt="a2a-hub Web Console" width="100%" />
  </picture>
</div>

---

[Upgrading saved workflows](docs/workflow-upgrade.md)

## Why a2a-hub?

| Dimension | `a2a-hub` | Code-First Frameworks (LangGraph / CrewAI / AutoGen) |
| --- | --- | --- |
| **Setup** | One-line install + Web Console — zero orchestration code | Write Python/TS graphs, tool wrappers, and state reducers |
| **Runtime Dependencies** | **0 npm dependencies** (Node.js >= 24 + built-in `node:sqlite`) | Heavy SDK & dependency trees |
| **Local CLI Execution** | Auto-discovers **28+ CLIs** with concurrency pool & `--resume` | Custom subprocess plumbing required |
| **Cross-Machine Networking** | Pure outbound 40s HTTP long-poll — **zero inbound ports** | Requires VPN, SSH tunnels, or custom brokers |
| **Human-in-the-Loop Safety** | Owner-only `auth-required` gate (Console, one-time link, Feishu) | DIY approval endpoints and verification |
| **MCP Integration** | Native Streamable HTTP MCP (`/api/v1/mcp`) + **OAuth 2.1 PKCE** | External adapters or static bearer tokens |

---

## 5-Minute Quick Start

> **Zero prerequisites**: If Node.js >= 24 is missing, the installer downloads and SHA-256 verifies official Node 24 LTS into `~/.local/node` without root privileges.

### 1. Start the Hub

**macOS / Linux:**

```sh
curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh -s -- --hub
```

**Windows (PowerShell):**

```powershell
$env:AH_HUB="1"; irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex
```

**Docker (24/7 Cloud / Server):**

```sh
docker run -d --name a2a-hub -p 8787:8787 \
  -v a2a_hub_data:/data \
  -e AH_API_TOKEN="replace-with-a-strong-secret" \
  -e AH_PUBLIC_URL="https://hub.yourdomain.com" \
  ghcr.io/backtomyfuture/a2a-hub:latest
```

<details>
<summary>Build locally from source or deploy to Railway</summary>

```sh
git clone https://github.com/backtomyfuture/a2a-hub.git && cd a2a-hub
docker build -t a2a-hub .
# Or run directly without Docker:
node bin/ah.mjs up
```

Railway IaC config is in [`.railway/railway.ts`](.railway/railway.ts) (keeps `/data` volume mounted; set `PORT=8787` and `AH_API_TOKEN`). Community templates for Fly.io, Render, and Zeabur live in [`docs/community-deploy/`](docs/community-deploy/README.md).

</details>

### 2. Connect Your AI Tools (MCP OAuth 2.1)

Standalone and cloud MCP agents use the dedicated URL shown in the console: `https://<HUB_HOST>/api/v1/mcp/agents/<AGENT_ID>`. To let **Claude Code**, **Cursor**, or another client control the Hub temporarily, point it at the shared endpoint `https://<HUB_HOST>/api/v1/mcp`:

```sh
claude mcp add --transport http a2a-hub "https://<HUB_HOST>/api/v1/mcp"
```

Sign in on the OAuth 2.1 consent page with your owner password and choose **Auto-issue / reuse external controller**. Need public HTTPS for a home Hub? Run `ah expose tailscale --auto-token` or `ah expose cf https://hub.yourdomain.com --auto-token`.

### 3. Attach Computers & Dispatch

- **Add another computer**: Open **Add Agent / Computer → Attach a Computer** in the console to copy a single zero-prerequisite join command (or run `ah join <Hub URL>`).
- **Dispatch a task**: Send a task from the Web Console, via `ah task create`, or ask Claude Code / Cursor to call `a2a_dispatch_task` — fan out across local Codex, Claude Code, and cloud agents in parallel.

---

## Architecture

<div align="center">
  <img src="docs/images/topology-en.svg" alt="a2a-hub v2.0 Architecture &amp; Topology" width="100%" />
</div>

Single SQLite WAL database (14 tables + FTS5), `BEGIN IMMEDIATE` state transitions across the A2A 8-state lifecycle (`submitted`, `working`, `input-required`, `auth-required`, `completed`, `failed`, `canceled`, `rejected`), and outbound-only 40s HTTP long-polling. See [`docs/architecture.md`](docs/architecture.md) for the full design and [`docs/standard.md`](docs/standard.md) for the normative A2A spec.

---

## Core Capabilities

- **28+ Auto-Discovered Local CLIs**: Claude Code, Codex, Gemini, Cursor, OpenCode, Copilot, Amp, Droid, Grok, Qwen, Kimi, and more with a real concurrency pool (`maxConcurrent = 4` default) and per-`(context_id, worker_key)` `--resume` serialization. See [`docs/ecosystem.md`](docs/ecosystem.md).
- **16 Cloud & Desktop Presets**: 10 pure-MCP presets and 6 HTTP/CLI presets with single-track onboarding prompts.
- **19 Native MCP Tools + Attachments**: Role-filtered Streamable HTTP MCP with OAuth 2.1 PKCE, strict `outputSchema` validation, multi-leader watermark isolation, and `hub://files/<id>` end-to-end file attachments. See [`docs/mcp.md`](docs/mcp.md).
- **Zero-Token Scheduled Tasks**: Run recurring Hub-dispatched workflows or report external cron/bot runs (`ah schedule run` / `POST /api/v1/schedules/<id>/runs`) with failure/miss alerts.
- **Strict Security Boundaries**: Command/data separation rejects `command`/`cwd`/`env` injection (`HTTP 400`); workspace sandboxing enforces `realpath` containment; `auth-required` tasks require verified owner approval before execution. See [`SECURITY.md`](SECURITY.md).
- **Full CLI Control**: Manage hubs, devices, workers, approvals, and headless agent inboxes with `ah`. See [`docs/cli.md`](docs/cli.md).

---

## Documentation

| Document | Description |
| --- | --- |
| [`docs/architecture.md`](docs/architecture.md) | System layering, 14 SQLite tables, 40s long-poll, multi-leader isolation |
| [`docs/boundaries.md`](docs/boundaries.md) | Architectural boundaries, complexity rules, 6 admission questions & Phase 1 audits |
| [`docs/mcp.md`](docs/mcp.md) | 19 MCP tools, OAuth 2.1 + PKCE boundaries, `hub://files/<id>` attachments |
| [`docs/cli.md`](docs/cli.md) | Complete `ah` CLI quick reference, Tailscale/Cloudflare expose, 2×2 Skills |
| [`docs/ecosystem.md`](docs/ecosystem.md) | All 28+ local CLIs and 16 cloud/desktop single-track presets |
| [`docs/configuration.md`](docs/configuration.md) | `config.json`, `workers.json`, workspace roots, `app.env` notifiers |
| [`docs/standard.md`](docs/standard.md) | Normative A2A 8-state machine, append-only message log, REST API |
| [`SECURITY.md`](SECURITY.md) | Threat model, command/data separation, owner-only approval gating |
| [`CHANGELOG.md`](CHANGELOG.md) | Release history (pre-v2 history in [`HISTORY.md`](HISTORY.md)) |

---

## Roadmap

- **Multi-language Web Console UI** (English / Simplified Chinese switcher)
- **DAG workflows** for autonomous code review and research
- **Pluggable Approval & Alert Channels** (Slack, Discord, Telegram interactive approvals alongside Feishu & one-time links)

## Contributing

Contributions are welcome! Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) and our [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) before opening a pull request. Run the zero-dependency test suite locally:

```sh
node scripts/check-docs.mjs && npm test
```

## License

[MIT](LICENSE)

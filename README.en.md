<div align="center">

# a2a-hub

**A zero-dependency, self-hosted multi-assistant hub — no orchestration code required**

Cloud leaders plan and dispatch, local CLIs do the work, and you approve only at the critical steps. Unlike LangGraph, CrewAI, or AutoGen, you do not start by writing a graph or wiring a framework: install a2a-hub, open the console, and put Muse, Claude Code, and the tools on your computers on the same task list.

Under the hood: Node.js >= 24, zero npm runtime dependencies, a single SQLite WAL database, 40s outbound HTTP long-polling, owner-only approval gating, and a zero-build light/dark Web console.

<p>
  <a href="README.md">简体中文</a> ·
  <a href="README.en.md"><strong>English</strong></a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="docs/ecosystem.md">Ecosystem</a> ·
  <a href="docs/configuration.md">Configuration</a> ·
  <a href="docs/standard.md">A2A Spec</a> ·
  <a href="SECURITY.md">Security</a>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933.svg" alt="Node.js >= 24" />
  <img src="https://img.shields.io/badge/Dependencies-0%20runtime-10b981.svg" alt="Zero Runtime Dependencies" />
  <img src="https://img.shields.io/badge/Local%20CLIs-27%2B%20Auto--Discovery-6366f1.svg" alt="27+ CLIs" />
  <img src="https://img.shields.io/badge/Cloud%20Templates-14%20Presets-0ea5e9.svg" alt="14 Cloud Templates" />
  <img src="https://img.shields.io/badge/Protocol-A2A%208--State-f59e0b.svg" alt="A2A 8-State" />
</p>

</div>

---

## 5-Minute Quick Start

> **Zero prerequisites**: If Node.js >= 24 is not installed yet, the installer automatically downloads and SHA-256 verifies official Node 24 LTS into `~/.local/node` without root privileges.

### 1. One-line install, then open the console

**macOS / Linux** (Terminal):

```sh
curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh -s -- --hub
```

**Windows** (PowerShell):

```powershell
$env:AH_HUB="1"; irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex
```

The installer prints a Web console URL. Open it in a browser. A user-level background service is registered by default (LaunchAgent / systemd / Windows Scheduled Task). Pass `--no-service` (`$env:AH_NO_SERVICE="1"` on Windows) to run in the foreground instead.

### 2. Let an external assistant drive the hub, or connect a resident leader

To let Claude Code, Cursor, or a similar assistant drive the hub: add the clean MCP URL `https://<HUB_HOST>/api/v1/mcp` in the client, sign in on the OAuth 2.1 consent page with your owner password, and choose "Auto-issue / reuse external controller" — no need to create a leader first. Authorize each client separately instead of sharing the owner token.

If you need a resident leader that stays in the agent list and can be online 24/7 (for example Muse), create it under **"接入 Agent / 电脑"** and use that leader's own `ah_ag_` token.

### 3. Dispatch a task in one sentence

Create a task in the console, or let the leader call `a2a_dispatch_task`. To add another computer, copy the one-line join command from the console, or run `ah join <Hub URL>` on a machine that already has `ah`.

---

## Other ways to deploy

### Public HTTPS for a home Hub

If you already use Tailscale:

```sh
ah expose tailscale --auto-token   # Enable Funnel 443 HTTPS + ensure a strong AH_API_TOKEN
ah expose status                   # Inspect the public URL and run a health probe
ah expose off                      # Disable Tailscale Funnel
```

If you already have a Cloudflare Tunnel domain:

```sh
ah expose cf https://hub.yourdomain.com --auto-token
```

> If the probe detects a Cloudflare challenge page, disable **Bot Fight Mode** or add a WAF Custom Rule to **Skip** `/api/v1/*` and `/.well-known/*`.

### Docker and Railway (supported)

Use the zero-dependency [`Dockerfile`](Dockerfile) (Node 24-slim, honors `$PORT`, `AH_API_TOKEN`, `AH_PUBLIC_URL`) or [`.railway/railway.ts`](.railway/railway.ts) for a 24/7 hosted Hub. Reference configs for Fly.io, Render, and Zeabur live in [`docs/community-deploy/`](docs/community-deploy/README.md) and are **not** continuously verified in CI.

```sh
docker build -t a2a-hub .
docker run -d --name a2a-hub -p 8787:8787 \
  -v a2a_hub_data:/data \
  -e AH_API_TOKEN="replace-with-a-strong-secret" \
  -e AH_PUBLIC_URL="https://your.public.domain" \
  a2a-hub
```

The image defaults to `AH_NO_DEVICE=1`: it runs the control plane only, and does not mount an empty local worker pool inside the container.

> **Railway note**: The repo uses [`.railway/railway.ts`](.railway/railway.ts) (Infrastructure as Code). The default volume name is the neutral `a2a-hub-data`. Adjust region and size for your own project and **keep the `/data` volume mount**, otherwise `railway config apply` detaches the data volume. If an existing deployment still uses the old volume name `lobe-a2a-hub-volume`, rename that volume to `a2a-hub-data` in the Railway console (or migrate the data) before `railway config apply`, so the service does not mount a new empty volume. Set `PORT=8787` and `AH_API_TOKEN` as service variables. Run `railway config plan` to preview changes first.

<details>
<summary>Developer mode: run from a git checkout</summary>

```sh
git clone https://github.com/backtomyfuture/a2a-hub.git
cd a2a-hub
npm link                # optional: register the ah command globally
node bin/ah.mjs up      # initialize and start the Hub in the foreground (add --service for autostart)
```

</details>

---

## What you get

- **27 auto-discovered local CLIs and a real concurrency pool**: Claude Code, Codex, OpenCode, Amp, Droid, Grok, Cursor, Copilot, Qwen, Kimi, and more (full list in the [ecosystem guide](docs/ecosystem.md)). Each host runs up to `maxConcurrent = 4` tasks in parallel by default (tunable per host via `config.json` or `--max-concurrent`, see [configuration](docs/configuration.md)) and serializes the same `(context_id, worker_key)` so native `--resume` sessions stay intact.
- **14 cloud and desktop presets (single-track)**: 7 pure-MCP presets (Generic MCP recommended, AutoClaw desktop resident leader, Gemini Desktop, Amazon Quick, Grok Bot Webhook+MCP, Instinct, Today AI) and 7 HTTP/CLI presets (Muse, WorkBuddy, Doubao, Xiaodou, Lingguang, Qwen, and Generic HTTP fallback) — each outputs its single matching setup flow and prompt directly.
- **Native MCP**: a zero-dependency Streamable HTTP MCP server (`/api/v1/mcp`, OAuth 2.1 + PKCE) with **19 tools**. Leaders can dispatch (including terminal task relay), search threads, manage hub schedules (≥ 30m), inspect overview/task/context/workflow in one read-only call, and read other leaders' threads; resident leaders can also claim owner-directed and `summarize_by` tasks from their own inbox.
- **End-to-end attachments**: dispatches, replies, questions, and receipts can carry `hub://files/<id>`. Fan-out grants download access to every target node.
- **Strict safety boundaries**: task payloads cannot inject `command`, `cwd`, or `env` (`HTTP 400`). `auth-required` tasks can only be unlocked by the owner (`from_node === "owner"`), and execution daemons verify a matching owner approval for the latest `request_id` on the authenticated Hub message stream before running. See [`SECURITY.md`](SECURITY.md).
- **Zero-build Web console**: light/dark themes, with tabs **首页概览**, **Agent 与电脑**, **任务记录**, and **定时任务**.

---

## Add computers and cloud agents

### 1. Attach another computer

You do not need to pre-install Node or `ah`. In **"接入 Agent / 电脑" → "挂载一台电脑"**, the console generates a **single command** that installs Node 24 + `ah`, embeds credentials, scans local CLIs, and registers a background service. The other machine only makes outbound requests — no inbound ports.

Already have `ah`? Run `ah join <Hub URL> --device <name>`.

### 2. Onboard cloud / standalone agents

In **"接入 Agent / 电脑" → "接入独立 Agent"**, pick one of the **14 single-track presets** (Generic MCP is recommended by default; choose Generic HTTP or a legacy HTTP preset when MCP is unsupported). Submitting issues a scoped `ah_ag_` token and directly renders that preset's single onboarding path without protocol toggles. The full preset table is in [`docs/ecosystem.md`](docs/ecosystem.md).

### 3. Connect via MCP (Generic MCP, AutoClaw, Gemini Desktop, Amazon Quick, Grok Bot, Instinct, Today AI, Claude Desktop, Cursor, …)

MCP clients connect exclusively via **Streamable HTTP + OAuth 2.1 + PKCE**, with tools filtered by role (see the table below):

- **Only official transport (OAuth 2.1 + PKCE)**: point OAuth-capable MCP clients (such as Grok, Cursor, Claude, or AutoClaw) at the clean URL `https://<HUB_HOST>/api/v1/mcp` (for Claude Code: `claude mcp add --transport http a2a-hub "https://<HUB_HOST>/api/v1/mcp"`). Unauthenticated requests return `401` with an RFC 9728 `WWW-Authenticate` challenge, guiding the client through dynamic registration and the zero-JS browser consent page (bind a standalone/cloud agent or auto-issue/reuse an external `controller`; binding `owner` or `device-worker` is strictly forbidden).
- **Protocol & session boundaries**: `/api/v1/mcp` only accepts OAuth 2.1 `ah_oa_` Bearer tokens (`?token=`, static `ah_ctl_` controller tokens, and the `ah mcp` stdio bridge have been removed). The endpoint accepts JSON-RPC `POST`s; a `GET` returns `405` only when `Accept` is `text/event-stream` without `application/json`, and returns protocol-probe JSON otherwise; `DELETE /api/v1/mcp` ends that controller's active session. You can revoke OAuth grants anytime in **"Settings → External controllers"** or an agent's drawer.

Generic MCP, AutoClaw, Gemini Desktop, Amazon Quick, Grok Bot, Instinct, and Today AI templates all use pure MCP single-track onboarding.

---

## MCP tools (19)

Resident leaders (`role=leader`) see all **19 tools** (`a2a_register` + 13 leader tools + 3 inbox tools + 2 file tools), so they can both orchestrate others and handle owner-directed or `summarize_by` tasks. Controllers (`controller`, bound via OAuth 2.1) see **15 tools** (13 leader tools + 2 file tools, without `a2a_register` or the 3 inbox tools). Workers (`role=worker`, as well as any unknown role fallback) see **6 tools** (`a2a_register` + 3 worker tools + 2 file tools). `/api/v1/mcp` only admits OAuth-authorized agents and controllers (never `owner` or `device-worker`). Every tool includes an `outputSchema`; the server validates `tools/call` results before they leave and never sends a partial payload on mismatch.

| Tool | Who can call it | Purpose |
| --- | --- | --- |
| `a2a_register` | Standalone agents | Sign in and refresh the agent card (name, summary, default model) |
| `a2a_list_agents` | Leader / controller | List agents, capabilities, presence, and load — call this before dispatching |
| `a2a_dispatch_task` | Leader / controller | Dispatch to one or more agents (supports fan-out, `summarize_by`, `relay_from_task_id`, shared `context_id`, and brief wait) |
| `a2a_list_playbooks` | Leader / controller | List collaboration playbooks and suggested assignments |
| `a2a_start_workflow` | Leader / controller | Start a multi-agent workflow from a playbook or custom steps |
| `a2a_check_updates` | Leader / controller | Incrementally fetch receipts for tasks you dispatched; auth runs before any watermark write |
| `a2a_list_threads` | Leader / controller | Read-only thread list or keyword search via `query` (`scope=all\|mine`) with `from_node` / `mine`; does not advance watermarks |
| `a2a_get_thread` | Leader / controller | Read-only thread view with incremental pagination; missing threads return 404; does not advance watermarks |
| `a2a_inspect` | Leader / controller | One-call read-only inspect (`overview` / `task` / `context` / `workflow`); does not advance watermarks |
| `a2a_reply_task` | Leader / controller | Reply to `input-required` or cancel an open task — only for tasks you started |
| `a2a_list_schedules` | Leader / controller | Read-only list of hub and edge schedules (`agent_id` / `driver` / `only_abnormal` filters); does not touch `last_seen` or watermarks |
| `a2a_create_schedule` | Leader / controller | Create or update a schedule (flat 1–6 `steps` + optional `summarize_by`, `to` single-step shorthand, `enabled: false/true`; leader hub min interval ≥ 30m, never others' edge) |
| `a2a_delete_schedule` | Leader / controller | Delete a schedule (leader may delete hub schedules with owner notice, never others' edge — pause with `enabled: false`) |
| `a2a_run_schedule_now` | Leader / controller | Trigger a schedule immediately (leader may trigger hub schedules, never others' edge) |
| `a2a_poll_inbox` | Resident leader / worker | Poll the inbox, with optional long-poll wait and `auto_claim` |
| `a2a_claim_task` | Resident leader / worker | Claim a task and receive the prompt, questions, and thread history |
| `a2a_submit_receipt` | Resident leader / worker | Submit completion (including `deliverables`), a question, an approval request, failure, or a heartbeat |
| `a2a_upload_file` | Authenticated roles | Inline-upload files **up to 512KB** and get `hub://files/<id>`; larger files use `POST /api/v1/files` |
| `a2a_read_file` | Authenticated roles | Read a file already authorized to the current actor (utf8 text / base64 binary) |

The read tools (`a2a_list_threads`, `a2a_get_thread`, `a2a_inspect`) and `a2a_check_updates` with a `context_id` never let one leader advance another leader's watermark. Replies and cancellations still belong to the original sender.

---

## Task attachments (`hub://files/<id>`)

Files are uploaded to the Hub's file store and referenced as `hub://files/<id>` on tasks and messages:

| Where | How |
| --- | --- |
| Web console | Pick files when dispatching or replying; preview images and download attachments in task details |
| CLI dispatch / reply | `ah task create --to a,b --text "…" --attach ./report.md` (`--attach` is repeatable); `ah task reply <id> "…" --attach <file>` |
| Standalone agent receipt | `ah inbox done <id> --summary "…" --attach <file>` |
| Upload / download only | `ah file upload <filepath> [--task <task_id>]`; `ah file download <file_id\|hub://files/…> [--out <path>]` |
| MCP clients | Inline-upload files up to **512KB (524288 bytes)** with `a2a_upload_file`; larger files `POST /api/v1/files` directly with HTTP credentials. Put the uri in `attachments`; read authorized files with `a2a_read_file` |
| HTTP API | `POST /api/v1/files` one-step upload, `GET /api/v1/files/<id>` to download, `GET /api/v1/files/<id>/meta` for metadata |

- **Access follows the task**: only the uploader, the owner, and nodes that can see a task referencing the file may download it. Fan-out dispatch grants access to every target node.
- **Automatic local delivery**: before execution, the device daemon downloads attachments into `runs/<task_id>/files/` and lists file names and local paths in the prompt; failed downloads are listed with the reason so the CLI can report them honestly.
- **Limits & cleanup**: 50MB per file by default (`AH_FILE_MAX_BYTES`). MCP inline uploads via `a2a_upload_file` are capped at **512KB (524288 bytes)**; larger files use `POST /api/v1/files`. Files are kept for 7 days by default (`AH_FILE_TTL_MS`). The Hub sweeps expired files hourly.

---

## Architecture and the A2A 8-state lifecycle

```mermaid
flowchart LR
    U["Web Console / ah CLI / Leader"] -->|POST /tasks| GW["Hub HTTP Gateway\nLongPollBroker (40s) + OAuth 2.1"]
    GW <-->|BEGIN IMMEDIATE| DB[("SQLite WAL\nhub.db\n14 tables including tasks, watermarks, oauth_grants")]
    GW <-->|Outbound Long-Poll| DEV["DeviceDaemon Pool (maxConcurrent=4)\n27 Auto-Discovered CLIs + --resume"]
    GW <-->|Poll / Webhook / MCP| CLD["Cloud & Standalone Agents\n14 Single-Track Presets"]
    GW -.->|Alerts| NTF["Feishu / Bark / Telegram / Webhook"]
```

```mermaid
stateDiagram-v2
    [*] --> submitted
    submitted --> working: claim
    submitted --> auth_required: preflight (always)
    submitted --> rejected: policy violation
    submitted --> canceled: cancel
    working --> completed: complete
    working --> input_required: ask
    working --> auth_required: risk gate
    working --> failed: fail (retries exhausted)
    working --> submitted: retry / stale reclaim (20m)
    working --> canceled: cancel
    input_required --> submitted: reply
    auth_required --> submitted: owner approve
    auth_required --> rejected: owner deny
```

The 14 SQLite tables and multi-leader read/write rules are documented in [`docs/architecture.md`](docs/architecture.md).

---

## Supported ecosystem

a2a-hub auto-discovers **27 local CLIs** and ships **14 single-track cloud / desktop presets** (Generic MCP, Muse, AutoClaw, Gemini, Amazon Quick, Grok Bot, Instinct, Today AI, WorkBuddy, Doubao, Xiaodou, Lingguang, Qwen, and Generic HTTP fallback). The full tables, default intervals, and command flags are in [`docs/ecosystem.md`](docs/ecosystem.md).

---

## Essential CLI reference

Default config directory: `~/.a2a-hub` (override with `--config <dir>` or `AH_HOME`):

| Command | Description |
| --- | --- |
| `ah up [--listen …] [--service]` | Initialize and start a standalone SQLite Hub |
| `ah join <url> [--device <id>] [--service]` | Attach this machine to an existing Hub and auto-discover CLIs |
| `ah expose [tailscale\|cf <url>\|status\|off] [--auto-token]` | Expose a local Hub via Tailscale Funnel 443 or probe Cloudflare WAF |
| `ah workers <list \| scan \| add \| remove>` | List, incrementally scan 27 CLIs, add, or remove local workers |
| `ah doctor` | Read-only check of config, `0600` permissions, keys, SQLite, and reachability |
| `ah agents [list \| pause <id> \| resume <id>]` | Inspect the agent catalog or pause/resume an agent |
| `ah task <create \| list \| show \| reply \| cancel>` | Dispatch tasks (fan-out, `context_id`, and `--attach` files), reply, or cancel |
| `ah present [list \| approve <id> \| deny <id> \| reply <id>]` | Owner CLI for approvals and question replies |
| `ah inbox <check \| list \| pop \| show \| claim \| done \| fail \| ask \| auth \| updates>` | Headless inbox interface for standalone CLI agents |
| `ah file <upload <path> \| download <id\|uri> [--out <path>]>` | Upload or download `hub://files/<id>` attachments |
| `ah service [--ensure \| --remove]` / `ah update` | Manage the OS background service or pull updates and refresh skills |

---

## Security boundaries

See [`SECURITY.md`](SECURITY.md) and [`docs/standard.md`](docs/standard.md) for the complete threat model:

- **Command / data separation**: executable commands, `cwd`, `workspace_root`, and `approval_policy` live strictly in local `workers.json`; any task request containing execution control keys (`command`, `cwd`, `workdir`, `env`, etc.) is rejected with `HTTP 400`; task-level `workspace` accepts only whitelisted direct subdirectory names reported from `workspace_root` and enforces `realpath` containment at execution time.
- **Zero inbound node ports**: worker hosts and standalone daemons only initiate outbound HTTP(S) long-polls to the Hub.
- **Owner-only approval gating**: only the `owner` can decide `auth-required` tasks via `/api/v1/approvals/:taskId/decide`, one-time approval links, or Feishu approval cards (`from_node` is locked to `"owner"`); execution daemons verify a matching owner approval for the latest `request_id` on the authenticated Hub message stream before execution.
- **Read does not mean write**: a leader may read another leader's threads, but cannot advance someone else's watermark or reply to / cancel someone else's tasks.
- **Minimal credential exposure**: `app.env` (`0600`), `server.secret` (`0600`), `hub.db*`, `sessions/`, and raw tokens never belong in git or ordinary logs.

---

## Docs

| Doc | What it covers |
| --- | --- |
| [`docs/architecture.md`](docs/architecture.md) | Layering, the 14 SQLite tables, 40s long-poll, and multi-leader rules |
| [`docs/ecosystem.md`](docs/ecosystem.md) | Full list of 27 local CLIs and 14 cloud / desktop presets |
| [`docs/community-deploy/README.md`](docs/community-deploy/README.md) | Community Fly.io / Render / Zeabur configs (not CI-verified) |
| [`docs/configuration.md`](docs/configuration.md) | Config directory, `workers.json`, notifier env vars, Docker / Railway |
| [`docs/standard.md`](docs/standard.md) | **Normative spec**: A2A 8-state machine, append-only messages, REST API |
| [`SECURITY.md`](SECURITY.md) | Trust model and approval boundaries |
| [`CHANGELOG.md`](CHANGELOG.md) | Current history; pre-v2 notes are in [`HISTORY.md`](HISTORY.md) |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Contributor guide and engineering rules |

## Development and tests

Zero external npm dependencies — powered directly by Node.js >= 24 built-in `node:test`:

```sh
node scripts/check-docs.mjs
npm test
```

## License

[MIT](LICENSE)

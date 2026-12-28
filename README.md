<div align="center">

<img src="docs/images/banner.svg" alt="a2a-hub: talk to one AI, it puts all your other AIs to work" width="840" />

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
  <a href="#get-started-in-three-steps">Get started</a> ·
  <a href="#connect-your-ais-and-computers">Connect AIs and computers</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#for-developers">For developers</a>
</p>

</div>

**You have more AIs than ever, and each one needs its own window and its own instructions. a2a-hub connects them: tell one lead agent, such as Muse, what you want. It hands the work to the right AIs and computers, then brings you one result.**

<p align="center">
  <img src="docs/images/demo-en.gif" alt="Demo: Muse receives a Kyoto trip goal, hands work to Gemini, ChatGPT Dot and a home Mac mini, waits for approval before emailing, then returns the finished plan" width="100%" />
  <br />
  <sub>Real console, sample tasks, waiting time shortened.</sub>
</p>

## How it works

<p align="center">
  <img src="docs/images/how-it-works-en.svg" alt="You tell Muse your goal. Muse uses a2a-hub to hand jobs to cloud assistants and AI tools on your computers, then returns one result" width="100%" />
</p>

Things you can ask for:

- "Plan a 5-day Kyoto trip as a phone page. Ask me before emailing my family."
- "Compare these three blood pressure monitors and tell me which suits my parents."
- "Use my office PC to turn these 6 receipts into an expense sheet."

## Get started in three steps

### 1. Install it on a computer that stays on

Open Terminal (PowerShell on Windows), paste the matching line and press Enter. It installs anything that is missing and starts again whenever the computer does.

**macOS / Linux:**

```sh
curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh -s -- --hub
```

**Windows (PowerShell):**

```powershell
$env:AH_HUB="1"; irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex
```

### 2. Open the console

On that computer, open <http://127.0.0.1:8787/> in a browser and sign in with the owner token shown in the install window. AI command-line tools already on the computer, such as Claude Code and Codex, appear under **Agents & Devices**.

> The owner token is your admin password. Keep it safe and don't share it.

### 3. Add a lead agent and give it a task

> **Cloud AIs such as Muse must be able to reach your hub over the internet.** Install and sign in to [Tailscale](https://tailscale.com/download), run `ah expose tailscale --auto-token`, then generate the setup text. You can also [run the hub on a cloud server](#deploy-to-a-cloud-server). Skip this if you only use AIs on your own computers.

Click **Add Agent / Device**, pick Muse, then copy the generated text and send it to Muse. Once it shows as online, click **New Task**, select Muse, write your goal and tick **Let this Leader split tasks and wait for results**.

<p align="center">
  <img src="docs/images/connect-en.gif" alt="Demo: click Add Agent / Device, pick Muse, copy the generated setup text" width="100%" />
</p>

## Connect your AIs and computers

One page shows every assistant and computer, whether it is online, and what it is good at.

<p align="center">
  <img src="docs/images/agents-en.png" alt="Agents and Devices page with Muse, ChatGPT Dot, Gemini, Grok Bot and computers online" width="100%" />
</p>

| To connect | Do this |
| --- | --- |
| **A cloud AI**: Muse, Gemini, ChatGPT Dots, Grok, Qwen and more | Click **Add Agent / Device**, pick the platform, follow the prompts and send it the generated text |
| **Another computer**: Windows, Mac or Linux | Choose **Connect a Computer** and paste the generated command on that computer |
| **Claude Code or Cursor** to control the hub | Enter `https://<your-hub-address>/api/v1/mcp` and sign in on the page that opens |

There are 16 platform templates, and 28 local AI command-line tools are detected automatically. See the [full list](docs/ecosystem.md).

## Have it ask before important steps

Tasks that need your OK stop and appear under **Needs Your Attention**. You can approve or deny them from your phone.

<p align="center">
  <img src="docs/images/approve-en.png" alt="Two ways to approve on a phone: the console home page or a one-time link in a notification" width="640" />
</p>

> **AIs on your computers run without asking by default.** To be safer, open the agent's details and set **Approval policy** to "Ask before every run". This works for the computer running the hub. For other computers, change it in the local settings on that computer; see the [security guide](SECURITY.md). For phone alerts, set up notifications and one-time approval links in **Settings**. Feishu, Bark and Telegram are supported.

## Put repeat work on a schedule

Set a time under **Automations**. Each entry shows its last result and next run.

<p align="center">
  <img src="docs/images/automation-en.png" alt="Automations page with a daily news brief, flight price check and weekly photo backup" width="100%" />
</p>

## FAQ

**Does it cost anything?** a2a-hub is free and open source. The AIs you connect charge as they normally do.

**Where is my data?** Task records and files stay on the machine that runs your hub. Task content is sent to the AI doing the work and handled by that provider.

**What if a computer is off?** If the hub's computer is off, everything stops, so use one that stays on or a cloud server. Turning off any other computer only affects the AIs on it.

**Do I have to use Muse?** No. You can make another assistant the leader in its details, or skip the leader and send tasks straight to any AI.

**It won't connect. What now?** Run `ah doctor` on the computer to check the setup. If that doesn't help, [open an issue](https://github.com/backtomyfuture/a2a-hub/issues) and leave out any tokens.

---

## For developers

a2a-hub runs on Node.js >= 24 and a single SQLite file, with no npm runtime dependencies. Remote computers connect outward, so they need no inbound ports.

### Deploy to a cloud server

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

### Compared with code-first frameworks

| Dimension | `a2a-hub` | Code-First Frameworks (LangGraph / CrewAI / AutoGen) |
| --- | --- | --- |
| **Setup** | One-line install + Web Console — zero orchestration code | Write Python/TS graphs, tool wrappers, and state reducers |
| **Runtime Dependencies** | **0 npm dependencies** (Node.js >= 24 + built-in `node:sqlite`) | Heavy SDK & dependency trees |
| **Local CLI Execution** | Auto-discovers **28+ CLIs** with concurrency pool & `--resume` | Custom subprocess plumbing required |
| **Cross-Machine Networking** | Pure outbound 40s HTTP long-poll — **zero inbound ports** | Requires VPN, SSH tunnels, or custom brokers |
| **Human-in-the-Loop Safety** | Owner-only `auth-required` gate (Console, one-time link, Feishu) | DIY approval endpoints and verification |
| **MCP Integration** | Native Streamable HTTP MCP (`/api/v1/mcp`) + **OAuth 2.1 PKCE** | External adapters or static bearer tokens |

### Architecture

<div align="center">
  <img src="docs/images/topology-en.svg" alt="a2a-hub v2.0 Architecture &amp; Topology" width="100%" />
</div>

Single SQLite WAL database (14 tables + FTS5), `BEGIN IMMEDIATE` state transitions across the A2A 8-state lifecycle (`submitted`, `working`, `input-required`, `auth-required`, `completed`, `failed`, `canceled`, `rejected`), and outbound-only 40s HTTP long-polling. See [`docs/architecture.md`](docs/architecture.md) for the full design and [`docs/standard.md`](docs/standard.md) for the normative A2A spec.

### Core capabilities

- **28+ Auto-Discovered Local CLIs**: Claude Code, Codex, Gemini, Cursor, OpenCode, Copilot, Amp, Droid, Grok, Qwen, Kimi, and more with a real concurrency pool (`maxConcurrent = 4` default) and per-`(context_id, worker_key)` `--resume` serialization. See [`docs/ecosystem.md`](docs/ecosystem.md).
- **16 Cloud & Desktop Presets**: 9 pure-MCP presets and 7 HTTP/CLI presets with single-track onboarding prompts.
- **20 Native MCP Tools + Attachments**: Role-filtered Streamable HTTP MCP with OAuth 2.1 PKCE, strict `outputSchema` validation, multi-leader watermark isolation, and `hub://files/<id>` end-to-end file attachments. See [`docs/mcp.md`](docs/mcp.md).
- **Two MCP Addresses**: Standalone and cloud agents use the dedicated URL shown in the console, `https://<HUB_HOST>/api/v1/mcp/agents/<AGENT_ID>`. Claude Code, Cursor and other clients that control the Hub use the shared `https://<HUB_HOST>/api/v1/mcp`.
- **Zero-Token Scheduled Tasks**: Run recurring Hub-dispatched workflows or report external cron/bot runs (`ah schedule run` / `POST /api/v1/schedules/<id>/runs`) with failure/miss alerts.
- **Strict Security Boundaries**: Command/data separation rejects `command`/`cwd`/`env` injection (`HTTP 400`); workspace sandboxing enforces `realpath` containment; `auth-required` tasks require verified owner approval before execution. See [`SECURITY.md`](SECURITY.md).
- **Full CLI Control**: Manage hubs, devices, workers, approvals, and headless agent inboxes with `ah`. See [`docs/cli.md`](docs/cli.md).

### Documentation

| Document | Description |
| --- | --- |
| [`docs/architecture.md`](docs/architecture.md) | System layering, 14 SQLite tables, 40s long-poll, multi-leader isolation |
| [`docs/boundaries.md`](docs/boundaries.md) | Architectural boundaries, complexity rules, 6 admission questions & Phase 1 audits |
| [`docs/mcp.md`](docs/mcp.md) | 20 MCP tools, OAuth 2.1 + PKCE boundaries, `hub://files/<id>` attachments |
| [`docs/cli.md`](docs/cli.md) | Complete `ah` CLI quick reference, Tailscale/Cloudflare expose, 2×2 Skills |
| [`docs/ecosystem.md`](docs/ecosystem.md) | All 28+ local CLIs and 16 cloud/desktop single-track presets |
| [`docs/configuration.md`](docs/configuration.md) | `config.json`, `workers.json`, workspace roots, `app.env` notifiers |
| [`docs/standard.md`](docs/standard.md) | Normative A2A 8-state machine, append-only message log, REST API |
| [`SECURITY.md`](SECURITY.md) | Threat model, command/data separation, owner-only approval gating |
| [`CHANGELOG.md`](CHANGELOG.md) | Release history (pre-v2 history in [`HISTORY.md`](HISTORY.md)) |
| [`docs/workflow-upgrade.md`](docs/workflow-upgrade.md) | Upgrading saved workflows and step reviews |

## Contributing

Contributions are welcome! Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) and our [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) before opening a pull request. Run the zero-dependency test suite locally:

```sh
node scripts/check-docs.mjs && npm test
```

## License

[MIT](LICENSE)

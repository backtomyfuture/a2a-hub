<div align="center">

<img src="docs/images/banner.svg" alt="a2a-hub — Turn all your personal AI assistants into one coordinated team" width="840" />

<p>
  <a href="README.md"><strong>English</strong></a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://github.com/backtomyfuture/a2a-hub/actions/workflows/check.yml"><img src="https://github.com/backtomyfuture/a2a-hub/actions/workflows/check.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/backtomyfuture/a2a-hub/releases"><img src="https://img.shields.io/github/v/release/backtomyfuture/a2a-hub?include_prereleases&sort=semver" alt="GitHub Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933.svg" alt="Node.js >= 24" />
  <img src="https://img.shields.io/badge/Dependencies-0-10b981.svg" alt="Zero Runtime Dependencies" />
  <img src="https://img.shields.io/badge/Cloud%20Templates-17%20Presets-0ea5e9.svg" alt="17 Cloud Templates" />
</p>

<p>
  <a href="#3-minute-quick-start">Quick Start</a> ·
  <a href="#console-tour">Console Preview</a> ·
  <a href="#everyday-use-cases">Use Cases</a> ·
  <a href="docs/ecosystem.md">Ecosystem</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="SECURITY.md">Security</a>
</p>

</div>

### Turn all your personal AI assistants into one coordinated team

Chances are you already juggle several AI tools every day — **Muse, ChatGPT, Claude, Gemini, Grok, Doubao** in the cloud, plus **Claude Code, Codex, and Cursor** on your Mac or Windows PC. Getting them to collaborate usually means acting as a human copy-paste router between five different windows.

**`a2a-hub` is a zero-code, self-hosted personal switchboard for all your AI assistants.** Plug your cloud assistants and computers into one hub, pick **one lead assistant** (such as **Muse**, **AutoClaw**, or **Claude**) as your Chief of Staff, and talk to that single assistant. It delegates work in parallel, hands off long results automatically, runs scheduled routines, and pauses for **your 1-tap owner approval** before any sensitive action runs.

<div align="center">
  <img src="docs/images/demo-tour-en.gif" alt="a2a-hub Web Console interactive walkthrough: 1-tap approval, Muse multi-agent thread, unified roster, automations" width="100%" />
  <p><sub>Live console walkthrough: 1-tap owner approval on Home → Muse coordinating Grok, Claude Code &amp; Gemini in one thread → Cloud &amp; local roster → Scheduled automations</sub></p>
</div>

---

## How It Works in 3 Steps

No orchestration code, no server tinkering, and no inbound ports to open on your home router:

<div align="center">
  <img src="docs/images/how-it-works-en.svg" alt="How a2a-hub works in 3 steps: Talk to 1 Lead Assistant, Parallel Execution via Hub, 1 Thread and You Approve" width="100%" />
</div>

---

## Zero-Code Setup: Connect Any Assistant or Computer in 30 Seconds

Whether you're adding a cloud assistant (**17 built-in presets** including Muse, ChatGPT Dots, Grok, Gemini, AutoClaw, Doubao, and more) or attaching a Mac, Windows, or Linux computer, setup is a point-and-click copy-paste flow:

<div align="center">
  <img src="docs/images/demo-connect-en.gif" alt="a2a-hub zero-code onboarding: pick a cloud preset for instant MCP prompt, or generate a 1-line join command for any computer" width="100%" />
  <p><sub>Choose an assistant preset or connect a computer with one command. Manage tools and folders directly from the console.</sub></p>
</div>

---

## Console Tour

The built-in zero-build Web Console adapts to **Light & Dark themes** and includes a native **English / 简体中文 switcher** in the top bar.

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/console-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/console-light.png" />
    <img src="docs/images/console-light.png" alt="a2a-hub Web Console Home (Light &amp; Dark adaptive)" width="100%" />
  </picture>
  <p><sub>Calm single-column Home view (adapts automatically to GitHub Light / Dark mode): one-line status summary, prominent owner approval card, live progress, and recent completions</sub></p>
</div>

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/view-threads-en.png" alt="Multi-agent collaboration thread in Tasks view" width="100%" />
      <p align="center"><strong>Unified Multi-Agent Threads (Tasks)</strong><br /><sub>Muse coordinates Grok research + Claude Code on MacBook Pro + Gemini synthesis inside one clean timeline with live milestones and durations.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/view-agents-en.png" alt="Unified Agents and Devices roster" width="100%" />
      <p align="center"><strong>Cloud Assistants &amp; Computers (Agents &amp; Devices)</strong><br /><sub>See every cloud leader, worker, auto-discovered local CLI, and zero-token local shortcut across all your machines in one view.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/view-connect-en.png" alt="17 built-in platform presets onboarding modal" width="100%" />
      <p align="center"><strong>17 Built-In Platform Presets</strong><br /><sub>Choose a platform, give it a name, describe what it's good at in plain English, and get an instant onboarding guide — zero config files to hand-edit.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/view-automations-en.png" alt="Automations and scheduled check-ins view" width="100%" />
      <p align="center"><strong>Zero-Token Schedules &amp; Check-Ins (Automations)</strong><br /><sub>Run recurring multi-step workflows (morning briefings, Friday digests) or track self-managed agent heartbeats — silent when healthy, alerts only on issues.</sub></p>
    </td>
  </tr>
</table>

---

## Everyday Use Cases

| Scenario | Without a2a-hub | With a2a-hub |
| --- | --- | --- |
| **Research + code + write in one go** | Search in Grok → paste to Claude Code → paste to Gemini/Doubao to polish | Tell **Muse** your goal once; the hub fans out in parallel, auto-packages long handoffs as files, and lands the final draft in one thread |
| **Use your home Mac while away** | Clunky remote desktop or fragile SSH/port forwarding from your phone | Your Mac connects outbound-only; ask your cloud lead to dispatch to local Claude Code / Codex and get results back automatically |
| **Daily briefings & weekly summaries** | Manually checking feeds each morning and piecing together Friday updates | Set a multi-step Automation: Grok collects → Gemini/Doubao summarizes → delivered to Feishu / Bark / Telegram |
| **Safe automation for sensitive actions** | Either risk letting AI run unchecked or babysit every single step | Mark sensitive tools as `approval_policy: always` — AI prepares everything and pauses until **you** tap **Approve** in the console, one-time link, or Feishu card |

---

## 3-Minute Quick Start

> **Zero prerequisites**: Don't have Node.js >= 24 installed? The installer automatically downloads and SHA-256 verifies official Node 24 LTS into `~/.local/node` without root privileges or polluting your system.

### Step 1: Start Your Personal Hub (Pick One)

#### Option A: Try right on your own computer (fastest, 2 minutes)

**macOS / Linux (paste into Terminal):**

```sh
curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh -s -- --hub
```

**Windows (paste into PowerShell):**

```powershell
$env:AH_HUB="1"; irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex
```

Open the one-time sign-in link printed in the terminal. On the Hub computer, open local settings or run `ah ui` to grant access to tools and folders. No pairing is needed for this computer.

#### Option B: Always-on 24/7 Cloud Hub (Docker or Railway)

Want your phone and cloud Chief of Staff to keep working even when your laptop lid is closed? Run `a2a-hub` on a server or managed cloud:

```sh
docker run -d --name a2a-hub -p 8787:8787 \
  -v a2a_hub_data:/data \
  -e AH_API_TOKEN="replace-with-a-strong-secret" \
  -e AH_PUBLIC_URL="https://hub.yourdomain.com" \
  ghcr.io/backtomyfuture/a2a-hub:latest
```

<details>
<summary>More deployment options: Railway official template, public HTTPS for a home computer, build from source</summary>

- **Railway (Officially Maintained)**: IaC config lives in [`.railway/railway.ts`](.railway/railway.ts) (keeps `/data` volume mounted; set `PORT=8787` and `AH_API_TOKEN`).
- **Instant Public HTTPS for a Home Hub**: Run `ah expose tailscale --auto-token` (Tailscale Funnel) or `ah expose cf https://hub.yourdomain.com --auto-token` (Cloudflare Tunnel) — no static IP or router port forwarding needed.
- **Community Deploy Templates**: Fly.io, Render, and Zeabur references live in [`docs/community-deploy/`](docs/community-deploy/README.md).
- **Run from Source**:
  ```sh
  git clone https://github.com/backtomyfuture/a2a-hub.git && cd a2a-hub
  node bin/ah.mjs up
  ```

</details>
> **Upgrading?** Stop the Hub and back up the configuration directory. Upgrade and restart the Hub before updating connected computers. Old device credentials will expire—open each computer card or Device Details in the console and click **Reconnect** to run the one-time onboarding command. To roll back, stop the Hub and restore the full backup.

### Step 2: Plug In Your AI Assistants & Computers

1. **Choose your leader.** Use **Add Agent / Device** to connect a compatible assistant such as Dot, Grok Bots or Muse. Assign the Leader role to the assistant you want to dispatch work.
2. **Connect another computer.** Open **Connect a Computer** and copy the single one-time command (`macOS / Linux`, `Windows`, or `Send to AI Assistant`). Paste and run it on the target computer—it installs the CLI if needed, connects to `~/.a2a-hub`, discovers local AI CLI tools, and starts the background service automatically. To reconnect an existing computer, click **Reconnect** on its card or in Device Details.
3. **Control the Hub directly from Claude Code or Cursor (optional)**:
   ```sh
   claude mcp add --transport http a2a-hub "https://<HUB_HOST>/api/v1/mcp"
   ```
   Sign in on the OAuth 2.1 consent page with your owner password and choose **Auto-issue / reuse external controller**. (Standalone/cloud MCP agents use their dedicated URL `/api/v1/mcp/agents/<AGENT_ID>` from the console.)

### Step 3: Start Orchestrating

- **Delegate to your Chief of Staff**: Give Muse, AutoClaw, or Claude Code your goal in plain English, handle approvals or follow-ups on **Home**, and review parallel steps & final deliverables in **Tasks**.
- **Dispatch directly anytime**: Click **New Task** in the console to send tasks to one or multiple agents in parallel, or open **Automations** for scheduled briefings and webhook triggers.

---

## Why a2a-hub?

| Dimension | `a2a-hub` | Code-First Frameworks (LangGraph / CrewAI / AutoGen) |
| --- | --- | --- |
| **Setup & Accessibility** | One-line install + zero-build Web Console — **zero orchestration code** | Write Python/TS graphs, tool wrappers, and state reducers |
| **Runtime Dependencies** | **0 npm dependencies** (Node.js >= 24 + built-in `node:sqlite`) | Heavy SDK & dependency trees |
| **Reuse Your Existing AIs** | Connects **17 cloud/desktop presets** + **28+ local CLIs** you already pay for | Usually requires separate API keys and custom adapters |
| **Cross-Machine Networking** | Pure outbound 40s HTTP long-poll — **zero inbound ports** | Requires VPN, SSH tunnels, or custom message brokers |
| **Human-in-the-Loop Safety** | Command/data isolation + owner-only `auth-required` gate (Console, one-time link, Feishu) | DIY approval endpoints and verification |
| **Native MCP Integration** | Built-in Streamable HTTP MCP (20 tools) + **OAuth 2.1 PKCE** + MCP Events wakeup | External adapters or static bearer tokens |

---

## Architecture & Core Capabilities (For Developers & Architects)

> **First architectural principle: Give intelligence to Agents; give determinism to the Hub.** (See full charter in [`docs/boundaries.md`](docs/boundaries.md))

<div align="center">
  <img src="docs/images/topology-en.svg" alt="a2a-hub v2.0 Architecture &amp; Multi-Node Orchestration Topology" width="100%" />
</div>

- **Single-File Deterministic Core**: Node.js >= 24 ESM with **0 external npm runtime dependencies**, single SQLite WAL database (15 tables + FTS5 full-text search), and `BEGIN IMMEDIATE` state transitions across the A2A 8-state lifecycle (`submitted`, `working`, `input-required`, `auth-required`, `completed`, `failed`, `canceled`, `rejected`).
- **28+ Auto-Discovered Local CLIs & Concurrency Pool**: Claude Code, Codex, Gemini, Cursor, T3 Code, OpenCode, Copilot, Amp, Droid, Grok, Qwen, Kimi, and more with a real concurrency pool (`maxConcurrent = 4` default), per-`(context_id, worker_key)` `--resume` serialization, live mid-run steering, and optional Git Worktree isolation. See [`docs/ecosystem.md`](docs/ecosystem.md).
- **17 Cloud & Desktop Single-Track Presets**: 9 pure-MCP presets (including real-time MCP Events for ChatGPT Dots) and 8 HTTP/CLI presets (including self-healing cloud VM for Muse and group-bell wakeup for Doubao).
- **20 Native MCP Tools + End-to-End Attachments**: Streamable HTTP + OAuth 2.1 PKCE, strict role-based filtering and `outputSchema` validation, per-`actor_id` multi-leader watermark isolation, `hub://files/<id>` file relay, and automatic `.md` handoff packaging for outputs over 6,000 chars. See [`docs/mcp.md`](docs/mcp.md).
- **Multi-Step DAG Workflows & Dual-Mode Automations**: Parallel fan-out with `summarize_by` synthesis, `depends_on` DAG orchestration, scheduled workflows, webhook event triggers, self-managed agent check-ins, and tiered alerts via Feishu / Bark / Telegram / Webhooks.
- **Strict Security Boundaries**: Command/data separation rejects `command`/`cwd`/`env` injection (`HTTP 400`); workspace sandboxing enforces `realpath` containment; script shortcuts run with `shell: false` and binary approval gating; `auth-required` tasks require verified owner approval before execution. See [`SECURITY.md`](SECURITY.md).

---

## Documentation

| Document | Description |
| --- | --- |
| [`docs/ecosystem.md`](docs/ecosystem.md) | All 28+ local CLIs and 17 cloud/desktop single-track presets |
| [`docs/architecture.md`](docs/architecture.md) | System layering, SQLite tables, 40s long-poll, multi-leader isolation |
| [`docs/boundaries.md`](docs/boundaries.md) | Architectural boundaries, complexity rules & 6 admission questions |
| [`docs/mcp.md`](docs/mcp.md) | MCP tools reference, OAuth 2.1 + PKCE boundaries, `hub://files/<id>` attachments |
| [`docs/cli.md`](docs/cli.md) | Complete `ah` CLI quick reference, Tailscale/Cloudflare expose, 2×2 Skills |
| [`docs/configuration.md`](docs/configuration.md) | `config.json`, `workers.json`, workspace roots, `app.env` notifiers |
| [`docs/standard.md`](docs/standard.md) | Normative A2A 8-state machine, append-only message log, REST API |
| [`docs/workflow-upgrade.md`](docs/workflow-upgrade.md) | Upgrading legacy saved playbooks & step confirmation workflows |
| [`docs/data-migration.md`](docs/data-migration.md) | Console online data migration (export, import, hot reload, and recovery) |
| [`SECURITY.md`](SECURITY.md) | Threat model, command/data separation, owner-only approval gating |
| [`CHANGELOG.md`](CHANGELOG.md) | Release history (pre-v2 history in [`HISTORY.md`](HISTORY.md)) |

---

## Roadmap

- **More Interactive Mobile Approval Channels**: Expand native button approvals to Telegram, Slack, and Discord alongside the Web Console, one-time links, and Feishu cards.
- **Even Frictionless First-Run Onboarding**: Guided "try your first multi-agent task" walkthroughs for non-technical users.
- **Deeper Native Steering & Runtime Observability**: Continued polish for native Codex / Claude Code / T3 Code mid-run steering, transcript milestones, and capability discovery.

## Contributing

Contributions are welcome! Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) and our [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) before opening a pull request. Run the zero-dependency checks and test suite locally:

```sh
node scripts/check-docs.mjs && npm test
```

## Service resource boundaries

Set `AH_FILE_QUOTA_BYTES` to a positive integer in `app.env` or the startup environment to limit total attachment bytes. Unset preserves existing behavior; the per-file limit still applies. Deletion and expiry cleanup free space. Run one Hub writer per database. Recovery only removes marked, uncommitted writes once the writer is known to have stopped. If both configuration sources set limits or outbound policies, the stricter setting wins for each.

`AH_OUTBOUND_POLICY` accepts `default` (existing behavior), `off` (disable service outbound requests), or `public-https` (public HTTPS on port 443 only, without redirects or URL fragments). Feishu approval WebSocket connections are unavailable in restricted modes. The policy covers Hub notifications, webhooks, MCP Events and scheduled HTTP preflight checks, including manual runs. It does not control network access by device tools or Mac-side iMessage reminders. Grant-controlled paired devices disable iMessage reminders. Restart after changing these settings.

## License

[MIT](LICENSE)

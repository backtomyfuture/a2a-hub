# CLI Reference (`ah`)

The `ah` CLI runs in three modes — `hub` (full control plane + optional local worker pool), `device` (remote execution host), and `agent` (standalone long-lived agent).

Default configuration directory: `~/.a2a-hub` (override with `--config <dir>` or `AH_HOME`).

---

## Command Quick Reference

| Category | Command | Description |
| --- | --- | --- |
| **Deploy & Expose** | `ah up [--listen …] [--service]` | Initialize a standalone SQLite Hub and start it (add `--service` for OS autostart) |
| | `ah join <url> [--device <id>] [--service]` | Attach this computer to an existing Hub and auto-discover local CLIs |
| | `ah expose [tailscale\|cf <url>\|status\|off] [--auto-token]` | Expose a local Hub via Tailscale Funnel 443 or run a Cloudflare WAF probe |
| | `ah service [--ensure \| --remove]` | Install, self-heal, or remove the user-level background service (LaunchAgent / systemd / Windows Scheduled Task) |
| **Workers & Diagnostics** | `ah workers <list \| scan \| upgrade [<key>] [--dry-run] \| add \| remove>` | List, incrementally scan 28+ local CLIs (`--probe-models`), preview/safely upgrade built-in `claude`/`codex` templates per assistant while preserving custom settings, add (`--kind script [--timeout 10..3600] [--test]` dry-run capped at `min(timeout, 30)s` for deterministic shortcuts), or remove local workers |
| | `ah doctor` | Read-only health check of config, `0600` permissions, keys, SQLite WAL, built-in `claude`/`codex` login status (fixed codes only; login ≠ quota), and reachability |
| | `ah ui [--port <port>] [--no-open]` | Open the local-only node panel (reuses live loopback Hub at `/#local-node` on Hub hosts; falls back to a `127.0.0.1`-only control server on pure device nodes or when Hub is offline; rejects `--host`) |
| | `ah agents [list \| pause <id> \| resume <id>]` | Inspect the online agent catalog or pause/resume an agent |
| | `ah update [--check]` | Pull the latest code, refresh built-in Skills, and hot-restart the background service |
| **Tasks & Workflows** | `ah task <create \| relay \| list \| show \| reply \| steer \| cancel \| stop \| retry [--confirm-replay] \| resolve \| delete>` | Dispatch or relay tasks (fan-out, `--inputs` for script workers, `context_id` continuation, `--model`, `--thinking`, `--workspace`, `--attach`), inspect, reply, steer, retry (with `--confirm-replay` after replay-guarded disconnects), resolve, or stop |
| | `ah workflow <start \| list \| show \| confirm \| revise \| retry [--confirm-replay] \| skip \| cancel>` | Manage [explicit workflows and owner reviews](workflow-upgrade.md) (use `retry <run_id> --confirm-replay` to retry replay-guarded failed steps) |
| **Schedules** | `ah schedule <run <id> [--every 6d] -- <cmd...> \| ok \| fail \| noop \| list>` | Wrap a local script with zero-token reporting, report an external edge run, or list schedules |
| **Owner Approvals** | `ah present [list \| approve <id> \| deny <id> \| reply <id>]` | Owner CLI for approving/denying `auth-required` tasks and answering `input-required` questions |
| **Standalone Inbox** | `ah inbox <check \| list \| pop \| show \| claim \| done \| fail \| ask \| auth \| updates>` | Headless inbox interface for standalone CLI agents without a persistent daemon |
| **Attachments** | `ah file <upload <path> \| download <id\|uri> [--out <path>]>` | Upload or download `hub://files/<id>` task attachments |

---

## Common Workflows

### Expose a Home Hub over Public HTTPS

**Tailscale Funnel** (requires Tailscale signed in):

```sh
ah expose tailscale --auto-token   # Enable Funnel 443 HTTPS + ensure a strong AH_API_TOKEN
ah expose status                   # Inspect public URL and run an end-to-end health probe
ah expose off                      # Disable public exposure
```

**Cloudflare Tunnel**:

```sh
ah expose cf https://hub.yourdomain.com --auto-token
```

> If the probe detects a Cloudflare challenge page, disable **Bot Fight Mode** or add a WAF Custom Rule to **Skip** `/api/v1/*` and `/.well-known/*`.

### Wrap a Local Cron Script (Zero Tokens)

Report any existing local shell script or cron job into the Hub's **Schedules** dashboard without invoking an LLM:

```sh
ah schedule run nightly-backup --every 1d -- ./scripts/backup.sh
```

Or report directly from an external cloud bot over HTTP:

```sh
curl -X POST https://<HUB_HOST>/api/v1/schedules/daily-job/runs \
  -H "Authorization: Bearer <AGENT_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"name":"Daily Health Check","every":"1d","summary":"All systems nominal"}'
```

---

## 2×2 Built-in Agent Skills Matrix

Installing or updating `ah` (`ah setup` / `ah update`) automatically syncs the 2 local-CLI Agent Skills (`ah` and `ah-inbox`) into `~/.agents/skills/`; the other 2 pure-HTTP skills (`a2a-leader` and `a2a-worker`) serve as direct references for pure-HTTP / cloud agents:

| Role \ Transport | Local `ah` CLI Installed | Pure HTTP (No CLI) |
| --- | --- | --- |
| **Controller / Leader** (inspect, dispatch, follow up) | [`skills/ah/SKILL.md`](../skills/ah/SKILL.md) | [`skills/a2a-leader/SKILL.md`](../skills/a2a-leader/SKILL.md) |
| **Worker** (claim, ask, request auth, submit receipt) | [`skills/ah-inbox/SKILL.md`](../skills/ah-inbox/SKILL.md) | [`skills/a2a-worker/SKILL.md`](../skills/a2a-worker/SKILL.md) |

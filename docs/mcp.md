# MCP Reference & Task Attachments

`a2a-hub` includes a zero-dependency **Streamable HTTP MCP** server at `/api/v1/mcp` (JSON-RPC 2.0, protocol version `2025-06-18`) protected by **OAuth 2.1 + PKCE**.

---

## Connecting via MCP (OAuth 2.1 + PKCE)

Standalone and cloud MCP agents use a dedicated per-agent URL from the console:

```
https://<HUB_HOST>/api/v1/mcp/agents/<AGENT_ID>
```

External controllers such as **Claude Code**, **Claude Desktop**, or **Cursor** still use the shared endpoint:

```
https://<HUB_HOST>/api/v1/mcp
```

For example, in **Claude Code**:

```sh
claude mcp add --transport http a2a-hub "https://<HUB_HOST>/api/v1/mcp"
```

### Protocol & Session Boundaries

- **OAuth 2.1 + PKCE only**: Unauthenticated requests to `/api/v1/mcp` receive `HTTP 401` with an RFC 9728 `WWW-Authenticate` challenge, guiding the client through metadata discovery, dynamic client registration, and the zero-JS browser consent page.
- **Role binding**: On the consent page, sign in with your owner password and either bind an existing standalone/cloud agent or choose **Auto-issue / reuse external controller** (`controller`). Binding `owner` or `device-worker` to OAuth is strictly forbidden.
- **Token boundary**: `/api/v1/mcp` exclusively accepts OAuth 2.1 `ah_oa_` Bearer access tokens (legacy `?token=` query params, static `ah_ctl_` tokens, and the `ah mcp` stdio bridge have been removed).
- **HTTP methods**:
  - `POST /api/v1/mcp` handles JSON-RPC 2.0 requests.
  - `GET /api/v1/mcp` returns `405 Method Not Allowed` only when `Accept` requests `text/event-stream` without `application/json`; otherwise it returns a protocol-probe JSON payload.
  - `DELETE /api/v1/mcp` terminates the active controller session.
- **Revocation**: Revoke any OAuth grant immediately in the Web Console under **Settings → MCP Access (已授权的客户端)** or inside an agent's detail drawer.

> All 9 pure-MCP presets (Generic MCP, ChatGPT Dots, AutoClaw, Gemini Desktop, Amazon Quick, Grok Bot, Grok Build, Instinct, and Today AI) use this single-track MCP onboarding flow.

### Dedicated per-agent MCP URLs

Every MCP agent defaults to its own URL so a second assistant on the same client account does not reuse the first login. Existing connections on the shared URL keep working. No database migration or extra service is required.

1. Open the agent’s **MCP Setup Guide** and copy the dedicated URL, for example `https://<HUB_HOST>/api/v1/mcp/agents/research`.
2. Add a new server in your client with a distinct name such as `a2a-research`. Enable it only for that agent’s automations.
3. Check the agent name, ID and role before approving. If the client omits the OAuth `resource` parameter, select the matching agent manually. External controllers use the shared URL.
4. If the wrong account was connected, revoke the corresponding grant under **Authorized MCP Connections** and reconnect. Revoking a grant also invalidates its use on the shared URL.

The Hub checks the token’s agent ID on every dedicated connection. A different agent or controller gets `403 mcp_agent_mismatch`. The matching token also works on the shared URL. Discovery, token exchange and refresh use the same issuer for all agents. See the [protocol reference](standard.md) for the endpoint rules.

Client credential caching varies. A client that shares credentials across all URLs on one host may still reuse its first login.

### Grok Build setup

Create one Grok Build agent per cloud environment, such as `gb-macos` or `gb-win`. Leave the webhook fields blank for now. Connect the dedicated MCP URL, approve the matching identity, then paste the setup prompt into Grok Build. Select the repository and OS for the Webhook Automation. After saving, paste the Webhook URL and **Copy auth header** value directly into the agent’s connection settings in the Hub and test the connection. Keep both values out of chat and logs. A test event should exit quietly without creating a branch or PR.

---

## Role-Based Tool Filtering & `outputSchema`

The MCP tool list is filtered strictly by authenticated role:

| Role | Tools Visible | Composition |
| --- | --- | --- |
| **Resident Leader** (`role=leader`) | **20 tools** | `a2a_register` + 12 leader tools + 4 worker/inbox tools + `a2a_schedule_checkin` + 2 file tools |
| **External Controller** (`controller`, OAuth 2.1) | **14 tools** | 12 leader tools + 2 file tools (no `a2a_register`, inbox/report, or check-in tools) |
| **Worker** (`role=worker`) | **11 tools** | `a2a_register` + 4 worker tools + `a2a_schedule_checkin` + 3 slim self-managed schedule tools + 2 file tools |
| **Unknown role fallback** | **7 tools** | `a2a_register` + 4 worker tools + 2 file tools (no schedule tools) |

Every tool declares a strict `outputSchema` and semantic annotations. The server validates every `tools/call` response before sending it and never returns partial or malformed payloads on mismatch.

---

## MCP Tools Reference (20 Tools)

| Tool | Allowed Roles | Purpose |
| --- | --- | --- |
| `a2a_register` | Standalone agents | Sign in and refresh the agent card (name, summary, default model) |
| `a2a_list_agents` | Leader / Controller | List all agents, capabilities, online presence, and current load — call before dispatching |
| `a2a_dispatch_task` | Leader / Controller | Dispatch to one or more agents (parallel fan-out, `inputs` for script workers, `summarize_by` + optional `summarize_workspace`, `relay_from_task_id` terminal relay, shared `context_id`, `claim_token` / `triggered_by_activity_id` / `notify_on_complete`, `coordinator.{max_proactive_wakes,wake_policy,wake_on_failure}`, and brief wait) |
| `a2a_start_workflow` | Leader / Controller | Start a workflow with `goal_text` and explicit [steps](workflow-upgrade.md) |
| `a2a_check_updates` | Leader / Controller | Incrementally fetch receipts for tasks you dispatched; auth runs before any watermark write |
| `a2a_list_threads` | Leader / Controller | Read-only thread list or full-text search via `query` (`scope=all\|mine`) with `from_node` / `mine`; never advances watermarks |
| `a2a_get_thread` | Leader / Controller | Read-only thread view with incremental cursor pagination; missing threads return `404`; never advances watermarks |
| `a2a_inspect` | Leader / Controller | Single-call read-only inspection (`overview` / `task` / `context` / `workflow`); never advances watermarks |
| `a2a_reply_task` | Leader / Controller | Reply to `input-required`, send non-destructive mid-execution `instruct` (`action="instruct"`), or cancel an open task — restricted to tasks you initiated |
| `a2a_list_schedules` | Leader / Controller | Read-only list of all `hub` and `edge` schedules (`agent_id` / `driver` / `only_abnormal` filters); does not touch `last_seen` or watermarks |
| `a2a_create_schedule` | Leader / Controller | Create or update a schedule (1–6 `steps` + optional `summarize_by` / `summarize_workspace`, single-step `to`/`inputs` shorthand, `notify_mode` (`errors_only`\|`always`\|`receipt`\|`rule`), `enabled: false/true`; leader hub interval ≥ 30m; cannot modify others' `edge` schedules) |
| `a2a_delete_schedule` | Leader / Controller | Delete a schedule (leader may delete `hub` schedules with owner audit alert; cannot delete others' `edge` schedules — pause with `enabled: false`) |
| `a2a_run_schedule_now` | Leader / Controller | Trigger a schedule immediately (leader may trigger `hub` schedules; cannot trigger others' `edge` schedules) |
| `a2a_schedule_checkin` | Resident Leader / Worker | Report a check-in (`ok` / `fail` / `noop`) for the agent's own self-managed `edge` schedule |
| `a2a_poll_inbox` | Resident Leader / Worker | Poll the agent's inbox with optional long-poll wait and `auto_claim` |
| `a2a_claim_task` | Resident Leader / Worker | Claim and lock a task, returning the prompt, follow-up questions, and thread history |
| `a2a_submit_receipt` | Resident Leader / Worker | Submit completion (including `deliverables`), a question (`input-required`), an approval request (`auth-required`), failure, or a lease heartbeat |
| `a2a_report` | Resident Leader / Worker | Report an in-progress activity (`progress` or `finding`, ≤ 2000 chars) with optional evidence, `dedupe_key`, and `ack_instruction_ids`, receiving unacked `pending_instructions`; `finding` on an active coordinator subtask schedules fixed-window mid-execution evaluation |
| `a2a_upload_file` | Authenticated roles | Inline-upload files **up to 512 KB (524,288 bytes)** and return `hub://files/<id>`; larger files use `POST /api/v1/files` |
| `a2a_read_file` | Authenticated roles | Read an attachment already authorized to the current actor (UTF-8 text or base64 binary) |

### Multi-Leader Watermark Isolation

Read-only tools (`a2a_list_threads`, `a2a_get_thread`, `a2a_inspect`) and `a2a_check_updates` scoped to a `context_id` are isolated per `actor_id`. One leader can inspect another leader's threads, but can never advance another leader's watermark or reply to / cancel someone else's tasks.

### MCP Events (Live Webhook Doorbells)

OAuth-bound standalone and cloud agents can subscribe to zero-payload webhook doorbells via `events/list`, `events/subscribe`, and `events/unsubscribe`:

| Event | Allowed Roles | Trigger & Next Step |
| --- | --- | --- |
| `inbox.task_ready` | Standalone/cloud `worker` and `leader` | Fires when claimable tasks exist in the agent's inbox; call `a2a_poll_inbox({ "auto_claim": true })`. |
| `leader.updates_ready` | Standalone/cloud `leader` only (`-32024 leader_required` for others) | Fires when tasks dispatched by this leader have pending terminal or blocked (`input-required` / `auth-required`) updates (excluding `edge_cron`, self-cancels, `working`, heartbeats, and normal coordinator subtask terminal states); call `a2a_check_updates` (passing previous `next_seq` as `ack_seq` is recommended). |

External controllers (`controller`) and device workers (`device-worker`) are excluded from both events. Health attribution, timers, and Challenge verification keys are isolated per event; `isAgentEventReachable` only counts `inbox.task_ready`.

---

## Task Attachments (`hub://files/<id>`)

Files are uploaded to the Hub's local blob store (`<configDir>/files/blobs`) and referenced as `hub://files/<id>` across tasks, replies, questions, and receipts.

| Surface | Usage |
| --- | --- |
| **Web Console** | Pick files when dispatching or replying; preview images and download attachments in task details |
| **CLI Dispatch / Reply** | `ah task create --to a,b --text "…" --attach ./report.md` (`--attach` is repeatable); `ah task reply <id> "…" --attach <file>` |
| **Standalone Agent Receipt** | `ah inbox done <id> --summary "…" --attach <file>` |
| **Standalone Upload / Download** | `ah file upload <filepath> [--task <task_id>]`; `ah file download <file_id\|hub://files/…> [--out <path>]` |
| **MCP Clients** | Inline-upload up to **512 KB (524,288 bytes)** with `a2a_upload_file`; larger files use `POST /api/v1/files` directly. Pass the returned URI in `attachments`, and read authorized files via `a2a_read_file` |
| **HTTP API** | `POST /api/v1/files` one-step upload · `GET /api/v1/files/<id>` download · `GET /api/v1/files/<id>/meta` metadata |

### Security, Delivery & Retention

- **Access follows the task**: Only the uploader, the owner, and nodes participating in a task that references the file can download it. Multi-node fan-out automatically grants download access to every target node.
- **Automatic local delivery**: Before executing a task, `DeviceDaemon` downloads all referenced attachments into `runs/<task_id>/files/` and lists their filenames and local paths in the prompt. Any download failure is surfaced explicitly so the CLI can report it accurately.
- **Limits & cleanup**: Default single-file limit is **50 MB** (`AH_FILE_MAX_BYTES`). MCP inline uploads via `a2a_upload_file` are capped at **512 KB (524,288 bytes)**; oversized requests return an explicit error pointing to `POST /api/v1/files`. Files expire after **7 days** by default (`AH_FILE_TTL_MS`) and are swept hourly by the Hub.

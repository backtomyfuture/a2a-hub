// SQLite 建表 DDL、索引与版本迁移。
// 表结构（15 张）在此维护；迁移逻辑从 HubStore 构造过程抽到此处，语义原样保留。

export const CURRENT_SCHEMA_VERSION = 8;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  platform          TEXT NOT NULL DEFAULT '',
  os_info           TEXT NOT NULL DEFAULT '',
  transport         TEXT NOT NULL DEFAULT 'longpoll',
  poll_interval_min INTEGER NOT NULL DEFAULT 5,
  max_concurrent    INTEGER NOT NULL DEFAULT 4,
  summary           TEXT NOT NULL DEFAULT '',
  note              TEXT NOT NULL DEFAULT '',
  token_hash        TEXT,
  token_prefix      TEXT NOT NULL DEFAULT '',
  enabled           INTEGER NOT NULL DEFAULT 1,
  last_seen_at      INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL,
  device_id         TEXT REFERENCES devices(id) ON DELETE CASCADE,
  worker_key        TEXT NOT NULL DEFAULT '',
  name              TEXT NOT NULL,
  role              TEXT NOT NULL DEFAULT 'worker',
  platform          TEXT NOT NULL DEFAULT 'generic',
  summary           TEXT NOT NULL DEFAULT '',
  note              TEXT NOT NULL DEFAULT '',
  skills_json       TEXT NOT NULL DEFAULT '[]',
  tools_json        TEXT NOT NULL DEFAULT '[]',
  models_json       TEXT NOT NULL DEFAULT '[]',
  capabilities_reported INTEGER NOT NULL DEFAULT 0,
  model_catalog_json TEXT NOT NULL DEFAULT '[]',
  runtime_modes_json TEXT NOT NULL DEFAULT '[]',
  constraints_json  TEXT NOT NULL DEFAULT '[]',
  default_model     TEXT NOT NULL DEFAULT '',
  detected_model    TEXT NOT NULL DEFAULT '',
  default_thinking  TEXT NOT NULL DEFAULT '',
  thinking_levels_json TEXT NOT NULL DEFAULT '[]',
  workspaces_json   TEXT NOT NULL DEFAULT '[]',
  approval_policy   TEXT NOT NULL DEFAULT 'never',
  transport         TEXT NOT NULL DEFAULT 'poll',
  poll_interval_min INTEGER NOT NULL DEFAULT 5,
  webhook_url       TEXT NOT NULL DEFAULT '',
  webhook_secret    TEXT NOT NULL DEFAULT '',
  webhook_header    TEXT NOT NULL DEFAULT 'X-A2A-Signature',
  token_hash        TEXT,
  token_prefix      TEXT NOT NULL DEFAULT '',
  metadata_json     TEXT NOT NULL DEFAULT '{}',
  enabled           INTEGER NOT NULL DEFAULT 1,
  last_seen_at      INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id                TEXT PRIMARY KEY,
  context_id        TEXT NOT NULL,
  parent_task_id    TEXT,
  run_id            TEXT,
  step_index        INTEGER,
  from_node         TEXT NOT NULL,
  to_agent_id       TEXT NOT NULL,
  title             TEXT NOT NULL DEFAULT '',
  input_text        TEXT NOT NULL DEFAULT '',
  params_json       TEXT NOT NULL DEFAULT '{}',
  attachments_json  TEXT NOT NULL DEFAULT '[]',
  model             TEXT NOT NULL DEFAULT '',
  thinking_level    TEXT NOT NULL DEFAULT '',
  workspace         TEXT NOT NULL DEFAULT '',
  state             TEXT NOT NULL,
  priority          INTEGER NOT NULL DEFAULT 5,
  source            TEXT NOT NULL DEFAULT 'direct',
  schedule_id       TEXT,
  progress_json     TEXT NOT NULL DEFAULT '{}',
  receipt_json      TEXT,
  error_message     TEXT,
  retry_count       INTEGER NOT NULL DEFAULT 0,
  max_retries       INTEGER NOT NULL DEFAULT 2,
  timeout_sec       INTEGER NOT NULL DEFAULT 600,
  claimed_by        TEXT,
  claimed_at        INTEGER,
  lease_until       INTEGER,
  claim_token       TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  completed_at      INTEGER,
  resolved_at       INTEGER,
  changed_seq       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS playbooks (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  icon        TEXT NOT NULL DEFAULT '',
  category    TEXT NOT NULL DEFAULT 'general',
  description TEXT NOT NULL DEFAULT '',
  builtin     INTEGER NOT NULL DEFAULT 0,
  steps_json  TEXT NOT NULL DEFAULT '[]',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_runs (
  id                 TEXT PRIMARY KEY,
  context_id         TEXT NOT NULL,
  schedule_id        TEXT,
  playbook_id        TEXT,
  playbook_name      TEXT NOT NULL DEFAULT '',
  from_node          TEXT NOT NULL DEFAULT 'owner',
  title              TEXT NOT NULL DEFAULT '',
  goal_text          TEXT NOT NULL DEFAULT '',
  attachments_json   TEXT NOT NULL DEFAULT '[]',
  status             TEXT NOT NULL DEFAULT 'running',
  current_step_index INTEGER NOT NULL DEFAULT 0,
  steps_json         TEXT NOT NULL DEFAULT '[]',
  step_states_json   TEXT NOT NULL DEFAULT '[]',
  final_summary      TEXT NOT NULL DEFAULT '',
  error_message      TEXT,
  notify_audit_json  TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  completed_at       INTEGER
);

CREATE TABLE IF NOT EXISTS messages (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id           TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  context_id        TEXT NOT NULL,
  from_node         TEXT NOT NULL,
  kind              TEXT NOT NULL,
  body              TEXT NOT NULL DEFAULT '',
  data_json         TEXT NOT NULL DEFAULT '{}',
  attachments_json  TEXT NOT NULL DEFAULT '[]',
  signature         TEXT,
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_activities (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id             TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  root_task_id        TEXT NOT NULL,
  context_id          TEXT NOT NULL,
  actor_id            TEXT NOT NULL,
  claim_token         TEXT NOT NULL DEFAULT '',
  kind                TEXT NOT NULL CHECK (kind IN ('progress', 'finding', 'system')),
  body                TEXT NOT NULL,
  evidence_json       TEXT NOT NULL DEFAULT '[]',
  dedupe_key          TEXT NOT NULL DEFAULT '',
  consumed_by_turn_id TEXT DEFAULT NULL,
  consumed_at         TEXT DEFAULT NULL,
  created_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedules (
  id                  TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  name                TEXT NOT NULL,
  driver              TEXT NOT NULL DEFAULT 'edge',
  cron_expr           TEXT NOT NULL DEFAULT '',
  interval_min        INTEGER NOT NULL DEFAULT 60,
  timezone            TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  grace_sec           INTEGER,
  summary             TEXT NOT NULL DEFAULT '',
  task_template_json  TEXT NOT NULL DEFAULT '{}',
  context_mode        TEXT NOT NULL DEFAULT 'per_run',
  pinned_context_id   TEXT,
  overlap_policy      TEXT NOT NULL DEFAULT 'skip',
  misfire_policy      TEXT NOT NULL DEFAULT 'fire_once',
  triggerable         INTEGER NOT NULL DEFAULT 0,
  next_run_at         INTEGER,
  last_tick_at        INTEGER,
  last_run_at         INTEGER,
  last_duration_ms    INTEGER,
  last_outcome        TEXT,
  last_task_id        TEXT,
  alerted_missed_at   INTEGER,
  recent_ticks_json   TEXT NOT NULL DEFAULT '[]',
  enabled             INTEGER NOT NULL DEFAULT 1,
  created_by          TEXT NOT NULL DEFAULT 'owner',
  updated_by          TEXT NOT NULL DEFAULT 'owner',
  created_at          INTEGER,
  updated_at          INTEGER,
  PRIMARY KEY (agent_id, id)
);

CREATE TABLE IF NOT EXISTS idempotency (
  scope             TEXT NOT NULL,
  token_key         TEXT NOT NULL,
  result_json       TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  PRIMARY KEY (scope, token_key)
);

CREATE TABLE IF NOT EXISTS watermarks (
  actor_id          TEXT PRIMARY KEY,
  last_seq          INTEGER NOT NULL DEFAULT 0,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  mime              TEXT NOT NULL,
  size              INTEGER NOT NULL,
  sha256            TEXT NOT NULL,
  owner_node        TEXT NOT NULL DEFAULT '',
  created_at        INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS file_links (
  file_id           TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  task_id           TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  context_id        TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  PRIMARY KEY (file_id, task_id)
);

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id                  TEXT PRIMARY KEY,
  client_name                TEXT NOT NULL DEFAULT '',
  redirect_uris_json         TEXT NOT NULL DEFAULT '[]',
  grant_types_json           TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]',
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  created_at                 INTEGER NOT NULL,
  last_used_at               INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_grants (
  id                       TEXT PRIMARY KEY,
  client_id                TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  client_name              TEXT NOT NULL DEFAULT '',
  actor_id                 TEXT NOT NULL,
  scope                    TEXT NOT NULL DEFAULT 'mcp',
  access_token_hash        TEXT,
  access_token_expires_at  INTEGER,
  refresh_token_hash       TEXT,
  refresh_token_expires_at INTEGER,
  prev_refresh_token_hash  TEXT,
  prev_grace_until         INTEGER,
  revoked_at               INTEGER,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL,
  last_used_at             INTEGER
);

CREATE INDEX IF NOT EXISTS idx_devices_token ON devices(token_hash);
CREATE INDEX IF NOT EXISTS idx_agents_device ON agents(device_id);
CREATE INDEX IF NOT EXISTS idx_agents_token ON agents(token_hash);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_access ON oauth_grants(access_token_hash);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_refresh ON oauth_grants(refresh_token_hash);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_prev_refresh ON oauth_grants(prev_refresh_token_hash);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_actor ON oauth_grants(actor_id);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_client ON oauth_grants(client_id);
CREATE INDEX IF NOT EXISTS idx_tasks_to_state ON tasks(to_agent_id, state, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_context ON tasks(context_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_from_seq ON tasks(from_node, changed_seq);
CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state, lease_until);
CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id, id ASC);
CREATE INDEX IF NOT EXISTS idx_messages_task_kind ON messages(task_id, kind, id ASC);
CREATE INDEX IF NOT EXISTS idx_messages_ctx ON messages(context_id, id ASC);
CREATE INDEX IF NOT EXISTS idx_files_expires ON files(expires_at);
CREATE INDEX IF NOT EXISTS idx_files_sha_name ON files(sha256, name);
CREATE INDEX IF NOT EXISTS idx_file_links_task ON file_links(task_id);
CREATE INDEX IF NOT EXISTS idx_file_links_context ON file_links(context_id);
CREATE INDEX IF NOT EXISTS idx_tasks_schedule ON tasks(to_agent_id, schedule_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_ctx_updated ON tasks(context_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id, source) WHERE parent_task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_schedule_recent ON tasks(schedule_id, created_at DESC) WHERE schedule_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_state_updated ON tasks(state, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_state_completed ON tasks(state, completed_at DESC) WHERE state = 'completed';
CREATE INDEX IF NOT EXISTS idx_tasks_coord_source ON tasks(source, state) WHERE source IN ('coordinator', 'coordinator_wakeup');
CREATE INDEX IF NOT EXISTS idx_tasks_from_source_state ON tasks(from_node, source, state);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_context ON workflow_runs(context_id);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_status ON workflow_runs(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_updated ON workflow_runs(updated_at DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency(created_at);
CREATE INDEX IF NOT EXISTS idx_activities_root_id ON task_activities(root_task_id, id);
CREATE INDEX IF NOT EXISTS idx_activities_task_id ON task_activities(task_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_activities_task_dedupe
  ON task_activities(task_id, dedupe_key) WHERE dedupe_key <> '';
`;

const SCHEDULE_MIGRATION_COLUMNS = [
  ["driver", "TEXT NOT NULL DEFAULT 'edge'"],
  ["timezone", "TEXT NOT NULL DEFAULT 'Asia/Shanghai'"],
  ["grace_sec", "INTEGER"],
  ["task_template_json", "TEXT NOT NULL DEFAULT '{}'"],
  ["context_mode", "TEXT NOT NULL DEFAULT 'per_run'"],
  ["pinned_context_id", "TEXT"],
  ["overlap_policy", "TEXT NOT NULL DEFAULT 'skip'"],
  ["misfire_policy", "TEXT NOT NULL DEFAULT 'fire_once'"],
  ["triggerable", "INTEGER NOT NULL DEFAULT 0"],
  ["next_run_at", "INTEGER"],
  ["last_tick_at", "INTEGER"],
  ["last_duration_ms", "INTEGER"],
  ["last_outcome", "TEXT"],
  ["last_task_id", "TEXT"],
  ["alerted_missed_at", "INTEGER"],
  ["recent_ticks_json", "TEXT NOT NULL DEFAULT '[]'"],
  ["created_by", "TEXT NOT NULL DEFAULT 'owner'"],
  ["updated_by", "TEXT NOT NULL DEFAULT 'owner'"],
  ["created_at", "INTEGER"],
  ["updated_at", "INTEGER"],
];

export function applyAgentMigrations(db) {
  const cols = new Set(
    db.prepare("PRAGMA table_info(agents)").all().map((c) => String(c.name))
  );
  if (!cols.has("detected_model")) {
    db.exec("ALTER TABLE agents ADD COLUMN detected_model TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.has("default_thinking")) {
    db.exec("ALTER TABLE agents ADD COLUMN default_thinking TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.has("thinking_levels_json")) {
    db.exec("ALTER TABLE agents ADD COLUMN thinking_levels_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!cols.has("capabilities_reported")) {
    db.exec("ALTER TABLE agents ADD COLUMN capabilities_reported INTEGER NOT NULL DEFAULT 0");
  }
  if (!cols.has("model_catalog_json")) {
    db.exec("ALTER TABLE agents ADD COLUMN model_catalog_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!cols.has("runtime_modes_json")) {
    db.exec("ALTER TABLE agents ADD COLUMN runtime_modes_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!cols.has("constraints_json")) {
    db.exec("ALTER TABLE agents ADD COLUMN constraints_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!cols.has("workspaces_json")) {
    db.exec("ALTER TABLE agents ADD COLUMN workspaces_json TEXT NOT NULL DEFAULT '[]'");
  }
}

export function applyTaskMigrations(db) {
  const cols = new Set(
    db.prepare("PRAGMA table_info(tasks)").all().map((c) => String(c.name))
  );
  if (!cols.has("resolved_at")) {
    const now = Date.now();
    const cutoff24h = now - 24 * 3600 * 1000;
    db.exec("ALTER TABLE tasks ADD COLUMN resolved_at INTEGER");
    // 老库首次升级平滑回填：24 小时以前的陈年历史失败自动标为已处理，
    // 避免升级后线程页挂满旧红标，同时保留近 24 小时内的故障以便机主处置。
    db.prepare(`
      UPDATE tasks
      SET resolved_at = ?
      WHERE state IN ('failed', 'rejected') AND resolved_at IS NULL AND updated_at < ?
    `).run(now, cutoff24h);
  }
  if (!cols.has("run_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN run_id TEXT");
  }
  if (!cols.has("step_index")) {
    db.exec("ALTER TABLE tasks ADD COLUMN step_index INTEGER");
  }
  if (!cols.has("thinking_level")) {
    db.exec("ALTER TABLE tasks ADD COLUMN thinking_level TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.has("claim_token")) {
    db.exec("ALTER TABLE tasks ADD COLUMN claim_token TEXT");
  }
  if (!cols.has("workspace")) {
    db.exec("ALTER TABLE tasks ADD COLUMN workspace TEXT NOT NULL DEFAULT ''");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(run_id, step_index, created_at ASC)");
  // 定时任务查询统一由 SCHEMA_SQL 中的部分索引 idx_tasks_schedule_recent (WHERE schedule_id IS NOT NULL) 覆盖，避免全表冗余索引写放大
}

export function applyWorkflowRunMigrations(db) {
  const cols = new Set(
    db.prepare("PRAGMA table_info(workflow_runs)").all().map((c) => String(c.name))
  );
  if (!cols.has("schedule_id")) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN schedule_id TEXT");
  }
  if (!cols.has("notify_audit_json")) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN notify_audit_json TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_workflow_runs_schedule ON workflow_runs(schedule_id, created_at DESC)");
}

const SCHEDULE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS schedules (
  id                  TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  name                TEXT NOT NULL,
  driver              TEXT NOT NULL DEFAULT 'edge',
  cron_expr           TEXT NOT NULL DEFAULT '',
  interval_min        INTEGER NOT NULL DEFAULT 60,
  timezone            TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  grace_sec           INTEGER,
  summary             TEXT NOT NULL DEFAULT '',
  task_template_json  TEXT NOT NULL DEFAULT '{}',
  context_mode        TEXT NOT NULL DEFAULT 'per_run',
  pinned_context_id   TEXT,
  overlap_policy      TEXT NOT NULL DEFAULT 'skip',
  misfire_policy      TEXT NOT NULL DEFAULT 'fire_once',
  triggerable         INTEGER NOT NULL DEFAULT 0,
  next_run_at         INTEGER,
  last_tick_at        INTEGER,
  last_run_at         INTEGER,
  last_duration_ms    INTEGER,
  last_outcome        TEXT,
  last_task_id        TEXT,
  alerted_missed_at   INTEGER,
  recent_ticks_json   TEXT NOT NULL DEFAULT '[]',
  enabled             INTEGER NOT NULL DEFAULT 1,
  created_by          TEXT NOT NULL DEFAULT 'owner',
  updated_by          TEXT NOT NULL DEFAULT 'owner',
  created_at          INTEGER,
  updated_at          INTEGER,
  PRIMARY KEY (agent_id, id)
)`;

export function applyScheduleMigrations(db) {
  const cols = new Set(
    db.prepare("PRAGMA table_info(schedules)").all().map((c) => String(c.name))
  );
  for (const [colName, colDef] of SCHEDULE_MIGRATION_COLUMNS) {
    if (!cols.has(colName)) {
      db.exec(`ALTER TABLE schedules ADD COLUMN ${colName} ${colDef}`);
    }
  }
  const fks = db.prepare("PRAGMA foreign_key_list(schedules)").all();
  if (fks.some((fk) => String(fk.table) === "agents")) {
    // agent_id 是条目挂靠的执行者 id（助手、控制端或 __hub__），不再外键级联到 agents。
    const srcCols = new Set(
      db.prepare("PRAGMA table_info(schedules)").all().map((c) => String(c.name))
    );
    // SQLite 12-step：foreign_keys 必须在事务外关闭/恢复；重建失败则 ROLLBACK，避免丢掉 schedules。
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec("DROP TABLE IF EXISTS schedules__new");
        db.exec("DROP TABLE IF EXISTS schedules__rebuild");
        db.exec(SCHEDULE_TABLE_SQL.replace("CREATE TABLE IF NOT EXISTS schedules", "CREATE TABLE schedules__rebuild"));
        const destCols = db.prepare("PRAGMA table_info(schedules__rebuild)").all().map((c) => String(c.name));
        const shared = destCols.filter((name) => srcCols.has(name));
        db.exec(`INSERT INTO schedules__rebuild (${shared.join(", ")}) SELECT ${shared.join(", ")} FROM schedules`);
        db.exec("DROP TABLE schedules");
        db.exec("ALTER TABLE schedules__rebuild RENAME TO schedules");
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_schedules_driver_next ON schedules(driver, enabled, next_run_at)"
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_schedules_last_task ON schedules(last_task_id) WHERE last_task_id IS NOT NULL"
  );
}

const OAUTH_GRANTS_V2_TABLE_SQL = `CREATE TABLE oauth_grants__rebuild (
  id                       TEXT PRIMARY KEY,
  client_id                TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  client_name              TEXT NOT NULL DEFAULT '',
  actor_id                 TEXT NOT NULL,
  scope                    TEXT NOT NULL DEFAULT 'mcp',
  access_token_hash        TEXT,
  access_token_expires_at  INTEGER,
  refresh_token_hash       TEXT,
  refresh_token_expires_at INTEGER,
  prev_refresh_token_hash  TEXT,
  prev_grace_until         INTEGER,
  revoked_at               INTEGER,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL,
  last_used_at             INTEGER
)`;

// v1 -> v2：把 controllers 并入 agents (kind='controller')，并重建 oauth_grants 移除 actor_kind 分叉。
export function applyV2ControllerMergeMigration(db) {
  const hasControllersTable = Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'controllers'").get()
  );
  const grantCols = new Set(
    db.prepare("PRAGMA table_info(oauth_grants)").all().map((c) => String(c.name))
  );
  const hasActorKindCol = grantCols.has("actor_kind");

  if (!hasControllersTable && !hasActorKindCol) {
    return;
  }

  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (hasControllersTable) {
        // 若 controllers 与 agents 存在同 ID 冲突，必须立即中止并保留原表，绝不能静默跳过再 DROP TABLE。
        const conflicts = db
          .prepare("SELECT c.id FROM controllers c INNER JOIN agents a ON a.id = c.id")
          .all()
          .map((row) => String(row.id));
        if (conflicts.length > 0) {
          throw new Error(
            `v2 数据库迁移中止：controllers 表与 agents 表存在主键 ID 冲突（${conflicts.join(", ")}），已保留原表请先人工处理`
          );
        }
        db.exec(`
          INSERT INTO agents (
            id, kind, device_id, worker_key, name, role, platform,
            summary, note, skills_json, tools_json, models_json,
            capabilities_reported, model_catalog_json, runtime_modes_json, constraints_json,
            default_model, detected_model, default_thinking, thinking_levels_json,
            approval_policy, transport, poll_interval_min,
            webhook_url, webhook_secret, webhook_header,
            token_hash, token_prefix, metadata_json,
            enabled, last_seen_at, created_at, updated_at
          )
          SELECT
            c.id,
            'controller',
            NULL,
            '',
            c.name,
            'leader',
            'generic',
            '', '', '[]', '[]', '[]',
            0, '[]', '[]', '[]',
            '', '', '', '[]',
            'never', 'poll', 5,
            '', '', 'X-A2A-Signature',
            NULL, '',
            CASE WHEN c.revoked_at IS NOT NULL THEN json_object('revoked_at', c.revoked_at) ELSE '{}' END,
            CASE WHEN c.revoked_at IS NULL THEN 1 ELSE 0 END,
            NULL,
            c.created_at,
            c.updated_at
          FROM controllers c
        `);
        db.exec("DROP INDEX IF EXISTS idx_controllers_token");
        db.exec("DROP TABLE IF EXISTS controllers");
      }

      if (hasActorKindCol) {
        db.exec("DROP TABLE IF EXISTS oauth_grants__rebuild");
        db.exec(OAUTH_GRANTS_V2_TABLE_SQL);
        db.exec(`
          INSERT INTO oauth_grants__rebuild (
            id, client_id, client_name, actor_id, scope,
            access_token_hash, access_token_expires_at,
            refresh_token_hash, refresh_token_expires_at,
            prev_refresh_token_hash, prev_grace_until, revoked_at,
            created_at, updated_at, last_used_at
          )
          SELECT
            id, client_id, client_name, actor_id, scope,
            access_token_hash, access_token_expires_at,
            refresh_token_hash, refresh_token_expires_at,
            prev_refresh_token_hash, prev_grace_until, revoked_at,
            created_at, updated_at, last_used_at
          FROM oauth_grants
        `);
        db.exec("DROP TABLE oauth_grants");
        db.exec("ALTER TABLE oauth_grants__rebuild RENAME TO oauth_grants");
        db.exec("CREATE INDEX IF NOT EXISTS idx_oauth_grants_access ON oauth_grants(access_token_hash)");
        db.exec("CREATE INDEX IF NOT EXISTS idx_oauth_grants_refresh ON oauth_grants(refresh_token_hash)");
        db.exec("CREATE INDEX IF NOT EXISTS idx_oauth_grants_prev_refresh ON oauth_grants(prev_refresh_token_hash)");
        db.exec("CREATE INDEX IF NOT EXISTS idx_oauth_grants_actor ON oauth_grants(actor_id)");
        db.exec("CREATE INDEX IF NOT EXISTS idx_oauth_grants_client ON oauth_grants(client_id)");
      }
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

// v2 -> v3：先将尚依赖 files.task_id 的记录无损回填到 file_links，再清理 5 个非 A2A 内部死列。
export function applyV3DropInternalColumnsMigration(db) {
  const colSet = (table) => new Set(
    db.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name))
  );
  const filesCols = colSet("files");
  const fileLinksCols = colSet("file_links");
  const tasksCols = colSet("tasks");
  const agentsCols = colSet("agents");

  const needsDrop =
    filesCols.has("task_id") ||
    fileLinksCols.has("message_id") ||
    tasksCols.has("leader_notified") ||
    agentsCols.has("scopes_json") ||
    agentsCols.has("active_task_id");
  if (!needsDrop) return;

  db.exec("BEGIN IMMEDIATE");
  try {
    // 无损回填：仅存在于 files.task_id 但尚未进入 file_links 的有效关联补入 file_links。
    if (filesCols.has("task_id")) {
      db.exec(`
        INSERT OR IGNORE INTO file_links (file_id, task_id, context_id, created_at)
        SELECT f.id, t.id, t.context_id, f.created_at
        FROM files f
        JOIN tasks t ON t.id = f.task_id
        WHERE f.task_id IS NOT NULL
          AND f.task_id != ''
          AND f.sha256 != 'pending'
      `);
    }

    // 删除列前先移除依赖索引，避免 SQLite 报 index exists 错误。
    db.exec("DROP INDEX IF EXISTS idx_files_task");

    if (filesCols.has("task_id")) {
      db.exec("ALTER TABLE files DROP COLUMN task_id");
    }
    if (fileLinksCols.has("message_id")) {
      db.exec("ALTER TABLE file_links DROP COLUMN message_id");
    }
    if (tasksCols.has("leader_notified")) {
      db.exec("ALTER TABLE tasks DROP COLUMN leader_notified");
    }
    if (agentsCols.has("scopes_json")) {
      db.exec("ALTER TABLE agents DROP COLUMN scopes_json");
    }
    if (agentsCols.has("active_task_id")) {
      db.exec("ALTER TABLE agents DROP COLUMN active_task_id");
    }

    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

const TASKS_FTS_RECEIPT_SQL = `CASE
  WHEN json_valid(NEW.receipt_json) THEN
    TRIM(
      COALESCE(json_extract(NEW.receipt_json, '$.text'), '') ||
      CASE
        WHEN COALESCE(json_extract(NEW.receipt_json, '$.summary'), '') != ''
          AND COALESCE(json_extract(NEW.receipt_json, '$.summary'), '') != COALESCE(json_extract(NEW.receipt_json, '$.text'), '')
        THEN ' ' || json_extract(NEW.receipt_json, '$.summary')
        ELSE ''
      END
    )
  ELSE ''
END`;

const TASKS_FTS_BACKFILL_RECEIPT_SQL = `CASE
  WHEN json_valid(receipt_json) THEN
    TRIM(
      COALESCE(json_extract(receipt_json, '$.text'), '') ||
      CASE
        WHEN COALESCE(json_extract(receipt_json, '$.summary'), '') != ''
          AND COALESCE(json_extract(receipt_json, '$.summary'), '') != COALESCE(json_extract(receipt_json, '$.text'), '')
        THEN ' ' || json_extract(receipt_json, '$.summary')
        ELSE ''
      END
    )
  ELSE ''
END`;

// v5 -> v6：补齐高频查询组合/部分索引、清理重复前缀索引、建立 tasks_fts/messages_fts 全文索引与触发器并执行 ANALYZE。
export function applyV6PerfIndexesAndFtsMigration(db) {
  db.exec(`
    DROP INDEX IF EXISTS idx_file_links_file;
    CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_ctx_updated ON tasks(context_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id, source) WHERE parent_task_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_tasks_schedule_recent ON tasks(schedule_id, created_at DESC) WHERE schedule_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_tasks_state_updated ON tasks(state, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_state_completed ON tasks(state, completed_at DESC) WHERE state = 'completed';
    CREATE INDEX IF NOT EXISTS idx_tasks_coord_source ON tasks(source, state) WHERE source IN ('coordinator', 'coordinator_wakeup');
    CREATE INDEX IF NOT EXISTS idx_messages_task_kind ON messages(task_id, kind, id ASC);
    CREATE INDEX IF NOT EXISTS idx_tasks_from_source_state ON tasks(from_node, source, state);
    CREATE INDEX IF NOT EXISTS idx_tasks_unresolved_failed ON tasks(updated_at DESC) WHERE state IN ('failed', 'rejected') AND resolved_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_updated ON workflow_runs(updated_at DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency(created_at);
    CREATE INDEX IF NOT EXISTS idx_files_sha_name ON files(sha256, name);
    CREATE INDEX IF NOT EXISTS idx_schedules_last_task ON schedules(last_task_id) WHERE last_task_id IS NOT NULL;

    CREATE VIRTUAL TABLE IF NOT EXISTS tasks_fts USING fts5(
      task_id UNINDEXED,
      context_id UNINDEXED,
      title,
      input_text,
      receipt_text,
      error_message,
      tokenize='unicode61'
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      msg_id UNINDEXED,
      context_id UNINDEXED,
      body,
      tokenize='unicode61'
    );

    DROP TRIGGER IF EXISTS trg_tasks_fts_ai;
    DROP TRIGGER IF EXISTS trg_tasks_fts_au;
    DROP TRIGGER IF EXISTS trg_tasks_fts_ad;

    -- 以 tasks.rowid 对齐 tasks_fts.rowid，确保 UPDATE/DELETE 按主键 O(log N) 删除而非全表扫 UNINDEXED task_id。
    CREATE TRIGGER trg_tasks_fts_ai AFTER INSERT ON tasks BEGIN
      INSERT INTO tasks_fts (rowid, task_id, context_id, title, input_text, receipt_text, error_message)
      VALUES (
        NEW.rowid,
        NEW.id,
        NEW.context_id,
        COALESCE(NEW.title, ''),
        COALESCE(NEW.input_text, ''),
        ${TASKS_FTS_RECEIPT_SQL},
        COALESCE(NEW.error_message, '')
      );
    END;

    CREATE TRIGGER trg_tasks_fts_au AFTER UPDATE OF context_id, title, input_text, receipt_json, error_message ON tasks BEGIN
      DELETE FROM tasks_fts WHERE rowid = OLD.rowid;
      INSERT INTO tasks_fts (rowid, task_id, context_id, title, input_text, receipt_text, error_message)
      VALUES (
        NEW.rowid,
        NEW.id,
        NEW.context_id,
        COALESCE(NEW.title, ''),
        COALESCE(NEW.input_text, ''),
        ${TASKS_FTS_RECEIPT_SQL},
        COALESCE(NEW.error_message, '')
      );
    END;

    CREATE TRIGGER trg_tasks_fts_ad AFTER DELETE ON tasks BEGIN
      DELETE FROM tasks_fts WHERE rowid = OLD.rowid;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_messages_fts_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts (rowid, msg_id, context_id, body)
      VALUES (NEW.id, CAST(NEW.id AS TEXT), NEW.context_id, COALESCE(NEW.body, ''));
    END;

    CREATE TRIGGER IF NOT EXISTS trg_messages_fts_au AFTER UPDATE OF context_id, body ON messages BEGIN
      DELETE FROM messages_fts WHERE rowid = OLD.id;
      INSERT INTO messages_fts (rowid, msg_id, context_id, body)
      VALUES (NEW.id, CAST(NEW.id AS TEXT), NEW.context_id, COALESCE(NEW.body, ''));
    END;

    CREATE TRIGGER IF NOT EXISTS trg_messages_fts_ad AFTER DELETE ON messages BEGIN
      DELETE FROM messages_fts WHERE rowid = OLD.id;
    END;
  `);

  // 仅当 FTS 虚表为空且源表非空时回填历史数据，保证重复运行幂等。
  const hasTasks = Boolean(db.prepare("SELECT 1 FROM tasks LIMIT 1").get());
  const hasTasksFts = Boolean(db.prepare("SELECT 1 FROM tasks_fts LIMIT 1").get());
  if (hasTasks && !hasTasksFts) {
    db.exec(`
      INSERT INTO tasks_fts (rowid, task_id, context_id, title, input_text, receipt_text, error_message)
      SELECT
        rowid,
        id,
        context_id,
        COALESCE(title, ''),
        COALESCE(input_text, ''),
        ${TASKS_FTS_BACKFILL_RECEIPT_SQL},
        COALESCE(error_message, '')
      FROM tasks;
    `);
  }

  const hasMessages = Boolean(db.prepare("SELECT 1 FROM messages LIMIT 1").get());
  const hasMessagesFts = Boolean(db.prepare("SELECT 1 FROM messages_fts LIMIT 1").get());
  if (hasMessages && !hasMessagesFts) {
    db.exec(`
      INSERT INTO messages_fts (rowid, msg_id, context_id, body)
      SELECT id, CAST(id AS TEXT), context_id, COALESCE(body, '')
      FROM messages;
    `);
  }

  db.exec("ANALYZE;");
}

// 供所有版本库（含既有 v6 库）在列迁移完成后幂等补齐依赖扩展列或 JSON 表达式的索引。
// 建 JSON 表达式索引前先清洗历史坏 JSON 行，且每条索引独立容错，确保绝不阻断 Hub 启动。
export function ensurePhase7Indexes(db) {
  const stmts = [
    ["idx_messages_task_kind", "CREATE INDEX IF NOT EXISTS idx_messages_task_kind ON messages(task_id, kind, id ASC);"],
    [
      "idx_messages_request_id",
      "CREATE INDEX IF NOT EXISTS idx_messages_request_id ON messages(json_extract(data_json, '$.request_id')) WHERE json_extract(data_json, '$.request_id') IS NOT NULL;",
    ],
    ["idx_tasks_from_source_state", "CREATE INDEX IF NOT EXISTS idx_tasks_from_source_state ON tasks(from_node, source, state);"],
    [
      "idx_tasks_unresolved_failed",
      "CREATE INDEX IF NOT EXISTS idx_tasks_unresolved_failed ON tasks(updated_at DESC) WHERE state IN ('failed', 'rejected') AND resolved_at IS NULL;",
    ],
  ];

  const existing = new Set(
    db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (${stmts.map(() => "?").join(", ")})`
      )
      .all(...stmts.map(([name]) => name))
      .map((r) => r.name)
  );
  const missing = stmts.filter(([name]) => !existing.has(name));
  // 四条索引均已存在时直接返回，避免每次冷启动都对 messages 做全表 json_valid 扫描与 ANALYZE。
  if (missing.length === 0) return;

  if (missing.some(([name]) => name === "idx_messages_request_id")) {
    try {
      db.exec("UPDATE messages SET data_json = '{}' WHERE json_valid(data_json) = 0;");
    } catch {}
  }

  for (const [name, sql] of missing) {
    try {
      db.exec(sql);
    } catch (err) {
      try {
        console.warn(`[a2a-hub] 跳过异常索引 ${name} 创建（降级继续启动）: ${err?.message || err}`);
      } catch {}
    }
  }

  try {
    db.exec("ANALYZE;");
  } catch {}
}

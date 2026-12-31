#!/usr/bin/env bash
# a2a-hub 托管云发布、升级、本地升级前快照与回退脚本（PR11）
#
# 设计原则：
# 1. 部署固定不可变制品目录（/opt/a2a-hub/releases/<release-id>），支持目录或 .tar.gz（兼容单顶层目录与仓库根布局），通过原子软链切换 current。
# 2. 升级前强制做匹配真实数据布局的本地一致性快照（SQLite VACUUM INTO + platform.secret + 撤销/删除台账 + 每户 hub.db/受控配置/全量 files/blobs/）。
# 3. 环境变量与 cloud/server.mjs 的 loadCloudConfigFromEnv 对齐（空值/空白不污染默认值，已有调用环境不被覆盖）；健康检查通过 node:http http.request 显式携带主站 Host。
# 4. 默认失败停服：健康检查失败时默认停止服务等待人工核查，仅在显式声明 --schema-compatible 时才自动降级回退。

set -euo pipefail

APP_ROOT="${APP_ROOT:-/opt/a2a-hub}"
RELEASES_DIR="${APP_ROOT}/releases"
CURRENT_LINK="${APP_ROOT}/current"
PREVIOUS_LINK="${APP_ROOT}/previous"
SERVICE_NAME="${SERVICE_NAME:-a2a-hub-cloud.service}"
ENV_FILE="${ENV_FILE:-/etc/a2a-hub-cloud/cloud.env}"
BACKUP_ROOT="${BACKUP_ROOT:-/var/backups/a2a-hub-cloud}"
APP_USER="${APP_USER:-a2a-cloud}"
APP_GROUP="${APP_GROUP:-a2a-cloud}"
NODE_BIN="${NODE_BIN:-/usr/bin/node}"
HEALTH_PATH="${HEALTH_PATH:-/api/cloud/health}"
HEALTH_TIMEOUT_SEC="${HEALTH_TIMEOUT_SEC:-30}"
DRY_RUN="${DRY_RUN:-0}"

usage() {
  cat <<'EOF'
用法:
  deploy.sh backup [--dry-run]
      生成匹配真实数据布局的本地明文升级前快照（0700/0600，生成 manifest.json）：
      - platform.db（SQLite VACUUM INTO / node:sqlite backup 一致性快照）与 platform.secret（若存在）
      - 撤销/删除台账（若存在）：tenants/.tombstones/tombstones.jsonl、tombstones.jsonl 及可选 CLOUD_TOMBSTONE_LEDGER（保存为 external-tombstones.jsonl）
      - 各非隐藏租户目录 tenants/<id>/ 下的 hub.db（一致性快照）、server.secret、config.json、app.env 与全量 files/blobs/（不按过期或删除态过滤）
      注意：本地快照未加密、不传异机，且不覆盖 ENV_FILE（默认 /etc/a2a-hub-cloud/cloud.env）、
      /etc/caddy/caddy.env、/etc/caddy/Caddyfile、systemd unit、tenants/.exports/、cloud.lock 与异机加密灾备
      （异机加密灾备与防复活恢复演练请使用 node cloud/backup.mjs，参见 cloud/RESTORE.md）。

  deploy.sh deploy <artifact-tar-or-dir> <release-id> [--skip-backup] [--schema-compatible] [--dry-run]
      安装固定制品（支持目录或 .tar.gz，兼容单顶层包装目录与仓库根布局；校验 package.json、src/、cloud/server.mjs、cloud/package.json、cloud/package-lock.json，拒绝携带 .cloud-data/platform.secret/cloud.env/caddy.env）
      -> 仅在 cloud/ 下运行 npm ci --omit=dev -> 升级前本地快照 -> 原子切换 current -> 重启并做回环健康检查。
      健康检查失败默认停止服务（systemctl stop），避免在不兼容迁移后盲目降级；
      仅当明确确认数据库 Schema 向下兼容并传入 --schema-compatible 时，才自动切回 previous 并重验。

  deploy.sh rollback --schema-compatible [--dry-run]
      回退到 previous 指向的旧版本。必须显式传 --schema-compatible；
      若发生不兼容迁移，严禁直接回退，请保持停服并按 cloud/deploy/README.md 核对写入后恢复快照。

环境变量（均可覆盖默认值）:
  APP_ROOT=/opt/a2a-hub
  SERVICE_NAME=a2a-hub-cloud.service
  ENV_FILE=/etc/a2a-hub-cloud/cloud.env
  BACKUP_ROOT=/var/backups/a2a-hub-cloud
  NODE_BIN=/usr/bin/node
  HEALTH_PATH=/api/cloud/health
  HEALTH_TIMEOUT_SEC=30
  CLOUD_TOMBSTONE_LEDGER=（可选，自定义外部墓碑台账路径）
EOF
}

log() {
  printf '[deploy %s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

die() {
  printf '[deploy ERROR] %s\n' "$*" >&2
  exit 1
}

run_cmd() {
  if [ "$DRY_RUN" = "1" ]; then
    log "[dry-run] $*"
    return 0
  fi
  "$@"
}

trim_ws() {
  local v="${1%$'\r'}"
  v="${v#"${v%%[![:space:]]*}"}"
  v="${v%"${v##*[![:space:]]}"}"
  printf '%s' "$v"
}

strip_optional_quotes() {
  local v
  v="$(trim_ws "$1")"
  if [[ "$v" == \"*\" && "$v" == *\" && ${#v} -ge 2 ]]; then
    v="${v:1:${#v}-2}"
  elif [[ "$v" == \'*\' && "$v" == *\' && ${#v} -ge 2 ]]; then
    v="${v:1:${#v}-2}"
  fi
  trim_ws "$v"
}

parse_listen_addr() {
  local addr="$1"
  if [[ "$addr" =~ ^\[([0-9A-Fa-f:]+)\]:([0-9]+)$ ]]; then
    LISTEN_HOST="${BASH_REMATCH[1]}"
    LISTEN_PORT="${BASH_REMATCH[2]}"
  elif [[ "$addr" =~ ^([^:]+):([0-9]+)$ ]]; then
    LISTEN_HOST="${BASH_REMATCH[1]}"
    LISTEN_PORT="${BASH_REMATCH[2]}"
  else
    die "无效的 CLOUD_LISTEN 地址：$addr（应为 host:port，例如 127.0.0.1:8788）"
  fi
}

load_runtime_env() {
  local k cur
  for k in CLOUD_DATA_DIR CLOUD_PORTAL_HOST CLOUD_TENANT_BASE_DOMAIN CLOUD_PROTOCOL CLOUD_LISTEN CLOUD_TOMBSTONE_LEDGER; do
    cur="$(trim_ws "${!k:-}")"
    if [ -n "$cur" ]; then
      export "$k=$cur"
    else
      unset "$k" || true
    fi
  done

  if [ -r "$ENV_FILE" ]; then
    # 仅解析简单 KEY=VALUE 行，避免在脚本里任意 eval；变量名与 cloud/server.mjs loadCloudConfigFromEnv 对齐
    # 空值或纯空白不覆盖默认值；调用方已有非空显式环境优先保留
    while IFS= read -r line || [ -n "$line" ]; do
      local trimmed key val
      trimmed="$(trim_ws "$line")"
      case "$trimmed" in
        ""|\#*) continue ;;
      esac
      case "$trimmed" in
        export\ *) trimmed="$(trim_ws "${trimmed#export }")" ;;
      esac
      [[ "$trimmed" == *=* ]] || continue
      key="$(trim_ws "${trimmed%%=*}")"
      val="$(strip_optional_quotes "${trimmed#*=}")"
      case "$key" in
        CLOUD_DATA_DIR|CLOUD_PORTAL_HOST|CLOUD_TENANT_BASE_DOMAIN|CLOUD_PROTOCOL|CLOUD_LISTEN|CLOUD_TOMBSTONE_LEDGER)
          if [ -z "${!key:-}" ] && [ -n "$val" ]; then
            export "$key=$val"
          fi
          ;;
      esac
    done < "$ENV_FILE"
  fi

  local portal_was_set=0
  if [ -n "${CLOUD_PORTAL_HOST:-}" ]; then
    portal_was_set=1
  fi
  CLOUD_DATA_DIR="${CLOUD_DATA_DIR:-/var/lib/a2a-hub-cloud}"
  CLOUD_PORTAL_HOST="${CLOUD_PORTAL_HOST:-app.example.com}"
  if [ -z "${CLOUD_TENANT_BASE_DOMAIN:-}" ]; then
    if [ "$portal_was_set" = "1" ]; then
      CLOUD_TENANT_BASE_DOMAIN="$CLOUD_PORTAL_HOST"
    else
      CLOUD_TENANT_BASE_DOMAIN="hub.example.com"
    fi
  fi
  CLOUD_PROTOCOL="${CLOUD_PROTOCOL:-https}"
  CLOUD_LISTEN="${CLOUD_LISTEN:-127.0.0.1:8788}"
  parse_listen_addr "$CLOUD_LISTEN"
}

validate_release_id() {
  local rid="$1"
  [[ "$rid" =~ ^[A-Za-z0-9._-]+$ ]] || die "非法 release-id：$rid（仅允许字母、数字、点、下划线与连字符）"
}

validate_release_dir() {
  local dir="$1"
  [ -f "$dir/package.json" ] || die "制品缺少根仓声明文件：$dir/package.json（须保留 \"type\": \"module\"）"
  [ -d "$dir/src" ] || die "制品缺少主仓运行时目录 $dir/src"
  [ -f "$dir/cloud/server.mjs" ] || die "制品缺少入口文件：$dir/cloud/server.mjs"
  [ -f "$dir/cloud/package.json" ] || die "制品缺少 $dir/cloud/package.json"
  [ -f "$dir/cloud/package-lock.json" ] || die "制品缺少锁文件 $dir/cloud/package-lock.json（禁止无锁安装）"
  local forbidden
  for forbidden in .cloud-data platform.secret cloud.env caddy.env; do
    [ ! -e "$dir/$forbidden" ] || die "制品禁止携带运行期数据或环境凭据：$dir/$forbidden"
  done
}

validate_tar_paths() {
  local archive="$1"
  local entry
  while IFS= read -r entry; do
    case "$entry" in
      /*|..|../*|*/..|*/../*)
        die "制品压缩包包含非法路径：$entry"
        ;;
    esac
  done < <(tar -tzf "$archive")
}

resolve_unpacked_root() {
  local stage_dir="$1"
  if [ -f "$stage_dir/cloud/server.mjs" ]; then
    printf '%s' "$stage_dir"
    return 0
  fi
  local top_entries=()
  local entry
  while IFS= read -r entry; do
    [ -n "$entry" ] && top_entries+=("$entry")
  done < <(LC_ALL=C ls -A "$stage_dir")
  if [ "${#top_entries[@]}" -eq 1 ] && [ -d "$stage_dir/${top_entries[0]}" ] && [ -f "$stage_dir/${top_entries[0]}/cloud/server.mjs" ]; then
    printf '%s' "$stage_dir/${top_entries[0]}"
    return 0
  fi
  return 1
}

copy_regular_file_0600() {
  local src="$1"
  local dst="$2"
  [ -L "$src" ] && die "检测到非法符号链接文件，已中止备份：$src"
  [ -f "$src" ] || return 1
  mkdir -p "$(dirname "$dst")"
  cp -p "$src" "$dst"
  chmod 600 "$dst"
  return 0
}

sqlite_snapshot() {
  local src_db="$1"
  local dst_db="$2"
  [ -L "$src_db" ] && die "检测到非法符号链接数据库，已中止备份：$src_db"
  # 使用 Node >= 24 内置 node:sqlite 执行在线一致性快照，不依赖外部 sqlite3 二进制
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const { DatabaseSync, backup } = require("node:sqlite");
    const [src, dst] = process.argv.slice(1);
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    if (fs.existsSync(dst)) fs.unlinkSync(dst);
    (async () => {
      const db = new DatabaseSync(src);
      try {
        db.exec("PRAGMA busy_timeout = 5000;");
        try {
          const escaped = dst.replace(/'\''/g, "'\'''\''");
          db.exec(`VACUUM INTO '\''${escaped}'\''`);
        } catch {
          await backup(db, dst);
        }
      } finally {
        db.close();
      }
      fs.chmodSync(dst, 0o600);
    })().catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
  ' "$src_db" "$dst_db"
}

do_backup() {
  load_runtime_env
  local ts snap_dir
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  snap_dir="${BACKUP_ROOT}/snapshot-${ts}"

  log "准备本地升级前一致性快照（未加密）：$CLOUD_DATA_DIR -> $snap_dir"
  if [ "$DRY_RUN" = "1" ]; then
    log "[dry-run] 覆盖范围：platform.db (VACUUM INTO / node:sqlite backup)、platform.secret（若存在）、撤销/删除台账（tenants/.tombstones/tombstones.jsonl、tombstones.jsonl 及可选 CLOUD_TOMBSTONE_LEDGER）、各非隐藏 tenants/<id>/{hub.db,server.secret,config.json,app.env,files/blobs} 与 manifest.json"
    log "[dry-run] 未覆盖项：ENV_FILE（默认 /etc/a2a-hub-cloud/cloud.env）、/etc/caddy/caddy.env、/etc/caddy/Caddyfile、systemd unit、异机加密灾备、瞬态 tenants/.exports/、cloud.lock"
    return 0
  fi

  [ -d "$CLOUD_DATA_DIR" ] || die "数据目录不存在：$CLOUD_DATA_DIR"
  [ -L "$CLOUD_DATA_DIR" ] && die "拒绝备份符号链接数据目录：$CLOUD_DATA_DIR"
  umask 077
  mkdir -p "$snap_dir"
  chmod 700 "$snap_dir"

  local has_platform_db=0
  local has_platform_secret=0
  local tombstone_paths=()

  if [ -e "$CLOUD_DATA_DIR/platform.db" ]; then
    sqlite_snapshot "$CLOUD_DATA_DIR/platform.db" "$snap_dir/platform.db"
    has_platform_db=1
  else
    log "提示：未找到 $CLOUD_DATA_DIR/platform.db（首次安装可忽略）"
  fi

  if [ -e "$CLOUD_DATA_DIR/platform.secret" ]; then
    copy_regular_file_0600 "$CLOUD_DATA_DIR/platform.secret" "$snap_dir/platform.secret"
    has_platform_secret=1
  fi

  # 匹配真实台账布局：cloud/export.mjs 默认写入 <CLOUD_DATA_DIR>/tenants/.tombstones/tombstones.jsonl
  if [ -e "$CLOUD_DATA_DIR/tenants/.tombstones/tombstones.jsonl" ]; then
    copy_regular_file_0600 \
      "$CLOUD_DATA_DIR/tenants/.tombstones/tombstones.jsonl" \
      "$snap_dir/tenants/.tombstones/tombstones.jsonl"
    tombstone_paths+=("tenants/.tombstones/tombstones.jsonl")
  fi
  if [ -e "$CLOUD_DATA_DIR/tombstones.jsonl" ]; then
    copy_regular_file_0600 \
      "$CLOUD_DATA_DIR/tombstones.jsonl" \
      "$snap_dir/tombstones.jsonl"
    tombstone_paths+=("tombstones.jsonl")
  fi
  if [ -n "${CLOUD_TOMBSTONE_LEDGER:-}" ] && [ -e "$CLOUD_TOMBSTONE_LEDGER" ]; then
    copy_regular_file_0600 \
      "$CLOUD_TOMBSTONE_LEDGER" \
      "$snap_dir/external-tombstones.jsonl"
    tombstone_paths+=("external-tombstones.jsonl")
  fi

  local tenant_count=0
  if [ -d "$CLOUD_DATA_DIR/tenants" ]; then
    [ -L "$CLOUD_DATA_DIR/tenants" ] && die "检测到非法符号链接 tenants 目录，已中止备份"
    for tdir in "$CLOUD_DATA_DIR"/tenants/*; do
      [ -e "$tdir" ] || continue
      [ -L "$tdir" ] && die "检测到非法符号链接租户目录，已中止备份：$tdir"
      [ -d "$tdir" ] || continue
      local tid
      tid="$(basename "$tdir")"
      case "$tid" in
        .*) continue ;;
      esac
      mkdir -p "$snap_dir/tenants/$tid"
      chmod 700 "$snap_dir/tenants/$tid"
      if [ -e "$tdir/hub.db" ]; then
        sqlite_snapshot "$tdir/hub.db" "$snap_dir/tenants/$tid/hub.db"
      fi
      for controlled in server.secret config.json app.env; do
        if [ -e "$tdir/$controlled" ]; then
          copy_regular_file_0600 "$tdir/$controlled" "$snap_dir/tenants/$tid/$controlled"
        fi
      done
      if [ -e "$tdir/files/blobs" ]; then
        [ -L "$tdir/files" ] && die "检测到非法符号链接 files 目录：$tdir/files"
        [ -L "$tdir/files/blobs" ] && die "检测到非法符号链接 blobs 目录：$tdir/files/blobs"
        if [ -d "$tdir/files/blobs" ]; then
          mkdir -p "$snap_dir/tenants/$tid/files"
          cp -a "$tdir/files/blobs" "$snap_dir/tenants/$tid/files/blobs"
        fi
      fi
      tenant_count=$((tenant_count + 1))
    done
  fi

  local cur_target=""
  if [ -L "$CURRENT_LINK" ]; then
    cur_target="$(readlink -f "$CURRENT_LINK" || true)"
  fi

  local tombstone_joined=""
  if [ "${#tombstone_paths[@]}" -gt 0 ]; then
    local IFS=,
    tombstone_joined="${tombstone_paths[*]}"
  fi

  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [outFile, dataDir, releasePath, tenantCount, hasPlatformDb, hasPlatformSecret, tombstonesCsv, envFile] = process.argv.slice(1);
    const tombstones = tombstonesCsv ? tombstonesCsv.split(",").filter(Boolean) : [];
    const notCovered = [
      "/etc/a2a-hub-cloud/cloud.env",
      ...(envFile && envFile !== "/etc/a2a-hub-cloud/cloud.env" && envFile !== "/dev/null" ? [envFile] : []),
      "/etc/caddy/caddy.env",
      "/etc/caddy/Caddyfile",
      "/etc/systemd/system/a2a-hub-cloud.service",
      "off_host_encrypted_dr_copy",
      "tenants/.exports/",
      "cloud.lock",
    ];
    const manifest = {
      format: "a2a-hub-local-preupgrade-snapshot-v1",
      created_at: new Date().toISOString(),
      encrypted: false,
      data_dir: dataDir,
      release: releasePath,
      tenant_count: Number(tenantCount),
      covered: {
        platform_db: hasPlatformDb === "1",
        platform_secret: hasPlatformSecret === "1",
        tombstone_ledgers: tombstones,
        tenant_files: ["hub.db", "server.secret", "config.json", "app.env", "files/blobs/"],
      },
      not_covered: notCovered,
    };
    fs.writeFileSync(outFile, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  ' "$snap_dir/manifest.json" "$CLOUD_DATA_DIR" "$cur_target" "$tenant_count" "$has_platform_db" "$has_platform_secret" "$tombstone_joined" "$ENV_FILE"

  log "本地升级前快照完成：$snap_dir（租户数：${tenant_count}，platform.secret=${has_platform_secret}，撤销台账数=${#tombstone_paths[@]}）"
  log "注意：此快照为本机未加密副本，不包含 /etc/a2a-hub-cloud/cloud.env 与异机加密灾备；异机灾备请运行 node cloud/backup.mjs backup。"
}

wait_healthy() {
  load_runtime_env
  local display_url="http://${CLOUD_LISTEN}${HEALTH_PATH}"
  if [ "$DRY_RUN" = "1" ]; then
    log "[dry-run] 健康检查 http.request -> ${display_url}（显式 Host: ${CLOUD_PORTAL_HOST}，超时 ${HEALTH_TIMEOUT_SEC}s）"
    return 0
  fi

  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT_SEC ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if "$NODE_BIN" -e '
      const http = require("node:http");
      const [host, portStr, reqPath, portalHost] = process.argv.slice(1);
      const req = http.request(
        {
          host,
          port: Number(portStr),
          path: reqPath,
          method: "GET",
          headers: {
            Host: portalHost,
            Accept: "application/json",
            Connection: "close",
          },
          timeout: 2000,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            if (res.statusCode !== 200) process.exit(1);
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              process.exit(body && body.ok === true ? 0 : 1);
            } catch {
              process.exit(1);
            }
          });
        }
      );
      req.on("timeout", () => {
        req.destroy();
        process.exit(1);
      });
      req.on("error", () => process.exit(1));
      req.end();
    ' "$LISTEN_HOST" "$LISTEN_PORT" "$HEALTH_PATH" "$CLOUD_PORTAL_HOST"; then
      log "健康检查通过：${display_url}（Host: ${CLOUD_PORTAL_HOST}）"
      return 0
    fi
    sleep 1
  done
  log "健康检查超时失败：${display_url}（Host: ${CLOUD_PORTAL_HOST}）"
  return 1
}

atomic_switch_symlink() {
  local target="$1"
  local link_path="$2"
  local tmp_link="${link_path}.tmp.$$"
  run_cmd ln -sfn "$target" "$tmp_link"
  run_cmd mv -Tf "$tmp_link" "$link_path"
}

do_deploy() {
  local artifact="$1"
  local release_id="$2"
  local skip_backup="$3"
  local schema_compatible="$4"

  validate_release_id "$release_id"
  [ -e "$artifact" ] || die "制品路径不存在：$artifact"

  local release_dir="${RELEASES_DIR}/${release_id}"
  [ ! -e "$release_dir" ] || die "目标发布目录已存在，请使用新的不可变 release-id：$release_dir"

  load_runtime_env
  log "开始部署 release=${release_id}（artifact=${artifact}，schema_compatible=${schema_compatible}）"

  if [ "$DRY_RUN" = "1" ]; then
    run_cmd mkdir -p "$RELEASES_DIR" "$release_dir"
    if [ -d "$artifact" ]; then
      run_cmd cp -a "${artifact}/." "$release_dir/"
    else
      log "[dry-run] 校验压缩包路径并解压 ${artifact} -> ${release_dir}（自动识别单顶层包装目录或仓库根布局）"
    fi
  else
    mkdir -p "$RELEASES_DIR"
    local stage_dir="${RELEASES_DIR}/.staging-${release_id}.$$"
    rm -rf "$stage_dir"
    mkdir -p "$stage_dir"

    if [ -d "$artifact" ]; then
      if ! cp -a "${artifact}/." "$stage_dir/"; then
        rm -rf "$stage_dir"
        die "复制制品目录失败：$artifact"
      fi
    else
      if ! validate_tar_paths "$artifact"; then
        rm -rf "$stage_dir"
        exit 1
      fi
      if ! tar -xzf "$artifact" -C "$stage_dir"; then
        rm -rf "$stage_dir"
        die "解压制品失败：$artifact"
      fi
    fi

    local unpacked_root=""
    if ! unpacked_root="$(resolve_unpacked_root "$stage_dir")"; then
      rm -rf "$stage_dir"
      die "制品目录布局不合法：根目录或唯一顶层子目录下必须包含 package.json、src/、cloud/server.mjs、cloud/package.json、cloud/package-lock.json"
    fi

    if ! (validate_release_dir "$unpacked_root"); then
      rm -rf "$stage_dir"
      exit 1
    fi

    if [ "$unpacked_root" = "$stage_dir" ]; then
      mv "$stage_dir" "$release_dir"
    else
      mv "$unpacked_root" "$release_dir"
      rm -rf "$stage_dir"
    fi
  fi

  # 仅安装 cloud 子包生产依赖；根包保持零依赖
  log "安装云端锁定依赖：npm --prefix $release_dir/cloud ci --omit=dev"
  if ! run_cmd npm --prefix "$release_dir/cloud" ci --omit=dev; then
    [ "$DRY_RUN" != "1" ] && rm -rf "$release_dir"
    die "安装云端依赖失败，已清理不完整发布目录：$release_dir"
  fi

  # 固定代码目录只读权限（a2a-cloud 运行态不可篡改自身代码）
  if [ "$(id -u)" -eq 0 ]; then
    run_cmd chown -R "root:${APP_GROUP}" "$release_dir"
    run_cmd chmod -R "u=rwX,g=rX,o=" "$release_dir"
  fi

  if [ "$skip_backup" != "1" ]; then
    do_backup
  else
    log "警告：已显式指定 --skip-backup，跳过升级前本地快照"
  fi

  local prev_target=""
  if [ -L "$CURRENT_LINK" ]; then
    prev_target="$(readlink -f "$CURRENT_LINK" || true)"
    if [ -n "$prev_target" ]; then
      atomic_switch_symlink "$prev_target" "$PREVIOUS_LINK"
    fi
  fi

  atomic_switch_symlink "$release_dir" "$CURRENT_LINK"
  log "已原子切换 $CURRENT_LINK -> $release_dir，重启服务 $SERVICE_NAME（SIGTERM 排空旧实例）"
  run_cmd systemctl restart "$SERVICE_NAME"

  if ! wait_healthy; then
    if [ "$schema_compatible" = "1" ] && [ -n "$prev_target" ]; then
      log "新版本健康检查失败，已声明 --schema-compatible，自动降级回退到上一版本：$prev_target"
      atomic_switch_symlink "$prev_target" "$CURRENT_LINK"
      run_cmd systemctl restart "$SERVICE_NAME"
      if ! wait_healthy; then
        log "回退后健康检查仍失败，立即停服保护数据：$SERVICE_NAME"
        run_cmd systemctl stop "$SERVICE_NAME" || true
        die "回退后健康检查仍失败，已停止 $SERVICE_NAME，请检查 journalctl -u $SERVICE_NAME"
      fi
      die "新版本 ${release_id} 健康检查失败，已按 --schema-compatible 自动回退至 ${prev_target}"
    fi

    log "新版本健康检查失败且未声明 --schema-compatible，按默认策略立即停服（禁止盲目降级）：$SERVICE_NAME"
    run_cmd systemctl stop "$SERVICE_NAME" || true
    die "新版本 ${release_id} 健康检查失败，已停止 ${SERVICE_NAME}；请检查 journalctl -u ${SERVICE_NAME}，确认 Schema 兼容后再手工执行 rollback --schema-compatible，或按 cloud/deploy/README.md 恢复升级前快照"
  fi

  log "部署成功：release=${release_id}"
}

do_rollback() {
  local schema_compatible="$1"
  [ -L "$PREVIOUS_LINK" ] || die "未找到上一版本软链：$PREVIOUS_LINK"
  local prev_target
  prev_target="$(readlink -f "$PREVIOUS_LINK")"
  [ -d "$prev_target" ] || die "上一版本目录不存在：$prev_target"

  if [ "$schema_compatible" != "1" ]; then
    die "回退受阻：请先确认当前数据库 Schema 与 ${prev_target} 兼容后再传 --schema-compatible；若不兼容，请保持停服并按 cloud/deploy/README.md 核对写入后恢复快照。"
  fi

  log "执行版本回退：$CURRENT_LINK -> $prev_target"
  atomic_switch_symlink "$prev_target" "$CURRENT_LINK"
  run_cmd systemctl restart "$SERVICE_NAME"
  if ! wait_healthy; then
    log "回退后健康检查失败，立即停服保护数据：$SERVICE_NAME"
    run_cmd systemctl stop "$SERVICE_NAME" || true
    die "回退后健康检查失败，已停止 $SERVICE_NAME，请立即排查 journalctl -u $SERVICE_NAME"
  fi
  log "回退完成并已通过健康检查：$prev_target"
}

main() {
  [ "$#" -ge 1 ] || { usage; exit 2; }
  local cmd="$1"
  shift

  case "$cmd" in
    -h|--help)
      usage
      exit 0
      ;;
    backup)
      while [ "$#" -gt 0 ]; do
        case "$1" in
          --dry-run) DRY_RUN=1 ;;
          *) die "未知参数：$1" ;;
        esac
        shift
      done
      do_backup
      ;;
    deploy)
      [ "$#" -ge 2 ] || { usage; exit 2; }
      local artifact="$1"
      local release_id="$2"
      shift 2
      local skip_backup=0
      local schema_compatible=0
      while [ "$#" -gt 0 ]; do
        case "$1" in
          --skip-backup) skip_backup=1 ;;
          --schema-compatible) schema_compatible=1 ;;
          --dry-run) DRY_RUN=1 ;;
          *) die "未知参数：$1" ;;
        esac
        shift
      done
      do_deploy "$artifact" "$release_id" "$skip_backup" "$schema_compatible"
      ;;
    rollback)
      local schema_compatible=0
      while [ "$#" -gt 0 ]; do
        case "$1" in
          --schema-compatible) schema_compatible=1 ;;
          --dry-run) DRY_RUN=1 ;;
          *) die "未知参数：$1" ;;
        esac
        shift
      done
      do_rollback "$schema_compatible"
      ;;
    *)
      usage
      exit 2
      ;;
  esac
}

main "$@"

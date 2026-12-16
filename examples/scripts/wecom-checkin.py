#!/usr/bin/env python3
"""企业微信打卡查询薄封装脚本（零外部依赖，仅使用 Python 3 标准库）。

用途：
- 作为 a2a-hub Script Worker（建议部署到 ~/.a2a-hub/scripts/wecom-checkin.py），
  调用上游 check_attendance.py 获取原始企业微信打卡 JSON，并归约输出扁平业务状态字段
  （status / checked / shift / checkin_time / notify_title / notify_body / summary）及标准语义通知对象 notify，
  同时完整保留原始字段（query_start / query_end / total_records / records / workday / skipped 等）。
- 配合 Hub 定时任务 notify_mode: "receipt" 实现 0 LLM、0 规则配置的闭环打卡提醒。
"""

import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys

DEFAULT_UPSTREAM_SCRIPT = "~/.agents/skills/wecom-checkin/scripts/check_attendance.py"
MAX_ERR_DETAIL_LEN = 500


def _truncate_detail(text: object, limit: int = MAX_ERR_DETAIL_LEN) -> str:
    s = str(text or "").strip()
    if len(s) <= limit:
        return s
    if limit <= 3:
        return s[:limit]
    return s[: limit - 3] + "..."


def _configure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def fail_json(message: str, code: int = 1) -> None:
    _configure_utf8_stdio()
    print(json.dumps({"error": _truncate_detail(message or "未知错误", MAX_ERR_DETAIL_LEN)}, ensure_ascii=False))
    sys.exit(code)


def resolve_upstream_script(cli_path: str | None) -> Path:
    raw = (cli_path or os.environ.get("WECOM_CHECKIN_SCRIPT") or DEFAULT_UPSTREAM_SCRIPT).strip()
    return Path(raw).expanduser()


def resolve_runner() -> list[str]:
    raw_override = os.environ.get("WECOM_CHECKIN_RUNNER")
    if raw_override is not None:
        override = raw_override.strip()
        if not override:
            fail_json("环境变量 WECOM_CHECKIN_RUNNER 不能为空白")
        try:
            parts = shlex.split(override)
        except ValueError as exc:
            fail_json(f"环境变量 WECOM_CHECKIN_RUNNER 解析失败: {exc}")
        if not parts:
            fail_json("环境变量 WECOM_CHECKIN_RUNNER 为空")
        return parts

    uv_bin = shutil.which("uv")
    if not uv_bin:
        for candidate in ("/opt/homebrew/bin/uv", "/usr/local/bin/uv"):
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                uv_bin = candidate
                break
    if uv_bin:
        return [uv_bin, "run"]

    return [sys.executable or "python3"]


def _record_sort_key(rec: dict) -> tuple[str, str]:
    return (str(rec.get("checkin_date") or ""), str(rec.get("checkin_time") or ""))


def _is_valid_checkin_record(rec: object, expected_type: str, target_date: str | None = None) -> bool:
    if not isinstance(rec, dict):
        return False
    if rec.get("checkin_type") != expected_type:
        return False
    if rec.get("exception_type") == "未打卡":
        return False
    cdate = rec.get("checkin_date")
    if cdate == "1970-01-01":
        return False
    if target_date is not None:
        if not isinstance(cdate, str) or cdate.strip() != target_date:
            return False
    ctime = rec.get("checkin_time")
    if not isinstance(ctime, str) or not ctime.strip():
        return False
    return True


def _extract_workday_reason(workday: dict | None) -> str:
    if not isinstance(workday, dict):
        return ""
    raw = workday.get("reason")
    if raw is None:
        return ""
    return str(raw).strip()


def _extract_upstream_summary(data: dict, fallback: str) -> str:
    raw_sum = data.get("summary")
    if isinstance(raw_sum, str) and raw_sum.strip():
        return raw_sum.strip()
    if isinstance(raw_sum, list):
        parts = [str(x).strip() for x in raw_sum if str(x or "").strip()]
        if parts:
            return "；".join(parts)
    return fallback


def reduce_checkin_result(
    data: dict,
    shift: str,
    cli_date: str | None = None,
    check_workday_only: bool = False,
) -> dict:
    out = dict(data)
    query_date = str(data.get("query_start") or cli_date or datetime.now().strftime("%Y-%m-%d")).strip()

    if "workday" in data and data["workday"] is not None and not isinstance(data["workday"], dict):
        fail_json("上游输出 workday 必须是对象")
    workday = data.get("workday") if isinstance(data.get("workday"), dict) else None
    if workday is None and isinstance(data.get("workdays"), list) and data["workdays"]:
        first_wd = data["workdays"][0]
        if isinstance(first_wd, dict):
            workday = first_wd

    if workday is not None and "is_workday" in workday and workday["is_workday"] is not None:
        if not isinstance(workday["is_workday"], bool):
            fail_json("上游输出 workday.is_workday 必须是布尔值")

    if check_workday_only:
        if data.get("skipped") is True:
            is_wd = False
        elif workday is not None and isinstance(workday.get("is_workday"), bool):
            is_wd = workday["is_workday"]
        else:
            fail_json("上游输出缺少有效的 workday.is_workday 布尔值")

        if not is_wd:
            reason = _extract_workday_reason(workday) or _extract_upstream_summary(
                data, f"{query_date} 非工作日，无需打卡。"
            )
            notify_title = f"🏖️ {query_date} 非工作日"
            out.update(
                {
                    "status": "non_workday",
                    "checked": None,
                    "shift": shift,
                    "checkin_time": None,
                    "morning_checked": None,
                    "evening_checked": None,
                    "morning_checkin_time": None,
                    "evening_checkin_time": None,
                    "notify_title": notify_title,
                    "notify_body": reason,
                    "summary": reason,
                    "notify": {
                        "urgency": "none",
                        "title": notify_title,
                        "body": reason,
                        "group": "打卡",
                    },
                }
            )
        else:
            reason = _extract_workday_reason(workday) or _extract_upstream_summary(
                data, f"{query_date} 是工作日。"
            )
            notify_title = f"📅 {query_date} 工作日"
            out.update(
                {
                    "status": "workday",
                    "checked": None,
                    "shift": shift,
                    "checkin_time": None,
                    "morning_checked": None,
                    "evening_checked": None,
                    "morning_checkin_time": None,
                    "evening_checkin_time": None,
                    "notify_title": notify_title,
                    "notify_body": reason,
                    "summary": reason,
                    "notify": {
                        "urgency": "low",
                        "title": notify_title,
                        "body": reason,
                        "group": "打卡",
                    },
                }
            )
        return out

    is_non_workday = bool(data.get("skipped") is True or (workday is not None and workday.get("is_workday") is False))
    if is_non_workday:
        reason = _extract_workday_reason(workday) or _extract_upstream_summary(
            data, f"{query_date} 非工作日，无需打卡。"
        )
        notify_title = f"🏖️ {query_date} 非工作日"
        out.update(
            {
                "status": "non_workday",
                "checked": False,
                "shift": shift,
                "checkin_time": None,
                "morning_checked": False,
                "evening_checked": False,
                "morning_checkin_time": None,
                "evening_checkin_time": None,
                "notify_title": notify_title,
                "notify_body": reason,
                "summary": reason,
                "notify": {
                    "urgency": "none",
                    "title": notify_title,
                    "body": reason,
                    "group": "打卡",
                },
            }
        )
        return out

    if "records" not in data or not isinstance(data["records"], list):
        fail_json("上游输出缺少有效的 records 数组")

    q_start = str(data.get("query_start") or "").strip()
    q_end = str(data.get("query_end") or "").strip()
    target_date = cli_date.strip() if isinstance(cli_date, str) and cli_date.strip() else None
    if not target_date and q_start and q_end and q_start == q_end:
        target_date = q_start

    raw_records = data["records"]
    morning_records = [r for r in raw_records if _is_valid_checkin_record(r, "上班打卡", target_date=target_date)]
    evening_records = [r for r in raw_records if _is_valid_checkin_record(r, "下班打卡", target_date=target_date)]

    earliest_morning = min(morning_records, key=_record_sort_key) if morning_records else None
    latest_evening = max(evening_records, key=_record_sort_key) if evening_records else None

    morning_checked = earliest_morning is not None
    evening_checked = latest_evening is not None
    morning_time = str(earliest_morning["checkin_time"]).strip() if earliest_morning else None
    evening_time = str(latest_evening["checkin_time"]).strip() if latest_evening else None

    if shift == "morning":
        checked = morning_checked
        status = "checked" if checked else "missing"
        checkin_time = morning_time
        if checked:
            notify_title = "✅ 上班卡已打"
            notify_body = f"{query_date} 已打上班卡（{morning_time}）。"
            summary = f"{query_date} 已打上班卡（{morning_time}）"
        else:
            notify_title = "⚠️ 忘记打上班卡了！"
            notify_body = f"{query_date} 尚未检测到上班打卡记录，请尽快打开企业微信补打卡！"
            summary = f"{query_date} 未打上班卡"
    elif shift == "evening":
        checked = evening_checked
        status = "checked" if checked else "missing"
        checkin_time = evening_time
        if checked:
            notify_title = "✅ 下班卡已打"
            notify_body = f"{query_date} 已打下班卡（{evening_time}）。"
            summary = f"{query_date} 已打下班卡（{evening_time}）"
        else:
            notify_title = "⚠️ 忘记打下班卡了！"
            notify_body = f"{query_date} 尚未检测到下班打卡记录，离开前请记得打下班卡！"
            summary = f"{query_date} 未打下班卡"
    else:
        checked = morning_checked and evening_checked
        status = "checked" if checked else "missing"
        checkin_time = evening_time or morning_time
        morning_desc = f"已打上班卡（{morning_time}）" if morning_checked else "未打上班卡"
        evening_desc = f"已打下班卡（{evening_time}）" if evening_checked else "未打下班卡"
        summary = f"{query_date} {morning_desc}，{evening_desc}。"
        if checked:
            notify_title = "✅ 今日上下班卡均已打"
        elif not morning_checked and not evening_checked:
            notify_title = "⚠️ 今日尚未打卡！"
        elif not morning_checked:
            notify_title = "⚠️ 忘记打上班卡了！"
        else:
            notify_title = "⚠️ 忘记打下班卡了！"
        notify_body = summary

    out.update(
        {
            "status": status,
            "checked": checked,
            "shift": shift,
            "checkin_time": checkin_time,
            "morning_checked": morning_checked,
            "evening_checked": evening_checked,
            "morning_checkin_time": morning_time,
            "evening_checkin_time": evening_time,
            "notify_title": notify_title,
            "notify_body": notify_body,
            "summary": summary,
            "notify": {
                "urgency": "normal" if checked else "urgent",
                "title": notify_title,
                "body": notify_body,
                "group": "打卡",
            },
        }
    )
    return out


def main() -> None:
    _configure_utf8_stdio()
    parser = argparse.ArgumentParser(description="企业微信打卡状态薄封装查询")
    parser.add_argument("--shift", choices=["morning", "evening", "all"], default="all", help="班次：morning | evening | all")
    parser.add_argument("--date", help="查询指定日期 (YYYY-MM-DD)")
    parser.add_argument("--workday-only", action="store_true", help="仅在工作日查询打卡，非工作日直接跳过")
    parser.add_argument("--check-workday-only", action="store_true", help="只检查是否工作日，不查询企业微信打卡 API")
    parser.add_argument("--upstream-script", help="上游 check_attendance.py 路径（默认读取 WECOM_CHECKIN_SCRIPT）")
    args = parser.parse_args()

    if args.date:
        try:
            datetime.strptime(args.date, "%Y-%m-%d")
        except ValueError:
            fail_json(f"无效日期格式: {args.date}（期望 YYYY-MM-DD）")

    upstream_path = resolve_upstream_script(args.upstream_script)
    if not upstream_path.is_file():
        fail_json(f"上游打卡脚本不存在: {upstream_path}")

    cmd = [*resolve_runner(), str(upstream_path)]
    if args.date:
        cmd.extend(["--date", args.date])
    if args.workday_only:
        cmd.append("--workday-only")
    if args.check_workday_only:
        cmd.append("--check-workday-only")

    try:
        sub_env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=sub_env,
            shell=False,
            timeout=90,
        )
    except subprocess.TimeoutExpired:
        fail_json("调用上游打卡脚本超时")
    except OSError as exc:
        fail_json(f"拉起上游打卡脚本失败: {exc}")

    raw_out = (proc.stdout or "").strip()
    raw_err = (proc.stderr or "").strip()

    if proc.returncode != 0:
        err_msg = ""
        if raw_out:
            try:
                err_obj = json.loads(raw_out)
                if isinstance(err_obj, dict) and err_obj.get("error"):
                    err_msg = str(err_obj["error"]).strip()
            except json.JSONDecodeError:
                pass
        if not err_msg:
            err_msg = raw_err or raw_out or f"上游打卡脚本退出码 {proc.returncode}"
        fail_json(_truncate_detail(err_msg))

    if not raw_out:
        short_err = _truncate_detail(raw_err, 450)
        fail_json(f"上游打卡脚本输出为空{f'（stderr: {short_err}）' if short_err else ''}")

    try:
        data = json.loads(raw_out)
    except json.JSONDecodeError as exc:
        fail_json(_truncate_detail(f"上游打卡脚本输出非合法 JSON: {exc}"))

    if not isinstance(data, dict):
        fail_json("上游打卡脚本输出顶层必须是 JSON 对象")

    err_val = data.get("error")
    has_err = bool(err_val.strip()) if isinstance(err_val, str) else bool(err_val)
    if has_err:
        err_text = err_val if isinstance(err_val, str) else json.dumps(err_val, ensure_ascii=False)
        fail_json(_truncate_detail(err_text))

    reduced = reduce_checkin_result(
        data,
        args.shift,
        cli_date=args.date,
        check_workday_only=args.check_workday_only,
    )
    print(json.dumps(reduced, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()

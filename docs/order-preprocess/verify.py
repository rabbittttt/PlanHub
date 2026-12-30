"""Offline checks for the order-preprocess 2.0 contract. Standard library only."""
import argparse
import json
from contextlib import closing
from datetime import datetime
from pathlib import Path
import re
import sqlite3

SCHEMA = Path(__file__).with_name("schema.sql")
NAMES = {kind: f"鸿蒙智行{label}.xlsx" for kind, label in (
    ("small_mix", "小订选配比例分析"), ("order_mix", "大定选配比例分析"),
    ("lock_mix", "锁单选配比例分析"), ("cancel", "小订退订分析"),
    ("launch", "首销期订单节奏"), ("sku", "SKU收敛度报告"),
    ("funnel", "订单7级转化报表"), ("fee", "选配金统计"),
)}
# Only these rows count towards fact_count. Keys and catalogs are separate.
FAMILIES = {
    "mix": {"day week month": ("mix",)},
    "cancel": {"day": ("cancel_day", "cancel_version"), "hour": ("cancel_hour", "cancel_version"),
               "all": ("cancel_option",)},
    "launch": {"hour day week": ("launch",)},
    "sku": {"week": ("sku", "top")},
    "funnel": {"week month": ("funnel",)},
    "fee": {"month all": ("fee_volume", "fee_rate", "fee_amount", "fee_rank")},
}
FACTS = sorted({t for family in FAMILIES.values() for tables in family.values() for t in tables})


class ContractError(ValueError):
    """Only the fixed reason may be shared. IDs and counts stay in the local message."""

    def __init__(self, reason, context=""):
        self.reason = reason
        super().__init__(f"{context} {reason}" if context else reason)


def require(ok, message, context=""):
    if not ok:
        raise ContractError(message, context)


def init(db):
    db.executescript(SCHEMA.read_text(encoding="utf-8"))


def check_schema(db):
    require(db.execute("SELECT major,minor FROM op2_contract").fetchall() == [(2, 0)],
            "需要 op2_contract 2.0")
    with closing(sqlite3.connect(":memory:")) as ref:
        init(ref)
        # Validate declared constraints too. A missing FK returns no foreign_key_check errors.
        for kind, name, sql in ref.execute("SELECT type,name,sql FROM sqlite_schema "
                                           "WHERE name GLOB 'op2_*' AND sql IS NOT NULL"):
            row = db.execute("SELECT sql FROM sqlite_schema WHERE type=? AND name=?", (kind, name)).fetchone()
            require(row and row[0] and row[0].split() == sql.split(), f"{name} 定义与 schema.sql 不一致")
            if kind == "table":
                require(not db.execute(f"PRAGMA foreign_key_check({name})").fetchone(),
                        f"{name} 外键不完整")


def timestamp(text, frac=False):
    pattern = "%Y-%m-%d %H:%M:%S" + (".%f" if frac else "")
    try:
        dt = datetime.strptime(text, pattern)
    except ValueError as exc:
        raise ContractError("时间格式无效") from exc
    require(dt.isoformat(" ", timespec="milliseconds" if frac else "seconds") == text, "时间格式无效")
    return dt


def check_periods(db, sid, family, grain):
    n = 0
    last = None
    for key, start, end in db.execute(
        "SELECT period_key,start_at,end_at FROM op2_period WHERE series_id=? ORDER BY period_no", (sid,)
    ):
        n += 1
        dt = timestamp(start)
        require(dt < timestamp(end), "时间区间错误", f"序列 {sid}")
        if key == "total":
            continue
        if key == "last28":
            require(family == "mix" and grain == "day", "近28天只属于每日选配")
            continue
        if family == "launch":
            require(re.fullmatch({"hour": "H", "day": "D", "week": "W"}[grain] + "[1-9][0-9]*", key),
                    "首销期号错误", f"序列 {sid}")
        else:
            fmt = {"hour": "%Y-%m-%d %H", "day": "%Y-%m-%d", "month": "%Y-%m"}
            year, week, _ = dt.isocalendar()
            expected = f"{year:04d}-W{week:02d}" if grain == "week" else dt.strftime(fmt.get(grain, "total"))
            require(key == expected, "周期键和起点不匹配", f"序列 {sid}")
        require(last is None or last < dt, "周期顺序错误", f"序列 {sid}")
        last = dt
    require(n, "无周期", f"序列 {sid}")
    return n


def check_report(db, rid):
    """Validate inside the writer's transaction, before switching op2_head."""
    row = db.execute("SELECT file_name,kind,revision,saved_at,data_as_of,series_count,period_count,"
                     "fact_count FROM op2_report WHERE report_id=?", (rid,)).fetchone()
    require(row, "找不到报表版本", f"报表 {rid}")
    name, kind, revision, saved, cutoff, *expected = row
    require(name == NAMES[kind], "文件名与类型不符")
    require(re.fullmatch("[0-9a-f]{32}", revision), "版本号应为32位小写十六进制")
    require(timestamp(saved, True) >= timestamp(cutoff), "保存时间早于数据截止时间")
    family = "mix" if kind.endswith("_mix") else kind
    counts = [0, 0, 0]
    for sid, grain, phase, scope in db.execute(
        "SELECT series_id,grain,phase,scope FROM op2_series WHERE report_id=?", (rid,)
    ):
        allowed = next((tables for grains, tables in FAMILIES[family].items() if grain in grains.split()), ())
        require(allowed and (family != "launch" or phase > 0), "粒度或阶段不符", f"序列 {sid}")
        members = db.execute("SELECT count(*) FROM op2_member WHERE series_id=?", (sid,)).fetchone()[0]
        require(members >= 2 if scope == "combined" else not members, "合并成员不符", f"序列 {sid}")
        counts[0] += 1
        counts[1] += check_periods(db, sid, family, grain)
        for table in FACTS:
            n = db.execute(f"SELECT count(*) FROM op2_{table} WHERE series_id=?", (sid,)).fetchone()[0]
            if not n:
                continue
            require(table in allowed, f"不应有 {table} 数据", f"序列 {sid}")
            bad = db.execute(f"SELECT 1 FROM op2_{table} JOIN op2_period USING(series_id,period_no) "
                             "WHERE series_id=? AND status<>'observed' LIMIT 1", (sid,)).fetchone()
            require(not bad, "缺测或未上市周期不应有事实记录", f"序列 {sid}")
            if table == "cancel_day":
                bad_day = db.execute(
                    "SELECT period_no FROM op2_cancel_day WHERE series_id=? AND "
                    "(cancelled IS NULL OR small_cancel IS NULL OR order_cancel IS NULL "
                    "OR cancelled <> small_cancel + order_cancel) LIMIT 1", (sid,)
                ).fetchone()
                if bad_day:
                    raise ContractError("日度退订总数或分项缺失或不符", f"序列 {sid} 周期 {bad_day[0]}")
            counts[2] += n
        if family == "fee":
            for (prices,) in db.execute("SELECT prices_fen_json FROM op2_fee_rank "
                                        "WHERE series_id=? AND prices_fen_json IS NOT NULL", (sid,)):
                try:
                    values = json.loads(prices)
                except (ValueError, RecursionError) as exc:
                    raise ContractError("报价 JSON 无效", f"序列 {sid}") from exc
                require(isinstance(values, list) and values and all(type(x) is int and x >= 0 for x in values),
                        "报价必须是非负整数分数组")
    require(counts == expected, "序列/周期/事实数与清单不一致", f"报表 {rid} 预期 {expected}，实际 {counts}")
    return counts


def check(db, require_all=False):
    check_schema(db)
    rows = db.execute("SELECT file_name,report_id FROM op2_current").fetchall()
    require(rows and len(rows) == db.execute("SELECT count(*) FROM op2_head").fetchone()[0],
            "无已发布报表或目录引用无效")
    if require_all:
        missing = set(NAMES.values()) - {name for name, _ in rows}
        require(not missing, f"缺少 {len(missing)} 份当期报表")
    return len(rows), sum(check_report(db, rid)[2] for _, rid in rows)


def _earliest_observed_start(db, report_id: int):
    row = db.execute("""
        SELECT COALESCE(
            MIN(CASE WHEN p.period_key NOT IN ('total', 'last28') THEN p.start_at END),
            MIN(p.start_at)
        )
        FROM op2_series AS s
        JOIN op2_period AS p USING(series_id)
        WHERE s.report_id = ? AND p.status = 'observed'
    """, (report_id,)).fetchone()
    return row[0] if row else None


def publish_report(db, report_id: int, *, allow_history_shrink: bool = False):
    """Call after check_report inside BEGIN IMMEDIATE. Caller commits or rolls back."""
    if not db.in_transaction:
        raise ValueError("需在写事务中发布")
    if not allow_history_shrink:
        row = db.execute("""
            SELECT c.report_id, c.data_as_of, r.data_as_of
            FROM op2_report AS r
            JOIN op2_current AS c ON c.file_name = r.file_name
            WHERE r.report_id = ?
        """, (report_id,)).fetchone()
        if row and row[1] <= row[2]:
            old_start = _earliest_observed_start(db, row[0])
            new_start = _earliest_observed_start(db, report_id)
            if old_start and new_start and new_start > old_start:
                raise ValueError(
                    f"新版本历史起点({new_start})晚于当前已发布版本({old_start})，"
                    "疑似缺少历史数据，停止本次发布"
                )
    cursor = db.execute("""
        INSERT INTO op2_head(file_name, report_id)
        SELECT r.file_name, r.report_id FROM op2_report AS r
        WHERE r.report_id = :new_id
          AND NOT EXISTS (
            SELECT 1 FROM op2_current AS c
            WHERE c.file_name = r.file_name AND c.data_as_of > r.data_as_of
          )
        ON CONFLICT(file_name) DO UPDATE SET report_id = excluded.report_id
    """, {"new_id": report_id})
    if cursor.rowcount != 1:
        raise ValueError("报表不存在或数据截止时间倒退，停止本次发布")


def daily_counts(row):
    """Read total and independently computed components, never deriving a missing count."""
    small = row.get("当日小订后退订", row.get("当日小订退"))
    order = row.get("当日大定后退订", row.get("当日大定退", row.get("当日大定退订")))
    return row.get("当日退订数"), small, order


def sample(db, kind, *, saved="2026-12-01 12:00:00.000", day="2026-12-01",
           allow_history_shrink=False):
    """Small synthetic producer. The caller owns the transaction."""
    name = NAMES[kind]
    start = day + " 10:00:00"
    end = day + " 11:00:00"
    grain = {"launch": "hour", "cancel": "hour", "sku": "week", "funnel": "week",
             "fee": "month"}.get(kind, "day")
    key = {"hour": day + " 10", "day": day, "week": "2026-W49", "month": day[:7]}[grain]
    if kind == "launch":
        key = "H1"
    expected = {"fee": 4, "sku": 2, "cancel": 4}.get(kind, 1)
    series_count = 3 if kind == "cancel" else 1
    rid = db.execute(
        "INSERT INTO op2_report(file_name,kind,run_id,saved_at,data_as_of,series_count,period_count,"
        "fact_count) VALUES(?,?,?,?,?,?,?,?)",
        (name, kind, "sim-" + kind, saved, end, series_count, series_count, expected)
    ).lastrowid
    sid = db.execute(
        "INSERT INTO op2_series(report_id,subject_key,scope,name,brand,phase,grain,sort_no) "
        "VALUES(?,'gen:示例 车型A 2026款','generation','示例 车型A 2026款','示例',?,?,1)",
        (rid, 1 if kind == "launch" else 0, grain)
    ).lastrowid
    db.execute("INSERT INTO op2_period VALUES(?,1,?,?,?,'observed')", (sid, key, start, end))

    def add(sql):
        db.execute(sql, (sid,))

    if kind.endswith("_mix"):
        add("INSERT INTO op2_mix_item VALUES(?,1,'option','版本','示例版','有效订单')")
        add("INSERT INTO op2_mix VALUES(?,1,1,0,0.0,NULL,10)")
    elif kind == "cancel":
        add("INSERT INTO op2_cancel_hour(series_id,period_no,small_orders,cancelled) VALUES(?,1,10,1)")
        add("INSERT INTO op2_cancel_version VALUES(?,1,'示例版',0.1)")
        for grain, key in (("day", day), ("all", "total")):
            sid = db.execute(
                "INSERT INTO op2_series(report_id,subject_key,scope,name,brand,grain,sort_no) "
                "VALUES(?,'gen:示例 车型A 2026款','generation','示例 车型A 2026款','示例',?,1)", (rid, grain)
            ).lastrowid
            db.execute("INSERT INTO op2_period VALUES(?,1,?,?,?,'observed')", (sid, key, start, end))
            if grain == "day":
                counts = daily_counts({"当日小订后退订": 3, "当日大定后退订": 7, "当日退订数": 10})
                db.execute("INSERT INTO op2_cancel_day(series_id,period_no,cancelled,small_cancel,"
                           "order_cancel) VALUES(?,1,?,?,?)", (sid, *counts))
            else:
                add("INSERT INTO op2_cancel_option VALUES(?,1,'版本','示例版',1,10,1,0.1,0,0.1)")
    elif kind == "launch":
        add("INSERT INTO op2_launch(series_id,period_no,converted,direct,orders,locked) VALUES(?,1,2,3,5,0)")
    elif kind == "funnel":
        add("INSERT INTO op2_funnel VALUES(?,1,10,8,7,5,4,3,2,1.5,NULL)")
    elif kind == "sku":
        add("INSERT INTO op2_sku_item VALUES(?,1,'001','示例版',NULL,NULL,NULL)")
        add("INSERT INTO op2_sku VALUES(?,1,1,0.282,1)")
        add("INSERT INTO op2_top VALUES(?,1,'sku',1,0.282,NULL,NULL,NULL)")
    elif kind == "fee":
        add("INSERT INTO op2_fee_rights VALUES(?,600000,'模拟权益')")
        add("INSERT INTO op2_fee_band VALUES(?,1,'total','汇总')")
        add("INSERT INTO op2_fee_volume VALUES(?,1,1,'paid',10)")
        add("INSERT INTO op2_fee_item VALUES(?,1,'外观选配','示例项')")
        add("INSERT INTO op2_fee_rate VALUES(?,1,1,'paid',1,0.3)")
        add("INSERT INTO op2_fee_amount VALUES(?,1,'',0,5000.0,3500.0)")
        add("INSERT INTO op2_fee_rank VALUES(?,1,1,'paid',1,'示例项',0.3,'[300000,500000]')")
    check_report(db, rid)
    publish_report(db, rid, allow_history_shrink=allow_history_shrink)
    return rid


def smoke(db):
    init(db)
    with db:
        sample(db, "lock_mix")
    require(check(db) == (1, 1), "部分发布检查失败")
    try:
        check(db, True)
    except ValueError as exc:
        require("7 份当期" in str(exc), "缺失报表计数错误")
    else:
        raise ValueError("缺少当期报表未被发现")
    for kind in NAMES:
        if kind != "lock_mix":
            with db:
                sample(db, kind)
    require(check(db, True) == (8, 15), "单库全量模拟失败")
    require(db.execute("SELECT cancelled,small_cancel,order_cancel FROM op2_cancel_day").fetchone()
            == (10, 3, 7), "总退和两个分项应独立读取")
    require(daily_counts({"当日小订退": 3, "当日退订数": 10}) == (10, 3, None),
            "不可推算缺失的大定退")
    require(daily_counts({"当日退订数": 0, "当日大定退订": 0}) == (0, None, 0),
            "明确的零与缺失不可互换")
    cancel_id = db.execute("SELECT report_id FROM op2_current WHERE file_name=?",
                           (NAMES["cancel"],)).fetchone()[0]
    for invalid in (8, None):
        try:
            with db:
                db.execute("UPDATE op2_cancel_day SET order_cancel=?", (invalid,))
                check_report(db, cancel_id)
        except ValueError as exc:
            require("日度退订" in str(exc), "日度退订校验异常")
        else:
            raise ValueError("日度退订缺失或不一致未被发现")

    def current():
        return dict(db.execute("SELECT file_name,revision FROM op2_current"))

    first = current()
    with db:
        rid = sample(db, "lock_mix")  # same run and timestamp, new revision
    second = current()
    require([k for k in first if first[k] != second[k]] == [NAMES["lock_mix"]], "逐文件切换失败")
    db.execute("BEGIN IMMEDIATE")
    sample(db, "lock_mix", saved="2026-12-01 12:00:00.001")
    db.rollback()
    require(current() == second, "发布中断未回滚")
    try:
        with db:
            stale = db.execute(
                "INSERT INTO op2_report(file_name,kind,run_id,saved_at,data_as_of,series_count,"
                "period_count,fact_count) VALUES(?,'lock_mix','late','2026-12-01 12:30:00.000',"
                "'2026-12-01 10:00:00',1,1,1)", (NAMES["lock_mix"],)
            ).lastrowid
            publish_report(db, stale)
    except ValueError as exc:
        require("截止时间倒退" in str(exc), "日期回退拦截原因异常")
    else:
        raise ValueError("较晚生成的旧数据覆盖了新版")
    try:
        with db:
            sample(db, "lock_mix", saved="2026-12-01 11:59:00.000")
    except sqlite3.IntegrityError as exc:
        require("stale report" in str(exc), "旧版本拦截原因异常")
    else:
        raise ValueError("旧版覆盖了新版")
    try:
        with db:
            db.execute("INSERT OR REPLACE INTO op2_head SELECT file_name,report_id FROM op2_report "
                       "WHERE file_name=? ORDER BY report_id LIMIT 1", (NAMES["lock_mix"],))
    except sqlite3.IntegrityError as exc:
        require("stale report" in str(exc), "替换式回退拦截异常")
    else:
        raise ValueError("替换式写入绕过旧版保护")
    require(current() == second, "回退保护失败")
    try:
        with db:
            sample(db, "lock_mix", day="2026-12-02", saved="2026-12-02 12:00:00.000")
    except ValueError as exc:
        require("历史起点" in str(exc), "历史起点收缩拦截原因异常")
    else:
        raise ValueError("仅含新周期的增量版本覆盖了含历史的旧版")
    require(current() == second, "历史收缩拦截后版本异常")
    db.execute("BEGIN IMMEDIATE")
    sample(db, "lock_mix", day="2026-12-02", saved="2026-12-02 12:00:00.000",
           allow_history_shrink=True)
    require(current()[NAMES["lock_mix"]] != second[NAMES["lock_mix"]], "显式允许历史收缩失败")
    db.rollback()
    require(current() == second, "显式历史收缩回滚失败")
    sid = db.execute("SELECT series_id FROM op2_series WHERE report_id=?", (rid,)).fetchone()[0]
    require(db.execute("SELECT quantity,stores FROM op2_mix WHERE series_id=?", (sid,)).fetchone()
            == (0, None), "零值与缺失混淆")
    for sql in ("UPDATE op2_mix SET share=28.2 WHERE series_id=?",
                "UPDATE op2_mix SET period_no=99 WHERE series_id=?",
                "INSERT INTO op2_mix VALUES(?,1,1,4,0.4,NULL,10)"):
        try:
            with db:
                db.execute(sql, (sid,))
        except sqlite3.IntegrityError:
            continue
        raise ValueError("单位、外键或唯一性校验失效")
    try:
        with db:
            db.execute("DELETE FROM op2_mix WHERE series_id=?", (sid,))
            check_report(db, rid)
    except ValueError as exc:
        require("清单不一致" in str(exc), "完整性检查异常")
    else:
        raise ValueError("漏写未被发现")
    return check(db, True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, help="只读检查已生成的 V2 测试库")
    parser.add_argument("--require-all", action="store_true", help="要求八份当期报表全部发布")
    args = parser.parse_args()
    try:
        if args.db:
            uri = args.db.resolve(strict=True).as_uri() + "?mode=ro"
            with closing(sqlite3.connect(uri, uri=True, timeout=1)) as db:
                db.execute("PRAGMA query_only=ON")
                db.execute("BEGIN")
                counts = check(db, args.require_all)
            label = "只读检查"
        else:
            with closing(sqlite3.connect(":memory:")) as db:
                counts = smoke(db)
            label = "内存自测"
    except (ValueError, KeyError, OSError, sqlite3.Error) as exc:
        parser.exit(1, f"FAIL {exc}\n")
    print(f"PASS {label}，已发布 {counts[0]} 份，事实记录 {counts[1]} 条")


if __name__ == "__main__":
    main()

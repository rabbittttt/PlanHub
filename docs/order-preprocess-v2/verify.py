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
PUBLISH = """INSERT INTO op2_head(file_name,report_id)
             SELECT file_name,report_id FROM op2_report WHERE report_id=?
             ON CONFLICT(file_name) DO UPDATE SET report_id=excluded.report_id"""


def require(ok, message):
    if not ok:
        raise ValueError(message)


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
    dt = datetime.strptime(text, pattern)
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
        require(dt < timestamp(end), f"序列 {sid} 时间区间错误")
        if key == "total":
            continue
        if key == "last28":
            require(family == "mix" and grain == "day", "近28天只属于每日选配")
            continue
        if family == "launch":
            require(re.fullmatch({"hour": "H", "day": "D", "week": "W"}[grain] + "[1-9][0-9]*", key),
                    f"序列 {sid} 首销期号错误")
        else:
            fmt = {"hour": "%Y-%m-%d %H", "day": "%Y-%m-%d", "month": "%Y-%m"}
            year, week, _ = dt.isocalendar()
            expected = f"{year:04d}-W{week:02d}" if grain == "week" else dt.strftime(fmt.get(grain, "total"))
            require(key == expected, f"序列 {sid} 周期键和起点不匹配")
        require(last is None or last < dt, f"序列 {sid} 周期顺序错误")
        last = dt
    require(n, f"序列 {sid} 无周期")
    return n


def check_report(db, rid):
    """Validate inside the writer's transaction, before switching op2_head."""
    row = db.execute("SELECT file_name,kind,revision,saved_at,data_as_of,series_count,period_count,"
                     "fact_count FROM op2_report WHERE report_id=?", (rid,)).fetchone()
    require(row, f"找不到报表版本 {rid}")
    name, kind, revision, saved, cutoff, *expected = row
    require(re.sub(r"_[0-9]{4}(?:-[0-9]{4})?(?=\.xlsx$)", "", name) == NAMES[kind], "文件名与类型不符")
    require(re.fullmatch("[0-9a-f]{32}", revision), "版本号应为32位小写十六进制")
    require(timestamp(saved, True) >= timestamp(cutoff), "保存时间早于数据截止时间")
    family = "mix" if kind.endswith("_mix") else kind
    counts = [0, 0, 0]
    for sid, grain, phase, scope in db.execute(
        "SELECT series_id,grain,phase,scope FROM op2_series WHERE report_id=?", (rid,)
    ):
        allowed = next((tables for grains, tables in FAMILIES[family].items() if grain in grains.split()), ())
        require(allowed and (family != "launch" or phase > 0), f"序列 {sid} 粒度或阶段不符")
        members = db.execute("SELECT count(*) FROM op2_member WHERE series_id=?", (sid,)).fetchone()[0]
        require(members >= 2 if scope == "combined" else not members, f"序列 {sid} 合并成员不符")
        counts[0] += 1
        counts[1] += check_periods(db, sid, family, grain)
        for table in FACTS:
            n = db.execute(f"SELECT count(*) FROM op2_{table} WHERE series_id=?", (sid,)).fetchone()[0]
            if not n:
                continue
            require(table in allowed, f"序列 {sid} 不应有 {table} 数据")
            bad = db.execute(f"SELECT 1 FROM op2_{table} JOIN op2_period USING(series_id,period_no) "
                             "WHERE series_id=? AND status<>'observed' LIMIT 1", (sid,)).fetchone()
            require(not bad, f"序列 {sid} 缺测或未上市周期不应有事实记录")
            counts[2] += n
        if family == "fee":
            for (prices,) in db.execute("SELECT prices_fen_json FROM op2_fee_rank "
                                        "WHERE series_id=? AND prices_fen_json IS NOT NULL", (sid,)):
                values = json.loads(prices)
                require(isinstance(values, list) and values and all(type(x) is int and x >= 0 for x in values),
                        "报价必须是非负整数分数组")
    require(counts == expected, f"报表 {rid} 序列/周期/事实数与清单不一致，预期 {expected}，实际 {counts}")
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


def sample(db, kind, *, archive=False, saved="2026-12-01 12:00:00.000"):
    """Small synthetic producer. The caller owns the transaction."""
    name = NAMES[kind]
    year = 2026
    if archive:
        name = name[:-5] + "_2021-2025.xlsx"
        year = 2025
    day = f"{year}-12-01"
    start = day + " 10:00:00"
    end = day + " 11:00:00"
    grain = {"launch": "hour", "cancel": "hour", "sku": "week", "funnel": "week",
             "fee": "month"}.get(kind, "day")
    key = {"hour": day + " 10", "day": day, "week": f"{year}-W49", "month": day[:7]}[grain]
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
        "VALUES(?,'demo-01','generation','示例车 2026款','示例',?,?,1)",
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
                "VALUES(?,'demo-01','generation','示例车 2026款','示例',?,1)", (rid, grain)
            ).lastrowid
            db.execute("INSERT INTO op2_period VALUES(?,1,?,?,?,'observed')", (sid, key, start, end))
            if grain == "day":
                add("INSERT INTO op2_cancel_day(series_id,period_no,small_cancel) VALUES(?,1,3)")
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
    db.execute(PUBLISH, (rid,))
    return rid


def smoke(db):
    init(db)
    with db:
        sample(db, "lock_mix", archive=True)
    require(check(db) == (1, 1), "部分发布检查失败")
    try:
        check(db, True)
    except ValueError as exc:
        require("8 份当期" in str(exc), "历史分册误作当期报表")
    else:
        raise ValueError("缺少当期报表")
    with db:
        for kind in NAMES:
            sample(db, kind)
    require(check(db, True) == (9, 16), "全量模拟失败")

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

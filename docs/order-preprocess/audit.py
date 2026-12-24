"""Read-only acceptance of one real order-preprocess database, never the built-in sample."""
import argparse
from contextlib import closing
from datetime import datetime, timedelta
import os
from pathlib import Path
import sqlite3

import verify


DATA = Path(__file__).resolve().parents[3] / "工作台数据"
DEFAULT_DB = Path("database/order-preprocess/order-preprocess.sqlite3")
KPI = {"small_mix": ("小订", "留存小订"), "order_mix": ("大定", "留存大定"),
       "lock_mix": ("交车锁单", "已交付")}

# Probes check whether a field is usable anywhere, not a fixed number of series or sheets.
# An omitted optional grain is a coverage warning, not a contract violation.
PROBES = {
    "cancel": (("cancel_day", "日度退订", "cancelled IS NOT NULL AND p.period_key<>'total'"),
               ("cancel_hour", "分时退订", "small_orders IS NOT NULL AND p.period_key<>'total'"),
               ("cancel_option", "分项退订", "small_orders IS NOT NULL OR cancel_rate IS NOT NULL")),
    "launch": (("launch", "首销阶段大定", "orders IS NOT NULL AND p.period_key<>'total'"),),
    "sku": (("sku", "SKU 周数据", "p.period_key<>'total' AND (share IS NOT NULL OR sales_rank IS NOT NULL)"),
            ("top", "SKU 累计占比", "grouping='sku' AND cumulative_share IS NOT NULL")),
    "funnel": (("funnel", "大定批次", "orders IS NOT NULL AND p.period_key<>'total'"),),
    "fee": (("fee_volume", "选配金订单量", "orders IS NOT NULL"),
            ("fee_rate", "选配比例", "rate IS NOT NULL"),
            ("fee_amount", "选配金额", "mean_option_yuan IS NOT NULL OR mean_actual_yuan IS NOT NULL"),
            ("fee_rank", "选配榜单", "rate IS NOT NULL")),
}


def resolve_db(explicit):
    if explicit is not None:
        return explicit.expanduser(), "指定路径"
    configured = os.environ.get("ORDER_PREPROCESS_DB", "").strip()
    if configured:
        return DATA / Path(configured).expanduser(), "ORDER_PREPROCESS_DB"
    return DATA / DEFAULT_DB, "开发默认路径"


def check_subjects(db, rid):
    for sid, key, scope in db.execute(
        "SELECT series_id,subject_key,scope FROM op2_series WHERE report_id=?", (rid,)
    ):
        where = f"序列 {sid}"
        if scope != "combined":
            verify.require("|" not in key and not key.startswith("combined:"),
                           "独立主体使用合并键或保留分隔符", where)
            continue
        members = list(db.execute(
            "SELECT member_key,name FROM op2_member WHERE series_id=?", (sid,)))
        verify.require(all(k.strip() and name.strip() and "|" not in k and not k.startswith("combined:")
                           for k, name in members), "合并成员键或名称无效", where)
        expected = "combined:" + "|".join(sorted(k for k, _ in members))
        verify.require(key == expected, "合并主体键与排序后的成员不一致", where)


def check_intervals(db, rid, kind, cutoff):
    """Additional offline rules. The writer's check_report has already checked basic keys."""
    previous = None
    for sid, grain, no, key, start, end, status in db.execute("""
        SELECT s.series_id,s.grain,p.period_no,p.period_key,p.start_at,p.end_at,p.status
        FROM op2_series s JOIN op2_period p USING(series_id)
        WHERE s.report_id=? ORDER BY s.series_id,p.period_no
    """, (rid,)):
        where = f"序列 {sid} 周期 {no}"
        if sid != previous:
            previous, rank, last_end, launch_no = sid, 0, None, 0
            verify.require(no == 1, "周期序号未从 1 开始", where)
        new_rank = {"total": 1, "last28": 2}.get(key, 0)
        verify.require(new_rank >= rank, "普通周期、总计、近28天顺序不符", where)
        rank = new_rank
        verify.require(status in ("observed", "inactive", "unknown"), "周期状态无效", where)
        verify.require(status != "observed" or end <= cutoff, "已观测区间晚于业务截止时间", where)
        if rank:
            continue
        verify.require(not last_end or start >= last_end, "普通周期范围重叠", where)
        last_end = end
        if kind == "launch":
            verify.require(int(key[1:]) > launch_no, "首销相对期号倒序", where)
            launch_no = int(key[1:])
            continue
        # The end is exclusive, so midnight at the start of the next period is valid.
        last = datetime.fromisoformat(end) - timedelta(seconds=1)
        if grain == "week":
            year, week, _ = last.isocalendar()
            final_key = f"{year:04d}-W{week:02d}"
        else:
            final_key = last.isoformat(" ")[:len(key)]
        verify.require(final_key == key, "普通周期跨越自然时间边界", where)


def check_numbers(db, rid, kind):
    """A read-only quick_check can omit CHECK expressions. Inspect published values directly."""
    family = "mix" if kind.endswith("_mix") else kind
    tables = {t for group in verify.FAMILIES[family].values() for t in group}
    if family == "fee":
        tables.add("fee_rights")
    for table in sorted(tables):
        # check_schema already matched these definitions against the local schema.sql.
        invalid = []
        for _, column, datatype, *_ in db.execute(f"PRAGMA table_info(op2_{table})"):
            if datatype not in ("INTEGER", "REAL") or column == "series_id":
                continue
            minimum = int(column in ("period_no", "item_no", "band_no", "top_n", "position", "sales_rank"))
            invalid.append(f"f.{column} < {minimum}")
            if datatype == "REAL":
                # Per-order yuan amounts and these two launch indicators are not bounded by 1.
                unbounded = column.endswith("_yuan") or column in ("order_to_lock_days", "lock_to_delivery_days",
                                                                   "order_conversion_rate", "direct_progress")
                maximum = "1.7976931348623157e308" if unbounded else "1"
                invalid.append(f"f.{column} > {maximum}")
        if table == "mix":
            invalid.extend(["(f.base_count=0 AND f.share IS NOT NULL)",
                            "coalesce(f.quantity,f.share,f.stores,f.base_count) IS NULL"])
        bad = db.execute(f"""
            SELECT s.series_id FROM op2_series s JOIN op2_{table} f USING(series_id)
            WHERE s.report_id=? AND ({" OR ".join(invalid)}) LIMIT 1
        """, (rid,)).fetchone()
        if bad:
            raise verify.ContractError(f"op2_{table} 数值范围、单位或分母异常", f"序列 {bad[0]}")


def coverage(db, kind, rid):
    for table, label, predicate in PROBES.get(kind, ()):
        # Only fixed identifiers and predicates defined above are interpolated.
        if not db.execute(f"""
            SELECT 1 FROM op2_series s JOIN op2_{table} f USING(series_id)
            JOIN op2_period p USING(series_id,period_no)
            WHERE s.report_id=? AND p.status='observed' AND ({predicate}) LIMIT 1
        """, (rid,)).fetchone():
            yield "未见可用的" + label
    if kind not in KPI:
        return
    seen = set(db.execute("""
        SELECT DISTINCT s.grain,i.dimension FROM op2_series s
        JOIN op2_mix_item i USING(series_id) JOIN op2_mix m USING(series_id,item_no)
        JOIN op2_period p USING(series_id,period_no)
        WHERE s.report_id=? AND i.role='kpi' AND m.quantity IS NOT NULL
          AND p.status='observed' AND p.period_key NOT IN ('total','last28')
    """, (rid,)))
    for label in KPI[kind]:
        if ("day", label) not in seen:
            yield "未见日度" + label
    if kind != "lock_mix":
        return
    if ("month", "交车锁单") not in seen:
        yield "未见月度交车锁单"
    if not db.execute("""
        SELECT 1 FROM op2_series s JOIN op2_mix_item i USING(series_id)
        WHERE s.report_id=? AND s.grain='month' AND s.scope IN ('generation','combined','model')
          AND i.role='option' AND i.dimension='版本' AND trim(i.label)<>'' LIMIT 1
    """, (rid,)).fetchone():
        yield "车型配置缺月度版本目录"
    if not db.execute("""
        SELECT 1 FROM op2_series s JOIN op2_period p USING(series_id)
        JOIN op2_mix m USING(series_id,period_no) JOIN op2_mix_item i USING(series_id,item_no)
        WHERE s.report_id=? AND s.scope IN ('generation','combined') AND s.grain='day'
          AND p.period_key='last28' AND p.status='observed' AND i.role='option'
          AND (m.quantity IS NOT NULL OR m.share IS NOT NULL) LIMIT 1
    """, (rid,)).fetchone():
        yield "SOP 未见代际近28天选配"
    if db.execute("""
        SELECT 1 FROM op2_series WHERE report_id=? AND scope IN ('generation','combined')
        GROUP BY name,grain HAVING count(*)>1 LIMIT 1
    """, (rid,)).fetchone():
        yield "SOP 存在同名同粒度的多条锁单序列"


def inspect(db, local=False):
    """Return only fixed labels by default. Do not forward database errors or raw rows."""
    objects = {name for name, in db.execute("SELECT name FROM sqlite_schema")}
    if "op2_contract" not in objects:
        if {"run_file", "sheet", "cell"} <= objects:
            raise verify.ContractError("识别到旧单元格库，需指定新业务库")
        raise verify.ContractError("缺少 op2_contract，检查目标库和初始化步骤")
    verify.require(db.execute("PRAGMA quick_check(1)").fetchone() == ("ok",), "SQLite 快速完整性检查失败")
    verify.check_schema(db)
    rows = db.execute("SELECT file_name,report_id,data_as_of,run_id,saved_at FROM op2_current").fetchall()
    catalog = {name: (rid, cutoff, run, saved) for name, rid, cutoff, run, saved in rows}
    verify.require(len(rows) == len(catalog) == db.execute("SELECT count(*) FROM op2_head").fetchone()[0],
                   "发布目录与指针不一致")
    verify.require(set(catalog) <= set(verify.NAMES.values()), "发布目录有未约定的报表名")
    results = [("PASS", "SQLite 快速检查、结构、外键及发布目录")]
    if db.execute("""
        SELECT 1 FROM op2_current c JOIN op2_series s USING(report_id)
        GROUP BY s.subject_key HAVING count(DISTINCT s.scope)>1 LIMIT 1
    """).fetchone():
        results.append(("FAIL", "相同主体键对应不同主体类型"))
    for kind, name in verify.NAMES.items():
        if name not in catalog:
            results.append(("FAIL", kind + " 缺少已发布报表"))
            continue
        rid, cutoff, run, saved = catalog[name]
        try:
            verify.require(rid != 0, "无效报表编号")
            counts = verify.check_report(db, rid)
            verify.require(min(counts) > 0, "已发布报表缺少序列、周期或事实")
            check_numbers(db, rid, kind)
            check_subjects(db, rid)
            check_intervals(db, rid, kind, cutoff)
            warnings = list(coverage(db, kind, rid))
            if run == "sim-" + kind:
                warnings.append("疑似内存自测样例，请核对来源")
            detail = f" 报表 {rid} 保存 {saved} 截止 {cutoff} 序列/周期/事实 {counts}" if local else ""
            if warnings:
                results.append(("WARN", kind + " " + "，".join(warnings) + detail))
            else:
                results.append(("PASS", kind + detail))
        except verify.ContractError as exc:
            results.append(("FAIL", kind + " " + (str(exc) if local else exc.reason)))
        except (ValueError, OverflowError, KeyError, TypeError, sqlite3.Error):
            results.append(("FAIL", kind + " 读取或解析异常，请在内网用 verify.py 定位"))
    return results


def audit(path, local=False):
    try:
        uri = path.resolve(strict=True).as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=2)) as db:
            db.execute("PRAGMA query_only=ON")
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("BEGIN")
            return inspect(db, local)
    except verify.ContractError as exc:
        problem = exc.reason
    except (OSError, RuntimeError):
        problem = "找不到或无法读取目标库或配套 schema.sql"
    except sqlite3.Error as exc:
        code = getattr(exc, "sqlite_errorcode", 0) & 255
        problem = {5: "库正忙，请稍后重试", 6: "库被锁定，请稍后重试",
                   14: "无法打开数据库，请检查文件权限", 26: "文件不是可读的 SQLite 库"}.get(
                       code, "数据库读取失败，请在内网用 verify.py 定位")
    except (ValueError, OverflowError, KeyError, TypeError):
        problem = "库格式或配置无效"
    return [("FAIL", problem)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, help="检查指定库，默认使用开发目录，支持 ORDER_PREPROCESS_DB")
    parser.add_argument("--local", action="store_true", help="显示内网专用的检查细节，不可回传")
    args = parser.parse_args()
    try:
        path, source = resolve_db(args.db)
    except (ValueError, OSError, RuntimeError):
        print("FAIL 数据库路径配置无效")
        return 1
    if args.local:
        print("仅限内网查看，禁止回传", path)
    else:
        print("订单预处理库只读检查", source)
    results = audit(path, args.local)
    for status, detail in results:
        print(status, detail)
    failed = any(status == "FAIL" for status, _ in results)
    warnings = any(status == "WARN" for status, _ in results)
    print("结论", "FAIL" if failed else "WARN" if warnings else "PASS", "同批业务数值需另行对账")
    return 1 if failed else 2 if warnings else 0


if __name__ == "__main__":
    raise SystemExit(main())

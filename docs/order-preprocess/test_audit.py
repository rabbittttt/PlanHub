"""Run with the shared Python, no production files or services required."""
from contextlib import closing
from pathlib import Path
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import audit
import verify


def populate(db):
    verify.init(db)
    with db:
        for kind in verify.NAMES:
            rid = verify.sample(db, kind)
            db.execute("UPDATE op2_report SET run_id=? WHERE report_id=?", ("PRIVATE_RUN_" + kind, rid))
            if kind not in audit.KPI:
                continue
            sid, = db.execute("SELECT series_id FROM op2_series WHERE report_id=?", (rid,)).fetchone()
            for no, label in enumerate(audit.KPI[kind], 2):
                db.execute("INSERT INTO op2_mix_item VALUES(?,?,'kpi',?,'',NULL)", (sid, no, label))
                db.execute("INSERT INTO op2_mix VALUES(?,1,?,0,NULL,NULL,NULL)", (sid, no))
            db.execute("UPDATE op2_report SET fact_count=3 WHERE report_id=?", (rid,))
            if kind == "lock_mix":
                db.execute("INSERT INTO op2_period VALUES(?,4,'last28','2026-11-03 11:00:00',"
                           "'2026-12-01 11:00:00','observed')", (sid,))
                db.execute("INSERT INTO op2_mix VALUES(?,4,1,3,0.3,NULL,10)", (sid,))
                month = db.execute("""
                    INSERT INTO op2_series(report_id,subject_key,scope,name,brand,phase,grain,sort_no)
                    SELECT report_id,subject_key,scope,name,brand,phase,'month',sort_no
                    FROM op2_series WHERE series_id=?
                """, (sid,)).lastrowid
                db.execute("INSERT INTO op2_period VALUES(?,1,'2026-12','2026-12-01 00:00:00',"
                           "'2026-12-01 11:00:00','observed')", (month,))
                db.execute("INSERT INTO op2_mix_item VALUES(?,1,'kpi','交车锁单','',NULL)", (month,))
                # A version without orders is still a valid catalog entry.
                db.execute("INSERT INTO op2_mix_item VALUES(?,2,'option','版本','PRIVATE_MODEL',NULL)", (month,))
                db.execute("INSERT INTO op2_mix VALUES(?,1,1,0,NULL,NULL,NULL)", (month,))
                db.execute("UPDATE op2_report SET series_count=2,period_count=3,fact_count=5 "
                           "WHERE report_id=?", (rid,))


class AuditTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "PRIVATE_FOLDER #测试" / "order-preprocess.sqlite3"
        self.path.parent.mkdir()
        with closing(sqlite3.connect(self.path)) as db:
            populate(db)

    def modify(self, sql):
        with closing(sqlite3.connect(self.path)) as db:
            db.executescript(sql)
            db.commit()

    def cli(self, expected):
        proc = subprocess.run(
            [sys.executable, "-B", "-X", "utf8", audit.__file__, "--db", str(self.path)],
            capture_output=True, encoding="utf-8",
        )
        self.assertEqual(proc.returncode, expected, (proc.stdout, proc.stderr))
        self.assertEqual(proc.stderr, "")
        for marker in ("PRIVATE", "2026-", str(self.path), "示例版", ".sqlite3"):
            self.assertNotIn(marker, proc.stdout)
        return proc.stdout

    def test_full_readonly(self):
        before = self.path.read_bytes()
        self.assertIn("结论 PASS", self.cli(0))
        self.assertEqual(before, self.path.read_bytes())
        self.assertIn("2026-12-01", str(audit.audit(self.path, local=True)))

    def test_target_selection(self):
        with patch.dict(os.environ, {"ORDER_PREPROCESS_DB": "staging/another.sqlite3"}):
            self.assertEqual(audit.resolve_db(None)[0], audit.DATA / "staging/another.sqlite3")
            self.assertEqual(audit.resolve_db(self.path)[0], self.path)
        with patch.dict(os.environ, {"ORDER_PREPROCESS_DB": ""}):
            self.assertEqual(audit.resolve_db(None)[0], audit.DATA / audit.DEFAULT_DB)

    def test_missing_file_never_created(self):
        self.path = self.path.with_name("PRIVATE_ABSENT.sqlite3")
        self.assertIn("FAIL", self.cli(1))
        self.assertFalse(self.path.exists())

    def test_legacy_and_malformed(self):
        self.path = self.path.with_name("legacy.sqlite3")
        self.modify("CREATE TABLE run_file(x); CREATE TABLE sheet(x); CREATE TABLE cell(x);")
        self.assertIn("旧单元格库", self.cli(1))
        self.path = self.path.with_name("bad.sqlite3")
        self.path.write_bytes(b"PRIVATE_INVALID_DATABASE")
        self.assertIn("FAIL", self.cli(1))

    def test_ignores_unpublished_versions(self):
        self.modify("""
            INSERT INTO op2_report(file_name,kind,run_id,saved_at,data_as_of,series_count,period_count,fact_count)
            SELECT file_name,kind,'PRIVATE_STAGING','2026-12-02 12:00:00.000',data_as_of,1,1,1
            FROM op2_current WHERE kind='cancel';
        """)
        self.assertIn("结论 PASS", self.cli(0))

    def test_invalid_period_status(self):
        self.modify("UPDATE op2_period SET status='unknown' WHERE series_id IN (SELECT series_id FROM op2_sku)")
        self.assertIn("sku 缺测或未上市周期", self.cli(1))

    def test_incompatible_schema(self):
        self.modify("DROP TRIGGER op2_guard_insert")
        self.assertIn("op2_guard_insert", self.cli(1))

    def test_foreign_key(self):
        self.modify("PRAGMA foreign_keys=OFF; UPDATE op2_mix SET item_no=98765 WHERE item_no=2")
        self.assertIn("外键不完整", self.cli(1))

    def test_bypassed_range_checks(self):
        self.modify("PRAGMA ignore_check_constraints=ON; UPDATE op2_mix SET share=28.2")
        text = self.cli(1)
        self.assertTrue("快速完整性" in text or "op2_mix 数值范围" in text)
        self.assertNotIn("28.2", text)

    def test_unbounded_progress_and_days(self):
        self.modify("UPDATE op2_launch SET direct_progress=2.3,order_conversion_rate=1.25")
        self.assertIn("结论 PASS", self.cli(0))

    def test_independent_errors_are_redacted(self):
        self.modify("""
            UPDATE op2_report SET fact_count=874953 WHERE kind='order_mix';
            UPDATE op2_cancel_day SET cancelled=small_cancel;
            UPDATE op2_fee_rank SET prices_fen_json='PRIVATE_INVALID_JSON';
            DELETE FROM op2_head WHERE report_id IN (SELECT report_id FROM op2_report WHERE kind='sku');
        """)
        text = self.cli(1)
        for cause in ("order_mix 序列/周期/事实数", "cancel 日度退订", "fee 报价 JSON", "sku 缺少"):
            self.assertIn(cause, text)
        self.assertNotIn("874953", text)
        self.assertIn("874953", str(audit.audit(self.path, local=True)))

    def test_optional_coverage(self):
        self.modify("DELETE FROM op2_mix_item WHERE label='PRIVATE_MODEL'")
        self.assertIn("WARN lock_mix 车型配置缺月度版本目录", self.cli(2))

    def test_member_keys(self):
        self.modify("""
            UPDATE op2_series SET scope='combined',subject_key='combined:gen:B|gen:A'
            WHERE report_id IN (SELECT report_id FROM op2_current WHERE kind='funnel');
            INSERT INTO op2_member SELECT series_id,'gen:A','PRIVATE_A' FROM op2_series WHERE scope='combined';
            INSERT INTO op2_member SELECT series_id,'gen:B','PRIVATE_B' FROM op2_series WHERE scope='combined';
        """)
        self.assertIn("合并主体键", self.cli(1))
        self.modify("UPDATE op2_series SET subject_key='combined:gen:A|gen:B' WHERE scope='combined'")
        self.assertIn("结论 PASS", self.cli(0))

    def test_time_and_summary_order(self):
        self.modify("""
            UPDATE op2_report SET data_as_of='2026-12-01 10:59:59' WHERE kind='launch';
            INSERT INTO op2_period SELECT series_id,5,'total',start_at,end_at,status
            FROM op2_period WHERE period_key='last28';
            UPDATE op2_report SET period_count=4 WHERE kind='lock_mix';
            UPDATE op2_period SET start_at='2026-11-30 10:00:00',period_key='2026-11-30'
            WHERE series_id IN (SELECT series_id FROM op2_cancel_day);
        """)
        text = self.cli(1)
        for cause in ("晚于业务截止时间", "近28天顺序不符", "跨越自然时间边界"):
            self.assertIn(cause, text)


if __name__ == "__main__":
    unittest.main()

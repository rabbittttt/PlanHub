"""Reference adapter for the intranet producer. No DB driver or workbook dependency."""
from dataclasses import dataclass
from datetime import datetime
import os
from typing import Any, Callable, Optional


@dataclass(frozen=True)
class DetailBatch:
    data: Any              # already loaded, normalized input from one stable snapshot
    snapshot_id: str       # opaque release ID or stable file manifest ID
    data_as_of: str        # verified business cutoff, Beijing time
    complete: bool         # set only after source-specific checks


def _cutoff(value: str) -> datetime:
    if not isinstance(value, str):
        raise ValueError("明细截止时间缺失")
    result = datetime.strptime(value, "%Y-%m-%d %H:%M:%S")
    if result.isoformat(" ", timespec="seconds") != value:
        raise ValueError("明细截止时间格式应为 YYYY-MM-DD HH:MM:SS")
    return result


def load_detail(*, read_file: Callable[[], DetailBatch],
                read_database: Callable[[], DetailBatch],
                required_as_of: str, source: Optional[str] = None):
    """Call once per run. Pass lazy readers so file mode never opens the order DB."""
    mode = os.environ.get("ORDER_DETAIL_SOURCE", "file") if source is None else source
    mode = mode.strip().lower()
    if mode not in ("file", "database"):
        raise ValueError("ORDER_DETAIL_SOURCE 只能是 file 或 database")
    minimum = _cutoff(required_as_of)
    batch = (read_file if mode == "file" else read_database)()
    if (not isinstance(batch, DetailBatch) or batch.complete is not True
            or batch.data is None or not isinstance(batch.snapshot_id, str)
            or not batch.snapshot_id.strip()):
        raise ValueError(f"{mode} 明细批次不完整，停止本次发布")
    if _cutoff(batch.data_as_of) < minimum:
        raise ValueError(f"{mode} 明细未刷新到所需截止时间，停止本次发布")
    return mode, batch


def publish_report(db, report_id: int):
    """Call after check_report inside BEGIN IMMEDIATE. Caller commits or rolls back."""
    if not db.in_transaction:
        raise ValueError("需在写事务中发布")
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

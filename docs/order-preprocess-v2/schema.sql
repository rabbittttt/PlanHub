-- order-preprocess SQLite contract 2.0. Data producer only. Apply once to a test DB.
-- Enable foreign_keys on EVERY writer connection, outside any transaction.
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;
CREATE VIEW op2_contract AS SELECT 2 AS major, 0 AS minor;

-- A report version is immutable. A run may publish several files independently.
CREATE TABLE op2_report (
    report_id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_name TEXT NOT NULL CHECK(length(file_name)>5 AND instr(file_name,'/')=0
                                AND instr(file_name,char(92))=0 AND substr(file_name,-5)='.xlsx'),
    kind TEXT NOT NULL CHECK(kind IN
        ('small_mix','order_mix','lock_mix','cancel','launch','sku','funnel','fee')),
    run_id TEXT NOT NULL CHECK(length(trim(run_id))>0),
    revision TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))) CHECK(length(revision)=32),
    saved_at TEXT NOT NULL CHECK(length(saved_at)=23 AND datetime(saved_at) IS NOT NULL),
    data_as_of TEXT NOT NULL CHECK(length(data_as_of)=19 AND datetime(data_as_of) IS NOT NULL),
    series_count INTEGER NOT NULL CHECK(series_count>0),
    period_count INTEGER NOT NULL CHECK(period_count>0),
    fact_count INTEGER NOT NULL CHECK(fact_count>0),
    UNIQUE(file_name,report_id)
) STRICT;
CREATE INDEX op2_versions ON op2_report(file_name,saved_at DESC,report_id DESC);

-- No staging or retired rows in the catalog. Only switch after validation.
CREATE TABLE op2_head (
    file_name TEXT PRIMARY KEY,
    report_id INTEGER NOT NULL,
    FOREIGN KEY(file_name,report_id) REFERENCES op2_report(file_name,report_id)
) STRICT, WITHOUT ROWID;
-- Also guard an accidental INSERT OR REPLACE, which would skip UPDATE triggers.
CREATE TRIGGER op2_guard_insert BEFORE INSERT ON op2_head
WHEN (SELECT saved_at,report_id FROM op2_report WHERE report_id=NEW.report_id) <
     (SELECT r.saved_at,r.report_id FROM op2_head AS h
      JOIN op2_report AS r USING(report_id) WHERE h.file_name=NEW.file_name)
BEGIN
    SELECT RAISE(ABORT,'stale report');
END;
CREATE TRIGGER op2_no_regression BEFORE UPDATE ON op2_head
WHEN NEW.file_name<>OLD.file_name OR
     (SELECT saved_at,report_id FROM op2_report WHERE report_id=NEW.report_id) <
     (SELECT saved_at,report_id FROM op2_report WHERE report_id=OLD.report_id)
BEGIN
    SELECT RAISE(ABORT,'stale report or renamed head');
END;
CREATE VIEW op2_current AS
    SELECT h.file_name,r.kind,r.report_id,r.revision,r.run_id,r.saved_at,r.data_as_of,
           r.series_count,r.period_count,r.fact_count
    FROM op2_head h JOIN op2_report r ON r.report_id=h.report_id AND r.file_name=h.file_name;

-- A series is a scope, phase, and time grain within one version.
CREATE TABLE op2_series (
    series_id INTEGER PRIMARY KEY,
    report_id INTEGER NOT NULL REFERENCES op2_report ON DELETE CASCADE,
    subject_key TEXT NOT NULL CHECK(length(trim(subject_key))>0),
    scope TEXT NOT NULL CHECK(scope IN ('group','brand','model','generation','combined')),
    name TEXT NOT NULL CHECK(length(trim(name))>0),
    brand TEXT, model TEXT,
    phase INTEGER NOT NULL DEFAULT 0 CHECK(phase>=0),
    phase_label TEXT,
    grain TEXT NOT NULL CHECK(grain IN ('hour','day','week','month','all')),
    sort_no INTEGER NOT NULL CHECK(sort_no>=0),
    UNIQUE(report_id,subject_key,grain,phase)
) STRICT;
CREATE TABLE op2_member (
    series_id INTEGER NOT NULL REFERENCES op2_series ON DELETE CASCADE,
    member_key TEXT NOT NULL, name TEXT NOT NULL,
    PRIMARY KEY(series_id,member_key)
) STRICT, WITHOUT ROWID;
CREATE TABLE op2_period (
    series_id INTEGER NOT NULL REFERENCES op2_series ON DELETE CASCADE,
    period_no INTEGER NOT NULL CHECK(period_no>0),
    period_key TEXT NOT NULL CHECK(length(period_key)>0),
    start_at TEXT NOT NULL CHECK(length(start_at)=19 AND datetime(start_at) IS NOT NULL),
    end_at TEXT NOT NULL CHECK(length(end_at)=19 AND datetime(end_at) IS NOT NULL AND end_at>start_at),
    status TEXT NOT NULL DEFAULT 'observed' CHECK(status IN ('observed','unknown','inactive')),
    PRIMARY KEY(series_id,period_no), UNIQUE(series_id,period_key)
) STRICT, WITHOUT ROWID;

-- Three mix families. A version may exist in the catalog before it has orders.
CREATE TABLE op2_mix_item (
    series_id INTEGER NOT NULL REFERENCES op2_series ON DELETE CASCADE,
    item_no INTEGER NOT NULL CHECK(item_no>0),
    role TEXT NOT NULL CHECK(role IN ('kpi','option','subtotal')),
    dimension TEXT NOT NULL CHECK(length(dimension)>0),
    label TEXT NOT NULL DEFAULT '' CHECK((role='kpi')=(label='')),
    basis TEXT,
    PRIMARY KEY(series_id,item_no), UNIQUE(series_id,role,dimension,label)
) STRICT, WITHOUT ROWID;
CREATE TABLE op2_mix (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL, item_no INTEGER NOT NULL,
    quantity INTEGER CHECK(quantity>=0),
    share REAL CHECK(share BETWEEN 0 AND 1),
    stores INTEGER CHECK(stores>=0),
    base_count INTEGER CHECK(base_count>=0),
    CHECK(quantity IS NOT NULL OR share IS NOT NULL OR stores IS NOT NULL OR base_count IS NOT NULL),
    CHECK(base_count IS NULL OR base_count>0 OR share IS NULL),
    PRIMARY KEY(series_id,period_no,item_no),
    FOREIGN KEY(series_id,period_no) REFERENCES op2_period ON DELETE CASCADE,
    FOREIGN KEY(series_id,item_no) REFERENCES op2_mix_item ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

-- Cancellation dates and order cohorts have different clocks.
CREATE TABLE op2_cancel_day (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL,
    cancelled INTEGER CHECK(cancelled>=0), cancelled_cum INTEGER CHECK(cancelled_cum>=0),
    small_cancel INTEGER CHECK(small_cancel>=0), small_cancel_cum INTEGER CHECK(small_cancel_cum>=0),
    order_cancel INTEGER CHECK(order_cancel>=0), order_cancel_cum INTEGER CHECK(order_cancel_cum>=0),
    small_share REAL CHECK(small_share BETWEEN 0 AND 1),
    conversion_rate REAL CHECK(conversion_rate BETWEEN 0 AND 1),
    small_cancel_rate REAL CHECK(small_cancel_rate BETWEEN 0 AND 1),
    order_cancel_rate REAL CHECK(order_cancel_rate BETWEEN 0 AND 1),
    cancel_rate REAL CHECK(cancel_rate BETWEEN 0 AND 1),
    PRIMARY KEY(series_id,period_no),
    FOREIGN KEY(series_id,period_no) REFERENCES op2_period ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE op2_cancel_hour (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL,
    small_orders INTEGER CHECK(small_orders>=0), cancelled INTEGER CHECK(cancelled>=0),
    small_share REAL CHECK(small_share BETWEEN 0 AND 1),
    conversion_rate REAL CHECK(conversion_rate BETWEEN 0 AND 1),
    small_cancel_rate REAL CHECK(small_cancel_rate BETWEEN 0 AND 1),
    order_cancel_rate REAL CHECK(order_cancel_rate BETWEEN 0 AND 1),
    cancel_rate REAL CHECK(cancel_rate BETWEEN 0 AND 1),
    PRIMARY KEY(series_id,period_no),
    FOREIGN KEY(series_id,period_no) REFERENCES op2_period ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE op2_cancel_version (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL,
    version TEXT NOT NULL, cancel_rate REAL CHECK(cancel_rate BETWEEN 0 AND 1),
    PRIMARY KEY(series_id,period_no,version),
    FOREIGN KEY(series_id,period_no) REFERENCES op2_period ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE op2_cancel_option (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL,
    dimension TEXT NOT NULL, label TEXT NOT NULL, sort_no INTEGER NOT NULL,
    small_orders INTEGER CHECK(small_orders>=0), cancelled INTEGER CHECK(cancelled>=0),
    small_cancel_rate REAL CHECK(small_cancel_rate BETWEEN 0 AND 1),
    order_cancel_rate REAL CHECK(order_cancel_rate BETWEEN 0 AND 1),
    cancel_rate REAL CHECK(cancel_rate BETWEEN 0 AND 1),
    PRIMARY KEY(series_id,period_no,dimension,label),
    FOREIGN KEY(series_id,period_no) REFERENCES op2_period ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE op2_launch (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL,
    converted INTEGER CHECK(converted>=0), converted_cum INTEGER CHECK(converted_cum>=0),
    direct INTEGER CHECK(direct>=0), direct_cum INTEGER CHECK(direct_cum>=0),
    orders INTEGER CHECK(orders>=0), orders_cum INTEGER CHECK(orders_cum>=0),
    retained INTEGER CHECK(retained>=0), retained_cum INTEGER CHECK(retained_cum>=0),
    locked INTEGER CHECK(locked>=0), locked_cum INTEGER CHECK(locked_cum>=0),
    delivered INTEGER CHECK(delivered>=0), delivered_cum INTEGER CHECK(delivered_cum>=0),
    small_conversion_rate REAL CHECK(small_conversion_rate BETWEEN 0 AND 1),
    order_conversion_rate REAL CHECK(order_conversion_rate>=0),
    direct_progress REAL CHECK(direct_progress>=0),
    PRIMARY KEY(series_id,period_no),
    FOREIGN KEY(series_id,period_no) REFERENCES op2_period ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE op2_funnel (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL,
    orders INTEGER CHECK(orders>=0), retained INTEGER CHECK(retained>=0),
    sales_locked INTEGER CHECK(sales_locked>=0), delivery_locked INTEGER CHECK(delivery_locked>=0),
    shipped INTEGER CHECK(shipped>=0), arrived INTEGER CHECK(arrived>=0),
    delivered INTEGER CHECK(delivered>=0),
    order_to_lock_days REAL CHECK(order_to_lock_days>=0),
    lock_to_delivery_days REAL CHECK(lock_to_delivery_days>=0),
    PRIMARY KEY(series_id,period_no),
    FOREIGN KEY(series_id,period_no) REFERENCES op2_period ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE op2_sku_item (
    series_id INTEGER NOT NULL REFERENCES op2_series ON DELETE CASCADE,
    item_no INTEGER NOT NULL CHECK(item_no>0),
    code TEXT NOT NULL CHECK(length(code)>0), version TEXT, exterior TEXT, interior TEXT, wheel TEXT,
    PRIMARY KEY(series_id,item_no), UNIQUE(series_id,code)
) STRICT, WITHOUT ROWID;
CREATE TABLE op2_sku (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL, item_no INTEGER NOT NULL,
    share REAL CHECK(share BETWEEN 0 AND 1), sales_rank INTEGER CHECK(sales_rank>=1),
    PRIMARY KEY(series_id,period_no,item_no),
    FOREIGN KEY(series_id,period_no) REFERENCES op2_period ON DELETE CASCADE,
    FOREIGN KEY(series_id,item_no) REFERENCES op2_sku_item ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE op2_top (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL,
    grouping TEXT NOT NULL CHECK(grouping IN ('sku','exterior_interior_wheel','exterior_interior',
                                            'exterior_wheel','interior_wheel')),
    top_n INTEGER NOT NULL CHECK(top_n>=1),
    cumulative_share REAL CHECK(cumulative_share BETWEEN 0 AND 1),
    exterior TEXT, interior TEXT, wheel TEXT,
    PRIMARY KEY(series_id,period_no,grouping,top_n),
    FOREIGN KEY(series_id,period_no) REFERENCES op2_period ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

-- Option fees. Integer fen for prices, real yuan for per-order means.
CREATE TABLE op2_fee_rights (
    series_id INTEGER PRIMARY KEY REFERENCES op2_series ON DELETE CASCADE,
    credit_fen INTEGER CHECK(credit_fen>=0), terms TEXT
) STRICT;
CREATE TABLE op2_fee_band (
    series_id INTEGER NOT NULL REFERENCES op2_series ON DELETE CASCADE,
    band_no INTEGER NOT NULL CHECK(band_no>0),
    band_kind TEXT NOT NULL CHECK(band_kind IN ('free','range','total')), label TEXT NOT NULL,
    PRIMARY KEY(series_id,band_no), UNIQUE(series_id,label)
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX op2_fee_total ON op2_fee_band(series_id) WHERE band_kind='total';
CREATE TABLE op2_fee_volume (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL, band_no INTEGER NOT NULL,
    basis TEXT NOT NULL CHECK(basis IN ('penetration','paid')),
    orders INTEGER CHECK(orders>=0),
    PRIMARY KEY(series_id,period_no,band_no,basis),
    FOREIGN KEY(series_id,period_no) REFERENCES op2_period ON DELETE CASCADE,
    FOREIGN KEY(series_id,band_no) REFERENCES op2_fee_band ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE op2_fee_item (
    series_id INTEGER NOT NULL REFERENCES op2_series ON DELETE CASCADE,
    item_no INTEGER NOT NULL CHECK(item_no>0), category TEXT NOT NULL, label TEXT NOT NULL,
    PRIMARY KEY(series_id,item_no), UNIQUE(series_id,category,label)
) STRICT, WITHOUT ROWID;
CREATE TABLE op2_fee_rate (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL, band_no INTEGER NOT NULL,
    basis TEXT NOT NULL, item_no INTEGER NOT NULL, rate REAL CHECK(rate BETWEEN 0 AND 1),
    PRIMARY KEY(series_id,period_no,band_no,basis,item_no),
    FOREIGN KEY(series_id,period_no,band_no,basis) REFERENCES op2_fee_volume ON DELETE CASCADE,
    FOREIGN KEY(series_id,item_no) REFERENCES op2_fee_item ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE op2_fee_amount (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL,
    version TEXT NOT NULL, sort_no INTEGER NOT NULL,
    mean_option_yuan REAL CHECK(mean_option_yuan>=0), mean_actual_yuan REAL CHECK(mean_actual_yuan>=0),
    PRIMARY KEY(series_id,period_no,version),
    FOREIGN KEY(series_id,period_no) REFERENCES op2_period ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE op2_fee_rank (
    series_id INTEGER NOT NULL, period_no INTEGER NOT NULL, band_no INTEGER NOT NULL,
    basis TEXT NOT NULL CHECK(basis IN ('penetration','paid')),
    position INTEGER NOT NULL CHECK(position>=1), label TEXT NOT NULL,
    rate REAL CHECK(rate BETWEEN 0 AND 1), prices_fen_json TEXT,
    PRIMARY KEY(series_id,period_no,band_no,basis,position),
    FOREIGN KEY(series_id,period_no) REFERENCES op2_period ON DELETE CASCADE,
    FOREIGN KEY(series_id,band_no) REFERENCES op2_fee_band ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
COMMIT;

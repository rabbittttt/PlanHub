# 订单分析结果数据库的早期适配记录

> **历史资料，仅供追溯。** 新接口请使用[订单预处理 v2.0](order-preprocess-v2/README.md)。下文的列定义、百分比、合并格、环境变量与项目分工均早于实际接入，请勿据此建库。现行七表读取规则见[部署手册](deployment.md#订单预处理结果)及各项目 order_source.py，查询工作表及其子表时必须限定 run_id 和 parent_key。

> 写于 2026-12-18。数据方是另一台电脑上的 `订单分析` 项目（run_all 这套代码），本机只维护网页。
> 本文只描述**数据格式和读取约定**。页面侧要做的事只有一件：把“读共享订单汇总里的结果 Excel”
> 改成“只读 order-preprocess.sqlite3”，读出来的内容与同名 Excel 一致：工作表名、行列坐标、数值、百分比、合并单元格都在。

## 1. 本机怎么拿到库（你没有真库，需要自己造）

真库只在跑真实数据的电脑上生成，**不要等它传过来，本机造一份假数据的**：

1. 数据侧电脑的订单分析仓库里有一个独立脚本 `订单分析/scripts/tools/build_order_preprocess_fake_db.py`
   （只依赖 openpyxl，不 import 订单分析的其它代码，可以直接拷到任何地方运行）：
   ```
   pip install "openpyxl>=3.1,<4"
   python 订单分析/scripts/tools/build_order_preprocess_fake_db.py \
       --source <假数据 Excel 所在目录> \
       --db staging/order-preprocess.sqlite3
   ```
   目录里放你现有的假数据 Excel，**文件名必须与正式结果一致**（例如 `鸿蒙智行小订退订分析.xlsx`，
   带品牌前缀、带 `.xlsx` 后缀）；没有的成绩表可以不放。生成的库结构、百分比规则、区块切分与真库逐格一致
   （该脚本已用真库比对验证过），保存时间写成本次生成时间。
2. 网页按本文第 2～4 节只读这个文件（文件约 0.5 GB，查询请按 `run_id + sheet_key` 走主键，不要整表扫）。本机开发约定：环境变量 `ORDER_ANALYSIS_DB` 指向
   生成的库（例如相对门户根目录的 `staging/order-preprocess.sqlite3`，`staging/` 已在 gitignore 里）。
   正式环境里这个文件的位置由部署决定，不要写死路径；先读环境变量，再按“门户根目录同级的
   `工作台数据/database/order-preprocess/order-preprocess.sqlite3`”兜底。
3. 假数据 Excel 更新后重新跑一遍脚本即可；网页代码不用改，只重启服务。

## 2. 必须先认可的三条约定

1. **只读**。用 `sqlite3.connect(f"file:{path}?mode=ro", uri=True)` 打开，不要在网页服务里建表、迁移、写数据。
   订单分析那边是唯一的写入方，写到一半时网页可能读到旧的完整版本（见第 5 节“一次保存是一整套”）。
2. **Excel 文件名就是结果标识**。库里所有结果都挂在 `run_file.file_name` 下，名字与原来共享“订单汇总”里的 xlsx 文件名一致
   （例如 `鸿蒙智行小订退订分析.xlsx`），**包括 `.xlsx` 后缀**，按后缀判断报表类型时不用改。
   同一个文件可能被多次保存（每次 run_all 一次），**每个文件取 `saved_at` 最大的那一次**，见第 4 节读取规则。
3. **百分比按显示值读**。Excel 里编号格式含 `%` 的单元格，库里 `cell.number` 存的是 Excel 原值（0.523），
   读取时一律换算成显示的百分数 52.3；其他单元格直接读 `number`。这与原来用 openpyxl 读带 `0.0%` 格式的单元格得到的结果一致。
   是否需要换算看 `cell.number_format` 是否含 `%`，并且只在 `abs(number) <= 1.5` 时换算（与原订单分析看板规则相同）。

## 3. 表结构

所有表都带 `run_id`；`sheet_key` 是工作表名（同一文件内唯一）。关系：

```
run(run_id)              一次运行（正式环境一整轮 run_all 共用一个；单独运行脚本时每个目录各一个）
 └ run_file              该次运行里的一个结果文件（file_name ≈ 原 xlsx 文件名）
     └ sheet             该文件的工作表（parent_key = file_id）
         ├ block         工作表里按空行、空列切出的独立小表（页面上一块一块的表）
         │   └ block_cell 区块单元格（行号、列号从 0 开始，相对区块左上角）
         ├ cell          工作表的每个单元格（行号、列号与 Excel 一致，从 1 开始）
         └ merge         合并区域（min_col=1 表示整行合并）
```

```sql
CREATE TABLE run (            -- 一次运行
    run_id      TEXT PRIMARY KEY,
    created_at  TEXT NOT NULL  -- 本地时间 'YYYY-MM-DD HH:MM:SS.SSS'
);
CREATE TABLE run_file (       -- 结果文件
    run_id      TEXT NOT NULL,
    file_id     TEXT NOT NULL,  -- 共享订单汇总下的相对名（默认与 file_name 相同）
    file_name   TEXT NOT NULL,  -- 文件名，按这个名字找，必须与写库时一致
    run_key     TEXT NOT NULL,  -- 通常等于 run_id
    source      TEXT,           -- 写这个结果的脚本路径
    saved_at    TEXT NOT NULL,  -- 保存时间，同一文件多次保存时取最大
    sheets      INTEGER NOT NULL, rows INTEGER NOT NULL, cells INTEGER NOT NULL,
    PRIMARY KEY (run_id, file_id)
);
CREATE TABLE sheet (          -- 工作表
    run_id      TEXT NOT NULL,
    sheet_key   TEXT NOT NULL,  -- 工作表名，例如 '鸿蒙智行 by周'、'问界 M9 2026款_日度退订'
    parent_key  TEXT,           -- 所属文件 = run_file.file_id
    ordinal     INTEGER NOT NULL,  -- 工作表顺序（与原 Excel 里 worksheet 顺序一致）
    name        TEXT NOT NULL, rows INTEGER NOT NULL, cols INTEGER NOT NULL,
    freeze      TEXT,           -- 冻结窗格，忽略即可
    state       TEXT NOT NULL,  -- 'visible'
    PRIMARY KEY (run_id, sheet_key)
);
CREATE TABLE block (          -- 页面上的一个小表
    run_id      TEXT NOT NULL,
    sheet_key   TEXT NOT NULL,
    block_no    INTEGER NOT NULL,
    title       TEXT,           -- 取区块首行第一个非空文本
    min_row     INTEGER NOT NULL, max_row INTEGER NOT NULL,  -- 原 Excel 行号
    min_col     INTEGER NOT NULL, max_col INTEGER NOT NULL,  -- 原 Excel 列号
    row_count   INTEGER NOT NULL, col_count INTEGER NOT NULL,
    row_starts  TEXT,           -- JSON 数组：区块内第 i 行对应的原 Excel 行号
    PRIMARY KEY (run_id, sheet_key, block_no)
);
CREATE TABLE cell (           -- 工作表单元格（最有用：按 Excel 坐标取数）
    run_id      TEXT NOT NULL,
    sheet_key   TEXT NOT NULL,
    row         INTEGER NOT NULL,  -- 1 起，与 openpyxl cell.row 相同
    col         INTEGER NOT NULL,  -- 1 起
    number      REAL,              -- 数值（百分比格式时是 Excel 原值 0~1）
    number_format TEXT NOT NULL,   -- 编号格式，如 '0.0%'、'General'
    data_type   TEXT NOT NULL,     -- 'n' 数值 / 's' 文本 / 'f' 公式文本
    text        TEXT,              -- 文本单元格内容；数值单元格为 NULL
    PRIMARY KEY (run_id, sheet_key, row, col)
);
CREATE TABLE merge (          -- 合并区域
    run_id TEXT NOT NULL, sheet_key TEXT NOT NULL, block_no INTEGER,
    min_row INTEGER NOT NULL, min_col INTEGER NOT NULL,
    max_row INTEGER NOT NULL, max_col INTEGER NOT NULL
);
CREATE TABLE block_cell (     -- 区块单元格（两者都有值，按需要选）
    run_id TEXT NOT NULL, sheet_key TEXT NOT NULL, block_no INTEGER NOT NULL,
    row INTEGER NOT NULL,       -- 0 起，相对区块
    col INTEGER NOT NULL,       -- 0 起，相对区块
    number REAL, number_format TEXT NOT NULL, text TEXT,
    PRIMARY KEY (run_id, sheet_key, block_no, row, col)
);
```

要点：

- **`cell` 就是原 Excel 的单元格**。原来用 `ws.cell(r, c).value`、`ws.sheetnames`、`ws.max_row`、`ws.merged_cells.ranges` 的地方，
  都能一一对上。`sheet.rows / sheet.cols` 对应 `max_row / max_column`。
- **合并区域**：Excel 里被合并“覆盖”的单元格（非左上角）也写进了 `cell`，值是左上角的值，`number_format` 取左上角的格式——
  与原 openpyxl 读到的一致。真正需要“哪些格是合并产生的”时再查 `merge`。
- 整行合并（标题行、等）在 `cell` 里按 `min_col=1` 的普通合并区域记录。
- `block` 是给“页面上一个标题一个表”的页面用的：空行分段、空列分块，列宽 <3 的碎块不记录。
  一个 sheet 里纵向叠着多个表（例如《小订退订分析》一张 sheet 里叠着“地理区域退订比例”“版本退订比例”“电池包退订比例”）
  时，每张表是一个 block。原来按“找表头行 → 往下读”的逻辑，可以直接换成按 block 读。
- **数值列**：`cell.number` 为 NULL 而 `cell.text` 有值的是文本格；只有文本的格（含表头、指标名）只出现在 `text`。

## 4. 读取规则（照着做即可）

### 4.1 找到“最新的那一版”

原来看文件 mtime 判断新旧；现在看 `run_file.saved_at`：

```sql
-- 每个文件最新一次保存
SELECT r.* FROM run_file r
JOIN (SELECT file_id, MAX(saved_at) AS saved_at FROM run_file GROUP BY file_id) latest
  ON latest.file_id = r.file_id AND latest.saved_at = r.saved_at;
```

按文件名取一个文件：

```sql
SELECT * FROM run_file WHERE file_name = ? ORDER BY saved_at DESC LIMIT 1;
```

正式环境里一次 run_all 的 8 个文件**不是同时写完的**（几个脚本并行跑）。如果页面要同时读多个文件并保证它们来自同一轮，
按 `run_id` 挑“包含全部所需文件、且 `created_at` 最大”的那一轮：

```sql
SELECT run_id FROM run_file WHERE file_name IN (...) GROUP BY run_id
HAVING COUNT(DISTINCT file_name) = <所需文件数> ORDER BY MAX(saved_at) DESC LIMIT 1;
```

单个文件各自取最新也能用（与原来看每个文件的 mtime 等价）。

### 4.2 读一个工作表

```python
def get_sheet(conn, file_name, sheet_name):
    f = conn.execute("SELECT run_id, file_id FROM run_file WHERE file_name=? ORDER BY saved_at DESC LIMIT 1",
                     (file_name,)).fetchone()
    run_id, file_id = f
    meta = conn.execute("SELECT rows, cols FROM sheet WHERE run_id=? AND parent_key=? AND sheet_key=?",
                        (run_id, file_id, sheet_name)).fetchone()
    cells = {}
    for row, col, number, fmt, data_type, text in conn.execute(
            "SELECT row, col, number, number_format, data_type, text FROM cell WHERE run_id=? AND sheet_key=?",
            (run_id, sheet_name)):
        if number is None:
            value = text
        elif "%" in (fmt or "") and abs(number) <= 1.5:
            value = round(number * 100, 10)   # 百分比 → 显示值，与 openpyxl 读带百分比格式的格一致
        else:
            value = number
        cells[(row, col)] = value
    return meta[0], meta[1], cells         # max_row, max_col, {(row, col): value}
```

（`sheet_key` 在同一文件内唯一；两个文件都有 `鸿蒙智行 by周` 时，**先按 `run_id` 锁定文件再按 sheet 查**，不要只按 sheet 名查。）

### 4.3 pandas 用法

原代码用 `pd.read_excel(path, sheet_name=...)` 的地方，可以：

```python
import pandas as pd
rows = pd.read_sql_query(
    "SELECT row, col, number, number_format, text FROM cell WHERE run_id=? AND sheet_key=?",
    conn, params=(run_id, sheet_name))
# 展开成 (row, col) → value 的二维表后再按原逻辑处理；百分比按 4.2 的规则换算
```

不建议整表 `SELECT *` 到内存后再循环——最大的工作表约 1189 列 × 12 行、单个文件上百万个单元格，按 sheet 查即可。

## 5. 8 个结果文件里有什么（与原来同名 xlsx 完全一样）

| file_name | 页面通常用到的 sheet | 说明 |
|---|---|---|
| 鸿蒙智行订单7级转化报表.xlsx | 鸿蒙智行by月 / 各品牌by月 / 各代际 by月 | 多维表头 |
| 鸿蒙智行首销期订单节奏.xlsx | `<代际>by时/by天/by周` | 12 行指标 × 时间列 |
| 鸿蒙智行小订退订分析.xlsx | `<代际>_日度退订`、`_选配退订`、`_小订分时退订` | `_选配退订` 一张 sheet 纵向多块 |
| 鸿蒙智行选配金统计.xlsx | `<代际>_选配渗透率`、`_付费选配占比` | 两行表头 + 合并 |
| 鸿蒙智行SKU收敛度报告.xlsx | `<代际>_SKU`、`<代际>_组合` | 分块排布 |
| 鸿蒙智行大定选配比例分析.xlsx | `<代际> by天/by周/by月` | 多维表头 |
| 鸿蒙智行锁单选配比例分析.xlsx | `<代际> by天/by周/by月` | 多维表头 |
| 鸿蒙智行小订选配比例分析.xlsx | `<代际> by天/by周/by月` | 多维表头 |

内部系统里还有存档版本（`*_2021-2025.xlsx`），原始 Excel 里就会出现，库里与它们同样处理，按文件名区分即可。
**`鸿蒙智行销量数据汇总.xlsx` 不在库里**——它由别的项目维护，仍然读共享目录里的 Excel。

## 6. 计划工作台里需要改的地方（按项目核对）

门户本身（`portal/`）只做入口注册，**不用改**，也不允许改子应用源码来适配门户。下面是会读订单分析结果的子应用：

| 目录 | 现在怎么读 | 要改什么 |
|---|---|---|
| `../订单分析`（orderiq） | `WorkbookStore.load()` 从共享订单汇总目录读全部 xlsx | **订单分析仓库已经自己适配好了**：那边只在环境变量 `ORDER_ANALYSIS_OUTPUT_FORMAT=database` 时读库，默认仍是 Excel。网页侧不需要另做接线；发布包要包含订单分析那边的改动 |
| `../销量预测` | `scripts/generate_html/core/data_paths.py` 的 `orders_input_directory()`，刷新工具扫描订单汇总 | 只用了订单输入目录、发布自己的派生销量汇总；**没有直接读上面 8 个结果文件**。要确认的是“订单输入目录里不再有那 8 个 xlsx”后它能否正常工作（扫描时不因文件消失报错）；销量数据汇总仍读 Excel。是否切由你们决定 |
| `../配置管理` | `order_analysis_source.py`：`openpyxl.load_workbook` 读《首销期订单节奏》《小订选配比例分析》《小订退订分析》《大定/锁单选配比例分析》 | **要改**：按第 3～4 节从 `cell` 读 worksheet，逻辑（按 `by天`/`_日度退订` 等 sheet 名匹配、日期换算、指标/统计类型行）保持不变。sheet 名、行列坐标完全一致，主要替换“读工作簿”这一层。`product_profiles.py` 的 `LOCK_WORKBOOK` 常量也只是文件名，读取入口改掉即可 |
| `../数据速查` | README 提到“订单汇总”是共享根子目录，代码里没有直接读结果文件 | 目前**不需要改**；后续若接入再按本文做 |
| `../销量规律` | `static/analyze_sales_patterns.py`：读《小订退订分析》《小订选配比例分析》等，按文件名判断来源类型 | **不在门户注册列表里**，但仍在使用就要改：文件名判断逻辑不变，读取入口从 xlsx 换成 `cell` |
| `../SOP维护` | `sop/reconcile.py`、`sop/paths.py`：扫描订单汇总目录做对账 | **不在门户注册列表里**，但对账逻辑要能处理“目录里没有这些报表文件、结果在库里”的情况 |

## 7. 验收方法（用假库）

1. `sqlite3 staging/order-preprocess.sqlite3`，检查：
   - `SELECT file_name, saved_at FROM run_file ORDER BY file_name;` → 你放进假数据目录的每个文件一行；
   - 随便挑一个 sheet：`SELECT * FROM sheet WHERE parent_key=(SELECT file_id FROM run_file WHERE file_name='鸿蒙智行小订退订分析.xlsx' LIMIT 1) LIMIT 5;`
2. 页面上挑 3 个原先有 Excel 的指标对比（例如“小订退订分析 / 鸿蒙智行 Q3 版 2026款_日度退订 / 累计小订退”总计数），与改造前截图逐数核对；
   百分比按第 2 节规则读出来应是 52.3 这种“显示值”。
3. 让页面在“文件不存在”的情况下（例如把环境变量指向空目录）给出明确错误，而不是白屏或 0。
   库里没有某个结果文件时（假数据缺表，或跑完还没写过）也要按“暂无数据”处理。
4. 真实数据到位后（订单分析在正式机跑一次 database 模式），只需要换 `ORDER_ANALYSIS_DB` 的路径，不再改代码。

## 8. 不要做的事

- 不要假设库里有 `销量数据汇总`，也不要写库、建表或修改 schema。
- 不要把 `run_id`、`saved_at` 当业务字段展示给用户。
- 不要把假数据里的数值当业务结论或写进文档/测试期望值以外的地方。
- 不要为了适配改门户 `apps.json` 之外的外壳代码，也不要改订单分析仓库来迁就页面。

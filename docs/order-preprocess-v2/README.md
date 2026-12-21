# 订单预处理数据接口 v2.0（交接修订 3）

供内网预处理程序和五个网页项目共同实现。本文定义目标接口，当前网页读法仍见工作台部署手册。接入前先在隔离测试库联调，**不要把新库直接替换到旧网页环境**。

## 交付内容

- [schema.sql](schema.sql) 是接口 v2.0 的 SQLite 建表脚本，列名、类型、主外键和索引以此为准。只由数据侧在空测试库初始化一次，最低 SQLite 3.37，要求支持 STRICT 表。可用 `..\.venv\Scripts\python.exe -c "print(__import__('sqlite3').sqlite_version)"` 核对实际运行库版本。
- [verify.py](verify.py) 用 Python 标准库提供 8 类模拟写入、逐报表发布保护和离线只读验收。交接包只含 README.md、schema.sql、verify.py，放在同一目录即可运行。本次修订保持 schema.sql 和版本号不变。

## 原始明细与结果输出

- 内网沿用已有 `INPUT_FORMAT` 和 `OUTPUT_FORMAT`，由使用者分别手动选择。当前保持原来的文件输入和生产输出设置。明细数据稳定后由使用者自行切换，不增加过渡期开关、命令行参数、批次表或自动切源逻辑。网页的 `ORDER_SOURCE_MODE` 只控制预处理结果的读取。
- **数据库模式下只写一个结果库，订单网页也只读这一个结果库。** 8 类报表共用 `<数据根>/database/order-preprocess/order-preprocess.sqlite3`，允许只更新其中几份。没有待合并的历史库，不按年份或报表拆库，不扫描其他库，不要求导入历史分册。明细来源由内网管理，网页不连接原始明细库。
- 开发版数据根为 `工作台数据`，部署版按 `databaseDirectory` 定位。独立运行时已有的 `ORDER_PREPROCESS_DB` 可替换默认路径，相对路径基于订单汇总目录的上两级。联调时在隔离目录使用同名测试库，一次只指定一个目标。
- 数据侧直接从计算结果批量写库，网页按业务字段查询。读写库均不经过中间 xlsx。库中不存 Excel 行列号、格式、公式、合并区域或图片。公式提供计算后的业务值。
- **Excel 维持原状。** 文件输入、报表导出、`<数据根>/shared/订单汇总/` 下的文件发现、历史分册和读取规则均不改，不要求同时生成 Excel 和数据库。销量汇总、车型配置的活动资料、SOP 计划、用户上传等继续走原有接口。门户不代查数据库。

## 1. 逻辑文件清单

`file_name` 是跨来源的报表标识，沿用下列基本文件名。即使不生成 Excel 也必须填写。这些名称标识同一库内的报表，不需要创建对应的物理文件。

| kind | 当期 file_name | 允许的 grain | 业务事实表，省略 op2_ |
|---|---|---|---|
| small_mix | 鸿蒙智行小订选配比例分析.xlsx | day / week / month | mix |
| order_mix | 鸿蒙智行大定选配比例分析.xlsx | day / week / month | mix |
| lock_mix | 鸿蒙智行锁单选配比例分析.xlsx | day / week / month | mix |
| cancel | 鸿蒙智行小订退订分析.xlsx | day / hour / all | cancel_day、cancel_hour、cancel_version、cancel_option |
| launch | 鸿蒙智行首销期订单节奏.xlsx | hour / day / week | launch |
| sku | 鸿蒙智行SKU收敛度报告.xlsx | week | sku、top |
| funnel | 鸿蒙智行订单7级转化报表.xlsx | week / month | funnel |
| fee | 鸿蒙智行选配金统计.xlsx | month / all | fee_volume、fee_rate、fee_amount、fee_rank |

数据库模式按每份报表实际包含的时间范围读取。保留报表已有的历史周期，无需恢复历史合并逻辑。禁止把路径、脚本名或用户名写进文件名。

## 2. 文件版本与发布

### 2.1 谁决定读哪个版本

- `op2_contract` 必须返回单行 `(major,minor)=(2,0)`。判断版本不能依赖文件大小、修改时间或目录。未来破坏性改动升主版本，未知版本在明确兼容前停止刷新。
- `op2_report` 一行代表一个不可变的结果版本。每次保存都插入新行，`report_id` 由库分配，`revision` 由默认值生成 32 位小写十六进制随机标识，禁止复用。`run_id` 只追溯任务，可跨文件相同，也可不同。即使同一任务覆盖同名文件也要换版本。
- `saved_at` 是结果保存时间，精确到毫秒，重传旧结果须保留原时间。`data_as_of` 是库内的业务数据截止时刻，精确到秒，由脚本从已有统计截止时间或源数据明确的覆盖范围自动取得。无需手填或新增启动参数。不能用文件修改时间、运行时间或最后一笔下单时间冒充完整数据截止时间。无法确定时报告该报表缺失的依据，保留其上次发布版本，不改变现有 Excel 流程。
- 同名报表先拒绝 data_as_of 倒退，再按 `(saved_at, report_id)` 较大者发布，同毫秒以较大 ID 胜出。过期结果不得顶掉更新的版本。
- `op2_head` 每个名字只有一个指向。网页只从视图 `op2_current` 发现版本，禁止从所有历史记录猜最新。同库旧版本只用于追溯，不与当前版本合并，保留期限由内网定，清理时不得删除当前或仍需追溯的版本。
- `series_count / period_count / fact_count` 均由上游待写集合计算。分别是该文件的序列数、周期数、上表列出的业务事实行数合计。主体成员、字典、权益说明、版本目录不计入事实。不允许写完后用实写条数覆盖预期条数。缺失主体、空文件、漏写不能当成真实零。没有固定的工作表数、代际数或阶段数。

### 2.2 数据侧发布步骤

1. 在写事务外完成明细清洗、聚合、覆盖期判定、单位换算及预期条数统计。一次解析明细，按需输出多个结果。若业务值和覆盖期均未变化，可直接保留上一版。
2. 每个写连接先执行 `PRAGMA foreign_keys=ON`。单写入方，按逻辑文件执行 `BEGIN IMMEDIATE`。先插 `op2_report`，取新 ID，再写序列、成员、周期、字典和事实，按主键顺序分块 `executemany`，不要逐行提交。
3. 核对来源完整性、字段单位、业务主键、账面总数与三项预期条数，调用 `verify.check_report(db, report_id)` 做结构检查。确认所有依赖均已写完后，在同一写事务调用 `verify.publish_report(db, report_id)` 或执行以下等价语句。要求变更 1 行，0 行表示版本不存在或业务截止时间倒退。确认成功再 `COMMIT`。任何异常都 `ROLLBACK` 整个文件，其他成功文件不受影响。禁止先清空目录或用 `REPLACE` 绕过旧版本保护。

```sql
INSERT INTO op2_head(file_name, report_id)
SELECT r.file_name, r.report_id FROM op2_report AS r
WHERE r.report_id = :new_id
  AND NOT EXISTS (
    SELECT 1 FROM op2_current AS c
    WHERE c.file_name = r.file_name AND c.data_as_of > r.data_as_of
  )
ON CONFLICT(file_name) DO UPDATE SET report_id = excluded.report_id;
```

4. 事务里不做 Excel 导出或页面计算。多个进程算报表时由一个写入方依次提交。保留持久化保障，不为追求测速关闭同步。清理旧版时优先按 series_id 成批删除大事实表的过期行，再清理无引用的父记录。切勿把写入中的数据库主文件单独复制到部署端。

### 2.3 网页端选择、读取与刷新

| ORDER_SOURCE_MODE | 逐文件行为 |
|---|---|
| auto（默认） | 库正常且当前目录有该文件，读该发布版本。库尚不存在或有效目录中确实没有该文件时，才取同名 Excel。 |
| sqlite | 仅读取指定的一个结果库。缺必需的当期报表时报告“缺数据”，不查其他库或 Excel。 |
| excel | 只走共享 Excel 路径，不探测、不连接库。 |

- 调度沿用各项目周期。例行探测只查 `op2_current` 的所需文件名与版本，比较 `(file_name, 来源类型, revision)`，Excel 使用既有文件签名。别用 run_id 做整个工作台的缓存键。没有变化不查业务事实。
- 确认稳定后用 `file:…?mode=ro` 打开，设置 `PRAGMA query_only=ON`，在同一短读事务中复核所需版本并按 ID 取数据。读完立即释放事务，再做聚合、渲染和导出。新结果发布前复核输入版本和 Excel 签名，变化则丢弃本次中间结果并重试。
- 目录里已有该文件但内容损坏、读取超时、权限错误、写锁、不支持的版本、声明数量不一致或必要字段缺失，均停止本轮发布，保留上次成功的结果，下次再试。首次无可用快照时明确报缺数或异常。不能因读取失败切到旧 Excel，也不能按缺失行从 Excel 拼入同一报表。
- 上游版本完整性在发布前校验，网页不每分钟整库核数。局部查询校验所需字段和范围，全量导入核对已消费行数。下游缓存要包含依赖版本和自身计算规则版本，快照、下载同属一次已发布结果。

## 3. 共用字段和时间

| 对象 | 唯一性和语义 |
|---|---|
| op2_series | 一份结果内，主体 subject_key × 粒度 grain × 独立期次 phase 唯一。series_id 是库内连接键，跨文件、跨版本不可用它关联主体。 |
| 主体 | subject_key 由数据侧按稳定的业务编码生成，各文件共用。区分品牌、车型、年款、代际和二级代际，禁用 Excel 表名截断、行号或易变展示名作键。name 是完整业务名称。scope 取 group 集团、brand 品牌、model 车型、generation 代际、combined 合并代际。brand、model 已知则填全称。 |
| op2_member | combined 至少提供两个 `member_key,name`，与独立主体同一编码体系。合并主体与成员同时存在时不能重复相加。其余主体不写成员。 |
| 业务顺序 | sort_no 从 0 起，item_no、band_no、period_no 从 1 起，可留间隔。它们表示业务显示顺序，不表示工作表位置。同名不同年款不可混合。phase=0 表示不分期，分期从 1 开始，phase_label 保留期次名称。 |
| op2_period | 以 `(series_id,period_no)` 连接事实，`(series_id,period_key)` 唯一。普通周期按实际时间升序。start_at、end_at 记录本期实际覆盖区间，左闭右开，允许首尾周期只覆盖部分时间。 |
| 日期 | 北京时间 UTC+8，时间戳为 `YYYY-MM-DD HH:MM:SS`，仅 saved_at 另加 `.mmm`。禁止两位年、Excel 序列号或按服务器时区猜日期。 |
| period_key | 自然小时 `2026-12-01 09`，日 `2026-12-01`，周 `2026-W49`（ISO 周年，周一起），月 `2026-12`。首销用 H1、D1、W1 等相对周期，实际时间看区间。 |
| 汇总 | 同一来源粒度下的总计用 `total`，日选配的近 28 天用 `last28`。不分周期的 grain=all 只用 total。不可将汇总再作为普通周期累加。 |
| 缺失 | observed 表示该周期有观测，unknown 表示缺测，inactive 表示未上市或不适用。后两者仅记周期，不写事实。已知零显式写 0，未知字段写 NULL，未知周期不得推定为零。某项整期未上报时仍可保留字典项。 |

数据库模式只使用各报表当前发布版本内的业务周期。跨年 ISO 周不按自然年重复计算。去重门店数、排名、均值、比例、累计值必须用完整来源或按明确分子分母重新计算。

## 4. 业务字段字典

数量以单、门店数以家计，均为非负整数。比例写未按界面精度舍入的比值，`0.282` 表示 28.2%，`0.01` 表示 1%，不再按数值大小猜单位。已知分母为零时比例为 NULL。通常取值 0 到 1，进度及首销累计大定转化率按实际口径可超过 1。禁止写 NaN、无穷大、空字符串冒充数字，公式必须有确定计算结果。旧百分比推断仅留在旧数据适配层。

### 4.1 小订、大定、锁单选配

`op2_mix_item` 为每个序列登记项目，`op2_mix` 为每个周期与项目提供一行数据。项目的跨期身份是主体、阶段、role、dimension、label，不靠字典编号跨版本匹配。

| role | dimension | label |
|---|---|---|
| kpi | small_mix 用“小订”“留存小订”，order_mix 用“大定”“留存大定”，lock_mix 用“交车锁单”“已交付” | 空串 |
| option | 版本、动力、电池包、外观、内饰、轮毂、门店类型、地理区域等，允许新增 | 具体版本名或选项名 |
| subtotal | 对应的维度名称 | 上游小计名称，不作为选项累加 |

- 旧输入的“净小订”“净大定”在确认与留存同口径后分别映射到“留存小订”“留存大定”。独立总量和各版本数量都保留。版本之和与总数不一致时按来源分别展示，不强平、不自动分摊。
- `quantity / share / stores` 为数量、占比、贡献门店数。数量和占比可以独立缺失，不可根据舍入后的比例反推数量。选项占比按上游实际分母，`basis` 写分母名称，`base_count` 写本周期分母，未知留空。跨周、月门店数由上游按周期去重，不累加每日门店数。
- `op2_mix.share` 的单项非空值须在 0 到 1 之间。多选或交叉归属可能使多项之和超过 1。写入前按报表和维度核对单项最小值、最大值及越界数量，单项越界时核查分子、分母和单位，反馈确认后再决定是否修订接口，不截断或强行归一化。
- 保留原有版本目录和业务顺序。车型配置从 lock_mix 月度“版本”目录发现可选版本，已列出但暂无订单的版本也要登记。SOP 使用来源明确的近 28 天数据。原图表独有的主体或拆分统计也写入对应业务序列，无需保存图表。

### 4.2 小订退订

| 表 | 时间归属 | 字段 |
|---|---|---|
| op2_cancel_day | day，实际取消日期 | small_cancel、order_cancel 分别为当日小订退、大定退，cancelled 表示当日总退。后缀 _cum 为阶段累计 |
| op2_cancel_hour | hour，原小订日期和小时 | small_orders 为该小时小订数，cancelled 为该批订单截至截止时刻的总退订数 |
| op2_cancel_version | 对应 day 或 hour 的版本明细 | version 为原始版本名，cancel_rate 为该版本退订率，不复制所属周期总量 |
| op2_cancel_option | all，分期选配退订 | dimension、label、sort_no 为维度、项目和顺序。small_orders、cancelled 为该项小订数和总退订数 |

`small_share / conversion_rate / small_cancel_rate / order_cancel_rate / cancel_rate` 依次为原小订订单比例、小订转大定比例、小订后退订比例、大定后退订比例、总退订比例。各自使用数据侧原始口径。没有日度来源的批次只发布可用粒度，依赖日度的小订节奏显示缺数据，不得从分时按下单日倒推取消日。

**已确认“当日退订数”就是当日总退订数。** 新库、旧库和 Excel 的适配都遵循同一口径。

| 日度来源 | 写入字段 | 规则 |
|---|---|---|
| 当日退订数 | cancelled | 已包含小订退，计算总计直接取此值，不能再叠加小订退 |
| 当日小订后退订（当日小订退） | small_cancel | 单列的小订退订量 |
| 当日大定后退订（当日大定退、当日大定退订） | order_cancel | 取独立判定的大定退订量，不以总数代替，不按退订率推算 |

内网当前日度计算直接提供三个值，应在写入前逐行核对非负且 `cancelled = small_cancel + order_cancel`。例如小订退 3 单、大定退 7 单，总退 10 单。校验失败停止该报表发布，不改写原值。累计字段需分别核对原始口径。

旧数据如无独立分项依据，缺失值保留未知，不补 0，不用差值推算。图表不得把总量与分项堆叠。Excel 读写逻辑保持原样。

### 4.3 首销期订单节奏

`op2_launch` 按主体、独立首销阶段、相对小时/日/周存一行。H1 是首销第一时段，可能从下午开始，W1 也可能跨自然周。阶段内按真实覆盖区间排列，别用相对编号替代时间。

- `converted / direct / orders / retained / locked / delivered` 依次代表本期小订转大定、直接大定、总大定、留存大定、交车锁单、交付。对应的 `_cum` 从该阶段起累计。字段缺失不能默认填零。
- `small_conversion_rate / order_conversion_rate / direct_progress` 分别为上游累计小订转化率、累计大定转化率、累计直接大定进度。直接大定占比取 direct / orders，累计占比取 direct_cum / orders_cum，进度不可替代占比。避免将锁单当交付。

### 4.4 SKU 收敛度

`op2_sku_item` 保留 code 的文本形式（包括前导零）、版本名、外饰、内饰、轮毂。按代际和 ISO 周提供两类事实，整期值单列 total。

- `op2_sku` 按 SKU 提供当周锁单占比 share、销量排名 sales_rank。占比或排名可独立缺失。无数据与真实零销量分开。
- `op2_top` 的 grouping 取 sku 或 exterior_interior_wheel、exterior_interior、exterior_wheel、interior_wheel。top_n 是正整数，cumulative_share 为截至第 N 名的累计锁单占比。组合还保留该名次的 exterior、interior、wheel，对应外饰、内饰、轮毂。N 不设固定上限。
- 按周期键对齐，不能把不同周的排名拼到一起。活跃数、长尾占比等需要齐全的周数据。80% 覆盖数须按从 TOP1 起连续且有效的累计占比判断，缺档不可补零。

### 4.5 订单七级转化

`op2_funnel` 以大定所属 ISO 周或月为批次。七列数量依次为 `orders` 大定、`retained` 留存大定、`sales_locked` 销售锁单、`delivery_locked` 交车锁单、`shipped` 已发运、`arrived` 已到店、`delivered` 已交付。`order_to_lock_days` 与 `lock_to_delivery_days` 分别为大定到交车锁单、交车锁单到交付的来源天数，允许非负小数。

总占比取本阶段数量除以大定，阶段转化率取本阶段数量除以上阶段，大定本身以大定为基数。分母缺失或为零、分子缺失均返回 NULL。只存原始数量和时长，不重复保存可精确推导的比例。天数不可直接相加。若内网使用其他分母或加权口径，联调时先补充明确定义的字段，禁止沿用同名字段静默变更含义。

### 4.6 选配金

按代际、月或全期汇总。品牌榜保留品牌及实际代际，不能把榜单和代际选配项混为一组。品牌统计排除已包含在成员中的合并主体。

| 表 | 字段与口径 |
|---|---|
| op2_fee_rights | credit_fen 为权益金额（整数分），terms 为权益内容。与对应代际序列关联。 |
| op2_fee_band | 按 band_no 保留动态档位次序和原档名，band_kind 为 free 免费、range 金额档、total 汇总。档位互斥和边界归属由原计算规则确定。 |
| op2_fee_volume | 每期每档按 basis 分开记录 orders 订单量。penetration 为渗透率，paid 为付费选配占比。 |
| op2_fee_item、op2_fee_rate | category、label 为选配组和项目。每一选项的 rate 关联同周期、同档、同口径的订单量。不同选项可多选。 |
| op2_fee_amount | version 为版本名称，空串专指该期代际合计。mean_option_yuan、mean_actual_yuan 为平均选配金额、平均实际金额，单位元，保留计算精度，不能当金额总和。 |
| op2_fee_rank | 品牌、代际由序列确定，按周期、档位、榜种和 position 正整数排名记录选项 label、比例 rate，prices_fen_json 可空或为整数分数组，如 `[300000,500000]`。榜单项不依赖订单量明细存在。 |

跨档优先采用已发布的汇总，或对完整且互斥的明细按对应订单量加权。禁止简单平均月度比例或把汇总档重复计入分母。

## 5. 查询与消费

先查所需报表目录。若要读全批只需去掉 WHERE 条件。只轮询目录时不连接任何大事实表。

```sql
SELECT file_name, report_id, revision, saved_at, data_as_of
FROM op2_current WHERE file_name = :file_name;
```

以下查询使用上一步在同一快照内选中的 report_id，取得某代际的每日版本数据。先按主体过滤，再批量读出需要的周期和项目，查询日总量时改用 role='kpi'。查版本字典时直接读 op2_mix_item，包含无订单的版本。

```sql
SELECT p.period_key, p.start_at, p.end_at, i.label,
       m.quantity, m.share, m.stores, m.base_count
FROM op2_series AS s
JOIN op2_period AS p ON p.series_id=s.series_id
JOIN op2_mix AS m ON m.series_id=p.series_id AND m.period_no=p.period_no
JOIN op2_mix_item AS i ON i.series_id=m.series_id AND i.item_no=m.item_no
WHERE s.report_id=:report_id AND s.subject_key=:subject_key
  AND s.phase=:phase AND s.grain='day' AND p.status='observed'
  AND p.period_key NOT IN ('total','last28')
  AND i.role='option' AND i.dimension='版本'
ORDER BY m.period_no,m.item_no;
```

| 网页项目 | 接入边界 |
|---|---|
| 订单分析 | 读取 8 类业务数据。原样式不承诺复刻。底表、来源追溯、导出按同一发布版本及业务标签组织，下载不临时改读最新版。 |
| 销量预测 | 主要使用三类选配、首销与退订。发现车型时优先读序列和字典。继续独立生成销量数据汇总及其私有数据库。 |
| SOP 维护 | 主流程按需读锁单，区分独立总量、版本、近 28 天。资料对账只查实际依赖项。 |
| 车型配置 | 版本目录、日小订、留存大定、交车锁单及首销、日度退订按需查询。 |
| 数据速查 | 仅将变更报表投影为可检索的逻辑表。稳定标识应包含文件名、主体键、期次、粒度和业务表类别。已有基于 Excel 坐标的收藏/规则先做映射验证，不能直接丢弃。 |

## 6. 验收与切换

在工作台仓库根执行下列命令。接收方单独拿到本目录时，可用其项目 Python 直接运行 `verify.py`。无参数只创建内存库，指定路径只读且不创建文件。

```powershell
..\.venv\Scripts\python.exe -B -X utf8 docs/order-preprocess-v2/verify.py
..\.venv\Scripts\python.exe -B -X utf8 docs/order-preprocess-v2/verify.py --db staging/order-preprocess.sqlite3
..\.venv\Scripts\python.exe -B -X utf8 docs/order-preprocess-v2/verify.py --db staging/order-preprocess.sqlite3 --require-all
```

1. 模拟验收在同一个内存库先发布 1 份，再补齐其余 7 份，最终得到 8 份报表、15 行示例事实。覆盖日度退订口径、缺报表、同批同毫秒覆盖、保存时间和业务截止时间防倒退、回滚、NULL 与 0、比例越界、重复写入、外键和漏行。
2. 内网使用同一个隔离测试库，每接入一份报表就用 `--db` 检查该库，8 份齐全后再加 `--require-all`。这两个参数仅用于离线验收。验收要求直接使用随附 schema.sql 初始化，脚本逐个核对标准对象定义（包括主键、外键、索引和触发器，忽略空白差异）、已发布目录、粒度、时间、条数及部分约束。属于离线检查，不能证明业务计算正确，禁止把全量验收塞进轮询。
3. 使用同一批明细的 Excel 结果作为对照，可按现有配置分别生成。按主体、阶段、周期、指标逐项对账。数量、排名、档位顺序、空值位置须一致。比例按原始分子分母对比，旧表仅有舍入值时误差不超过其末位显示精度的一半。特别覆盖合并代际、跨年 ISO 周、零订单版本、缺日、近 28 天、H1 非零点、两类退订日期、金额单位和代际合计。
4. 验证 auto 混合来源、sqlite 单库缺报表、excel 原有历史分册读取、库忙保留旧快照、发布期间读者看不到半批、单文件重写只更新对应版本。对同一数据和机器分别记录明细读取、聚合、写库提交、导出、首次读、无变化检查、单文件更新、看板完整生成的时间和库大小，区分冷/热缓存。
5. 现有网页仍读旧七表。新读端先在隔离目录验证 v2，完成同批对账后再由使用者手动切换。不同结构的库不同时读写，不互相合并。不得在生产库直接执行样例建表脚本。

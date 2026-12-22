# 智选车计划部工作台 · PlanHub

首页先展示 SOP 最新对账批次的异常和警告，再按日期展示订单批注和阶段事件。日历左列显示 ISO 周次。日历下方的应用入口按图标和名称列出各业务网页。

## 目录速查

| 要找的内容 | 位置 |
|---|---|
| 网页操作指导 | [工作台首页](docs/UserGuides/仓库版/工作台首页使用指导书.md)、[SOP管理](docs/UserGuides/仓库版/SOP管理使用指导书.md)、[订单分析](docs/UserGuides/仓库版/订单分析使用指导书.md)、[销量预测](docs/UserGuides/仓库版/销量预测使用指导书.md)、[数据速查](docs/UserGuides/仓库版/数据速查使用指导书.md)、[车型配置](docs/UserGuides/仓库版/车型配置使用指导书.md) |
| 日常操作入口 | 根目录的启动、停止、接入和发布脚本 |
| 门户页面与应用接入配置 | `portal/`（页面和入口注册）、`integration/`（服务接入和端口）、`config.local/`（本机覆盖配置） |
| 开发、发布和测试 | `scripts/`、`deploy/`、`tests/`。使用说明在 `docs/` |
| 本机验收材料 | `audit/界面验收/` 按次存放截图和配套测试记录，`audit/资产快照/` 存放资产快照 |
| 自动生成的目录 | `apps/` 收集静态应用，`runtime/` 保存开发运行状态，`staging/` 用于打包暂存，`release/` 存放可交付的版本 |
| 开发版业务数据和运行日志 | 同级 `../工作台数据/`，位置见[集中持久目录](#集中持久目录) |

## 从 A 打包，到 B 试运行和部署

首次交付在 A 运行 `发布应用.bat` 选 `0`。B 用完整包的 `preview.cmd` 试运行，通过后由部署同事安装 Docker 并启动正式服务。文件放置位置、各步命令和验收方法见[部署说明](docs/deployment.md)。

以后更新全部程序选 `1`。只更新一个或几个应用选 `2`，按窗口列表输入编号（如 `2,3`）。B 正在本机试运行时，保留旧包，把新包放在同一层，保存手头工作后双击新包的 `preview.cmd`。只选子应用且后台兼容时，仅重启这些应用。首次升级旧后台、更新门户或更换环境时会整体切换。详见[以后更新](docs/deployment.md#以后更新)。

## 开发联调

修改门户界面前，先查阅[工作台 UI 规范](docs/ui-guidelines.md)。其中列出了各屏宽的布局尺寸、内嵌业务页的对齐要求和截图验收步骤。

本机改完代码后，用开发版验证即可。改动后端或启动配置时，先保存工作，再停止并重新启动开发门户。重复点击启动会检查受管服务的入口版本，已运行的服务不会自动热更新。

| 操作 | 入口 |
|---|---|
| 启动 / 停止开发版 | `启动本地门户.cmd` / `停止本地门户.cmd` |
| 停止从子项目单独启动的网页 | 双击 `停止独立网页.cmd`；在 PowerShell 运行 `.\停止独立网页.cmd -ListOnly` 可先查看名单 |
| 接入网页或把静态页切成动态服务 | 在 A 运行 `接入新网页.bat`，一次登记开发入口与发布配置 |
| 检查 / 排查 | `npm run check` / `npm run diagnose` |
| 回归测试 | `npm test`（Node）、`npm run test:py`（Python）、`npm run test:deploy`（Windows 部署脚本测试） |
| 前台运行 | `npm start`，保留终端 |

开发门户最多并行启动 3 个通用子服务，SOP 单独启动。关闭门户时先停止接收新请求，最多等待在途请求 30 秒，再回收自己启动的服务。独立进程不随门户关闭。若提示超时，先核对保存结果再重试。

停止独立网页前请先保存页面修改，等导入导出完成。脚本会逐个打印应用的检查结果，已识别的进程会列出 PID、监听端口及处理结果。脚本根据本机监听进程及已启用应用的源码入口识别服务，端口可以自定义。用各项目的 CMD/BAT 双击启动时，可按原启动路径识别；手工使用相对路径启动且无法核实来源时会提示保留，可回原窗口按 Ctrl+C。已安装 `psutil` 的项目 Python 环境还可核对相对入口的工作目录。门户管理的服务仍由 `停止本地门户.cmd` 停止。

开发版启动后，从计划工作台目录运行 `..\.venv\Scripts\python.exe -B scripts/check-app-styles.py`，用 Edge 对照桌面和手机宽度检查真实入口的底色、标题和模块导航。加 `--controls` 可单独检查[筛选框和按钮](docs/ui-guidelines.md#筛选框与按钮)。可用 `--url` 指定其他预览地址。

`npm run test:py` 调用 PATH 中的 `python`。从门户根目录直接运行 `..\.venv\Scripts\python.exe -B -m unittest discover -s tests`，即可使用工作区共享环境。浏览器回归需要 Playwright 和 Edge，请核对 unittest 输出中的跳过项。

在新电脑上使用下载的源码时，先将 ZIP 全部解压。开发入口需要 Node.js 20+，各业务网页还需要对应的子项目及其运行环境。本机设置放在 `config.local/`。双击 `启动本地门户.cmd` 后，看到启动成功即可在浏览器打开 `http://127.0.0.1:4173/`；窗口在确认服务正常 3 秒后关闭。如果窗口一闪而过且网址打不开，在解压目录的地址栏输入 `cmd` 并回车，再运行 `node scripts\start-background.mjs` 查看报错。不要让两套服务同时写同一份业务数据。

| 应用 ID | 默认源码位置 | 公共前缀 |
|---|---|---|
| sop | `../SOP维护` | `/sop/` |
| orderiq | `../订单分析` | `/orderiq/` |
| forecast | `../销量预测` | `/forecast/` |
| leads | `../声量线索/serve_leads_dashboard.py` | `/leads/` |
| boutique | `../精品附件/serve_boutique_dashboard.py` | `/boutique/` |
| quicklook | `../数据速查` | `/quicklook/` |
| vehicle-config | `../配置管理` | `/vehicle-config/` |

订单分析仓库直接放在 `../订单分析/`。开发服务和打包程序都从仓库根目录运行，入口分别为 `server.py` 和 `package_release.py`。打包时会自动适配旧版默认路径，保留本机的 Python 路径和其他设置。自定义构建路径请核对 `config.local/publish.json` 中 `applications.orderiq` 的 `sourceRoot`、`build.cwd` 和 `build.args`。本地调试若单独配置了 `config.local/apps.json`，请另行核对 `orderiq` 的 `start.cwd`。

开发版从声量线索和精品附件原项目启动 Python；发布版由 `发布应用.bat` 调用两个原项目的构建脚本，随包启动各自的服务。两种模式都通过 `/healthz` 检查就绪状态。声量线索响应文本含 `ok`，精品附件响应 JSON 含 `{"ok":true,"app":"boutique"}`。

开发契约见[应用接入手册](docs/child-app-developer-guide.md)，协作边界见 [AGENTS.md](AGENTS.md)。

## 集中持久目录

开发版的应用记录在 `../工作台数据/database/`，共享 Excel 在 `../工作台数据/shared/`。启动异常先看 `../工作台数据/logs/launcher/`，再看 `logs/<应用 ID>/` 下对应服务的日志。订单分析和销量预测的静态 HTML 及生成日志保存在各自项目。B 上的配置和数据保存在包外的 `planhub-runtime/`。首次放置数据见[部署说明第三步](docs/deployment.md#第三步-在-b-放好数据并试运行)。

旧版 `迁移持久数据.cmd` 会在脚本旁生成 `migration-last.log`，记录最近一次打开迁移工具时的诊断信息。内网旧工作区若仍有此文件，可移到 `../工作台数据/logs/migration/` 留档。当前门户启动和打包均不依赖它。

本地联调时，SOP 暂不可用仍可打开首页和其他应用。启动窗口列出失败入口的诊断；修复 SOP 配置后，门户每 60 秒重新尝试连接或启动。显式隔离测试要求 SOP 就绪。

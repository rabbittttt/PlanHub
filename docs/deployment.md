# 工作台发布与部署

你在 A 打包，在 B 本机验证。试运行通过后，由部署同事在 B 安装 Docker、启动正式服务并接入部门内网。前三步用不到 Docker，首次完整包自带 B 试运行所需的 Python 和 Node.js。

已用接入向导保存发布配置的应用，从第一步开始。如果 A 还留有旧静态发布配置，或新应用只做过开发联调，先看[新应用首次交付前的配置](#新应用首次交付前的配置)。

## 第一步 在 A 准备源码

1. 在 A 打开能看到 `发布应用.bat` 的门户源码目录。更新门户和所有已启用的子应用，确认 A 上的 Windows 64 位 Node.js、Python 构建环境和各应用依赖可用。声量线索和精品附件已配置为动态发布。放在同级的两个原项目应各自包含 `scripts/build_release.py`，由发布工具传入版本号和输出目录。

2. 双击门户源码目录里的 **`发布应用.bat`**。打包默认读取 `deploy/publish.example.json`，只在 `config.local/publish.json` 中保存需要覆盖的应用配置。如果路径正确，留在编号菜单，继续第二步。
3. 仅当路径有差异时，关闭菜单。其他静态应用可在 `config.local/apps.json` 的对应条目中指定 `root`、`entry` 和 `publicPaths`。动态应用的源码目录、构建程序和随包交付的 Python 在 `config.local/publish.json` 中设置。保存后重新双击 `发布应用.bat`。

若更新代码后仍使用旧构建命令，可在 A 的工作台根目录运行以下只读命令。它会列出每个应用采用的构建来源和不同的字段名，不执行打包。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\Publish-App.ps1 -ShowProfiles
```

旧本机配置会保留。确认某项是过去复制的默认配置且无需固定版本后，先备份本机配置，再移除对应的构建覆盖，保留自定义 `binding`。

## 第二步 在 A 打完整包并复制到 B

1. 首次交付在 A 的 `发布应用.bat` 菜单选 **`0`**（全部应用和 Windows 环境）。以后更新程序选 **`1`**（全部应用，复用 B 上的环境）。两种包都有 `preview.cmd`。等窗口显示“打包完成”，资源管理器会选中 `release/planhub-时间戳/`。
2. 在 B 选一个长期保留的位置，新建或打开 `planhub/` 文件夹。把 A 上**选中的整个版本文件夹**复制进去。在 B 打开 `planhub/planhub-时间戳/`，确认能看到 `prepare.cmd` 和 `preview.cmd`。

**查看 A 的打包日志。** 每次双击 `发布应用.bat` 都会在源码目录的 `logs/publish/` 新建一份带时间戳的日志。失败时打开最新的 `*-publish-*.log`，从第一处具体错误开始看。窗口会显示实际日志路径。源码目录无法写入时，日志保存在 `%TEMP%\planhub-publish-logs\`。

A 在 `staging/batch-<批次号>/` 中暂存本次构建文件和单应用包。选 `0` 或 `1` 时，整套交付包通过校验并写入 `release/` 后，工具会自动清理本批目录。打包失败时，窗口中列出的暂存目录可用于排查。以前留下的文件和单独构建的应用包仍保留。

## 第三步 在 B 放好数据并试运行

1. 打开刚复制的版本文件夹，双击 **`prepare.cmd`**。它会在版本文件夹**旁边**创建 `planhub-runtime/`，准备配置、各动态应用的数据目录、共享目录（含 `原始销量/`）和日志目录。窗口会列出放置规则和数据的实际位置。重复运行会补齐缺少的目录，保留已有配置和文件。

### 部署文件架构

下面是第三步准备完成后 B 上的主要文件。**`planhub-时间戳/` 由 A 打包后整夹复制，`planhub-runtime/` 由 B 首次运行 `prepare.cmd` 创建。两个文件夹放在同一层。**

```text
planhub/
├─ planhub-时间戳/               从 A 复制的版本文件夹（首次选 0）
│  ├─ README.md                 本部署说明
│  ├─ prepare.cmd               首次创建包外的配置和数据目录
│  ├─ preview.cmd               B 本机试运行
│  ├─ stop-preview.cmd          停止本机试运行
│  ├─ build-docker.cmd          构建正式部署用的镜像
│  ├─ start-docker.cmd          启动本包对应的正式服务
│  ├─ stop-docker.cmd           停止本包对应的正式服务
│  ├─ releases/                 门户和各子应用的程序，每个应用一个子目录
│  ├─ runtime/                  随 0 包交付的 Windows Node.js 和 Python
│  ├─ launcher/                 启动、代理和校验程序
│  ├─ docker/                   构建镜像用的 Dockerfile
│  ├─ compose.json              正式容器的服务、端口和数据挂载配置
│  ├─ bindings.json             各应用的启动参数、端口和健康检查
│  └─ delivery.json             本包的应用版本和文件校验清单
└─ planhub-runtime/             B 上长期保留，后续版本共用
   ├─ config.json               设置管理员及公司访问地址
   ├─ shared/                   部门共享 Excel 及业务子目录
   ├─ database/                 各应用保存的记录，按应用分目录
   └─ logs/
      ├─ deployment/            每次双击部署或预览命令的操作日志
      ├─ launcher/              Windows 预览后台启动器的输出
      └─ <应用ID>/              各应用的运行日志
```

Windows 试运行直接读取 B 的 `planhub-runtime/`。正式部署时，Docker 为门户和每个已启用的子应用分别启动容器，将同一个目录挂载为容器内的 `/runtime`。两种方式共用业务数据，切换前先停止当前服务。

2. 首次准备数据时，按下表放好文件。A 的打包程序只交付程序及所选运行环境。需要沿用的业务文件由你复制到 B；B 已有可用文件时直接沿用。B 会在自己的 `logs/` 生成运行日志，A 的旧日志可以留在 A。

   | 从哪里取 | 放到 B 的哪里 |
   |---|---|
   | 部门共享 Excel 及其业务子目录；A 上默认在 `../工作台数据/shared/` | 将目录**里面的内容**放到 `planhub-runtime/shared/`，保留子目录名，包括预留的 `原始销量/` |
   | 需要带到 B 的应用记录；A 上在 `../工作台数据/database/` | 停止写入源数据的服务并备份，再把所需应用子目录放到 `planhub-runtime/database/`。跳过 SOP 的 `service.json`、`service.pid`。从空数据开始的应用保留空目录即可 |

   A 的相对路径均从门户源码目录算起。表中列的是首次准备的默认位置；B 已有配置时，以 `prepare.cmd` 窗口显示的实际目录为准。数据速查首次只从共享文件建库时，可留空 `database/quicklook/`。要沿用已有上传、设置或分析记录时，停服后迁移完整的 `database/quicklook/`，并在 B 核对原始文件路径。

   使用内置配置时，精品附件从 `shared/精品附件/` 读取业务输入。声量线索使用共享根、`database/buzz/` 和车型配置数据目录。应用自己的持久输出分别使用 `database/boutique/`、`database/leads/`。以上路径均相对 B 的 `planhub-runtime/`，有自定义数据根时按实际配置放置。

3. 先按[应用权限配置](#按账号分配应用)指定试运行管理员。双击版本文件夹中的 **`preview.cmd`**。浏览器会打开 **`http://127.0.0.1:4173/`**。本机试运行优先使用各子应用的默认端口，遇到冲突会自动选空闲端口，门户入口固定为 4173。从门户打开各网页，核对能否看到 B 上的实际数据。试运行中的保存和上传会写入这份 `planhub-runtime/`。
4. 验证完成后双击 **`stop-preview.cmd`**。确认停止成功后，将 B 上的版本文件夹和旁边的 `planhub-runtime/` 一起留给部署同事。

### 按账号分配应用

1. **首次指定管理员。** 在 B 的 `planhub-runtime/config.json` 中设置顶层字段 `accessAdmins`。下面的示例指定两位管理员，请替换为真实账号，保留其他字段。

   ```json
   "accessAdmins": ["DEPT\\alice", "bob@example.invalid"]
   ```

   试运行使用启动 `preview.cmd` 的 Windows 账号（用 `whoami` 查看，含空格或中文时用 `whoami /user` 中的 SID，写成 `SID\\S-1-…`）。正式使用时只保留公司网关认证后传入的个人账号。完整账号忽略大小写，JSON 中反斜杠写成 `\\`。修改管理员名单后重启对应服务。

2. **日常分配应用。** 管理员点击侧栏底部的盾牌 **权限管理**，搜索或添加账号，勾选应用后点 **保存**。管理员本人也需勾选业务应用。选中账号后点 **撤销权限** 再保存即可移除其业务访问权。管理员身份只能在部署机修改。
3. **验收。** 保存后新请求立即按新权限处理，无需重启或打包。已打开的工作台切换页面或刷新后更新入口。新增应用需单独授权。应用内部读写规则保持不变，分配数据速查前请核对可查询的共享文件。

首次前台保存前，已有 `appAccess` 用作初始名单。配置管理员但没有初始名单时，无人拥有业务权限。保存后以 `database/planhub/access.json` 为准，随运行目录备份，旧版本使用配置的数据根目录。此文件和 `config.json` 仅限部署维护人员读写，切勿提交到仓库。试运行和正式服务共用名单。

**升级注意**　如果旧环境从未设置 `accessAdmins` 和 `appAccess`，也没有已保存的名单，网关放行的所有账号仍可访问全部应用。新模板默认没有管理员，不授权任何应用。

**本机调试**　通过 `启动本地门户.cmd` 或 `npm start` 启动开发版，`local-debug` 自动成为本机管理员。首次默认可访问全部已接入应用。点击侧栏底部的 **权限管理** 即可配置，撤销全部应用后仍可重新授权。保存结果写入开发数据目录下的 `database/planhub/access.local.json`，重启保留，不影响 B 机试运行或正式名单。

### B 上操作失败，窗口已关闭，去哪里找日志？

1. 在 B 打开 `planhub-runtime/logs/deployment/`，按修改时间从新到旧排列。找对应命令的文件，例如 `时间戳-preview-编号.log` 或 `时间戳-start-docker-编号.log`。`prepare.cmd`、`stop-preview.cmd`、`build-docker.cmd` 和 `stop-docker.cmd` 也分别记录。每次运行生成一个新文件，窗口显示实际保存路径。如果使用自定义运行目录，到它的 `logs/deployment/` 查看。如果运行目录还未准备好或无法写入，在资源管理器地址栏输入 `%TEMP%\planhub-deployment-logs`，用执行命令的 Windows 账户查看。
2. 在记事本中从末尾往上看，找到最后完成的步骤和第一条具体错误。预览切换时，注意区分“已发停止请求”和“已确认旧服务退出”。提交排查时附上这段和日志文件名，就能定位操作时间、版本及失败阶段。窗口仍在运行时也可打开同一文件查看进度。
3. 如果操作日志指出某个应用启动失败，再去 `planhub-runtime/logs/<应用ID>/stderr.log` 核对同一时刻的后台错误。预览启动器的补充输出在 `planhub-runtime/logs/launcher/`。

此功能随新版发布包交付。旧包已经关闭的窗口无法补录。

## 第四步 由同事在 B 启动 Docker 正式服务

1. **停止本机试运行。** 在 B 上打开第三步用的版本文件夹，双击 **`stop-preview.cmd`**。成功后窗口会自动关闭，继续下一项；如果窗口停留并报错，先处理错误。如果第三步已经确认停止，直接继续下一项。
2. 安装并启动支持 Linux 容器的 Docker，设置为随 B 开机启动。在 PowerShell 执行以下命令，确认能看到 Server 信息，Compose 版本至少为 2.20，平台为 `linux/amd64` 或 `linux/x86_64`。

   ```powershell
   docker version
   docker compose version
   docker info --format '{{.OSType}}/{{.Architecture}}'
   ```

3. 在版本文件夹双击 **`build-docker.cmd`**。这一步根据包内程序构建镜像。首次构建需能访问基础镜像、系统软件包及 Python 依赖源。看到 `Docker images are ready` 后继续。
4. 用记事本打开 **`planhub-runtime/config.json`**，将 `publicOrigin` 改成公司的实际访问地址，例如 `https://planhub.company.internal`，结尾不带 `/`。公司网关在 B 本机时，保留默认 `listenAddress`。网关在另一台电脑时，由部署同事把 `listenAddress` 设为 B 上供网关连接的内网 IP，并按公司要求限制访问范围。核对[正式管理员和应用名单](#按账号分配应用)后保存配置。跨来源嵌套默认从浏览器识别直接父页面。需要固定父系统来源，或浏览器未提供父来源时，可在同一个 `config.json` 设置 `accountParentOrigin`，填写协议、主机及非默认端口。
5. 在版本文件夹双击 **`start-docker.cmd`**。看到 **`Containers are healthy`** 表示正式容器已启动并通过健康检查。以后要停止整套服务，使用完整包里的 `stop-docker.cmd`。

## 第五步 从部门电脑验收

1. 部署同事将第四步填写的公司地址转发到 B 的门户。网关在 B 本机时，上游填 `http://127.0.0.1:4173`；网关在另一台电脑时，上游填 `http://<B 的内网 IP>:4173`。子应用共用这个门户入口。
2. 公司入口转发所有路径并保留公共 Host、Origin 和请求体。认证完成后，由入口覆盖 `X-PlanHub-User` 为真实域账号或 UPN、`X-PlanHub-Key` 为 `config.json` 中的 `proxySecret`。
3. 用两个权限不同的真实账号分别打开公司地址，确认侧栏、应用入口、资料对账和订单日历随权限变化。用无权账号打开对应的子应用直链（如 `/sop/`），应返回 HTTP 403。请确保同事只能经网关访问，不能直连子服务。用有权账号继续验收。声量线索和精品附件首次交付时，在断公网、程序目录只读的条件下打开各自的门户入口，使用测试数据刷新并下载精品 Excel。生成结果应写入 `PLANHUB_APP_DATA_DIR`，重启后仍可读取；再次校验包内文件应通过。空测试目录首次生成时同时核对健康接口、首页 HEAD 和首页 GET 响应时间。对提供维护功能的应用，核对保存、导入导出和操作人记录。
4. 由部署同事安排 B 重启一次，再从部门电脑打开同一地址。确认各应用恢复、已保存的记录仍在，即完成部署。

## 以后更新

### B 正在本机试运行时更新程序

1. 在 A 选 **`1`**。把新版本文件夹复制到 B，和旧包、`planhub-runtime/` 并排放好。保留同层一个可用的 `0` 包供复用环境。提示环境缺失或不兼容时，在 A 选 `0` 重新打包。
2. 在旧看板保存正在编辑的内容，等导入、导出和后台维护结束。**直接双击新包的 `preview.cmd`**，跳过 `stop-preview.cmd` 和 `prepare.cmd`。旧服务会在预检期间继续运行。启用 SOP 时，预检还会确认车型规则库是可读的 SQLite 文件。预检失败时旧服务保持运行。若开始切换后新版启动失败，查启动日志中的上次成功版本，确认服务已停和数据兼容后再启动旧版。
3. 窗口开始切换后，暂停查询和保存。等窗口显示新版就绪，使用自动打开的新页面。网址仍使用 `4173` 端口。若要继续用原来的标签页，先刷新整个工作台。

窗口会显示从请求停止旧服务到新版就绪的实际秒数。窗口关闭后，也可以在 `planhub-runtime/native-direct.json` 查 `switchSeconds`。若旧服务已停、新服务启动失败，请按窗口提示查看 `planhub-runtime/logs/`，解决问题后再次双击新包的 `preview.cmd`。

**如果切换前提示 `Selected Python is missing dependency: scipy`**，说明 B 上可供复用的旧环境缺少新版需要的依赖。原来正在运行的预览此时仍可使用。

1. 在 A 核对 `config.local/publish.json` 的 `runtimePython`。使用默认环境时，在工作台根目录运行 `..\.venv\Scripts\python.exe -c "import scipy; print(scipy.__version__)"`。若导入失败，用这个解释器按新版应用的依赖清单补齐依赖。
2. 在 A 双击 `发布应用.bat`，选 **0**。打包完成后，把整个新版本文件夹复制到 B，与原有的 `planhub-runtime/` 并排放置。
3. 保存旧看板上正在编辑的内容，双击**新完整包**里的 `preview.cmd`。它会使用自带的环境和 B 原有的数据目录。此次程序更新无需重跑 `prepare.cmd` 或复制业务数据。

### B 已运行 Docker 正式服务时更新程序

- **更新程序**：A 选 `1`，把新包复制到 B。在新包双击 `build-docker.cmd`，构建成功、当前业务操作结束后再双击 `start-docker.cmd`，按第五步验收。若要切回 Windows 本机试运行，先由部署同事用完整包停止 Docker。

### 更新数据或配置

- **更新共享 Excel**：替换 B 的 `planhub-runtime/shared/` 中对应文件，等待使用该文件的应用按自己的周期处理，再刷新页面核对。
- **更新应用数据或配置**：停止使用这些文件的服务，备份待改内容，只替换 `planhub-runtime/` 中本次需要更新的文件，再启动并验证。

运行日志在 `planhub-runtime/logs/`；查 Docker 服务日志可在版本目录运行 `.\deploy.ps1 -Action Logs -AppId orderiq`，应用编号按需替换。

### 从共享目录核对 B 的版本

A 的交付包在 `delivery.json` 的 `versions` 列出应用版本。B 使用正式 Docker 时，打开 `planhub-runtime/deployment-state.json` 核对 `versions` 和 `updatedAt`；B 使用默认 Windows 试运行时，看同目录 `native-direct.json` 的 `versions` 和 `confirmedAt`。这些值记录 B 上最近一次成功启动时确认的版本。旧包或尚未完成启动时可能没有版本记录。查看当前进程健康状态仍需访问 B 的服务。共享这些状态文件时只授予读取权限，含密钥的运行配置仅供部署机使用。

## 新应用首次交付前的配置

1. 在 A 打开 `config.local/publish.json`（如果已有），找到对应应用 ID。声量线索和精品附件默认均使用 `kind: release`。若仍是 `kind: static`，按下一项更新该应用，保留其他应用的本机设置。
2. 双击 `接入新网页.bat`，输入原 ID，确认更新。若动态开发入口已经验证，在“沿用当前开发接入，只配置发布？”处回车；若本机仍使用旧静态入口，选 `n` 并按源码中的《工作台网页接入手册》第三节更新。发布来源可选原项目构建或已有标准包，已有正确构建配置时也可沿用。新动态包应包含同版后端、前端及 `payload/requirements.txt`，可在 Windows 及 Linux 的发布环境中运行。
3. 核对包内启动参数、环境变量后保存。向导将应用的发布配置保存在 A 的 `config.local/publish.json`。B 的机器配置在运行 `prepare.cmd` 时准备。现在回到第一步；打包范围包括全部已启用的入口，状态为 `pending` 的也会参与打包。

SOP 从车型配置数据目录的 `rules/rules.sqlite3` 只读已发布的代际合并规则。

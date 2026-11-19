# BookManager

BookManager 是一个本地电子书与文档管理工具。它使用 SQLite 保存虚拟文件夹、镜像文件和元数据，使用 SHA-256 内容寻址存储保证同一份内容只保留一个底层文件，并提供 Electron 桌面界面与内嵌文档预览。

## 版本更新

### 2026-11-19：数据完整性与安全修复

- **外部编辑**：未编辑的旧副本不会撤销书库里的替换。如果打开的副本和书库内容都已修改，保存或清理时会提示冲突，并保留两份内容。请先从数据目录的 `open_cache` 另存编辑稿，再决定使用哪个版本。
- **书库迁移**：迁移会等待当前后端请求和启动清理结束，复制 SQLite 中已提交的数据，并校验数据库、外键和文件内容后再切换。源目录和目标目录不能互相包含。迁移成功后旧库保留作恢复副本，不会同步后续编辑。
- **底层文件访问**：预览、系统打开、导出和删除都检查文件路径是否与书库记录的内容哈希匹配，拒绝软链接及指向托管目录之外的路径。
- **Windows 导入**：查询导入状态不再向进程发送信号；如果无法确认另一进程是否已退出，任务保持待处理，不会被误报为失败。
- **文件夹导出**：同一目录下的文件和子目录统一处理重名，大小写或 Unicode 写法等价的名称会加序号区分。如果其他程序在导出期间创建了同名目标，导出会中止，不会覆盖它。

### 2026-11-01：多设备就绪基础改造（v1.3）

本次改造只收敛基础边界，不包含 NAS 连接、多设备同步或远程存储；单机行为不变，数据库结构未改。

- **安装实例标识**：首次启动在 Electron 用户数据目录生成 `.instance-id`，不随书库迁移；标识损坏、无法读写或初始化锁等待超时会显示系统错误框并停止启动，不会覆盖已有标识。
- **统一本地 API 地址解析**：主进程只通过一个本地地址解析点发起 API 请求；后端未就绪时立即失败并记录一次诊断标记。页面加载、导航来源校验和文档预览仍使用本地地址，未引入远端配置。
- **公开响应 DTO 契约**：为文件夹、条目、搜索、导入、设置等接口固定精确字段集合和契约测试；条目响应不包含底层 Blob 路径或哈希，设置页 `dataHome` 与导出 `targetPath` 属于有意公开的路径。
- **本地 Blob 查询收拢**：文档内容接口统一通过 `LibraryStore.document_blob()` 解析当前内容，保留文档不存在、Blob 文件丢失的 404 行为及 HTTP Range 响应。
- **能力声明**：本期未实现；设计约束、触发条件和未来验收标准记录在 [`FUTURE_DESIGN.md`](FUTURE_DESIGN.md)。

## 主要功能

- **单一底层文件**：导入内容按 SHA-256 去重；同一文档可以镜像到多个虚拟文件夹，并在不同位置使用不同名称。
- **层级书库**：支持创建、重命名、移动、删除文件夹，以及标准排序和系列编号排序。
- **导入与拖放**：单文件导入可多选目标文件夹，一次导入、多处镜像；也可导入完整目录；目录层级会转换为书库层级，文件统一进入底层 Blob 库。
- **结构化命名**：保存系列、编号、主标题、副标题、版本、作者、备注和标签，并支持从文件名及 PDF、DJVU、EPUB 元数据生成候选信息。
- **文件夹导出**：右键文件夹可递归导出到指定位置，保留空目录并使用全量规则名；目标冲突时中止，不覆盖已有目录。
- **文档预览**：右侧内嵌预览 PDF、EPUB、DOCX、XLSX、PPTX、常见图片和纯文本；DJVU 由 Electron 内置的 DjVu.js 直接预览。
- **搜索与标签**：可分别搜索底层唯一文件、镜像文件、标题和标签；同一底层文件的多个镜像会分组显示。
- **系统集成**：双击或右键可用系统默认程序打开文件；打开缓存中的改动可同步回底层文件。
- **缓存与数据迁移**：可设置缓存保留时间、容量上限和退出清理策略，也可迁移整个数据目录。
- **系列爬取接口**：接受普通网址或 Springer 系列编号；可在风险确认后启用受控递归，抓取当前页面的一层同站链接。

## 界面交互

- 快速切换文件夹时，过期的列表响应会被丢弃，标题、列表、树高亮与当前目录保持一致；未选中文件时“打开 / 打开底层 / 重命名”会置灰。
- 文件夹内容按页增量加载：每页 200 项，滚动到底部自动加载下一页，计数显示“已加载 X / Y 项”；方向键在最后一行继续按 ↓ 也会加载下一页。
- 单击文件预览、双击用系统默认程序打开；方向键在文件与文件夹之间移动选中项。文件夹树记住展开状态，并高亮当前目录。
- 对话框点击标题或提示文字后，Escape、Enter、Tab 仍然有效；多行文本框（含输入法组合）中 Enter 只换行；焦点不会跑到对话框外。
- 切换预览会释放上一份文档资源并中止旧的文本请求；预览失败时显示错误卡片，可直接改用系统默认程序打开；预览区域 5 秒内未就绪会给出明确提示。
- 纯文本预览最多读取前 2 MB，更大的文件在预览底部提示实际大小与截断，不再把整个文件读入界面；搜索结果每批渲染 100 项，可点“显示更多”继续加载。
- 快捷键设置不会把 Escape、Tab 或单独修饰键保存为快捷键，长按重复按键也不会覆盖。
- 状态栏支持读屏播报；键盘焦点有可见轮廓；系统开启“减少动态效果”时标题跑马灯停止；选中文件后可用 Shift+F10 或菜单键打开右键菜单，按 Escape 关闭。
- 搜索结果超过上限时状态栏会提示“结果过多，请细化搜索条件”，不会再静默漏掉后段结果。
- 导入整个文件夹时显示实时进度（已检查/总数、已导入数），可随时取消；取消后本次不保留任何文件。
- 预览组件按需加载：启动以及文本、DJVU 预览不加载 PDF/Office/EPUB/图片渲染器；首次打开这类预览时会短暂加载组件，之后即时可用。
- 启动时缓存清理在后台执行，窗口可更早使用；正常退出后下次启动会跳过整库完整性扫描（异常退出仍会完整检查）。
- 文件夹右键和文件夹树右键都支持“导出文件夹…”：选择父目录并确认后执行，导出期间禁止重复提交，成功后显示复制的文件数、文件夹数与字节数。

## 文件夹导出

在文件夹内容列表或左侧文件夹树中右键文件夹，选择“导出文件夹…”，再选择导出父目录。程序会在该父目录下创建与源文件夹同名的导出目录；确认框会显示源文件夹、目标位置、文件数、子文件夹数和预计大小。

导出保留完整子目录结构和空文件夹，文件按结构化命名规则生成全量名称；同名文件自动追加 ` (2)` 等序号。目标父目录下已有同名目录时直接报错，不会覆盖或合并；镜像到该文件夹的每个条目都会各导出一份。导出先写入目标父目录下的隐藏暂存目录，完成后原子改名为最终目录；失败会清理暂存，不会留下半成品导出目录。导出目标不能位于 BookManager 数据目录内；底层文件缺失、源文件为软链接或路径超出书库时会中止并提示。

导出时，文件夹与文件共享同一套重名编号，忽略大小写与 Unicode 等价拼写。如果其他程序在导出期间创建了同名目标，导出会中止；不支持独占改名的文件系统也不会降级为覆盖。

当前为同步导出，适合个人书库规模；暂不支持后台继续或取消。

打开副本只在原始版本仍是书库当前版本时写回；未编辑的旧副本不会撤销替换。如果两边都已修改，保存或清理会提示冲突，请先到数据目录的 `open_cache` 中另存编辑稿，再决定是否替换书库内容。预览、系统打开、导出和底层删除只接受与内容哈希匹配的托管文件路径，拒绝软链接。

## 单文件多目标导入

查询导入状态不会向 Windows 进程发送信号；无法确认另一进程是否退出时，保留待处理状态，而不报告导入失败。

选择本地文件后，可在导入窗口顶部选择最多 100 个书库文件夹，默认选择当前目录。目标显示完整路径，可逐项移除；文件夹选择器采用每行一个路径的平铺列表，复选框在文字左侧并与字号协调，点击路径也可勾选。长路径单行省略显示，悬停可查看全文；勾选父目录只代表其自身，不会自动选择子目录。取消文件夹选择会保留原来的目标与全部填写内容。此选择功能用于单文件导入，文件夹批量导入继续沿用原有流程。

多个目标中的新镜像引用同一文档，底层内容按 Hash 去重。同一目标已有该文档镜像时，保留其原名称、备注和标签；本次填写的信息只应用于新建镜像。同名但内容不同的文件沿用现有规则。导入结果分别显示新建数和已有数，全部已有时不会重复创建。

带 `article` 标签的导入继续自动归档到 `Articles`。如果该目录已选中或已有同文档镜像，不会重复创建；自动归档、必要的目录创建和标签更新与用户选择目标统一提交或回滚。

导入期间保留表单并禁用重复提交；名称错误、目标被删除、文件变化、空间或权限不足等会显示具体原因。确认失败时回滚本次新增数据库记录，保留已有镜像和共享文件，并允许修改后重试。磁盘文件独立于数据库事务，清理失败会单独记录诊断信息；只有确认属于本次创建且未被引用的文件才会删除。

每次导入保存独立请求标识和结果凭证。断线等情况下无法确认结果时，表单锁定原提交内容，点击“确认结果 / 重试原请求”会先查询凭证，必要时使用原标识重试，避免重复创建。可以确认关闭窗口，关闭不会取消已发出的后台请求；再次点击“导入文件”会恢复待确认内容。应用重启后仍可查询已提交结果；已中断且未提交的请求会提示重新导入。待确认内容存于本机应用存储，并按书库身份隔离；数据库新增的请求凭证和书库身份表在打开书库时自动建立，保留已有数据。

成功后保持当前目标目录，或切换到第一个目标。若导入成功但列表刷新失败，界面明确提示“文件已导入”，避免误判为失败并重复操作。操作日志通过 `request_id` 关联导入阶段、目标及结果统计；已有成功请求的重放不重复记录成功导入，结果查询不新增导入操作日志。未知异常的详细堆栈保留在诊断日志中。

## 命名规则

导入与按规则重命名表单的输入框和下拉框统一为 32 像素高，标签与控件从顶部对齐；显示字段校验提示时，同排控件仍保持对齐。

结构化文件名格式为：

```text
系列缩写编号 主标题 - 副标题 - 版本信息 _ 作者.扩展名
```

- 各字段可以单独为空，但组合后的名称不能为空。
- 纯数字系列编号自动补足三位。
- 英文或中文第一版均省略版本信息，其余版本按所选语言生成。
- 备注与标签只保存为元数据，不写入文件名。
- 标题可选择规则化大小写或保持原样。规则化大小写会保留 `AI`、`iOS`、`HTML` 等缩写与品牌写法，并正确处理 `don't`、`what's` 等缩写形式。
- 命名字段不允许包含换行、制表符等控制字符；包含 Windows 非法字符或字段分隔符时会在对应输入框旁提示具体原因。

## 架构

```text
run.py                  启动入口，只启动 Electron 界面；缺少匹配运行时则提示并退出
bookmanager/
  store.py              SQLite、文件夹、镜像和 Blob 存储
  bridge.py             Electron 与 Python 之间的受控本地 API
  exporting.py          文件夹导出、递归复制与原子落盘
  naming.py             命名解析与规则化
  metadata.py           文档元数据提取
  crawler.py            系列爬取接口
electron/
  main.mjs              Electron 主进程
  preload.cjs           受控渲染进程接口
  src/                   左侧书库与右侧预览界面
```

Electron 只通过 `document_id` 请求文件，Python 后端负责解析实际 Blob 路径，不向渲染页面暴露真实数据目录。

### 数据模型

- `blobs`：以 SHA-256 为名称保存真实文件，相同内容只保存一次。
- `documents`：底层文档身份及其当前 Blob 引用。
- `items`：文件夹内的镜像文件，保存名称、备注、标签和文档引用。

替换某个文档的底层内容后，所有引用该 `document` 的镜像会同步更新。
使用系统默认程序打开文件后，可点击“保存打开缓存改动”，主动将已修改的缓存副本按新 Hash 写回底层文件；所有镜像随即同步更新。

## 安装与运行

### macOS 一键初始化与启动

从 GitHub 下载源码并解压后，在终端进入项目目录，运行 `bash start_macos.command`（或双击具有执行权限的脚本）。需要预先安装 Python 3.10 或更新版本及包含 npm/npx 的 Node.js 22.12 或更新版本；脚本不会替用户安装或更改系统级工具。脚本通过 npx 下载固定版本的 pnpm，在项目本地准备 Python 虚拟环境和前端依赖，构建并启动应用；需要网络访问依赖下载源，不会上传已有书库。安装和构建可能需要一些时间；若缺少前置工具或操作失败，请按提示处理后重试。首次启动后可在界面内导入书籍。

此方式仍是从源码运行，不是独立安装包；项目目录及其本地依赖需要保留。Windows 不适用本脚本。可选的 DJVU 文本提取工具 `djvutxt` 需要另行安装。

### Windows 一键初始化与启动

下载源码并解压后，双击项目目录中的 `start_windows.bat`。需要事先安装 Python 3.10 或更新版本（包含 Windows Python 启动器 `py`），以及包含 npm/npx 的 Node.js 22.12 或更新版本；安装后如命令仍找不到，请关闭并重新打开终端。脚本联网下载固定版本 pnpm，并在项目目录中创建 `.venv`、安装依赖、构建前端及启动 Electron；不会自动安装系统级工具，也不会上传书库。失败时请查看窗口中的具体提示后重试。也可在命令提示符执行 `start_windows.bat --setup-only`，只安装和构建，不启动软件。保留项目目录，启动后可在界面导入书籍；这不是独立安装包。Windows 首次完整安装、窗口启动和导书需在 Windows 环境中验证。

### 手动安装

需要 Python 3.10 或更高版本。Python 依赖：

```bash
python -m pip install -r requirements.txt
```

从源码启动 Electron 界面：

```bash
cd electron
pnpm install
pnpm start
```

包含匹配平台的 `electron/runtime` 与已构建前端时，也可以直接运行：

```bash
python run.py
```

Windows 可双击 `start_windows.bat`。macOS 可以生成一个不显示终端的桌面快捷方式：

```bash
python3 tools/create_macos_launcher.py
```

生成后可直接双击桌面的 `BookManager.app`。该快捷方式和实际 Electron 程序使用同一个应用身份，重复打开只会聚焦现有窗口，固定到程序坞后也不会产生第二个图标。首次更新旧快捷方式后，需要从程序坞移除旧图标，再将当前图标固定一次。快捷方式依赖当前项目位置，移动项目或更换 Python 环境后需要重新生成。Linux 可使用 `python3 run.py`。程序仅启动 Electron 界面；PDF 元数据提取使用 `pypdf`。DJVU 由 Electron 内置的 DjVu.js 直接预览，不依赖 PyMuPDF 或系统 DjVuLibre。若希望从 DJVU 文本层自动提取命名信息，仍可选装 DjVuLibre 的 `djvutxt`。

## 数据目录

默认数据位于项目根目录的 `BookManagerData/`：

```text
library.db       书库结构、镜像、元数据和 Hash 索引
blobs/           SHA-256 底层文件
open_cache/      使用系统默认程序打开的临时副本
render_cache/    文档预览缓存
tmp/             导入和渲染过程中的临时文件
```

书库数据、缓存、依赖目录和 Electron 二进制不会提交到 Git。可在软件的 `设置 > 数据位置` 中把全部数据迁移到其他空目录。

迁移会等待本后端正在执行的请求和启动清理结束，再通过 SQLite 备份接口复制数据库（包含已提交的 WAL 事务）。目标与源不能互相包含；暂存副本须通过数据库、外键、文件大小及 SHA-256 校验才会切换。成功后保留原库作为恢复副本，不会同步后续编辑；请确认新库正常并另有备份后，再自行决定是否移除原库。

启动时会立即执行缓存保留天数与容量上限策略，而不是等到下一次保存缓存设置。

## 异常与操作提醒

- 用户主动操作失败使用统一 DOM 对话框，涵盖导入、搜索、文件夹与书籍操作、设置保存、手动缓存清理、迁移、爬取及预览；日常成功反馈保留在状态栏，数据迁移完成单独提示。
- 全局管理器按队列显示对话框，相同错误 3 秒内去重，尚未关闭的同类提示持续去重。重复删除确认只保留一次，异步按钮执行期间禁止重复提交。标签选择、风险确认等子对话框会暂时隐藏父表单，关闭后恢复，避免叠加与死锁；点击遮罩或 Escape 取消确认；取消目录导入的标签输入后不会继续导入，确认留空仍可正常导入。
- 文件夹导入部分失败只显示一次汇总警告；爬虫的链接跳过、安全拦截及下载失败后保存源页面统一提醒。提示不展示原始异常、堆栈或内部路径，详细错误保留在现有诊断日志中。后台元数据分析失败只在表单内提示可手动填写。
- 后端启动失败、运行中意外退出和连接中断使用主进程系统错误框，同类致命错误 10 秒内去重。打开文件、显示底层位置失败使用前端业务提示；重复启动继续聚焦现有窗口。
- 使用系统默认程序打开文件时会拒绝 `.exe`、`.bat`、`.sh`、`.command`、`.ps1` 等可执行或脚本类型，并提示改用预览或手动处理；预览与普通文档不受影响。超长中文书名写入打开缓存时按 UTF-8 字节截断并保留扩展名，避免部分文件系统上的打开失败。
- 旧版本保存的异常显示名或损坏的名称数据会在打开书库时清洗后展示，不再导致启动失败。

后端所有 JSON API 统一返回 `ok / level / error_type / msg / data / stats`。成功数据放在 `data`，部分成功使用 `warning`，失败使用稳定的错误类型和业务文案；Electron 自动解包，原有界面操作保持兼容。导出失败使用 `export_conflict`、`export_target_invalid`、`export_source_missing`、`export_folder_missing`、`export_failed` 等稳定类型。文档二进制流及 Range 响应保留原协议。

启动前会检查核心 Python 模块、前端入口及其 JS/CSS、内置 DjVu.js 文件、数据目录和已有缓存目录的实际写入能力、数据库写入权限与 SQLite 完整性。启动至少需要 **32 MiB** 剩余空间；此阈值只保证启动所需空间，不保证足以导入任意大小的书籍。权限不足、磁盘不足、数据库损坏、Python 或核心依赖缺失会显示对应系统错误框并停止启动。写入探测会清理临时文件；检查数据库时不会创建或重写现有数据。安装实例标识保存在 Electron 用户数据目录（不随书库迁移），标识损坏、无法读取或创建、初始化等待超时会显示对应系统错误框并停止启动，且不会覆盖已有标识。

`pypdf` 与 `djvutxt` 是可选的元数据提取依赖，缺失或损坏会记录能力状态，不能因此阻止启动；使用相关提取功能时显示降级说明，仍可手动填写。DJVU 预览使用内置 DjVu.js，无需 DjVuLibre。

导入和按规则重命名在确认前使用后端命名规则校验；副标题等字段包含保留分隔符 ` - ` / ` _ `、非法文件名字符或无效版本号时，会在对应字段旁显示具体原因并定位输入框，保留已填名称、备注和标签。请手动修改后再次确认，程序不会自动改写标题。提交时后端仍会复核，已知命名错误的弹窗显示具体原因，未知异常的完整堆栈保留在诊断日志中。

PDF 提取会分别说明依赖未安装、依赖加载失败、文件解析失败和无可提取文本。缺少 `pypdf` 时仍可使用文件名识别和手动填写。安装依赖时须使用**实际启动 BookManager 的 Python**，例如 `"/实际环境/bin/python" -m pip install -r requirements.txt`，完成后重启；桌面快捷方式的 Python 路径在其 `Contents/Resources/app/bookmanager-config.json` 中的 `pythonExecutable`。在其他 Python 环境安装依赖不会修复当前启动环境。

元数据子进程设置资源限制时会遵守继承的软、硬上限，并在日志中记录无法设置的具体资源项；macOS 跳过不兼容的地址空间上限，继续保留 CPU、文件描述符限制及 40 秒解析超时保护。按平台能力或 macOS 兼容性策略主动跳过的项目记录为 INFO 级别的 `metadata_worker.limit_skipped`，附带跳过原因和中文说明，属于正常状态；实际设置失败仍以 ERROR 级别的 `metadata_worker.limit_unavailable` 记录异常堆栈。解析子进程不会继承本地桥接令牌，并且同时最多运行 2 个，其余解析请求排队等待。

诊断日志与原有操作日志分开保存：

- 运行期后端异常、批量导入及爬取的逐项失败、元数据子进程失败、恢复性异常和后台清理失败，按天写入书库 `logs/diagnostics-YYYY-MM-DD.jsonl`，保留完整异常链及堆栈；事件名按发生场景区分，JSON 损坏、文件已不存在等预期内降级记为 INFO，不再以 ERROR 堆栈淹没真实问题。工作线程请求各自使用所属书库的日志目录；元数据子进程继承该目录，数据迁移后的请求使用新目录。
- Electron 主进程错误和 Python 的启动检查诊断保存在 Electron 用户数据目录下的 `diagnostics/logs/`。主进程使用 `electron-YYYY-MM-DD.jsonl`，Python 使用 `diagnostics-YYYY-MM-DD.jsonl`。不经 Electron 启动时，Python 后备位置为 `~/.bookmanager/diagnostics/logs/`；可通过 `BOOKMANAGER_DIAGNOSTIC_HOME` 指定。
- 日志会遮蔽桥接令牌、Bearer 凭据以及常见 URL 密钥参数。书库日志目录不可写时转写后备目录；两处均失败时仅输出标准错误，不递归记录、不触发弹窗。日志含本地路径和异常细节，分享前可自行检查。
- 文件夹导出成功按 `folder.export` 记录文件夹名、目标目录名、文件数、文件夹数和复制字节数；失败时追加 `export_error_type`，不写目标绝对路径。预计内的导出失败（目标冲突、目标无效、源文件缺失、文件夹不存在）只记 `bridge.validation_rejected`，不写异常堆栈；暂存目录清理失败记录 `export.cleanup_failed`，意外错误仍保留 `export.failed` 的完整异常链。
- 自动缓存清理失败只记日志；手动清理失败会返回明确错误，不再将删除失败误报成功。手动保存或清理打开缓存时，写回失败会中止；自动清理遇到写回失败也会保留待保存的缓存副本，避免丢失编辑内容。

仍未实现：第三方预览器内部提示的统一接管以及批量选择删除入口。

## 开发与验证

项目协作规则见 [`AGENTS.md`](AGENTS.md)。每次改动必须补充或更新相关测试，通过全部验证后创建独立 Git commit。

当前基础验证命令：

```bash
python -m unittest discover -s tests -v
python -m compileall -q bookmanager run.py
cd electron
pnpm test
pnpm build
```

仓库包含 `.github/workflows/ci.yml`：在 Python 3.10 / 3.12 / 3.13 上运行单元测试与 `compileall`，并在 Node 上运行渲染层测试。前端构建依赖 Electron 与原生包，需在匹配的本地环境执行。

性能基准与优化记录见 [`docs/performance.md`](docs/performance.md)。可随时复跑：
`python3 tools/benchmark_library.py --items 5000 --repeats 5`，导入/复制/缓存/启动场景可加 `--p1`，WAL/文本预览场景可加 `--p2`（临时目录生成合成书库，不触碰真实数据）。

## 许可证

本项目代码采用 [GNU Affero General Public License v3.0](LICENSE)（`AGPL-3.0-only`）。使用、修改、分发本项目，或通过网络向用户提供其功能时，须遵守该许可证；第三方依赖继续适用各自的许可证。

## 爬取限制

Scrapling 框架与现有爬虫的源码比较、渐进接入方案及验收条件见 [`docs/scrapling-evaluation.md`](docs/scrapling-evaluation.md)；该文档为评估建议，当前未接入 Scrapling。

爬取功能不会绕过登录、机构权限、版权限制或站点访问控制。页面不提供公开下载链接时，程序仅保存可合法访问的内容或源页面，供后续处理。

“高级：抓取页面内同站链接”默认关闭，并且每次启用都需要单独确认风险。启用后仅访问与起始网址协议、主机和端口一致的链接，最多深入一层；单次任务最多发起 20 个请求、访问 5 个一级页面并导入 8 个文件。跨源链接、内网地址、不安全重定向和超过配额的内容不会访问。普通模式仍只处理当前页面提供的直接下载链接。

爬取结果按原因统计链接总数、成功导入、失败、跨源丢弃、安全拦截、重复链接和配额跳过；递归模式的统计同时写入状态栏、结果提示与操作日志。任务中途失败时，已产生的部分统计仍会记录在操作日志中，便于定位是哪一类链接被丢弃。

爬取全程固定已校验的 DNS 结果，避免校验后再次解析被 DNS rebinding 指向内网。落盘文件只保留文档、图片、压缩包等安全扩展名；其他类型（例如 `.exe`、`.command`、`.sh`）会自动追加 `.download` 后缀，不会被系统默认程序直接执行。单次任务落盘总量上限为 **512 MiB**，超出后停止继续下载并提示“本次抓取总大小已达上限，其余链接已跳过”。

## 历史更新记录（Git 提交）
以下按 Git 提交时间逐条记录项目历史，包括功能、修复、性能、测试和文档变更；时间为提交记录中的时间及其时区，不代表独立发布或实际部署时间。原有说明保留在上方。
- **2026-11-19T15:46:23+08:00** · `40ad714`：docs: record November 19 integrity and safety fixes
- **2026-11-19T15:42:04+08:00** · `71849b0`：docs: explain integrity protections and recovery choices
- **2026-11-19T15:42:04+08:00** · `55b917c`：fix: allocate export names together and publish without replacement
- **2026-11-19T15:42:04+08:00** · `e86d417`：fix: serialize and verify library migration while retaining source
- **2026-11-19T15:42:03+08:00** · `4bddffd`：fix: preserve divergent open copies on version conflicts
- **2026-11-19T15:42:03+08:00** · `e052144`：fix: confine blob operations to validated content-addressed paths
- **2026-11-19T15:42:03+08:00** · `1352ea0`：fix: query import owners without signalling Windows processes
- **2026-11-18T10:43:54+08:00** · `ec7f4eb`：feat: add Windows source bootstrap launcher
- **2026-11-18T10:34:26+08:00** · `ec1d1dd`：feat: add macOS source bootstrap launcher
- **2026-11-03T15:09:47+08:00** · `11e85ac`：docs: evaluate Scrapling and plan incremental crawler integration
- **2026-11-01T21:26:55+08:00** · `1fe60dc`：chore: stop tracking local AGENTS.md
- **2026-11-01T21:24:18+08:00** · `03b2ab3`：chore: ignore local AGENTS.md
- **2026-11-01T21:24:18+08:00** · `0f16e4f`：docs: record the multi-device readiness release
- **2026-11-01T21:18:19+08:00** · `b4da5e2`：refactor(electron): centralize local API base resolution
- **2026-11-01T21:14:51+08:00** · `bd6425f`：refactor(bridge): resolve document blobs through one local lookup
- **2026-11-01T21:13:37+08:00** · `a8c314d`：feat(electron): add stable instance identity and startup failure handling
- **2026-11-01T21:11:58+08:00** · `40e1b13`：test(api): pin public response DTO contracts
- **2026-11-01T21:10:08+08:00** · `72c967d`：docs: record deferred capability declaration design
- **2026-11-01T13:28:53+08:00** · `5b3f0b3`：docs: document folder export behavior and logging
- **2026-11-01T13:27:40+08:00** · `4ebb14d`：feat: expose folder export through the bridge
- **2026-11-01T13:22:32+08:00** · `06269ec`：feat: add folder export snapshot and service
- **2026-11-01T13:17:43+08:00** · `f3c0cba`：feat: add folder export UI and IPC policy
- **2026-11-01T00:06:19+08:00** · `acbef34`：docs: tighten the WAL reader-latency measurement
- **2026-11-01T00:06:02+08:00** · `153b2bf`：docs: record P2 results and add a --p2 benchmark scenario
- **2026-11-01T00:06:00+08:00** · `7cf89c6`：perf: bound renderer work for text previews and search results
- **2026-11-01T00:05:57+08:00** · `5e055d2`：perf: cap concurrent bridge request handler threads
- **2026-11-01T00:05:55+08:00** · `8bb9431`：perf: enable SQLite WAL and a bounded busy timeout
- **2026-10-31T21:45:41+08:00** · `80059b9`：docs: record P1 performance results and extend benchmark scenarios
- **2026-10-31T21:44:35+08:00** · `c5110a7`：perf: show folder-import progress, delegate tree events and lazy-load preview renderers
- **2026-10-31T21:44:35+08:00** · `6387ae7`：perf: batch folder imports with progress and move startup cache work off the ready path
- **2026-10-31T21:39:25+08:00** · `e9d8a63`：perf: prefer copy-on-write clones for opened file copies
- **2026-10-31T21:38:37+08:00** · `b862068`：perf: stage imports with a single read outside write transactions
- **2026-10-31T21:28:34+08:00** · `9831e7b`：docs: record P0 performance results and add benchmark byte reporting
- **2026-10-31T21:27:14+08:00** · `2c45084`：perf: load folder contents incrementally in pages
- **2026-10-31T21:27:10+08:00** · `cc48fb7`：perf: paginate folder contents and push search filtering into SQL
- **2026-10-31T21:23:18+08:00** · `504bd5c`：perf: add folder listing index, batch tags and folder path lookup
- **2026-10-31T21:21:41+08:00** · `4aa9f9b`：perf: version the schema and keep full scans out of request path
- **2026-10-31T21:19:27+08:00** · `82420f7`：chore: add reproducible library benchmark tool
- **2026-10-31T21:06:39+08:00** · `ff483f6`：docs: document CI verification scope
- **2026-10-31T21:06:23+08:00** · `1f94e69`：fix: label blocked file type notifications
- **2026-10-31T21:06:23+08:00** · `0260e17`：docs: correct render cache directory name
- **2026-10-31T21:06:23+08:00** · `baf2a50`：test: read log files with explicit UTF-8
- **2026-10-31T21:05:32+08:00** · `1b2181e`：fix: harden renderer selection, dialogs and preview lifecycle
- **2026-10-31T21:05:15+08:00** · `428a205`：fix: harden library migration, deletion, cache startup and system open
- **2026-10-31T20:58:56+08:00** · `3094312`：security: pin crawl DNS and restrict crawled file types
- **2026-10-31T20:58:40+08:00** · `94d68ea`：docs: fix stale README architecture and add CI workflow
- **2026-10-31T20:58:34+08:00** · `90a809e`：fix: correct title casing and reject control characters in names
- **2026-10-31T20:50:57+08:00** · `f4ec9cc`：feat: report complete crawl statistics and log partial progress
- **2026-10-31T20:47:57+08:00** · `6c5e3b3`：docs: record README maintenance rule in AGENTS.md
- **2026-10-28T17:02:44+08:00** · `baa79e0`：fix: align naming form language selector with text inputs
- **2026-10-28T16:50:11+08:00** · `4e4deb4`：fix: align folder picker checkboxes with single-line paths
- **2026-10-28T16:40:52+08:00** · `dc94ad6`：feat: import files into multiple folders with atomic mirrors and recovery
- **2026-10-28T15:48:25+08:00** · `4b8437e`：fix: clarify expected resource limit skips in diagnostics
- **2026-10-28T14:40:59+08:00** · `9006a23`：fix: show naming validation details and recover PDF metadata safely
- **2026-10-24T19:02:34+08:00** · `e8913f3`：feat: standardize backend responses diagnostics and startup preflight
- **2026-10-24T19:02:12+08:00** · `1129147`：feat: unify frontend business error dialogs and fatal notifications
- **2026-10-24T19:01:53+08:00** · `2dd89c4`：feat: add controlled recursive crawling
- **2026-10-23T15:26:05+08:00** · `16caf7a`：fix: harden local document and network boundaries
- **2026-09-14T18:08:17+08:00** · `4d6d1ad`：docs: document AGPL-3.0 license
- **2026-09-14T18:07:55+08:00** · `405319c`：docs: add GNU AGPL v3 license
- **2026-09-14T18:00:31+08:00** · `2965bdb`：feat: publish BookManager source
- **2026-09-14T17:55:00+08:00** · `a66d8b8`：docs: add project README
- **2026-09-14T17:49:57+08:00** · `5883f85`：Initial commit

- **2026-11-19T15:54:04+08:00**：整理历史 Git 更新记录，并明确后续功能和底层漏洞修复须记录更新时间。

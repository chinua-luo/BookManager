# 导入预检：macOS 实现与 Windows 移植记录

本文记录提交 `08e3149`、`37c504d` 与 `1baf40b` 的源码行为和移植线索，不代表验收报告；后续改动应重新核对。这里的“macOS”指在 macOS 上具备所需 POSIX 描述符接口的执行环境，能力检测也可能允许其他 POSIX 系统。阶段 0 尚未签收，Finder 原始选择的来源身份绑定及真实 IPC 攻击验证均未证明。

## 入口与界面

- **选择文件**：`electron/src/main.js` 的 `importFile` 调用 `preflightSelect('file')`，非 Windows 且没有旧待确认请求时，先展示预检，允许继续后才打开命名/目标表单。已有 pending 请求直接进入原确认流程，避免新扫描拦住回执查询。
- **选择文件夹**：`preflightSelect('folder')` 后显示预检；允许继续才询问标签，之后调用原文件夹导入接口。
- **拖入文件或目录**：先经既有主进程登记并以 batch ID 关联来源，`preflightDrop` 汇总扫描。预检结果将有效来源和登记时忽略项按原始来源序号合并显示，并列出层级、可导入文件及固定拒绝原因；至少一个可用文件才启用继续，无有效登记来源时展示忽略项。继续后过滤无可用文件的顶层项，再走单文件表单或原批量确认；过滤项按来源顺序保留不支持格式、无扩展名、损坏、读取错误及空目录等原因。同一顶层目录的多种原因会分别列出。
- 预检面板列出检查数量，未知总数不显示百分比；纯空或所有项目不合格时均显示“没有可导入文件”，空目录显示“文件夹为空或没有文件”，逐项拒绝原因显示于列表。顶层来源消失或不可读取作为该项 `read_error`，其他来源仍可继续检查；目录遍历不完整或系统资源耗尽导致整个任务失败时显示“预检未完成”，不会当成确认成功。**当前界面没有为纯空、全部不可读等所有情况分别设计专用总结文案。**
- 预检是时点建议而不是导入清单快照：确认后目录执行会再次扫描，源文件可能发生变化，最终结果以执行结果为准。

## IPC、任务与隐私

`electron/preload.cjs` 暴露 `preflightSelect`、`preflightDrop`、`preflightProgress`、`preflightCancel`、`preflightRelease`。`electron/main.mjs` 的专用 handler 使用 `isTrustedSender`；选择由主进程对话框产生，拖入来源取自主进程 `dropImports.sources(batchId)`，而非接受预检 IPC 指定任意路径。选择入口仍将选择路径返回给现有渲染界面；拖入预检结果使用相对名称，不把拖入绝对路径作为清单发给界面。已有内部 HTTP token/信任边界并不等于真实 IPC 攻击验证。

`electron/preflight-sessions.mjs` 持有不透明 job ID 并注册、启动、查询和释放；导航时主进程清除会话。`bookmanager/bridge.py` 内部路由为 `/api/internal/preflight/register`、`start`、`cancel`、`release` 和 GET `/api/internal/preflight/<jobId>`；需要既有桥认证，不通过预检接口打开书库。`bookmanager/preflight_jobs.py` 为独立内存任务，默认最多 8 个任务、每任务最多 100 个顶层来源，注册与启动分离；完成态包括 `done`、`cancelled`、`failed`。快照包括 `examined`、`folderCount`、`totalFiles: null`、`result` 和 `reason`。

界面每 300ms 查询，关闭时发取消/释放并以本地活动标记忽略迟到响应。扫描在各项检查取消和时间预算；**阻塞的系统调用或压缩包读取无法保证即时中断**，释放运行中任务会请求取消并在结束时回收。名称组件过滤控制字符和路径分隔符，界面通过 `textContent` 输出；失败和无效名称使用安全固定文本。不要在发布日志、测试报告或界面回显绝对来源路径。

## 描述符扫描与限制

`bookmanager/import_preflight.py` 的 `_capable` 检查 `os.open` 的 `dir_fd`、`os.scandir(fd)` 和 `O_NOFOLLOW`、`O_DIRECTORY`、`O_NONBLOCK`。`scan` 打开根对象，遍历时从已打开父目录按子名称相对打开，并用 `fstat` 检查文件类型；不把软链接当普通文件。根的路径解析以及执行阶段的重新打开不建立原始 Finder 来源身份。顶层打开失败和普通文件级读取问题可显示单项 `read_error`；已打开根对象的类型无法确定、目录遍历不完整、无法获取目录项状态或系统级资源耗尽使整个任务失败并丢弃完整结果。扫描不调用 `readlink` 解析链接目标。

执行限制：最多 10,000 文件、5,000 目录、深度 64、120 秒、结果预算 4 MiB；EPUB 文件大小上限 64 MiB、成员上限 10,000 和中央目录上限 4 MiB，另用共享解压大小上限。触及预算按不完整处理，不静默标为成功；这些检查并不能对阻塞 I/O 施加硬实时期限。

按源文件后缀使用既有 21 种白名单，不按用户可编辑展示名判断。PDF/DJVU 只检查有限文件头；EPUB 检查有限 ZIP 结构、`mimetype` 和 `container.xml` 成员存在，但不解析其 XML；加密成员及已知 ZIP 解析/解压格式异常归为该项 `invalid_document`，不让同批其他有效来源因此失败。普通读取错误归为 `read_error`；资源错误及无法确认目录完整性仍使整批失败。结果只提供固定原因，不暴露异常原文或绝对来源路径。其他允许类型只尝试读取字节。可导入**不表示格式完整、可预览或安全无害**。执行阶段沿用 `bookmanager/importing.py`、`bookmanager/bridge.py` 的实际校验与回执：预检不写回执，旧请求的 pending/success/failed 查询和重放不能被替换。普通选择入口与目录导入既有 `article` 标签规则仍可能修改已有 Articles 镜像标签；不要声称所有旧元数据永不改变。

## Windows 当前行为与移植方向

`electron/main.mjs` 在 `process.platform === 'win32'` 返回 `legacy: true`，现有前端沿旧导入流程继续；**Windows 当前没有这个预检，且代码未显示单独的降级提示**。这保持旧入口可用，但不构成三入口全平台预检完成，也不是 Windows 安全结论。不能在移植时静默以 `lstat`/`resolve` 检查后拼路径打开来冒充描述符等价安全；既有 `bookmanager/store.py` 的 reparse 属性检查是托管 Blob 路径检查，不是预检相对句柄遍历。

待设计和验证的方向：用 Windows 原生目录句柄做枚举及子项相对打开；`CreateFileW` 的目录/重解析点标志和句柄属性检查，结合 [NtCreateFile 的 RootDirectory 相对打开机制](https://learn.microsoft.com/en-us/windows/win32/api/winternl/nf-winternl-ntcreatefile)，针对打开后的同一对象检查类型与读取，并按策略拒绝 junction、symlink 和未知 reparse tag。参见 [CreateFileW](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew)。这仅是设计候选，不是已有实现或已验证承诺；须审查 ABI、Windows 版本支持、枚举 API、句柄关闭、错误映射、权限、共享/重命名及取消。对不支持或无法安全检查的平台应明确报告，不得静默宣称已预检；是否保持 Windows 旧行为或暂停入口须按用户确认的平台范围决定。

最低 Windows 真机隔离验证：临时合成源和临时书库覆盖三入口、回执、21 后缀、空/混合/损坏/不可读、取消/资源边界；在 NTFS 实测 symlink、junction、其他重解析点及目录/文件替换竞态，证明不读取树外；检查句柄泄漏、长路径/Unicode、权限不足和真实 Explorer/Electron IPC。UNC、其他文件系统及网络文件系统应明确支持范围并单独测验；无法创建链接的环境不得报告攻击测试通过。即使句柄扫描通过，预检后执行仍重开来源，不能宣称解决来源身份。

## 本次文档核对证据

在本机执行下列定向测试，使用测试创建的临时样本而非用户书库：

`PYTHONDONTWRITEBYTECODE=1 python3 -m unittest tests.test_import_preflight tests.test_preflight_bridge -q`：21 项通过；其中桥测试启动临时后端，测试期间守卫 `open_store`，异常边界使用合成样本和模拟错误。

在 `electron` 目录执行 `node --test tests/preflight-entrypoints.test.mjs tests/preflight-sessions.test.mjs tests/preflight-view.test.mjs`：11 项通过；包含入口逻辑、模拟会话和模拟 DOM。**这些不是 Finder 拖入、真实 GUI 或真实 IPC 攻击验收；Windows 运行未验证。**

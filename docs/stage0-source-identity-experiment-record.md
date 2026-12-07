# 阶段 0：普通文件与目录首次打开实验

> 历史记录：原实验工具已从当前工作树移除。以下命令和路径仅保留为当时的实验记录，不能直接运行；需要复现时请查阅 Git 历史。

仅用于隔离研究，不是产品功能、来源授权、IPC 安全验证或阶段 0 签收。每次在本机临时目录新建专用 `source`，不打开 BookManager 或真实书库；严禁拖入其他对象。样本和复制的 Electron 运行时不会自动删除。需要 macOS arm64、项目自带 Electron 运行时、clang 和 `/usr/local/include/node/node_api.h`。窗口使用 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`；不得为运行此实验关闭沙箱。

在正常 macOS 桌面终端、项目根目录分别运行，每轮使用新样本：

```bash
bash tools/stage0-source-identity/run.sh file
bash tools/stage0-source-identity/run.sh directory
```

每次等待 `ready`，在 Finder 前往所示 `sample` 的父目录，将其中该轮专用 `source` 拖入窗口；等待结果并退出，再做下一轮。`ready` 包含专用临时路径，分享日志前脱敏。两次都须运行；未出现 `ready`、无输出、drop 被拒绝或应用退出均如实记录，不判通过。

实验在 NSView 回调中从 pasteboard 通过 `readObjectsForClasses` 取得 NSURL，要求它是 file reference 且解析到此轮样本。随后由可信主进程同步把原样本改名并在原位置建立替代对象，最后直接从所接收的引用首次打开句柄。不跟随末组件链接，不按路径回退；引用不可用时安全停止。原路径比较仅限样本隔离，解析可能触发系统行为，不能作为产品防伪。实验样本目录只由本进程新建、仅由当前用户使用，样本检查和替换之间并非抗恶意本地并发的安全事务。

输出按单调时钟记录 `reference-received-before-injection`、`injection-completed-before-reference-open`、`native-result` 及 `identity-comparison`：`pasteboard_file_url_type` 仅指类型列表含 file URL，不证明其原始字节或建立时机；`received_is_reference` 指 AppKit 返回的 URL 是 file reference。`opened_matches_oracle` 和 `opened_matches_replacement` 比较打开对象与测试参照、替代对象，`worker_marker` 和 `worker_matches_opened` 验证子进程继承该 fd；fd 按进程接口继承，不通过 JSON 发送。`original` 与 `replacement` 均是无敏感信息的专用标记。任何阶段失败记录实际 status，不推断原因或安全通过。

持有原 fd 仅为实验对照，不是系统授予生产应用的来源能力；pasteboard 或 Finder 可能在回调之前建立或延迟生成引用，首次读取/解析也可能改变时序。此实验只覆盖**获得引用之后、首次打开之前**的替换，不证明拖动开始时身份、所有文件系统、目录树内容一致性、生产窗口/IPC、授权、过期、恢复或实际产品安全。窗口外先拖动再替换等更早时序请参照 [阶段 0 计划](stage0-source-identity-plan.md)；不支持或不可证明的来源仍须拒绝，不可路径降级。

## 用户提供的桌面结果（2026-12-03，UTC+08:00）

用户提供的本机 Finder 两轮日志（`file` 和 `directory`，默认 `before-open`）均显示：先收到引用，再替换（`replacement_differs=true`），然后 `reference-opened`，返回 URL 的 `received_is_reference=true`，类型列表 `pasteboard_file_url_type=true`。打开对象匹配实验预持参照而非替代对象，子进程退出 0、读取标记 `original` 且与打开对象身份匹配。这里记录用户提供日志，不是本次由记录者独立观察，也不保存临时绝对路径。

这是当前两轮特定样本中“收到引用后至首次打开前路径替换”的局部结果。它不证明拖动开始前或窗口进入前的身份绑定、引用由谁何时建立、所有卷或来源表现，也不验证页面 IPC、授权、长生命周期或崩溃；预持 fd 是测试对照，不是生产凭据。样本解析可能影响时序，类型列表不等于原始字节。阶段 0 仍未签收。

## 拖动中对照

```bash
bash tools/stage0-source-identity/run.sh file during-drag
bash tools/stage0-source-identity/run.sh directory during-drag
```

两轮各自等待 `ready` 后，用 Finder 抓住该轮专用 `source` 拖入蓝色区域，**保持鼠标按住**，观察 `drag-entered-before-injection` 及 `injection-completed-before-reference-open` 后再松开；保留脱敏结果和实际操作。如果 Finder 取消拖动、窗口未收到回调、没有注入或松开后无结果，记录未完成。首次进入即对专用样本注入，即使随后取消拖动也不会恢复；关闭并重新运行取得新样本，勿拖入其他文件。收到引用后仅允许其解析到此轮原样本或替代样本，然后直接以引用打开并分别记录身份；不接受其他来源路径、不回退路径。

此注入发生在 `draggingEntered` 内、实验首次读取 pasteboard 前以及用户松手之前；Finder、系统或框架可能已提前接触或建立引用，不能据此确定建立时刻，也不覆盖进入窗口之前的替换。执行时务必保持原有沙箱与隔离。

2026-12-03（UTC+08:00）用户提供 Finder 的 `file` 与 `directory` 两轮日志：均出现 `drag-entered-before-injection`、`injection-completed-before-reference-open` 且 `replacement_differs=true`；随后 `reference-opened`，`received_is_reference=true`、`pasteboard_file_url_type=true`，打开对象匹配预持参照而非替代对象，子进程退出 0、读取 `original` 且身份匹配。记录仅依据用户提供的日志，并非记录者自行观察；未保存临时绝对路径。源码中注入发生在 `draggingEntered`，而 URL 获取发生在后续 `performDragOperation`；此观察只适用于用户所测来源和样本，不证明真实 IPC、产品授权、跨卷、引用建立时点或阶段 0 通过。

## 窗口外拖动后替换

下一项优先验证：用户报告开始拖动之后、该原生视图首次观察到进入之前替换；对文件和目录分别进行。每轮只能拖入本轮 `ready` 输出的专用 `source`：

```bash
bash tools/stage0-source-identity/run.sh file before-enter
bash tools/stage0-source-identity/run.sh directory before-enter
```

`ready` 和 `timer-armed` 后，尽快在 Finder 开始拖动样本，持续按住鼠标且指针保持在窗口外；约 60 秒后，等 `pre-entry-injection-completed` 且 `replacement_differs=true`，再拖入窗口并松手。须由用户明确报告替换前已经开始拖动且一直按住；程序无法自行证明这点。如出现 `entered-too-early`，该轮停止且定时器取消，须关闭重启；未能先开始拖动、拖动取消、无注入/结果或其他异常均记未完成。计时可能因 GUI 事件循环推迟，绝不靠提前松手制造通过。

此模式只在本进程新建的私有临时样本上注入，不允许用户指定任意路径；结束时样本不自动清理。即使所测原对象仍被引用打开，也不能证明系统在拖动开始之前或之后何时建立引用，不能外推所有来源，且不覆盖真实 IPC。

### 用户提供结果：目录身份反例（2026-12-03，UTC+08:00）

用户明确确认两轮均在替换前开始 Finder 拖动，并一直按住。以下是用户提供的本机日志，不是记录者独立观察；未保存临时绝对路径：

- `file`：打开对象匹配实验参照、不匹配替代对象，子进程读到 `original`。这只是一个样本和时序的积极观察，不是普通文件安全通过。
- `directory`：替代对象确实不同（`replacement_differs=true`）；所接收的是非空 file reference 且 `reference-opened`，但 `opened_matches_oracle=false`、`opened_matches_replacement=true`，子进程退出 0、`worker_marker=replacement`、`worker_matches_opened=true`。因此这是当前实验候选的**目录来源身份严重反例**：被接受并实际读取的是替代目录，而不是拖动时的实验原目录。

源码复核：定时器首先调用样本替换并标记已完成；若该视图此前收到 `draggingEntered`，原生层报告 `entered-too-early` 并阻止此轮；此后 `performDragOperation` 从 pasteboard 读取 URL，实验允许 URL 解析为原样本或替代样本以便观测两种结果，并直接打开收到的 URL；工作进程通过继承 fd 读取其标记。用户报告是拖动开始与持续按住的前提，程序不能独立证明该事实或别的系统组件何时接触该拖动。原生样本范围检查不防伪，读取/解析也可能触发系统转换；该结果不确定究竟由 Finder、pasteboard、AppKit 或其他环节在何时建立引用。

**阶段 0 的目录接入为 no-go：不得依此实现目录产品接入或交付。** 非空引用、`isFileReferenceURL`、路径相等、事后 `fstat` 或预持测试 fd 都不能证明其与拖动时对象绑定；不得静默按路径回退或降低选择 A。此反例不证明所有 macOS 原生方案都不可能，也不证明普通文件通过；当前普通文件仍需自己的完整来源与 IPC 验证，若考虑分拆交付还须另获批准。

最小对照建议：使用全新专用样本再次各做目录 `before-enter` 两轮并完整脱敏记录每轮结果、是否按住及早入状态，再做目录 `during-drag` 一轮作时序对照；记录系统与卷类型。取消、拖动开始时点不清或未收到结果均记未完成；**任何重试成功都不抹去本次反例，也不能自动解除 no-go**。

不降级的后续研究应寻找可证明在替换前由可信系统/来源直接提供并绑定所拖对象的能力或独立身份，并对首次打开及后续读取做可复现验证；目前没有证据表明现有接口提供这种保证。[Apple 文件系统指南](https://developer.apple.com/library/archive/documentation/FileManagement/Conceptual/FileSystemProgrammingGuide/AccessingFilesandDirectories/AccessingFilesandDirectories.html)讨论已建立的文件引用在同盘移动时的稳定性，**未证明 Finder 拖动开始与接收方引用建立时刻的绑定**。若考虑改为用户重新选择并确认首次打开时的对象，那是更改身份语义与交互，需要用户另行决定，不能称为满足原选择 A，也不能擅自替代原需求。

自动自检：`node --test tools/stage0-source-identity/test.cjs`。测试覆盖两种样本的隔离替换、参照 fd 的工作进程继承、无效种类/变更样本/已存在目标拒绝、启动参数和扩展编译，不涉及真实 Finder、实际授权或 GUI。

# 本机隔离拖入验收（合成数据）

本说明仅供开发/人工验收，不等于阶段 0、来源身份、真实 IPC 或恢复安全签收。脚本会在系统临时目录创建新项目副本、空书库和独立 Electron profile；不读取、复制或迁移真实书库。本会话未执行真实 GUI 或 Finder 验收；桌面启动与 Finder 操作需要用户在 macOS 会话手工执行，自动化测试并不能替代。

## 1. 新建隔离环境

先完全退出正在运行的 BookManager。打开终端，在**包含本功能提交的仓库根目录**执行下列命令；如果依赖或构建不可用则停止，不要回退到真实书库。git archive 只复制当前提交的已跟踪代码，不包含未提交修改；查看输出确认提交包含本功能。

```bash
set -euo pipefail
unset BOOK_MANAGER_HOME BOOKMANAGER_PYTHON PYTHONPATH PYTHONHOME NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE NODE_V8_COVERAGE ELECTRON_RUN_AS_NODE
ROOT="$(git rev-parse --show-toplevel)"
git log -1 --oneline
TMPROOT="${TMPDIR:-/tmp}"
T="$(mktemp -d "${TMPROOT%/}/bookmanager-accept.XXXXXXXX")"
T="$(cd "$T" && pwd -P)"
mkdir "$T/project" "$T/library" "$T/profile" "$T/samples" "$T/samples/folder"
git -C "$ROOT" archive HEAD | tar -x -C "$T/project"
python3 "$T/project/tools/copy-acceptance-deps.py" "$ROOT/electron/node_modules" "$T/project/electron/node_modules"
printf 'synthetic A\n' > "$T/samples/a.txt"
printf 'synthetic B\n' > "$T/samples/folder/b.txt"
printf 'synthetic C\n' > "$T/samples/c.txt"
printf '隔离根目录: %s\n' "$T"
printf '项目: %s\n书库: %s\nprofile: %s\n' "$T/project" "$T/library" "$T/profile"
ls -la "$T/library" "$T/profile" "$T/samples"
```

核对项目、库、profile 为上方不同路径，库及 profile 初始为空、路径不位于真实书库中。不要将真实文件放入 samples。不要关闭当前终端：后续命令使用同一 `T`。依赖为独立复制的文件树，不与原依赖硬链接；复制脚本拒绝副本中解析到副本外的符号链接。若复制失败，不要构建该副本或绕过检查。项目代码和配置位于临时副本。不要在此副本执行依赖安装。

## 2. 构建及启动

```bash
python3 "$T/project/tools/build-acceptance.py" "$T/project"
BOOKMANAGER_PROJECT_DIR="$T/project" \
BOOKMANAGER_DATA_HOME="$T/library" \
BOOKMANAGER_ACCEPTANCE_USER_DATA="$T/profile" \
python3 "$T/project/tools/launch-acceptance-electron.py" "$T/project"
```

构建器直接执行副本 `node_modules/vite/bin/vite.js`，不使用包含源仓库绝对 `NODE_PATH` 的 pnpm `.bin` shim；仅向子进程提供最小环境，`HOME` 和临时目录设在副本内，不继承 `NODE_PATH`、`NODE_OPTIONS` 等外部模块加载变量。这不构成操作系统级沙箱，也不证明所有依赖不读取其他宿主资源。

启动器清除子进程的 `NODE_PATH` 等 Node 加载变量，并将 `HOME` 设为隔离 profile；它只检查副本依赖中的现有 macOS Electron 运行时并直接执行其中的二进制，不调用 Electron npm CLI、安装器或下载器；若 path.txt、应用程序、Framework 或 ICU 等必要文件缺失，安全停止并提示准备完整的本地依赖副本。不要改用 `node_modules/.bin/electron`：该 CLI 在运行时缺失时可能自动下载。当前环境的依赖副本不一定含完整运行时，检查不证明运行时完整、架构匹配、签名有效或能够离线启动；不要声称已验证离线可用。需要补齐时应由用户另行准备来源可信的完整本地依赖，再重新创建隔离副本，不要在验收目录执行安装或下载。

若构建/启动失败则停止并报告错误，不关闭 Electron 沙箱或修改真实应用配置来绕过。显式验收开关要求三个绝对、已存在且互不重叠的目录；运行项目必须与指定项目一致，错误会在单实例锁前拒绝。路径不重叠检查不能证明这些目录不是实际书库：必须使用上面的全新 mktemp 目录并人工核对，不能将现有库作为任一路径。正常启动不设置该开关，原行为不变。运行时禁止使用“选择新位置并迁移”，它会修改项目级配置。

启动后先通过“设置 → 数据位置”仅查看路径是否等于 `$T/library`；不一致立即退出，不导入。另用 Finder 或第二个终端检查 `$T/profile/.instance-id` 和 `$T/profile/diagnostics` 已在指定 profile 下创建；库文件应在 `$T/library` 下。路径不符立即退出并保留证据，不继续验收。注意此界面检查发生在启动之后，不能代替对代码和实际路径隔离的预先验证。

## 3. 合成数据手工验收

Finder 打开 `$T/samples`；依次拖入单个文件、文件夹以及文件和文件夹混合，核对单文件旧表单、统一目标/标签和逐项结果；仅用合成样本检查已有内容、同名不同内容、无效来源、失败、中途取消和重启后的结果。失败/未知、部分完成或取消不可当成全部成功；记录实际表现和不符项，不报告样本绝对路径或内容。未做的情形保持未验证。

## 4. 退出及清理

退出测试应用，确认对应 Electron 与后端均已停止。保留或删除之前，先在同一终端手工核对 `printf '%s\n' "$T"` 与第一步输出完全一致，并检查目录仅含本次合成项目、库、profile 和样本；若不确定则保留，不删除。确认后可在 Finder 中将该**确切**临时目录移至废纸篓；不要删除原仓库的 node_modules（副本是独立复制）。没有成功执行实机测试时不得宣称实机通过。

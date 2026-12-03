# 隔离 renderer → preload → main IPC 授权攻击实验

仅为阶段0研究，不是产品安全实现、验收或签收；不接入真实书库、原生文件源或产品入口。能力由主进程测试驱动模拟签发，可信源读取仅为计数器，不能证明 Finder 来源身份、实际句柄传递、产品 IPC、跨进程文件读取、并发或真实攻击面的安全。未关闭 Electron sandbox；实验窗口启用 contextIsolation，禁用 nodeIntegration，专为子帧攻击测试启用 nodeIntegrationInSubFrames（并不推荐用于产品）。

在项目根目录，先安装 electron 项目依赖，执行：

    node --test tools/stage0-ipc-experiment/policy.test.cjs
    ./electron/node_modules/.bin/electron tools/stage0-ipc-experiment/main.cjs

本次环境记录（2026-12-03 Asia/Shanghai）：Node 自检通过；Electron 启动器提示下载运行时并长时间停滞，已终止，真实 IPC 实验未执行、未通过。请先配置已安装且可启动的 Electron 44.2.0，不要关闭沙箱。

第二条需本机可用的 macOS GUI 会话；必须观察所有 PASS、最后 EXPERIMENT PASS 且退出码 0 才能称该隔离实验在该环境通过。Node 自检不证明真实 IPC。脚本通过真实渲染器调用 preload 中的 ipcRenderer.invoke；主进程只负责签发假能力和驱动测试，非直接调用请求处理器。检查主帧合法正例、伪造、跨窗口、子帧、使用后重放、跨导航代次旧能力及导航后新能力。每次拒绝断言计数器不增加；子帧与主帧同时检查 sandbox。页面是实验文件源，未覆盖任意 origin、弹窗、远程内容、生产策略、系统拖放或导航竞态，需独立专项验证。请勿以禁用 sandbox 等方式绕过运行失败。

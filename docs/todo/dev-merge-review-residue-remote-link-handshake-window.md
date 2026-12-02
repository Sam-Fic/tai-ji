# dev-merge 审查残余登记（feat-remote-connect）

> 来源：dev-merge-gates branch-review r2 收敛后的 minor 残余（不阻塞合并，随分支带走，终局 PR 期复核）。
> run 产物目录：`~/.agents/skill-data/dev-merge/feat-remote-connect-a8cd0248/dmg-7b92e2b2a/`。
> r1 的 must-fix 组（dmg-r1-1 下游订阅跨上游重连恢复、dmg-r1-2 remote-hosts.json 数据源登记、dmg-r1-3 transport hostInfo 环境读改组合根注入）已随 dba27f7d1 / 90a59c5ab / 8fe743cd3 修复落库。

## 问题登记 1（dmg-r2-1，minor）

上游（重）连握手窗内 initial state 等上游帧静默丢失：auth.result 与 initial state 各段同 chunk 到达时，首帧之后各帧落在零 message 监听的 socket 上被 EventEmitter 丢弃（awaitFirstFrame 收到首帧即摘自身监听，attachUpstream 挂正式透传监听之间只隔微任务，ws 不缓冲）；残留全局推送段（侧栏列表 / app.info / model.list / config.defaults）outage 窗口漂移无重拉通道——会话级内容经 dmg-r1-1 代发订阅触发远端 ring 全量 snapshot 回放自愈。

- 文件：`apps/electron/main/remote-link/proxy-server.ts`、`apps/electron/main/remote-link/controller.ts`、`apps/electron/main/remote-link/frames.ts`
- 修复方向（审查 guidance 采纳方案①根修）：上游 socket 在 handshakeOnce 创建点即由 proxy 挂缓冲式透传监听，attachUpstream 挂正式透传监听时先按序回放缓存帧再转实时转发；配套探针断言首连与重连两场景的 initial state 透传。
- 为什么不修：缓冲回放引入「上游帧双通道排序」语义（缓冲帧 vs 实时帧的边界与去重），属连接生命周期小重构；影响面已由 dmg-r1-1 收敛到全局推送段 outage 窗口，非功能破坏。
- 复核触发：remote-link proxy/controller 下次触碰时；或用户报告「重连后侧栏列表/模型列表偶发不刷新」时优先核对本条。

# 远程连接模式连接失败「重试」按钮重启的是客户端本地 supervisor（遗留登记）

状态：未修复（2026-12-16 远程连接两侧能力对齐排查登记；设计判定「未进入本次确认的方案范围」，登记遗留待后续运行处理）。

## 现状

`App.vue` 错误屏「重试」按钮 → core `use-connection.retryRuntime` → `runtime-restart` IPC → Electron main 调用本地 supervisor 重启（`apps/electron/main/gateway/bridge-handlers.ts` 的 `RUNTIME_RESTART` 分支）。该入口不看连接模式（`resolveConnectionMode` 只看 `ports.ipc` 有无）；远程模式触发时重启的是**客户端本地 runtime**，远程 runtime 不恢复。远程重启另有 `rl:restart-runtime` 通道（按 `controller.isRemoteActive()` 路由到远程 `runtime.restart` 帧）。

## 判定方式

远程连接处于 failed 态时点错误屏「重试」，观察被重启进程 pid：客户端本地 runtime 重启 = 缺陷确认。

## 候选方向（需裁决，勿直接改）

1. `retryRuntime` 感知 `RuntimeTargetSnapshot.mode === 'remote-proxy'`，走 `rl:restart-runtime` 远程路由。
2. 远程态禁用错误屏重试入口（远程失败面窄，提示用户从远程连接面板重连）。

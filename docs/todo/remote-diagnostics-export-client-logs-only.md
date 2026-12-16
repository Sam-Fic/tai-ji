# 远程连接模式诊断包导出只收客户端日志（遗留登记）

状态：未修复（2026-12-16 远程连接两侧能力对齐排查登记；低置信信息项，非本次确认范围，登记遗留待后续运行处理）。

## 现状

`diagnostics:export-bundle` IPC 只打包客户端 main / renderer 日志与诊断数据（`apps/electron/main/diagnostics/diagnostics-export-ipc.ts`）。远程连接排障时关键证据——远程 runtime 日志、远程 pi stdout tee（会话树内 `logs/pi-<date>.jsonl`）——都在远程主机磁盘，诊断包里没有。

## 判定方式

远程连接模式导出诊断包，解包检查是否包含远程 runtime / pi 日志：不包含即确认。

## 候选方向（需裁决，勿直接改）

1. 远程模式经 WS 拉远程日志段并入诊断包（新增读日志 RPC 或复用既有 file.read 通道）。
2. 诊断包内显式提示「远程连接模式下不含主机日志」，并给出主机侧日志路径指引。

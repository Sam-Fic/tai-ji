---
'@zhushanwen/extension-protocol': patch
---

readOutputTail 对非常规文件（FIFO / 设备 / 目录）前置 lstat 判定并拒绝读取，避免无写端 FIFO 上同步 open 永久阻塞调用方线程；非普通文件返回 undefined 并输出诊断日志。

---
"@zhushanwen/extension-protocol": minor
---

新增导出 `getRemoteConfigCachePath` 与 `REMOTE_CONFIG_DIRNAME`：remote-config 域缓存 `<dataDir>/remote-config/<domain>.json` 的跨进程路径公式，runtime 写侧与 pi 扩展读侧同源消费。

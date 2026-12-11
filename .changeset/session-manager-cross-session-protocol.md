---
'@zhushanwen/extension-protocol': minor
---

session-manager 跨会话互操作协议定稿：list action 参数扩为四个可选字段（search / includeArchived / limit / offset），结果增 total / hasMore，条目摘要增 lastActiveAt / archived；additive 兼容——旧 runtime 不读新字段、旧 extension 不发新字段仍可互通。运行时语义：任意会话可互寻址（归属门改存在性门），未送达计数按发起方维度计算不跨方串数。

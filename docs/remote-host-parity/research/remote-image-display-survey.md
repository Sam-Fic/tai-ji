# 远程图片显示方案调研（重建落盘）

> 本文件由主会话从调研 subagent（sa-f1ce7c4c）回复正文重建落盘——原 subagent 声称写盘但文件缺失，结论以回复正文为准；外部细节（JetBrains 文件层、Cursor/Windsurf 图片通道、聊天工具淘汰参数）调研侧已标注信息不足，未采信为事实。

## 1. 主流工具两条路线

| 路线 | 代表 | 策略 | 逻辑 |
|------|------|------|------|
| IDE | VS Code Remote（webview 资源经自定义 scheme 协议处理器透传远程机，重开重拉）· JetBrains Gateway（瘦客户端 + 私有二进制 RD 协议）· Cursor / Windsurf | 按需拉取、不落客户端盘 | 资源 = 临时查看物 |
| 聊天 | Slack / Discord（Chromium HTTP 磁盘缓存）· Telegram（minithumbnail 内嵌消息体 + 分档图片按需下载 + SQLite 消息库为恢复源） | 客户端落盘缓存为标配，权威在云端 | 资源 = 历史流一部分，必须可回放 |

**判定**：taiji 对话流属聊天路线（「重开 session 仍可见」硬约束），参照系 = Telegram/Slack，落盘缓存正确。

## 2. 通用模式取舍

- a) 按需不落盘：虚拟滚动重渲染每次远程往返；断连后历史图不可显示 → 与「live ≡ reload」冲突
- b) **sha256 内容寻址落盘（选定）**：重渲染零网络、天然去重 + 完整性自校验；Electron 同构先例 = Sila 的 CAS + `protocol.handle`（规避 data URL 内存峰值）
- c) 同步镜像目录：为只读显示引入双向一致性协议，过度设计

## 3. 双份存储（远程 pi image-cache + 客户端 image-cache）结论：合理，非反模式

- 业界常态同构：Slack 服务端原图 + 客户端缓存；Docker registry + 本地 layer 缓存；CDN + 浏览器缓存
- 职责不互替：远程 pi image-cache = agent 推理引用；客户端 image-cache = 渲染/回放
- 事实源唯一（远程原文件），两级派生缓存不违反单一事实源
- 清理：客户端缓存已挂会话树（ADR-0141），删会话整树回收，生命周期清理结构性成立，零新机制；业界参照 Chromium LRU + 磁盘占比配额 / Telegram 用户显式配额，暂不需要

## 4. 字节通道

| 通道 | 体积 | 改动 | 判定 |
|------|------|------|------|
| base64 in JSON | +33% 膨胀 + 3+ 次内存拷贝 | 与现有 WS RPC 零改动 | **起步选定**（VS Code Agent Host 远程形态同为 JSON-RPC over WS） |
| 二进制帧 | 0% 膨胀 | 全链路协议改造 | 适合音频流等高频场景，图片低频不需要 |
| HTTP 代理端点 | 可 Range 流式 | 代理侧新增端点 | 超大图升级路径，暂缓 |

## 5. 方案定稿（主线 + 补强）

主线：`file.readBinary { path }` → base64 → 客户端 sha256 落盘（image-cache）→ `local-file://` 显示。符合 ADR-0097 拉为主、ADR-0141 树内清理。

补强：
1. 哈希短路变体 `readBinaryIfChanged { path, sha256 }`（ETag/304 语义——Slack/Discord 靠 HTTP 基建免费获得，RPC 需显式提供）
2. tmp+rename 原子落盘防半张图；显示前校验失败即重拉（UI 跟随事实）
3. 缩略图分级暂缓，真实场景出现再上

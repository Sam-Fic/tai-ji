# testids-artifact —— artifacts + preview + comment 基建（评审台）testid 清单

> 权威实现 = `packages/ui/src/features/artifact/`、`packages/renderer/src/components/panel/workflow-viz/overlay/`、`packages/ui/src/features/chat/HtmlPreviewInline.vue`。

## 浮层 / 评审台壳

| testid | 位置 | 语义 |
|---|---|---|
| `overlay-l1-artifact` | WorkflowVizOverlay L1 tab | 「产物」L1 tab（zh：产物 / en：Artifact） |
| `overlay-view-artifact` | WorkflowVizOverlay body | 产物视图容器 |
| `wfvz-overlay-artifact-pane` | ArtifactPane 根 | 评审台三槽壳根（T1 断言 `wfvz-overlay-artifact-pane` 可见） |
| `artifact-toolbar` | ArtifactToolbar | 工具栏槽 |
| `artifact-toolbar-title` | ArtifactToolbar | 当前产物标题 / artifactId |
| `artifact-switch-button` / `artifact-switch-menu` / `artifact-switch-item-<artifactId>` | ArtifactToolbar | 产物切换清单 |
| `artifact-comment-mode` | ArtifactToolbar | 评论模式开关（激活 = accent 实底变体可辨；开启期间持续拾取，拾取成功自动重新武装；桥未协商时禁用 + title 解释） |
| `artifact-send-button` | ArtifactToolbar | 「发送给 agent」（deliver） |
| `artifact-refresh-button` | ArtifactToolbar | 刷新（重导航新 loadId） |
| `artifact-diagnostics-error` | ArtifactToolbar | 对账失败诊断「自动刷新失败，可手动重拉」 |

## 渲染器槽

| testid | 位置 | 语义 |
|---|---|---|
| `artifact-renderer-slot` | ArtifactPane | 渲染器槽容器 |
| `artifact-unavailable` | ArtifactPane | 产物不可用（tombstone 形态，评论面板槽保留） |
| `artifact-no-renderer` | ArtifactPane | 无渲染器：kind=…（无隐式回退） |
| `artifact-html-renderer` | HtmlArtifactRenderer | HTML / deck 渲染器根 |
| `artifact-renderer-iframe` | HtmlArtifactRenderer | sandbox=allow-scripts 单权限 iframe（`data-load-id` 记录导航代次） |
| `artifact-bridge-unnegotiated` | HtmlArtifactRenderer | 「尚未协商」徽标（未收 hello） |
| `artifact-renderer-loading` / `artifact-renderer-error` | HtmlArtifactRenderer | URL 解析中 / 解析失败显式错误 |
| `artifact-renderer-scroll` | HtmlArtifactRenderer | 渲染器滚动容器（视口滚动，owner=renderer 视图状态存 scrollTop） |
| `artifact-anchor-strip` / `artifact-anchor-strip-<threadId>` | ArtifactPane | 锚点呈现徽标带（match × outdated 派生） |

## 评论面板槽

| testid | 位置 | 语义 |
|---|---|---|
| `artifact-comment-panel-slot` | ArtifactPane | 评论面板槽容器（tombstone 形态保留） |
| `artifact-comment-panel` | ArtifactCommentPanel | 评论面板根 |
| `artifact-comment-count` | ArtifactCommentPanel | 当前产物线程数 |
| `artifact-comment-error` | ArtifactCommentPanel | 存储损坏 / 读取失败显式错误 |
| `artifact-comment-empty` | ArtifactCommentPanel | 无线程空态 |
| `artifact-comment-draft` / `artifact-comment-draft-anchor` / `artifact-comment-draft-input` / `artifact-comment-draft-submit` / `artifact-comment-draft-cancel` | ArtifactCommentPanel | pick 后草稿输入框（锚点摘要含 `#cta`）与提交 |
| `artifact-thread-<threadId>` | ArtifactCommentPanel | 线程卡 |
| `artifact-thread-badge-<threadId>` | ArtifactCommentPanel | ThreadView.badgeKey 徽标（稳定键经 `panel.artifact.badge.<key>` i18n 渲染：投递中 / 待响应 / 待复核 / 已解决 / 投递被拒 / 已取消 / 待发送） |
| `artifact-thread-reason-<threadId>` | ArtifactCommentPanel | 投递原因（ThreadView.deliveryReason 非空时徽标旁 muted 小字） |
| `artifact-thread-locate-<threadId>` | ArtifactCommentPanel | 线程卡定位命中区（可定位线程卡点击 emit locate → Pane 调渲染器 highlight；孤儿 / lost 线程不启用） |
| `artifact-execute-error` | ArtifactCommentPanel | comment.execute 错误条（code + recover；用户再次 execute 或成功后清除） |
| `artifact-pick-error` | ArtifactCommentPanel | 拾取未知失败错误条（原因码；成功拾取 / 切模式 / 切产物时清除；控制流类拒绝不经此呈现） |
| `artifact-thread-unanswered-<threadId>` | ArtifactCommentPanel | 「agent 未响应」标注（pendingResponse × turnEndedAfterDelivery） |
| `artifact-anchor-badge-<threadId>` | ArtifactCommentPanel | 锚点呈现文案（如「基于旧版本」） |
| `artifact-thread-anchor-<threadId>` / `artifact-thread-body-<threadId>` | ArtifactCommentPanel | 锚点摘要 / 正文 |
| `artifact-thread-action-<actionId>-<threadId>` | ArtifactCommentPanel | `ThreadView.actions[].id` 动作按钮 |
| `artifact-thread-group-orphan` / `artifact-thread-group-unknown` | ArtifactCommentPanel | 孤儿分组 / provider 失败未知分组 |

## 对话流内联预览入口

| testid | 位置 | 语义 |
|---|---|---|
| `html-preview-open-bench` | HtmlPreviewInline 头部条 | 「评审台打开」按钮（路径落 artifacts 树内即显示） |

## 已知坑

- iframe 沙箱恒为 `sandbox="allow-scripts"` 单权限（不得加同源权限）；桥消息 `event.source` 校验依赖 iframe 引用有效。
- `bridge=1&revision=&loadId=` 由 renderer main 注入的 URL 端口追加（桌面链经 loopback 缓存 + 主进程注入；runtime 端点同源实现）。

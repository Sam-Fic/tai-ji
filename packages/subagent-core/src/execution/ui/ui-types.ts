// pi 宿主 UI 请求/应答契约（原 SDK ui-types.ts 吸收，宿主为 core 进程内形态）。

/** Pi extension_ui_request 的方法枚举（dialog + fire-and-forget 两类）。
 *  dialog 类：select/confirm/input/editor（占输入焦点，等响应）。
 *  fire-and-forget 类：notify/setStatus/setWidget/setTitle/set_editor_text（纯展示/写入）。
 *  (string & {}) 兜底：Pi 未来新增 method 或未知 method 走字符串字面量类型。 */
export type UiMethod =
  | "select"
  | "confirm"
  | "input"
  | "editor"
  | "notify"
  | "setStatus"
  | "setWidget"
  | "setTitle"
  | "set_editor_text"
  | (string & {});

/** UI 请求（引擎侧构造后经 host/askUser 送达宿主 handler）。
 *
 *  method 是判别字段，决定排队策略（dialog 排队）和业务路由（channel 分发）。
 *  method 特定字段按 method 可选出现（与 ExtensionUiRequest 1:1，由引擎侧
 *  ui-request-queue 从 ExtensionUiRequest 平铺构造）。channel/channelPayload 由
 *  parseChannel 填充。
 *
 *  契约来源：.fix-plans/00-master-summary.md §二 2.2。 */
export interface UiRequest {
  /** Pi rpc-types.ts 的 method（select/confirm/input/editor 为 dialog 类）。 */
  method: UiMethod;
  /** 请求 id（从 extension_ui_request envelope 顶层提取，用于 response 关联）。 */
  id: string;
  // method 特定字段（按 method 可选，与 ExtensionUiRequest 1:1）
  title?: string;
  options?: string[];
  message?: string;
  placeholder?: string;
  prefill?: string;
  notifyType?: string;
  statusKey?: string;
  statusText?: string | undefined;
  widgetKey?: string;
  widgetLines?: string[] | undefined;
  widgetPlacement?: "aboveEditor" | "belowEditor";
  text?: string;
  timeout?: number;
  /** channel 名（从 method 对应字段的 NUL 前缀解析）。
   *  select → 从 title 解析；setWidget → 从 widgetLines[0] 解析；其他 → undefined。
   *  已知值："ask_user"（select）、"gui_widget"（setWidget）。handler 按 channel 分发。 */
  channel?: string;
  /** channel 解析后的结构化 payload（已 JSON.parse）。
   *  ask_user: {questions, allowCancel}；gui_widget: {component}；无 channel: undefined。 */
  channelPayload?: unknown;
  /** 内部元数据字段：发起该 UI 请求的子进程 pid（由引擎侧 ui-request-queue 从
   *  child.pid 填入——session-runner 已随协议化重构删除，填充点现住 pi 引擎包）。
   *  L2 队列据此关联 rejectChildDialogs（子进程退出时批量取消，见
   *  notifyChildProcessExited 的接线链）。
   *  下划线前缀表示内部字段，非 Pi 协议字段，不参与 stdin 回写。 */
  _childPid?: number;
}

/** UI 响应（handler 返回，session-runner 按 shape 回写 stdin）。
 *  - {value}: select/input/editor 的答案
 *  - {confirmed}: confirm 的答案
 *  - {cancelled}: 取消（child close / handler 抛错 / 用户取消）
 *  - {ack}: dialog 第一段受理 ack 与 fire-and-forget 终局结果共用此形状（当前不透传到 TUI） */
export type UiResponse =
  | { value: string }
  | { confirmed: boolean }
  | { cancelled: true }
  | { ack: true };

/** UiResponse 载荷结构判定（四成员判别；形态对齐 reverse-channels 的
 *  isHostStreamDeltaParams 先例）。消费方：引擎侧应答落位前检查，防宿主畸形帧
 *  静默流入 UI 队列（S7：askUser 应答跨界无检查）。 */
export function isUiResponse(value: unknown): value is UiResponse {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.value === "string" ||
    typeof v.confirmed === "boolean" ||
    v.cancelled === true ||
    v.ack === true
  );
}

/** dialog 类 method 集合：占输入焦点、等用户响应；宿主的 ack 两阶段握手与主进程 L2
 *  串行队列只对 dialog 类生效。fire-and-forget 类（notify/setStatus/setWidget/setTitle/
 *  set_editor_text 及未知 method）子进程 output() 完即返回，不等响应——pi 1.8.0 实装
 *  锚点见本文件头注（rpc-mode.js:52-84 / :92-101 / :106-115 / :128-141 / :148-156 /
 *  :165-173 / :624-636）。
 *  与 @taiji/shared 的 ExtensionInteractMethod 同集由跨包测试锁定
 *  （packages/subagent-core src/execution/__tests__/ui-interaction-model.test.ts
 *  「DIALOG_METHODS 跨包 SSOT 对拍」组），shared 扩型漏同步即红。 */
export const DIALOG_METHODS: ReadonlySet<string> = new Set([
  "select",
  "confirm",
  "input",
  "editor",
]);

/** 判断 method 是否为 dialog 类（占输入焦点，等用户响应）。
 *
 *  SSOT：宿主侧（reverse-router 的 ack 两阶段分岔、dialog-queue 排队、ui-request-handler-factory
 *  透传判定）与引擎侧（pi-subagent-cli 的 L1 队列是否串行、host/askUser pending 是否按两阶段
 *  登记）共用本判据——两侧判据不一致会让 `{ack:true}` 的「两阶段第一段 ack」与 fire-and-forget
 *  的终局应答同形碰撞（2026-12 subagent ask_user 生产静默挂起根因）。 */
export function isDialogMethod(method: string): boolean {
  return DIALOG_METHODS.has(method);
}

/** UI 请求 handler 签名（单函数，按 req.method 内部路由）。
 *  实现方负责：channel 业务路由（ask_user → AskUserComponent）+ 默认转发（ctx.ui.*）。
 *  抛错由调用方（DialogGlobalQueue / session-runner）兜底为 {cancelled:true}。 */
export type UiRequestHandler = (req: UiRequest) => Promise<UiResponse>;

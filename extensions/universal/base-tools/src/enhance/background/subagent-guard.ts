/**
 * subagent 进程识别判据的包内转发（导出本体在 ext-guards：`TAIJI_AGENT_SUBAGENT === "1"`
 * ——引擎 spawn 链恒注入的统一标记，ext-simplify-17 D4 重锚定）。
 *
 * 降级已退役（subagent-bash-bg 裁决）：bash 工具的 D14 全量降级——`background:true`
 * 被忽略走前台同步、白名单强制后台与 idle 转后台在 subagent 进程内失效——已整体移除，
 * bash-tool.ts 不再消费本判据（subagent 与主进程同语义）。现存唯一消费方 =
 * user-bash-interceptor.ts 的 `!` 用户通道包装格判定（user_bash 事件结构性只在主会话
 * RPC 发，非降级语义）。孤儿收殓担忧由现行双通道承接（process-exit-guard +
 * runtime reaper 按属主判定），结构化输出契约担忧由 delivery-gate 交付门禁承接。
 *
 * [HISTORICAL] 旧判据查 PI_SUBAGENT_* 身份键两枚（任一存在即命中）——引擎协议化
 * 后该键族无写入方，判据失效态（降级实际从未生效），20260914 真机探针双断言证实
 * 后随 D4 重锚。
 */
export { isSubagentProcess } from "@zhushanwen/pi-ext-kit/guards";

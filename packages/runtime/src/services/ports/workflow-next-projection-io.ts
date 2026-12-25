/**
 * WorkflowNextProjectionIo port —— workflow-next 投影 IO 缝（C-comm-03：services 层 IO 须经 port）。
 *
 * infra 实装 = infra/workflow-next/projection-io.ts（run log 目录枚举 / 单 run 事件流冷读 /
 * run log size 读取；路径构造只走 barrel workflowRunsDir / workflowRunLogPath /
 * readRunLogEventsWithBytes 单源，禁手拼）。生产绑定在组合根 index.ts 构造投影时显式注入；
 * 测试注入内存替身（InMemoryRunLogStore）保持默认单测池零真文件系统。
 */
import type { WorkflowRunEvent } from '@zhushanwen/subagent-core/workflow'

export interface WorkflowNextProjectionIo { // oe-exempt:20261222:framework:投影 IO 端口（DI 缝；infra 实装 + 测试内存替身）
  /** run log 目录白名单枚举（实现必须过 isWorkflowRunId 过滤——wf2- 旧格式共存期拒入，裁决④）。非 ENOENT 失败抛错。 */
  listRunIds(sessionId: string): string[]
  /** 单 run 事件流全量冷读（含已消费换行字节前缀长度；缺失/损坏由实现抛 RunLogStoreError）。 */
  readEvents(sessionId: string, runId: string): { events: readonly WorkflowRunEvent[]; consumedBytes: number }
  /** run log 当前字节 size（文件不在场/不可 stat 返回 undefined；与缓存 consumedBytes 不等触发冷读）。 */
  statSize?(sessionId: string, runId: string): number | undefined
}

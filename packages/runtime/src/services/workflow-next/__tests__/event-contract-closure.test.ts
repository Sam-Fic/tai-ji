// workflow 事件契约闭包锁（runtime 消费面）。
//
// 为什么在 runtime 再锁一次：run-projection 同一文件同时从 `@taiji/shared/workflow-next`
// （契约转发桶）与 `@zhushanwen/subagent-core/workflow`（core barrel）取 workflow 类型——
// 两条路径必须解析到同一个判别联合；任一条路径的类型分叉（转发桶重写一份 / core barrel
// 另导一份）会让投影按一份形状读、按另一份写，运行时无信号。契约形状权威 =
// `@zhushanwen/extension-protocol/workflow-contract`，core 侧别名 + 转发桶均指向它。
//
// 断言必须被 const 锚点消费：type alias 结果为 never 时 tsc 不报错（engine-manifest.test.ts
// 与 core 侧 event-contract-closure.test.ts 同款形态）。

import type { AssertMutuallyAssignable } from '@zhushanwen/subagent-engine-sdk'
import {
  type WorkflowEvent as ProtocolWorkflowEvent,
  type WorkflowEventEnvelope as ProtocolWorkflowEventEnvelope,
  type WorkflowEventType as ProtocolWorkflowEventType,
} from '@zhushanwen/extension-protocol/workflow-contract'
import {
  type WorkflowEventEnvelope as CoreWorkflowEventEnvelope,
  type WorkflowRunEvent as CoreWorkflowRunEvent,
} from '@zhushanwen/subagent-core/workflow'
import {
  type WorkflowEvent as SharedWorkflowEvent,
  type WorkflowEventEnvelope as SharedWorkflowEventEnvelope,
  type WorkflowEventType as SharedWorkflowEventType,
} from '@taiji/shared/workflow-next'
import { describe, expect, it } from 'vitest'

// ── 1. 两条消费路径互指派锁：core barrel ≡ 转发桶 ≡ 契约包 ──
type _CoreProtocolEvent = AssertMutuallyAssignable<CoreWorkflowRunEvent, ProtocolWorkflowEvent>;
type _SharedProtocolEvent = AssertMutuallyAssignable<SharedWorkflowEvent, ProtocolWorkflowEvent>;
type _CoreSharedEvent = AssertMutuallyAssignable<CoreWorkflowRunEvent, SharedWorkflowEvent>;
type _EnvelopePair = AssertMutuallyAssignable<CoreWorkflowEventEnvelope, ProtocolWorkflowEventEnvelope>;
type _SharedEnvelope = AssertMutuallyAssignable<SharedWorkflowEventEnvelope, ProtocolWorkflowEventEnvelope>;
type _EventTypePair = AssertMutuallyAssignable<SharedWorkflowEventType, ProtocolWorkflowEventType>;

const _contractLock: [
  _CoreProtocolEvent,
  _SharedProtocolEvent,
  _CoreSharedEvent,
  _EnvelopePair,
  _SharedEnvelope,
  _EventTypePair,
] = [true, true, true, true, true, true];

describe('workflow 事件契约闭包（runtime 两条消费路径）', () => {
  it('编译期互指派锁已消费（never 即编译失败）', () => {
    expect(_contractLock).toHaveLength(6);
  });
});

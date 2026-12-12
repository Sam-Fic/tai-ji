/* @pi-meta
name: batch
description: Dispatch a batch of independent subagent tasks concurrently and collect per-task outcomes (subagent_batch executor).
phases:
  - batch
parameters:
  type: object
  properties:
    tasks:
      type: array
      minItems: 1
      maxItems: 20
      items:
        type: object
        properties:
          task:
            type: string
          agent:
            type: string
          model:
            type: string
          thinkingLevel:
            type: string
        required:
          - task
    agent:
      type: string
    model:
      type: string
    thinkingLevel:
      type: string
    maxConcurrency:
      type: integer
  required:
    - tasks
*/

// 批量模板（workflow-redesign trunk，F6）：subagent_batch 固定执行体。
// 自包含单文件（零本地 require；沙箱禁令下的合法形态）。纯函数段（planBatch /
// runPool / summarize）即 maxConcurrency 语义的权威实现，vitest 以同一 AsyncFunction
// 形态直载本文件测试（见 src/workflow2/__tests__/batch-script.test.ts）。

const tasks = Array.isArray($ARGS.tasks) ? $ARGS.tasks : [];
if (tasks.length === 0) {
  throw new Error("batch: $ARGS.tasks must contain at least one task");
}
const runLevelAgent = typeof $ARGS.agent === "string" ? $ARGS.agent : undefined;
const runLevelModel = typeof $ARGS.model === "string" ? $ARGS.model : undefined;
const runLevelThinking = typeof $ARGS.thinkingLevel === "string" ? $ARGS.thinkingLevel : undefined;
const limit = planBatch(tasks, $ARGS.maxConcurrency).limit;
const slug = typeof $ARGS.slug === "string" && $ARGS.slug !== "" ? $ARGS.slug : "batch";

phase("batch");
log(`batch ${slug}: dispatching ${tasks.length} tasks, maxConcurrency=${limit}`);

const outcomes = await runPool(tasks, limit, async (task, index) => {
  const memberModel = typeof task.model === "string" ? task.model : runLevelModel;
  const envelope = await agent({
    prompt: task.task,
    name: `${slug}-task-${index}`,
    ...(typeof task.agent === "string" || runLevelAgent !== undefined ? { agent: typeof task.agent === "string" ? task.agent : runLevelAgent } : {}),
    ...(memberModel !== undefined ? { model: memberModel } : {}),
    ...((typeof task.thinkingLevel === "string" ? task.thinkingLevel : runLevelThinking) !== undefined
      ? { thinkingLevel: typeof task.thinkingLevel === "string" ? task.thinkingLevel : runLevelThinking }
      : {}),
  });
  if (envelope.ok) {
    log(`batch ${slug}: task ${index} done (${envelope.durationMs}ms)`);
  } else {
    log(`batch ${slug}: task ${index} failed: ${envelope.error.code} ${envelope.error.message}`, "warn");
  }
  return envelope;
});

return summarize(outcomes, tasks, limit);

// ── 纯函数段（无 IO 无闭包外依赖；测试直载本文件验证）─────────────────────────

/** 并发上限归一：maxConcurrency 缺省/非法回落 tasks.length；1..20 夹取。 */
function planBatch(tasks, maxConcurrency) {
  const count = Array.isArray(tasks) ? tasks.length : 0;
  const raw = typeof maxConcurrency === "number" && Number.isInteger(maxConcurrency) ? maxConcurrency : count;
  const clamped = Math.min(20, Math.max(1, raw));
  return { count, limit: Math.min(clamped, Math.max(1, count)) };
}

/** 固定窗口并发池：任意时刻在途 ≤ limit；完成序无关，结果按入参序收集。 */
async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(lanes);
  return results;
}

/** 终局汇总：全成功 status:"done"；部分失败 partially；全失败 status:"failed"。 */
function summarize(outcomes, tasks, limit) {
  let succeeded = 0;
  const failed = [];
  for (let i = 0; i < outcomes.length; i++) {
    const envelope = outcomes[i];
    if (envelope && envelope.ok) {
      succeeded += 1;
    } else {
      failed.push({
        taskIndex: i,
        cause: envelope && envelope.error ? `${envelope.error.code}: ${envelope.error.message}` : "unknown failure",
      });
    }
  }
  const status = failed.length === 0 ? "done" : succeeded === 0 ? "failed" : "partially_succeeded";
  return {
    slug: typeof $ARGS.slug === "string" ? $ARGS.slug : undefined,
    status,
    limit,
    total: tasks.length,
    succeeded,
    failed,
    results: outcomes.map((envelope, i) => ({
      taskIndex: i,
      ok: Boolean(envelope && envelope.ok),
      value: envelope && envelope.ok ? envelope.value : undefined,
      error: envelope && !envelope.ok ? envelope.error : undefined,
      usage: envelope ? envelope.usage : undefined,
      toolCallCount: envelope ? envelope.toolCallCount : undefined,
    })),
  };
}

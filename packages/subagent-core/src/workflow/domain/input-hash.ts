/**
 * 步骤输入哈希（回放判据，设计 §2.2 / I8）。
 *
 * 定义：
 * - kind=agent：sha256(canonicalJson({ prompt, name, agent, schema }))
 * - kind=effect：sha256(canonicalJson({ name, input }))
 *
 * 为什么精确取键而不是哈希整个 opts：model / thinkingLevel（以及已删的 reuse）不参与
 * 回放判据——换模型不重算已落定步骤（I8：override 不进 inputHash）。把整个 opts 丢进
 * canonicalJson 会让「切模型 / 新增可选字段」触发假 replay_mismatch（硬失败）。
 * 对象字面量里的 undefined 键由 canonical 序列化跳过（JSON 语义），故 agent / schema
 * 缺席与显式 undefined 同哈希。哈希返回 hex sha256（canonicalJsonHash 原样返回）。
 */

import { canonicalJsonHash } from "../../shared/canonical-json.ts";

/** agent() 步骤的输入哈希（精确取 prompt/name/agent/schema 四键）。 */
export function agentInputHash(input: {
  prompt: string;
  name: string;
  agent?: string;
  schema?: unknown;
}): string {
  return canonicalJsonHash({
    prompt: input.prompt,
    name: input.name,
    agent: input.agent,
    schema: input.schema,
  });
}

/** effect() 步骤的输入哈希（精确取 name/input 两键）。 */
export function effectInputHash(input: { name: string; input: unknown }): string {
  return canonicalJsonHash({ name: input.name, input: input.input });
}

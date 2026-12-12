// src/orchestration/canonical-json.ts
//
// 薄 re-export 壳（行为零变化）：本体已按 C-data-27 反向边修复下沉 shared/
// canonical-json.ts（workflow2 域成为第三消费方；orchestration 以外的文件禁依赖
// orchestration/**——check-subagent-core-value-cycles 反向边检查）。
// 既有消费方（worker-message-pump / terminal-actions / resume 链）import 路径不变。
export { canonicalJsonStringify, canonicalJsonHash } from "../shared/canonical-json.ts";

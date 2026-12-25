// src/execution/persistence/subagent-legacy-keys.ts
//
// [Batch A 兼容读] 记录身份键旧名归一单源：旧落盘数据中的 rootSessionId /
// parentRecordId 在现行词表写作 mainSessionId / parentSubagentId。同一键演化作用于
// 两个持久介质（v2 注册条目 = subagent-entry.ts 的 normalizeLegacyRegisteredEntry /
// 事件文件 = subagent-events.ts 的 normalizeLegacyCreatedEvent，created 事件载荷与
// registered 条目同形携带这两键），归一实现单源在本模块——两介质各写一份镜像会在
// 键映射第三次演进时漂移（同一旧键两介质归一结果不一致 = 冷启动水合分裂）。
// 写侧只写新键；读侧在分类/行解析层归一，磁盘旧数据零改写，下游消费方只见新键。

/**
 * mainSessionId / parentSubagentId 旧键归一（纯函数）：
 * - 新键已在场时新键优先（旧键仅作缺省回填）；两旧键均缺席且新键也缺席时
 *   mainSessionId 回填 ""（非空 string 契约）、parentSubagentId 回填 undefined；
 * - 无任何旧键（rootSessionId / parentRecordId 均不在场）返回 undefined（= 无需
 *   归一，调用方原值透传）——与各介质调用方的早退语义对齐；
 * - 剥除旧键（归一产物不残留 rootSessionId / parentRecordId——测试断言「旧键不残留」
 *   的依据），其余字段原样透传（含顺序外的多余 JSON 键，无害）。
 */
export function normalizeLegacyMainParentKeys(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const legacyMain = raw.rootSessionId;
  const legacyParent = raw.parentRecordId;
  if (legacyMain === undefined && legacyParent === undefined) return undefined;
  const { rootSessionId: _root, parentRecordId: _parent, ...rest } = raw;
  void _root;
  void _parent;
  const mainSessionId = typeof raw.mainSessionId === "string"
    ? raw.mainSessionId
    : typeof legacyMain === "string" ? legacyMain : "";
  const parentSubagentId = typeof raw.parentSubagentId === "string"
    ? raw.parentSubagentId
    : typeof legacyParent === "string" ? legacyParent : undefined;
  return {
    ...rest,
    mainSessionId,
    ...(parentSubagentId !== undefined ? { parentSubagentId } : {}),
  };
}

/**
 * harness 端口适配器的扩展侧内部类型（W5）。
 *
 * 契约本体在 `@zhushanwen/session-core/port`（纯类型 + 纯函数）；本文件只定义适配器与
 * reader 执行器之间的注入缝：
 * - `HarnessActionExecutor`：把「已解析到唯一 SessionRef 的 action」交给 reader 的
 *   resolved-action 执行器（pi / zcode 共用同一执行链，差异只在内容源加载）；
 * - `HarnessReadContext`：端口读取上下文（port 的 `SessionReadContext` 已含
 *   metadataProvider，此处仅做别名以便调用点读起来明确是扩展侧接线）。
 */
import type { SessionReadContext } from "@zhushanwen/session-core/port";
import type {
  SessionPortResult,
  SessionReadPayload,
  SessionReadQuery,
  SessionRef,
} from "@zhushanwen/session-core/port";

/** 端口读取上下文（与 `@zhushanwen/session-core/port` 的 SessionReadContext 同形）。 */
export type HarnessReadContext = SessionReadContext;

/** 已解析会话的 action 执行器（reader 提供；返回结构化结果，不抛异常）。 */
export type HarnessActionExecutor = (
  query: SessionReadQuery,
  ref: SessionRef,
  context: HarnessReadContext,
) => Promise<SessionPortResult<SessionReadPayload>>;

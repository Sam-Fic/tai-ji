/**
 * taiji host internals extension for Pi — pi 侧 taiji 内部协议设施单包
 * （taiji 集成组、infrastructure 层不可禁）。四个职责各自保留独立模块
 * （registerHostCommands / registerMsgIdMapper / registerIdentityBind /
 * registerModelSelectForwarder），由 default 导出统一装配。
 *
 * 装配序有依赖：registerMsgIdMapper 先于 registerIdentityBind——identity-bind 的 user
 * `message_end` 钩子从 msg-id-mapper 的 input 钩子留下的 pending 槽取 clientUuid，两者
 * 的 message_end handler 也按注册序执行（pi snapshotEventHandlers 保序），input 钩子
 * 恒先于任何 message_end（prompt 受理在前），故序仅作可读性约定。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerHostCommands } from "./host-commands.ts";
import { registerIdentityBind } from "./identity-bind.ts";
import { registerModelSelectForwarder } from "./model-select-forwarder.ts";
import { registerMsgIdMapper } from "./msg-id-mapper.ts";

export default function (pi: ExtensionAPI): void {
  registerHostCommands(pi);
  registerMsgIdMapper(pi);
  registerIdentityBind(pi);
  registerModelSelectForwarder(pi);
}

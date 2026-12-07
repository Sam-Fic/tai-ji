/**
 * 模型切换转发（taiji:model-select）：pi `setModel` 只在模型真实变化时向扩展发 `model_select`，
 * 该事件不经 RPC 转发——这里把「切换成功」发成一条隐藏的 custom message（display:false），
 * pi 将其作为 custom_message entry 落盘。切换行本身由 pi 落盘的 `model_change` entry 经
 * core `applyEntry` 的 `dispatchModelChangeEntry` 派生（packages/core/src/domain/chat/apply-entry.ts），
 * runtime 不再为切换行广播独立帧（`message.modelSwitch` 已随 chat-log 文件即日志收口退役，
 * packages/shared/src/protocol.ts 退役注记）。
 * 隐藏的原因：回放侧 pi 落盘的同一 custom message 由分组层按 display:false 透明跳过，
 * 切换行只由 model_change entry 派生（live ≡ reload，不重行）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { MODEL_SELECT_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";

export function registerModelSelectForwarder(pi: ExtensionAPI): void {
	pi.on("model_select", (event) => {
		const next = event.model;
		const previous = event.previousModel;
		if (next.id === "") return;
		if (previous !== undefined && previous.provider === next.provider && previous.id === next.id) return;
		const source = typeof event.source === "string" ? event.source : undefined;
		pi.sendMessage(
			{
				customType: MODEL_SELECT_CUSTOM_TYPE,
				content: "",
				display: false,
				details: {
					provider: next.provider,
					modelId: next.id,
					...(previous !== undefined && {
						previousProvider: previous.provider,
						previousModelId: previous.id,
					}),
					...(source !== undefined && { source }),
				},
			},
			{ triggerTurn: false },
		);
	});
}

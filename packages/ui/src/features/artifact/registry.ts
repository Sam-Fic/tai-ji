/**
 * 渲染器注册表（UI 层：kind → { anchorKinds, component }）。
 *
 * 只精确匹配 kind，无全局隐式回退、无按扩展名 / format 的回退分支。内置：html 与 deck
 * （同一 HtmlArtifactRenderer 组件，deck 为显式别名）。
 */
import type { Component } from 'vue'
import type { AnchorKind, ArtifactTarget, BridgeCapability } from '@zhushanwen/extension-protocol'

export type ArtifactRendererRegistration = {
  kind: string
  anchorKinds: readonly AnchorKind[]
  component: Component
  bridgeCapabilities?: readonly BridgeCapability[]
}

export const ARTIFACT_TARGET_WIDTHS: Readonly<Record<ArtifactTarget, number | null>> = {
  desktop: null,
  phone: 390,
  tablet: 820,
}

// @data-owner #132 —— artifact 渲染器注册表（模块级静态注册表，控制面）
const registry = new Map<string, ArtifactRendererRegistration>()

export function registerArtifactRenderer(reg: ArtifactRendererRegistration): void {
  registry.set(reg.kind, reg)
}

/** 只精确匹配 kind（无隐式回退：未注册返回 null）。 */
export function resolveArtifactRenderer(kind: string): ArtifactRendererRegistration | null {
  return registry.get(kind) ?? null
}

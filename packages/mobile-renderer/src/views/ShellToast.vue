<script setup lang="ts">
// ShellToast —— 移动壳轻量 Toast 呈现（mobile-v3 §17.4 / AC-33）。
//
// 纯展示组件：文本源 = shell/toast 模块级单槽 toastMessage（shell 持状态、views 持呈现，
// 依赖方向 views → shell，ErrorBar 同构分工）；挂载 = App.vue 壳根（路由态无关常驻）。
// 无关闭钮（§17.4 低风险成功反馈无确认义务，窗期满自动撤展——显示语义，见 toast.ts 头注）；
// role="status" + aria-live="polite"（读屏旁白不打断，AC-33 / 原型 #toast 形态）。
// 呈现位 = 壳底部居中浮层（Sheet/键盘之下的非遮挡位：z 不入浮层梯队，浮层打开期间
// Toast 被自然遮盖是可接受形态——成功确认行无阻塞语义）。
import { toastMessage } from '../shell/toast'
</script>

<template>
  <Transition name="toast-fade">
    <div
      v-if="toastMessage"
      class="pointer-events-none fixed inset-x-0 bottom-16 z-[calc(var(--z-modal)+1)] flex justify-center px-6"
    >
      <p
        class="max-w-full truncate rounded-md border border-[var(--border)] bg-bg-elevated px-3 py-2 text-[length:var(--m-text-sub)] text-neutral-fg shadow-md"
        role="status"
        aria-live="polite"
        data-testid="shell-toast"
      >
        {{ toastMessage }}
      </p>
    </div>
  </Transition>
</template>

<style scoped>
/* 退场淡出（入场即时）：成功确认行低噪声形态；时长随 --duration-fast 动效 token。
   Transition 类 = <style scoped> 合法escape hatch（约定：伪元素/Transition 类） */
.toast-fade-leave-active {
  transition: opacity var(--duration-fast) var(--ease);
}
.toast-fade-leave-to {
  opacity: 0;
}
</style>

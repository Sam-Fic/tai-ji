<!--
  ListRow —— overlay 列表行统一原语（方案 C G7/E16，spec §4.1-12：行高显式 56px，
  替代旧 min-h-14（49px 标称 / ~62px 实测）隐性缩放 + gap-[14px]/mt-[18px] 魔数）。

  行骨架 = ghost Button 基座（行点击语义）+ h-[56px] 显式行高 + gap-4 + 底 hairline；
  内容排版（左簇两行文本 + 右簇状态/统计）由消费方经默认槽注入，共享同一排版规则与
  hover 底色。CompactListRow 语义（GitPanel 36px 紧凑行）沿用本组件排版参数，不另起
  文件（GitPanel 行内自持 h-[36px]——登记为紧凑变体）。
-->
<script setup lang="ts">
defineProps<{
  /** 行点击（ghost Button 原生 click；无点击行的场景不消费本原语） */
  onClick?: () => void
}>()
</script>

<template>
  <Button
    variant="ghost"
    class="h-[56px] w-full shrink-0 justify-start gap-4 rounded-none border-b border-hairline px-2 py-0 text-left font-normal normal-case hover:rounded-none"
    @click="onClick"
  >
    <slot />
  </Button>
</template>

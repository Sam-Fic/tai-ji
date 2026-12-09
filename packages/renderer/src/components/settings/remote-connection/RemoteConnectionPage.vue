<!--
  设置 · 远程连接页（desktop-remote-connect M2 E1：单页组合 = 卡 1 服务端 + 卡 2 客户端
  + 页尾一行警示）。原「远程访问」「远程主机」两页合并，server / client 实现层语义
  不再进导航（§1 裁决 1）；页尾警示行 = 全页唯一保留的说明文案（§2.2）。
-->
<template>
  <div class="flex flex-col" data-testid="remote-connection-page">
    <ServerSection />
    <ClientSection />
    <p
      class="mt-[4px] px-[2px] text-[length:var(--text-xs)] leading-[1.6] text-[color:var(--neutral-fg-2)]"
      data-testid="remote-connection-footer"
    >
      {{ t('settings.remoteConnection.footerWarning') }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import ServerSection from './ServerSection.vue'
import ClientSection from './ClientSection.vue'

const { t } = useI18n()
</script>

---
"@zhushanwen/pi-rpc": minor
---

配置值模板语法的镜像单源与实例凭据 env 放行。新增导出：`parseConfigValueTemplate` / `resolveConfigValueTemplate` / `collectConfigValueEnvNames` / `isCommandConfigValue`（pi `resolve-config-value.js` 的 `$VAR`、`${VAR}`、`$$` / `$!` 转义、`!command` 语法镜像；command 形态不产出引用名、不执行 shell），`instanceCredentialEnvNames` / `readInstanceCredentialEnvNames`（实例清单里 apiKey 与 headers 的 `$ENV` 模板引用的变量名集合）。`buildPiOutboundEnv` 在 extras 含 `TAIJI_AGENT_DATA_DIR` 时读取该目录的 provider-instances.json，把模板引用的变量从 parentEnv 按名放行进 pi 子进程 env（白名单之外按名放行；文件缺失或损坏按零引用处理，不出错）。

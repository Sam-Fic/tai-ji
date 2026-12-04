---
"@zhushanwen/pi-rpc": minor
---

配置值模板语法的镜像单源与实例凭据 env 放行。新增导出：`parseConfigValueTemplate` / `resolveConfigValueTemplate` / `collectConfigValueEnvNames` / `isCommandConfigValue`（pi `resolve-config-value.js` 的 `$VAR`、`${VAR}`、`$$` / `$!` 转义、`!command` 语法镜像；command 形态不产出引用名、不执行 shell）。`buildPiOutboundEnv` 新增入参 `instanceEnvNames`：调用方注入实例凭据 `$ENV` 模板引用的变量名集合，构建器把其中在 parentEnv 里有值的变量按名放行进 pi 子进程 env（白名单之外按名放行；未设置不注入，deny 清单键仍被底层构建器剥除）。本包不读实例清单文件、不持有其路径——引用名由调用方（runtime spawn 装配链从实例清单读通道）取得后注入。

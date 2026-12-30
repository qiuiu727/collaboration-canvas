# 协作画布会话编号

首次配对时，将导出的 `collab-canvas-identity` 放到隔离测试工作区的 `.agents/plugins/`，在 Antigravity App 的 Customizations → Installed 检查是否加载。本机需要能从 Antigravity 启动 `node`。 [Antigravity 手动安装插件](https://antigravity.google/docs/plugins/#manual-plugin-installation)

在该工作区要配对的会话中，单独发送 `协作画布 显示会话编号`。插件调用宿主的 `PreInvocation` 钩子，在模型调用前用提示样式显示当前会话 UUID。将 UUID 复制到画布即可生成完整的配对插件，完成后可以停用编号助手。 [Antigravity 钩子文档](https://antigravity.google/docs/hooks/#preinvocation)

此目录只包含读取钩子标准输入的脚本，无配对凭据、MCP、Sidecar 或网络请求。真实 Antigravity App 加载与提示显示需在获授权的隔离项目中验收。

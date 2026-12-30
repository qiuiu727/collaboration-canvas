# 协作画布开发约定

- Windows 命令使用 PowerShell 7，依赖版本以 `package-lock.json` 为准。
- 用 `node --test "test/*.test.mjs"` 验证核心流程。使用隔离工作区测试真实客户端接入。
- 只提交源码、资源、文档和可复现的测试。运行数据、配对凭据、依赖和构建产物留在本机。

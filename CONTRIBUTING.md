# 贡献指南

感谢你帮助改进 `magpie-agentrouter`。

## 开发

- 使用 Node.js 20 或更高版本。
- 提交 Pull Request 前运行 `npm test` 和 `npm pack --dry-run`。
- 功能、配置或用法发生变化时，同步更新 `README.md`，并和代码一起推送。
- 可选的 Magpie 网页集成测试需要隔离的本机回环实例和模拟 AgentRouter 接口。不要连接生产账号。
- 保持提交信息和文档行文清晰。不要提交账号凭据、令牌、Cookie、提供商认证文件、测试抓包或生成的包归档。
- 模型能力和上下文元数据必须引用实时接口或精确的 `models.dev` 记录。未知字段保持未设置，不要猜测。

## Pull Request

向 `main` 提交 Pull Request。说明行为变化、兼容性影响和已执行的验证；相关时链接 Issue。不要在 PR 中包含真实 API Key、密码、访问令牌、私人消息或生产账号响应。

## 安全报告

请使用本仓库的 GitHub 私密安全公告。不要在公开 Issue 或讨论中披露漏洞、凭据、利用样本或私人数据。

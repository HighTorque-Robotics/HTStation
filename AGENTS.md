# Repository Guidelines

## 项目结构与模块组织

- `server/`：后端 HTTP 服务、API、认证、任务/数据服务及 RoboTwin 适配器；`server.mjs` 负责组装应用。
- `src/`：浏览器端入口（`app.js`）、API 客户端、演示数据和样式；`index.html` 是静态入口。
- `agent/`：工位侧代理与上传器；配置示例位于 `agent/config.example.json`。
- `scripts/`：本地编排脚本，例如同时启动服务和代理的 `start-all.mjs`。
- `tests/`：Node 内置测试，覆盖任务、数据、系统信息、认证和代理行为。
- `assets/`：前端图片等静态资源；`docs/`：API 文档。

## 构建、测试与本地开发

项目无需编译步骤，使用 Node.js 原生 ESM（建议 Node 18+）。在仓库根目录执行：

```bash
npm run dev       # 启动本地 HTStation 服务
npm test          # 运行 tests/*.test.mjs
npm run check     # 对主要 .js/.mjs 文件执行 Node 语法检查
npm run agent     # 单独启动工位代理（需先准备配置）
npm run start:all # 编排启动服务与代理
```

测试使用临时目录和内存/模拟适配器，不应依赖真实工位或持久化状态。

## 编码风格与命名约定

JavaScript 使用 2 空格缩进、ESM `import`/`export`、分号和单引号/双引号以现有文件风格为准（避免无关格式化）。变量与函数使用 `camelCase`，构造器/类型使用 `PascalCase`，测试文件命名为 `<module>.test.mjs`。新增 API 错误应沿用现有错误码和 HTTP 状态结构，并保持服务端与前端数据字段一致。

## 测试指南

测试框架为 `node:test`，断言使用 `node:assert/strict`。测试名称应描述可观察行为（例如“停止采集任务会保留部分数据”）；异步任务请使用轮询/显式等待，避免固定长时间睡眠。提交前至少运行 `npm test` 与 `npm run check`。

## 提交与合并请求

历史提交使用简短、祈使式英文摘要（如 `add ...`、`complete ...`），建议保持“一行概括变更”的风格。PR 应说明用户可见变化、涉及的服务/页面、测试命令及结果；若修改 UI，请附截图；若变更 API 或配置，请同步更新 `docs/api.md` 和示例配置，并关联对应 issue（如有）。

## 安全与配置提示

不要提交真实凭据、工位 IP 密钥或运行生成的状态文件。复制 `agent/config.example.json` 创建本地配置，并在提交前检查差异中没有日志、上传文件或临时数据。

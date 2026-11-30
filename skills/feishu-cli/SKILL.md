---
name: feishu-cli
description: Use the local lark-cli first to interact with Feishu (飞书/飞书文档/知识库/多维表格) or Lark, including reading, searching, creating, or editing cloud documents and other Feishu resources, and when a Feishu/Lark resource link is the target. Do not use for unrelated local files or public product questions.
---

# 飞书：优先使用本地 lark-cli

- 用户要求实际操作飞书时，默认直接在本机 PowerShell 调用 PATH 中的 `lark-cli`，不要先走浏览器、网页搜索、连接器或手写 HTTP。即使当前聊天绑定了远程代码仓库，飞书 CLI 也在本机执行；仓库命令仍按远程绑定执行。用户明确指定其他执行方式时，以用户要求为准。
- 飞书云文档正文先查 `lark-cli skills read lark-doc`，常用入口为 `lark-cli docs +fetch`、`+search`、`+create`、`+update`。遇到知识库节点、云盘、电子表格、多维表格、消息或日历，分别查看 `wiki`、`drive`、`sheets`、`base`、`im`、`calendar`。按资源路径及实际类型选域，不要把 Wiki 下的表格当正文编辑。
- 用 `lark-cli skills list` / `lark-cli skills read <name>` 查看随 CLI 提供的指南；用 `lark-cli <domain> --help` 和具体子命令的 `--help` 确认本机版本支持的参数。优先使用匹配的 `+shortcut`，其次是类型化命令；必要时用 `lark-cli schema` 或 CLI 的 `api` 入口，不猜参数。
- 编辑已有内容时，先读取目标和相关上下文，只改用户要求的部分，并回读核对。发送消息须有用户明确授权；CLI 标记的高风险写入按其确认要求执行。
- 遇到身份、授权或权限错误时，先看 `lark-cli skills read lark-shared` 并按需用 `lark-cli whoami` 或 `lark-cli doctor` 排查，不暴露凭据，不擅自切换身份或扩大权限。如果 CLI 确实不可用或不支持该操作，说明具体原因，再评估可用的替代方式。

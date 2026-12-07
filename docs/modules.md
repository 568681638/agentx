# agentx 模块结构

前端保持 html/css/js 三件套，不引入打包器；页面模块以普通脚本形式由后端从 `/app/` 提供，
按"源码目录 → 构建时复制 → 内嵌 exe"一条链路维护。

## 目录

```
chat.html                    页面骨架（样式、DOM、主脚本）
desktop-wails/
  main.go                    窗口外壳：创建窗口、启动后端、协议注册
  web/                       前端模块源码（构建时复制为 ui/app）
    js/
      file-icons.js          文件图标（VS Code Seti）：window.fileIcons
      outline.js             文件结构（面包屑符号）：window.fileOutline
    styles/                  预留：按面板拆分的样式
  ui/                        构建产物的内嵌目录（生成，不入库）
    app/                     由 web/ 复制而来
  backend/                   Go 后端
    compat.go                对 store 包的别名与 JSON 辅助转发
    store/                   存储层（独立包）：数据目录、会话、项目、剪贴板
      store.go               数据目录与令牌
      sessions.go            会话存取、v1 升级、备份、按文件时间戳缓存
      projects.go            项目列表、名称、折叠状态
      clipboard.go           剪贴板历史
  internal/                  跨层共享、无业务依赖的基础包
    jsutil/                  JS 语义辅助：JSON.parse/stringify、UTF-16 长度、UUID
    fsutil/                  原子写入
    posixpath/               远程 POSIX 路径规则
  # backend 其余文件
    remote.go / remote_channel.go / remote_call.go / remote_ops.go   SSH 绑定与远程文件/Git
    calls.go                 调用分发入口
    dispatch.go              发送消息、会话设置、agent 切换
    run.go / finish.go       run 状态、长轮询、收尾
    claude*.go               Claude 适配器（配置、进程、事件、应答）
    codex.go                 Codex 适配器（app-server JSON-RPC）
    files.go / fileops.go    本地文件树与读写
    git.go                   Git 状态与差异
    terminal.go              终端（ConPTY）
    history_*.go             原生会话导入
    fork.go / rewind.go      分叉、撤销
    transcript.go            跨 agent 转写
    notify.go                完成通知
  web/js/                    页面模块
scripts/
  Build-Wails.ps1            构建单文件 exe
```

## 新增页面模块的做法

1. 在 `desktop-wails/web/js/` 新建脚本，挂到 `window.<module>`（普通脚本，早于主脚本加载）。
2. 在 `chat.html` 头部加 `<script src="/app/js/<module>.js"></script>`。
3. 主脚本只保留调用适配层，逻辑放在模块里。
4. `Build-Wails.ps1` 会把 `web/` 复制到 `ui/app/`，后端 `/app/` 路由提供静态文件。

## 后端模块边界

- 存储层在 `backend/store` 包，不依赖 HTTP 与 agent；后端通过 `compat.go` 的类型别名使用它，调用点不变。
- 基础能力在 `internal/` 下按语义分包：`jsutil`（JS 语义）、`fsutil`（文件写入）、`posixpath`（远程路径）。
- 适配器（claude/codex）实现同一 `Agent` 接口，新增 agent 只需实现该接口并在 `agentOf` 注册。
- `calls.go` 只做分发，业务在各自文件中。

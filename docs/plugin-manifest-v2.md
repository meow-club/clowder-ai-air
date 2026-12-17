# Clowder Air 插件协议 v2

插件目录名为插件 ID，根文件是 UTF-8 JSON `clowder-plugin.json`。省略 `schemaVersion` 或写 `1` 继续使用 CLI Harness 协议，包括原有的单数 `hook`。v2 不注册 CLI 适配器，也不需要 `binary`、`runtime` 或常驻脚本运行时。

## 清单

以下示例组合三个扩展点，实际插件只需保留用到的数组及对应的能力。

```json
{
  "schemaVersion": 2,
  "id": "example",
  "kind": "extension",
  "name": "示例插件",
  "version": "1.0.0",
  "bundledDefault": false,
  "capabilities": ["ui-slot", "mcp-server", "content-provider"],
  "uiSlots": [
    {"slot":"settings_tab", "entry":"settings.html", "title":"示例设置"}
  ],
  "mcpServers": [
    {"name":"memory", "transport":"http", "url":"http://127.0.0.1:47863/mcp", "command":["bin/example","serve"], "scopes":["global","project","agent"]},
    {"name":"local", "transport":"stdio", "command":["bin/example","stdio"]}
  ],
  "hooks": ["turn.before","turn.after","topic.sealed"],
  "contentProviders": [
    {"extensions":[".docx",".xlsx",".pptx"], "entry":"dist/index.html", "title":"文档预览"}
  ]
}
```

- 必填 `id` 和非空 `name`。ID 规范化为小写，满足 `^[a-z0-9][a-z0-9_-]{0,31}$`，不得占用内置 ID。版本缺省为 `0.0.0`，随包升级请使用递增的语义化版本。
- `uiSlots`、`mcpServers`、`contentProviders` 至少一个非空。按此顺序对应 `ui-slot`、`mcp-server`、`content-provider`。可省略 `capabilities` 由宿主推导，显式数组必须与声明集合完全相符，不可重复。默认 `kind` 是 `extension`，也可填写已声明的一项能力。不接受单独的 `permissions` 或 v1 的 `hook`。
- 包内路径用相对路径和正斜线，禁止空分段、点分段、反斜线、盘符和链接。页面入口须为存在的 `.html` 文件。可选 `title` 缺省使用插件名。静态图标使用位图。
- 安装前扫描包内普通文件，按目录遍历顺序将相对路径与内容分别以 8 字节大端长度为前缀送入 SHA-256，跳过 `.git` 和 `.DS_Store`。安装暂存区复核后将摘要写入 `registry.json` 的 `sha256`。v2 重载时摘要不符会隔离该插件，须重新安装。摘要用于检测变更，来源可信性由安装者和发布流程保证。

## 槽位与沙箱

每个插件在每个槽位最多声明一次。入口通过 `GET /api/v1/plugins/{id}/surface/{entry}` 加载，仅开放已启用插件清单列出的页面。查询参数 `theme` 和 `uiStyle` 提供宿主外观，插件应复用宿主 tokens 和基础组件样式，支持窄屏及键盘导航。

| slot | 位置 | 可用上下文或动作 |
| --- | --- | --- |
| `composer_toolbar` | 聊天输入栏 | 话题、插入草稿 |
| `sidebar_nav` | 侧栏 | 当前话题（如有） |
| `scene_tab` | 文件面板 | 话题、打开文件或作品 |
| `settings_tab` | 设置导航 | 无话题 |

宿主使用 `sandbox="allow-scripts allow-forms"`，不授予同源、弹窗、下载或顶层导航权限。入口 HTML 的 CSP 只允许内联脚本与样式、data 字体和 data/blob 图片，禁止表单外发和网络连接。请打包成单页。页面不得依赖宿主 Cookie、Web Storage、父窗口 DOM 或宿主令牌。伴生服务自行提供的页面应另设 CSP 和身份验证，iframe 沙箱仍然生效。

### 消息桥

插件向父窗口发送平铺的结构化克隆对象。以下示例适用于宿主提供的入口页。回包校验父窗口、宿主源和请求 ID。宿主只接受当前 iframe 的窗口且来源为字符串 `null` 的消息。其他来源或无效 ID 会被忽略。

```js
const host = location.origin
const requestId = crypto.randomUUID()
function receive(event) {
  if (event.source !== parent || event.origin !== host || event.data?.requestId !== requestId) return
  window.removeEventListener("message", receive)
  const {ok, result, error} = event.data
  if (!ok) console.warn(error)
  else console.log(result?.file?.name)
}
window.addEventListener("message", receive)
parent.postMessage({intent: "readScopedContext", requestId}, host)
```

`requestId` 是 1 至 128 个字符的非空白字符串，不含控制字符。回包形如 `{requestId,ok,result?,error?}`，每个页面一次处理一个请求。未知操作、参数错误、权限不足或用户取消均返回 `ok:false`。页面关闭会终止桥接，调用者也应设置超时。

| intent | 附加字段 | 效果 |
| --- | --- | --- |
| `insertComposerText` | `text`，最多 8000 字符 | 在当前选区插入纯文本，关闭弹窗，保留草稿供用户发送 |
| `openFile` | `path`，最多 4096 字符，项目相对路径，禁止反斜线、冒号、控制字符和 `..` 分段 | 文件面板经确认后打开 |
| `openWork` | `workId`，1 至 512 位字母、数字、下划线或短横线 | 文件面板打开已有作品 |
| `openWork` | `bytes:ArrayBuffer`、原件 `sha256`，与 `workId` 互斥 | 仅内容页可导出，成功结果为 `{workId}` |
| `readScopedContext` | 无 | 返回 `{topicId?,file?}`，只有内容页能收到文件 |
| `toast` | `message`，最多 500 字符 | 弹窗内以纯文本显示状态 |

### 文件授权与版本

`contentProviders[].extensions` 为非空数组，元素符合 `^\.[a-z0-9]{1,16}$`。同一插件内不能重复注册后缀。当前文件按后缀忽略大小写匹配，用户选择相应入口才会授权。

1. 宿主窗口向 `POST /api/v1/plugins/{id}/handle` 发送 `{topicId,path}`。服务端核验该话题的项目或工作树根目录、后缀、普通文件类型及 32 MiB 上限，排除隐藏路径和符号链接。成功返回 `{handle,name,sha256}`。
2. 句柄只保存在宿主窗口，随机生成、只读、有效期 5 分钟，最多缓存 256 项。每次 `POST /api/v1/plugins/{id}/read` 发送 `{handle}`，重新检查插件实例、范围和原件 SHA-256。变更、过期、停用或重载后拒绝读取，返回 403。页面仅收到 `file:{name,sha256,bytes:ArrayBuffer}`，摘要为 64 位小写十六进制。
3. 导出须提交原摘要和非空新文件，最大 32 MiB。宿主确认用户意图并复验授权，向 `POST /api/v1/works` 提交 multipart 字段 `file`、`topicId`、`slug`。名称采用源文件名，slug 为 `revision-<topicId>-<原摘要前16位>`，重复导出形成新版本。桥不提供写入原路径的操作。

## 本地 MCP 与伴生进程

- 每个服务的 `name` 遵守 ID 格式且在插件内唯一。资源库名称 `<id>-<name>` 合计最多 32 位。`scopes` 可省略，合法值为 `global`、`project`、`agent`，不可重复。它们描述服务支持的范围，实际数据访问策略由服务按本次调用身份校验。
- `command` 是字符串数组。首项为包内可执行文件路径，Windows 可省略 `.exe`，其余项作为参数直接传递。工作目录为插件目录，数据写入 `CLOWDER_PLUGIN_DATA_DIR`。宿主传递 `CLOWDER_PLUGIN_ID`、必要的系统环境变量和可用的调用上下文。原生程序具有当前系统用户的执行权限，只安装可信来源的本地程序。
- `stdio` 必填 `command` 且无 `url`，每个 CLI 会话按需启动。`http` 必填 `http://127.0.0.1:<port>/<path>`，端口 1 至 65535，禁用代理和重定向。带 `command` 的 HTTP 服务在启用时由宿主拉起，传入 `PORT`，端口已占用时跳过。省略命令表示连接预先运行的本地服务。
- 宿主把服务同步为受管 CLI 的 stdio 入口 `clowder mcp plugin <pluginsDir> <id> <name>`。保留用户同名配置，停用后撤下受管项。代理核验启用状态和摘要。HTTP 适配使用逐行 JSON-RPC 转 POST，接受单条 JSON 或空成功响应，保留 `Mcp-Session-Id`，不解析 SSE。
- 受管 CLI 提供 `CLOWDER_AGENT_ID`、`CLOWDER_PROJECT_PATH`、`CLOWDER_TOPIC_ID`。stdio 透传这三个变量，HTTP 逐请求映射到 `X-Clowder-Agent-ID`、`X-Clowder-Project-Path`、`X-Clowder-Topic-ID`。外部调用可能缺少这些值。标头只提供上下文，敏感服务还应验证调用进程或独立凭据。

## 生命周期

`hooks` 是不重复的事件名数组，依赖首个 HTTP 服务。同源根路径接收 `POST /hooks/<事件名>`，正文为 `application/json`，不包额外信封。对话钩子跳过私聊。

| 事件 | JSON 字段 | 时序 |
| --- | --- | --- |
| `turn.before` | `{topicId,agentId,projectPaths:string[],userMessage:string}` | 并发请求共享 200 ms 总预算。2xx 返回 `{injectedMarkdown:string}`，响应最多 16 KiB。作为参考材料加入本轮，错误或超时静默跳过 |
| `turn.after` | `{topicId,agentId,projectPaths,turnMessages:[{role:"user",content},{role:"assistant",content}],toolSummary:string}` | 成功完成后异步投递，摘要为工具调用次数 |
| `topic.sealed` | `{topicId,projectPaths,reason:"archived"或"idle"}` | 归档或完成一轮后空闲 30 分钟异步投递，新一轮会撤销上次空闲计时 |

异步事件以 2xx 确认。每个订阅者使用独立的 32 项内存队列，单次 3 秒超时，失败后等待 150 ms 重试一次。队列满则丢弃新事件。插件应能容忍重复和丢失。停用、重载或关闭宿主会取消订阅和受管伴生进程，进程退出会取消其钩子。

## 随包目录

发布方将平台对应的完整包放入应用可执行文件同级的 `bundled-plugins/<id>/`，包含清单、页面和本机可执行文件。安装器负责官方载荷及哈希清单的安装、升级和卸载。宿主只从该目录引导 `bundledDefault:true` 的 v2 包，首次复制到 `<dataDir>/plugins/<id>/` 并启用。普通安装不能凭清单取得随包来源身份。

后续启动只升级版本较新、仍启用且内容未修改的受管副本。显式停用或移除会记住选择，手动安装的同名目录不会被替换。卸载载荷时保留 `<dataDir>/plugins-data/<id>/`。

## 对接示例

- `air-memory` 使用 `sidebar_nav` 和 `settings_tab`，命令为 `["air-memory","serve"]`，MCP 地址为 `http://127.0.0.1:47863/mcp`，订阅全部三个事件。
- `quick-phrases` 使用 `composer_toolbar` 插入草稿，`feedback` 使用 `sidebar_nav`。两者入口均为 `dist/index.html`。
- `genoffice` 只声明 `contentProviders`，使用 `dist/index.html` 打开 DOCX、XLSX 和 PPTX，借助 `readScopedContext` 和 `openWork` 导出 DOCX 修订副本。

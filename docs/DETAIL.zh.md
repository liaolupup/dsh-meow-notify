# MeoW 通知（dsh-meow-notify）

> **平台范围**：本插件对接**鸿蒙手机（HarmonyOS）上的 MeoW 应用**，解决“离开电脑后，手机上收不到 DSH 通知”的问题。它不是通用推送方案；其他平台的 MeoW 版本未经验证，也不在适配目标内。

DeepSeek Harness（DSH）插件（包含 Host 通知服务与 Web 设置面板），面向**鸿蒙手机上的 MeoW 应用**：通过 MeoW 把 **授权请求、待确认提问、长任务完成** 推送到手机；默认允许操作授权、待确认提问（`remoteDecisions` 与对应回复规则默认开启）和 `/meow test` 手机回复，任务完成、目标完成与模型通知默认只推送，可在设置面板逐类开启。模型也可以通过 `meow_notify` 工具主动发通知。配置在 **插件 → MeoW 通知 → 设置 → 通知设置** 完成，不需要手工创建密钥文件；成功发送的记录在同一页面的 **通知历史** 标签页查看。

要求 DSH `>=0.3.0-rc.5 <0.5.0-0`、Node `>=22`，并需要**鸿蒙手机上的 MeoW 应用**；安装、截图与上市入口见 [README](../README.md)。

## 功能

- **自动提醒**：监听 `approval/request`（工具授权）与 `user-questions/request`（`ask_user_question`、计划审批等）。请求到达后等 `debounceMs`（默认 8 秒）；期间电脑端已处理或请求被取消就不推送。
- **手机作答/授权**（`remoteDecisions` 与对应 `replyPolicy.approval` / `replyPolicy.question` 默认均为 true）：
  - 审批通知只提供一个选项“允许一次”（id `allow`）：勾选并发送 = 允许一次（`allowed-once`），可带附言；不勾选时在输入框回复精确的“拒绝”/“reject”/“deny”（trim、大小写不敏感，可带末尾简单标点）并发送 = 拒绝（`rejected`）；不勾选 + 其他文字仅作补充，继续等待。旧任务的显式 `reject` 选择仍兼容；同时勾选 `allow`+`reject`、重复/未知 id 均无效。纯文本（非 `agent_choice`）回复不算授权或拒绝，只作为补充消息注入。
  - 提问使用原问题的选项（最多 8 个，按 MeoW 限制截断显示文案）；选择映射回原始选项文案，不截断。
  - 单选有自定义文字时按 DSH 语义返回 `selected: []` + `custom`；多选返回 `selected: [命中文案]` + `custom: 补充文字`；无选项/纯文字回答映射为 `custom`。MeoW App 的选项 UI 实际始终是多选；DSH 单选题若同时选多项（无论是否带补充文字）会被判为无效、不推进该题，通知正文也会明确“请只选择一个选项（多选无效）”。
  - 含多个问题时逐题推送、逐题收集，全部收齐后一次性回答原请求。
  - 手机先答：返回手机结果并中止电脑端等待；电脑先答或请求取消：忽略手机迟到回复、关闭 MeoW 任务并停止轮询。
- **仅提醒（observe）**：在设置中关闭“允许手机直接作答/授权”（`remoteDecisions:false`）或操作授权/待确认提问的规则关闭时只提醒，不打开回复能力、不轮询、不接受手机文字回复；通知写“请在电脑端确认/回答。”，不改变 DSH 原有审批/提问链路。
- **手机回复规则（`replyPolicy`）**：5 个布尔开关，默认 `{approval:true, question:true, completion:false, goal:false, tool:false}`。操作授权/待确认提问还要求 `remoteDecisions:true`；任务完成/目标完成分别由 `completion` / `goal` 控制是否允许回复并继续会话；`meow_notify` 由 `tool` 控制，且仍需模型设置 `expectReply:true`。关闭的类别只推送：不轮询、不接收回复，历史显示“无需回复”。`/meow test` 始终允许测试回复，设置面板“发送测试通知”始终不回复。
- **通知标题前缀（`titlePrefix`）**：默认 `【DSH】`。所有实际发送的通知标题经过清理后再应用前缀：仅当前缀与标题都非空时输出 `<前缀> <标题>`，两者之间恰好一个 ASCII 空格，例如 `MeoW 通知测试` → `【DSH】 MeoW 通知测试`；空前缀、仅空白值或仅含零宽/不可见格式字符的伪空前缀不加前缀，输出清理后的原始标题，不会留下开头空格，空标题也不会只输出前缀。设置面板保存时校验必须为字符串、最多 32 个 UTF-16 单元且不能包含控制字符；静态配置的非法值回退默认 `【DSH】`。审批/提问提醒、完成/目标完成、`meow_notify`、`/meow test` 与设置面板“发送测试通知”全部生效（含模型通知与测试通知）。前缀在最终标题清理后、200 UTF-16 单元与整包字节预算截断前组合，因此截断保留前缀优先；通知历史保存与最终发送一致的带前缀（截断后）标题。
- **完成通知**：`turn/end` 且 `reason.kind === 'completed'`、本轮持续时间 ≥ `completionMinDurationSec`（默认 600 秒）时通知；`goal/changed` 的 Goal 完成也通知。同一会话 60 秒内只发一次完成通知。通知标题带短会话标题（≤80 UTF-16 单元）：优先 DSH `sessionTitle` 服务，其次最新 `session/title` 事件，再其次 `session.header.cwd` 的 basename；如 `任务完成：<标题>` / `目标完成：<标题>`（发送时再按上文加标题前缀）。默认仅提醒，不追加回复邀请；开启对应规则且存在 agent 时才追加“回复此通知可继续与该会话对话。”。
- **`meow_notify` 模型工具**：`title`、`message` 必填，`expectReply` 默认 true，`options` 可选（最多 8 个快捷选项）。默认 `replyPolicy.tool=false`，即使模型设置 `expectReply:true` 也只发送普通推送、返回 `replyEnabled:false`、不轮询；用户开启后恢复原回复流程。返回 `{sent, replyEnabled, reason?, retryAfterSec?, status?}`；实际发送时会等待 MeoW HTTP 响应（客户端请求超时约 15 秒）后才返回工具结果，但不会等待手机回复、不轮询。在由 DSH Schedule 到期提醒启动的自动化回合中调用时豁免前台抑制，即使 DSH 客户端聚焦也会发送；仍受 `enabled`、静音、限频/去重/全局发送队列与 `replyPolicy` 等规则约束。完整参数、示例与返回值见“模型通知（`meow_notify`）”一节。
- **手机回复**：只对已实际允许回复的通知轮询 `POST /agent/replies/pull`，两次拉取间隔至少 50 秒（默认约 60 秒）。手机回复作为带 `meow-notify` 来源的用户消息注入原会话：agent 运行中用 `steer`，空闲时用 `followup`。普通推送（不允许回复）没有本地远端 task，不进入回复轮询。
- **普通推送**：不允许回复的类别不发送 `taskId` / `replyOptions`，也不带 `Authorization` 头（仅昵称路径与 JSON 内容）。这用于尽量去掉 MeoW 手机上的回复入口；**是否真的去掉入口取决于 MeoW 服务端，仍待真机验证**。即使服务端仍显示或返回回复头，插件也会忽略、不轮询、不接收，历史显示“无需回复”。
- **前台静默（`suppressWhenFocused`，默认开启）**：任意一个 DSH 客户端页面可见且窗口聚焦时，本 Host 静默普通对话的 `meow_notify` 以及审批/提问/完成/目标系统通知；被跳过的通知不发送、不创建回复任务/不轮询、不写历史、不消耗模型限频，离开后不补发。由 DSH Schedule 到期提醒启动回合中的 `meow_notify` 豁免前台抑制（仍受限频/静音/设置/回复规则），显式测试（`/meow test`、设置面板“发送测试通知”）始终发送；详见“前台静默”一节。
- **通知历史标签页**：历史记录已合并进 **插件 → MeoW 通知 → 设置**，通过页面顶部“通知设置 / 通知历史”标签切换；展示发送成功的通知及后续状态，可按类型/回复状态筛选、搜索、分页和展开详情；见下文“通知历史标签页”。
- **排除工作区**：MeoW 设置面板提供与呼吸灯一致的可多选工作区树下拉框（按路径缩进展示 DSH 工作区的标题与路径）；勾选父工作区会同时排除其整个子树，包括之后新注册的子工作区；保存后，被排除工作区中的会话不发送任何通知，也不写入通知历史。
- **限频/去重/静音**：见下。
- **设置面板与命令**：设置面板读写 DSH 凭据记录；`/meow status|test|mute [分钟]|unmute` 命令保留。

## 安装与配置

1. 在 DSH 的插件管理里安装本包：`dsh plugin --profile desktop add dsh-meow-notify`（示例 profile 为 desktop），或从本地源码目录安装（`dsh plugin --profile desktop add /path/to/dsh-meow-notify`）。不需要构建步骤，也没有运行时 npm 依赖。
2. 重新进入 **插件 → MeoW 通知 → 设置**（或插件管理页的配置入口），填写：
   - **启用通知**（`enabled`，默认开启）
   - **MeoW 昵称**（接收通知的昵称，需与 MeoW 中完全一致）
   - **API Key**（MeoW Agent API Key，`mw_` 开头；密码框只写不回显；已配置时留空保持不变，可点击“清除 API Key”）
   - **允许手机直接作答/授权**（`remoteDecisions`，默认开启；关闭后仅提醒）
   - **手机回复规则**（`replyPolicy`，5 个开关：操作授权、待确认提问、任务完成、目标完成、模型通知；操作授权/待确认提问还需开启上一项，关闭时显示为不可用）
   - **DSH 在前台时不推送普通对话和系统通知**（`suppressWhenFocused`，默认开启）
   - **通知标题前缀**（`titlePrefix`，默认 `【DSH】`；可自定义或留空，留空不加前缀且不留下开头空格；与标题间自动一个空格；最多 32 个 UTF-16 单元、不能包含控制字符）
3. 点击“保存”，再点击“发送测试通知”。
4. 在 **插件 → MeoW 通知 → 设置 → 通知历史** 标签页查看发送成功的通知（安装/启用本版本之前的消息不会回填）。

### 可选的兜底配置

设置面板是首选。以下方式仅作兜底，优先级为 **凭据记录 > 静态 config > 环境变量/密钥文件 > 默认值**：

- 环境变量：`MEOW_AGENT_NICKNAME`、`MEOW_AGENT_API_KEY`。
- 密钥文件：`$DSH_HOME/meow-notify.secret.json`（默认 `~/.dsh/meow-notify.secret.json`），格式：

  ```json
  { "nickname": "你的 MeoW 昵称", "apiKey": "mw_..." }
  ```

  建议权限 `0600`；可用 `config.secretsFile` 指向其他路径。读取失败或格式错误不会抛到事件链，只记录一次不含密钥的警告。
- 静态插件配置 `config.nickname` 也可作为昵称兜底。

### 静态配置项（cordis.patch.yml）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 全局开关；关闭后不发送自动或工具通知（`/meow test` 仍可测试） |
| `remoteDecisions` | `true` | 允许手机直接决定审批/提问；设为 `false` 后仅提醒 |
| `suppressWhenFocused` | `true` | DSH 任意客户端前台聚焦时，普通对话的 `meow_notify` 与审批/提问/完成/目标系统通知不发送；由 DSH Schedule 到期提醒启动回合的 `meow_notify` 仍发送（受限频/静音/设置/回复规则约束），显式测试始终发送；静态 config 可设 `false` |
| `titlePrefix` | `【DSH】` | 所有通知标题的前缀；设置面板可自定义或留空（显式空字符串表示不加前缀并覆盖默认）；最多 32 个 UTF-16 单元、不能包含控制字符；前缀与标题间恰好一个 ASCII 空格；非法静态值回退默认 |
| `replyPolicy` | `{approval:true, question:true, completion:false, goal:false, tool:false}` | 各类通知是否允许手机回复；静态 config 可按已知键部分覆盖（record > config > 默认） |
| `nickname` | 无 | 昵称兜底（设置面板/环境变量优先） |
| `debounceMs` | `8000` | 自动提醒去抖 |
| `completionMinDurationSec` | `600` | 完成通知的最短回合时长 |
| `completionDedupeSec` | `60` | 同一会话完成通知去重窗口 |
| `llmMinIntervalSec` | `90` | `meow_notify` 每会话最小间隔 |
| `llmMaxPerHour` | `8` | `meow_notify` 每会话每小时上限 |
| `dedupeWindowSec` | `600` | 同标题+正文去重窗口 |
| `replyWaitMinutes` | `60` | 等待手机回复的窗口 |
| `pollIntervalMs` | `60000` | 回复轮询间隔（生产强制不低于 50000ms） |
| `category` | `DSH 通知` | MeoW 分类 |
| `baseUrl` / `manageBaseUrl` | 真实 MeoW 地址 | 可指向本地模拟服务用于测试 |
| `secretsFile` | 无 | 覆盖可选密钥文件路径 |
| `historyFile` | 无 | 覆盖历史文件路径（默认 `$DSH_HOME/meow-notify-history.json`） |
| `historyMaxEntries` | `500` | 最多保留的历史条数（clamp 50–5000） |
| `excludedWorkspaces` | `[]` | 排除通知的工作区 ID 列表（设置面板树形多选维护；Host 按路径层级展开父级的全部子工作区，再按工作区注册表成员关系匹配，缺失时按规范化 `cwd`/工作区路径回退） |

## 安全说明：`remoteDecisions`

默认 `true`：`remoteDecisions` 与“操作授权”“待确认提问”回复规则都开启（默认均为 `true`）时，插件允许手机对这两类请求作答/授权并打开回复轮询。若设为 `false`（或在设置面板关闭“允许手机直接作答/授权”）：插件只观察、只提醒，不打开回复轮询、不接受手机文字回复，**绝不**改写 `req.signal`，也**绝不**返回自己的审批/提问结果。

开启“允许手机直接作答/授权”，并且下方手机回复规则中对应的“操作授权”或“待确认提问”也开启后：

- 收到通知的设备可以勾选“允许一次”授权，或不勾选并在输入框回复“拒绝”/“reject”/“deny”表示拒绝，也可以回答提问；只放行当次请求，不修改持久授权策略。
- 能访问该 MeoW 设备或通知通道的人都可以替你作答/授权；请仅在你信任该设备与通道时开启。
- 纯文字回复永远不算授权；仅在 decide 模式（`remoteDecisions` 与对应规则都开启）下会作为文字消息注入（`agent_choice` 中不带选项的精确拒绝词按拒绝处理，不会作为附言再注入），observe 模式不接收任何手机回复。超时、发送失败、网络错误不会影响宿主原本的审批/提问结果。
- 设置面板会显示醒目安全警告；desktop profile 可在 profile patch 的 `config.remoteDecisions` 里设默认值，但设置面板保存的凭据记录优先。

API Key 只保存在本机 DSH 凭据库，插件日志不打印 API Key 或完整消息正文。通知历史文件只保存在本机，包含发出的消息正文与手机回复内容（不含 API Key/昵称/请求头），请按个人隐私对待。

## `/meow` 命令

| 命令 | 作用 |
| --- | --- |
| `/meow status` | 查看启用状态、`remoteDecisions`、配置来源（设置面板/环境变量/密钥文件/配置文件/未配置）、昵称、是否保存过 API Key、当前会话静音状态、活跃回复任务数；**不显示 Key** |
| `/meow test` | 用当前**已保存**的设置发送一条测试通知；始终允许测试回复、不受 `replyPolicy` 影响，且不受前台静默影响（显式测试始终发送）；如 MeoW 启用回复则开始轮询，手机回复会注入当前会话后停止轮询；未配置时返回错误文案 |
| `/meow mute [分钟]` | 仅静音当前会话，默认 60，范围 1–10080 分钟 |
| `/meow unmute` | 取消当前会话静音 |

静音只阻止该会话的新通知（自动提醒、完成通知、`meow_notify`）；不影响其他会话。

## 模型通知（`meow_notify`）

`meow_notify` 是本插件注册给**主 Agent** 的模型工具，用于在“用户可能离开电脑”的节点主动发送一条 MeoW 通知。除了等待模型自行调用之外，也可以直接在对话里要求模型，例如：“这件事完成后用 meow_notify 通知我”。子 Agent 的调用会被拒绝（返回 `subagent_unsupported`）；如果问题需要用户立即在 DSH 内确认，仍应使用 `ask_user_question`（插件会按设置自动提醒，并可配置手机作答）。

### 参数与示例

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `title` | 是 | 通知标题（实际发送时加上标题前缀） |
| `message` | 是 | 通知正文 |
| `expectReply` | 否 | 是否期待手机回复；默认 `true` |
| `options` | 否 | 快捷选项的字符串数组，最多 8 个（超出忽略）；仅在 `expectReply=true` 且设置已开启“模型通知（meow_notify）”回复规则（`replyPolicy.tool=true`）时才随通知附带，否则不附带 |

`title` 或 `message` 为空（trim 后）时返回 `sent:false, reason:'invalid_arguments'`，不会发送。

只推送、不等待回复：

```json
{"title":"周报已生成","message":"本周周报已生成，请查看。","expectReply":false}
```

带快捷选项并等待手机回复：

```json
{
  "title": "周报已生成",
  "message": "本周周报已生成，请选择下一步。",
  "expectReply": true,
  "options": ["现在查看", "稍后提醒我"]
}
```

`options` 只在 `expectReply` 为 true（或省略，默认 true）且设置已开启“模型通知（meow_notify）”回复规则（`replyPolicy.tool=true`）时才随通知发送；否则为普通推送，`options` 会被丢弃、不附带。最多保留 8 个，选项显示文案会按 MeoW 限制截断，但手机选择会映射回原始文案。`options` 在手机端与提问选项一样可能以多选形式返回，插件按返回内容原样注入；手机上的文字回复会作为带 `meow-notify` 来源的用户消息回到原会话（agent 运行中用 `steer`，空闲时用 `followup`）。

### 手机回复的开启条件

**要接收手机回复，必须先到 插件 → MeoW 通知 → 设置 → 手机回复规则 打开“模型通知（meow_notify）”并保存。** 该类默认关闭（`replyPolicy.tool=false`）；即使模型传入 `expectReply:true`，默认也只发送普通推送、返回 `replyEnabled:false`、不轮询。开启后，手机上的选项或文字回复才会作为用户消息回到原会话；此时仍需模型设置 `expectReply:true`（或省略）。

### 返回值

成功时返回 `{sent:true, replyEnabled}`；未发送时 `sent:false` 并可能带 `reason`、`retryAfterSec`、`status`。字段含义：

| 字段 | 含义 |
| --- | --- |
| `sent` | `true` 表示已交给 MeoW；`false` 表示未发送。 |
| `replyEnabled` | 成功发送的返回中：`true` 表示本次通知会等待手机回复（需 `expectReply` 为 true、设置里的“模型通知”回复规则已开启，且发送成功）；`false` 表示不等待回复。失败/跳过时通常不含此字段。 |
| `reason` | `sent:false` 时的原因代码：`foreground`（前台静默跳过）、`excluded_workspace`（工作区被排除）、`rate_limited` / `duplicate`（限频或重复）、`disabled`（全局关闭）、`muted`（当前会话静音）、`not_configured`（未配置昵称/API Key）、`invalid_arguments`（标题或正文为空）、`subagent_unsupported`（子 Agent 调用）、`no_agent`、`network`、`error` 等。 |
| `retryAfterSec` | 被限频时建议的重试等待秒数。 |
| `status` | MeoW 的 HTTP 状态（如有，例如 429/413 等失败响应）。 |

`sent:true` 只表示已交给 MeoW，不保证手机一定展示；`replyEnabled:true` 才表示本次会进入等待手机回复的流程。实际发送时会等待 MeoW HTTP 响应（最长约 15 秒）后才返回工具结果，但不会等待手机回复、不轮询。

### 前台静默、测试与调度豁免

- **默认开启**：普通对话中，只要任意 DSH 客户端页面可见且窗口聚焦，`meow_notify` 会被跳过并返回 `{sent:false, reason:'foreground'}`；不调用 MeoW、不打开回复、不写通知历史，离开前台后不补发。判定细节见“前台静默”一节。
- 要验证或使用：设置面板的“发送测试通知”或会话命令 `/meow test` 属于显式测试，仍会发送（`/meow test` 始终允许测试回复；插件页测试始终不回复）；也可以在 **插件 → MeoW 通知 → 设置** 中暂时关闭“DSH 在前台时不推送普通对话和系统通知”。
- **DSH Schedule 到期提醒豁免**：只有由 DSH Schedule 到期投递的真实提醒回合（`source.kind === 'schedule'` 且正文以 `[SCHEDULE REMINDER]` 或 `[SCHEDULE REMINDER BATCH]` 开头）中的 `meow_notify` 即使 DSH 聚焦也会发送。该豁免不读取模型填写的参数，也不适用于 `[SCHEDULE CHANGE]`、goal、session-auto-resume 等来源；仍受 `enabled`、静音、限频/去重、全局发送队列、工作区排除与 `replyPolicy` 约束，成功发送照常写历史。完整判定与 fail-closed 规则见“前台静默”。

### 限频、去重与历史

同一会话两次调用至少间隔约 90 秒、每小时最多 8 条；相同标题+正文 10 分钟内不重复（超限返回 `sent:false`、`reason:'rate_limited' | 'duplicate'` 与 `retryAfterSec`）。全局发送队列另有更严格限制（见“限频与去重”）。请不要用它刷进度。发送成功的模型通知会以“模型通知”类型进入 **插件 → MeoW 通知 → 设置 → 通知历史**。

## 限频与去重

- **模型工具（每会话）**：两次至少间隔 90 秒；每小时最多 8 条；相同标题+正文 10 分钟内不重复；超限返回 `sent:false`、`reason: 'rate_limited' | 'duplicate'` 与 `retryAfterSec`。发送尝试（通过限频检查后）即占用额度，发送失败也不会被无限重试。
- **自动提醒**：不占模型工具额度，但每个请求去抖后最多推一次；使用全局发送队列。
- **全局 MeoW 保护**：共享发送队列，最小间隔 3 秒、每分钟 15 条、每小时 60 条、每日 1000 条（滑动窗口）。收到 `429` 时按 `Retry-After` 冷却；自动提醒最多有限重试 2 次，模型工具如实返回 `retryAfterSec`。
- **MeoW 消息限制**：标题最多 200 UTF-16 单元（含标题前缀）、正文最多 2000 单元（按字节预算进一步收敛），不会劈开 surrogate pair；`replyOptions` 最多 8 项、每项 label 最多 160 UTF-16 单元、序列化不超过 1024 UTF-8 字节；整体推送 JSON 控制在 4000 字节以内以避免 413。

## 插件页中的设置面板

- **标签页**：插件页 MeoW 通知详情中，设置面板提供“通知设置”和“通知历史”两个标签；历史记录保持列表内部滚动。
- **排除工作区**：位于“通知设置”的独立卡片，下拉框来自 DSH 当前工作区，按左侧工作区树相同的“最近已注册祖先目录”规则缩进展示标题与路径；支持多选、逐项取消和“清除”。勾选父工作区会连带排除其整个子树，子项显示为已勾选且不可单独取消；取消父工作区会恢复该子树，已单独勾选的子项在选择父级时并入父级选择，无关选择保持不变。与其它设置一样点击“保存”后生效。排除项存入 MeoW 设置记录（`excludedWorkspaces` 工作区 ID 数组，默认 `[]`）。

- 插件页面提供标题与简介，设置面板顶部直接是“通知设置 / 通知历史”两个标签。第一张“通知”卡片包含启用开关、`DSH 在前台时不推送普通对话和系统通知` 开关、**通知标题前缀**输入框（默认 `【DSH】`，提示说明默认值、留空不加前缀、与标题间自动一个空格，最多 32 个 UTF-16 单元）、MeoW 昵称、API Key（短配置状态/清除）和“保存”“发送测试通知”；第二张“手机作答与回复”卡片包含“允许手机直接作答/授权”、开启时才显示的一句短安全提示，以及“手机回复规则”的 5 个紧凑开关和一句短注“关闭后仅推送，不接收回复。”。
- `remoteDecisions` 关闭时，操作授权/待确认提问两行自动禁用并降低透明度，规则列表附近会显示一句短条件提示“操作授权与待确认提问需先开启‘允许手机直接作答/授权’。”，并通过 `aria-describedby` 关联到这两个开关；开启后该提示消失。其余三类保持可编辑。加载/保存/测试结果只显示简短的一次性状态。详细说明、命令列表和配置来源保留在本文档与 `/meow status`，不再堆在设置面板。
- 深色/浅色外观使用 DSH 成对主题 token：主按钮 `button-primary-fill` + `label-primary-foreground`（hover 用 `button-primary-hover`），开关、输入框、下拉框、警告和状态徽章均使用当前主题实际存在的 token；不再引用 `brand-primary`、`label-on-brand`、`label-error/success`、`bg-layer-0` 等不存在或不适配的 token。

## 前台静默

- **默认开启**：设置项 `suppressWhenFocused` 默认 `true`；设置面板“通知”卡片有对应开关“DSH 在前台时不推送普通对话和系统通知”，旧设置记录或静态 config 未提供该字段时也按开启。静态 config 可显式设 `false` 关闭。
- **判定**：任意一个 DSH 客户端处于页面可见且窗口聚焦（`document.visibilityState === 'visible' && document.hasFocus() === true`）时，本 Host 的全部自动通知（approval / question / completion / goal）及普通对话的模型 `meow_notify` 都静默不发送；唯一例外是“定时自动化豁免”（由 DSH Schedule 到期提醒启动的回合中的 `meow_notify`，见下条）。所有客户端失焦、页面隐藏或没有客户端时正常发送。支持多个标签页/客户端，**任意一个**聚焦即全局静默。
- **定时自动化豁免（仅 DSH Schedule 到期提醒 → `meow_notify`）**：只有由 DSH Schedule 真正到期投递（due reminder）启动的自动化回合中的 `meow_notify` 豁免前台抑制，即使客户端聚焦也照常发送。判定只看会话日志当前回合（最后一个 `turn/start` 之后、遇 `turn/end` 停止；已结束的回合不算）内的 `user/message`：仅当 `source.kind === 'schedule'` 且正文（开头空白去掉后）以调度器固定抬头 `[SCHEDULE REMINDER]` 或 `[SCHEDULE REMINDER BATCH]` 开头时豁免。`source.kind === 'schedule'` 但以 `[SCHEDULE CHANGE]` 开头的变更通知（可在普通对话回合中注入，不开启新回合）、`source.kind === 'user'` 或缺省来源的普通/旧消息，以及 `goal`、`session-auto-resume` 等其它来源开启的新回合都不豁免，也不会继承上一回合的定时提醒；只是同一自动化回合内后续追加的 `runtime-context`、`skill-catalog`、`time-context`、`retry` 等消息或 `[SCHEDULE CHANGE]` 通知不会取消此前已出现的到期提醒。找不到 `turn/start`、回合内没有到期提醒、`snapshotEvents` 缺失/读取失败或消息结构异常（非 string 且非含 text 字段的分块数组）时一律按普通通知处理（fail-closed）。豁免不读取模型填写的工具参数、会话标题或工作空间名。同一自动化回合内的多次 `meow_notify` 都豁免，但仍按普通 `meow_notify` 规则受限频/去重、全局发送队列、`enabled`、静音、MeoW 配置、`suppressWhenFocused` 总开关与 `replyPolicy` 约束，成功发送照常写历史。审批/提问提醒与完成/目标自动通知不享受此豁免，即使发生在定时任务回合内也仍受前台静默抑制。
- **客户端上报**：`client.js` **每次页面加载生成新的 `clientId`**（UUID/随机串；刷新或复制标签页会得到新 ID，旧 ID 由 `focused:false` 或 Host TTL 清理），通过同源 `POST /dsh-meow-notify/presence` 发送 `{clientId, focused}`（`credentials:'same-origin'`，沿用 DSH webServer 默认 owner 鉴权）。初始状态立即上报；监听 `focus` / `blur` / `visibilitychange` / `pageshow` / `pagehide`；聚焦期间约 **10 秒**心跳（`PRESENCE_HEARTBEAT_MS=10_000`）；`pagehide` 与清理时尽力发送 `focused:false`。
- **Host TTL**：`lib/presence.js` 只保存最近上报 `focused:true` 的客户端，**30 秒** TTL（`PRESENCE_TTL_MS=30_000`），懒清理无定时器；失焦上报立即删除，页面崩溃/断网/宿主重启后到下一次心跳或 TTL 前可能有近似窗口（Host 重启后 map 为空，最坏先发几条直到客户端下一心跳）。
- **被静默跳过**：普通对话的 `meow_notify` 与自动通知被静默时不发送、不调用 MeoW、不创建回复任务/不打开轮询、不写历史（不新增任何记录）、不消耗模型限频/LLM 配额或全局发送队列；只在发送时刻判断，离开前台后**不补发**。普通对话的 `meow_notify` 返回 `{sent:false, reason:'foreground'}`，且不会打开回复；注意这与 `replyEnabled:false`（已发送但该类不接收回复）不同。
- **显式测试旁路**：`/meow test` 与设置面板“发送测试通知”始终发送，不受前台静默影响（用户明确保留的测试口径）；其它自动通知与普通对话的模型 `meow_notify` 都受静默控制（定时自动化豁免除外，见上）。设置面板“通知”卡片的 `suppressWhenFocused` 开关可关闭静默。

## 通知历史标签页

- 打开 **插件 → MeoW 通知 → 设置 → 通知历史** 标签页查看历史通知。**每页 20 条**；可按消息类型（操作授权 / 待确认提问 / 任务完成 / 目标完成 / 模型通知 / 会话测试 / 插件页测试）和回复状态（已回复 / 未回复 / 无需回复）筛选，按标题、正文、工作空间、会话标题/ID、回复文字搜索。表格下方用“上一页 / 下一页 / 页码”分页并显示“第 X / Y 页”，页数多时页码带省略号、当前页有 `aria-current="page"`；`total ≤ 20`（仅一页）不显示分页栏。筛选、搜索、重置回到第 1 页；刷新保持当前页；数据变少导致当前页越界时自动校正到最后一页并重新请求。历史页固定在设置面板的可视高度内：筛选、统计与分页栏保持可见，仅**列表区域内部纵向滚动**（表头吸顶，内容较长时在表格内滚动；横向滚动也限定在表格容器内），不会让整个设置面板/内容面板跟着滚动，列表滚到底后也不会把滚动穿透到外层面板。
- 页面保持紧凑：工具栏下方只有“共 N 条”摘要；工具栏为搜索、类型、回复状态、刷新（有筛选时额外显示“重置”）；无回复通知的回复徽章显示“无需回复”，展开详情仍保留完整字段。
- 展开单条记录可查看完整消息、还原后的选项文案与文字回复、工作空间路径、会话标题、会话 ID、Agent ID、任务 ID、问题 ID、发送/首次回复/关闭时间、状态、关闭原因、分类及 `replyEnabled` / `expectReply`。
- 只记录**发送成功**的通知；发送失败、未配置、静音或限频/去重拦截的不记录。安装/启用本版本之前的消息不会回填（历史记录随本版本插件启用自动生效，没有单独的历史开关）。
- 每条记录保存实际发送的截断后标题/正文（标题包含发送时生效的标题前缀，默认 `【DSH】 `）、类型、是否启用回复/是否期待回复、发送时间、工作空间与会话信息、回复内容及状态（`sent` / `replied` / `expired` / `closed` / `replaced` / `cancelled`）和 `closeReason`。
- 存储位置：`$DSH_HOME/meow-notify-history.json`（默认 `~/.dsh/meow-notify-history.json`，可用 `config.historyFile` 覆盖）；格式 `{version:1, entries:[...]}`，按新→旧排序。写入去抖约 200ms、串行、临时文件+rename 原子写（新文件尝试 `0600`），插件卸载时 flush。回复深清洗为 `{at,text,selectionLabels}`，文本上限 4096 UTF-16 单元，每条记录最多保留最近 50 条回复。
- **多个插件实例共用同一文件**：写入前在文件锁 `<historyFile>.lock`（`open('wx')` 互斥，带重试/超时与陈旧锁清理）保护下重新读取磁盘有效历史，按 `taskId` 合并后再原子写——不同 `taskId` 都保留；同一 `taskId` 的回复、首次回复时间、关闭时间/原因与已回复状态按单调规则合并（`replied` OR、replies 去重合并、最早 repliedAt、已回复优先），不会因后写覆盖先写。锁/读取/写入失败只警告一次并保留内存数据，后续 flush 可重试，不阻塞通知发送。边界：陈旧锁按文件 mtime 判断（默认 10s），极端长时间的持锁写可能被另一实例清理；依赖本地文件系统的原子 rename/独占创建（网络盘或特殊文件系统不保证）；`list` 展示的是本实例最近一次读取/写入合并后的快照，其他实例的新写入需等本实例下次写入或重新加载后才会出现在列表中。
- 页面的“刷新”按钮只是重新请求 Host 的当前内存快照，**不会重新读取磁盘历史文件**；其他插件实例的新写入需等本实例下次写入（会读盘合并）或重启/重新加载插件后才会显示。
- 默认最多保留 500 条（`config.historyMaxEntries`，clamp 50–5000），超出丢弃最旧。文件损坏或读取失败会从空历史启动并只警告一次，不删除原文件。
- 想清空历史：停止/卸载插件后删除该文件即可；旧消息不会回来，之后新的成功发送会重新建立文件。
- 查询路由 `GET /dsh-meow-notify/history?limit=&offset=&type=&reply=&q=`：`limit` 默认 100、最大 500，`offset` 默认 0，`type` 可为逗号分隔的 kind，`reply` 为 `replied` / `unreplied` / `no-reply`；客户端分页固定发送 `limit=20` 与 `offset=(page-1)*20`，服务端按筛选后的 `total` 计算页数。沿用 webServer 默认 owner 鉴权，只读且不返回任何 API Key。

## 排除工作区规则

- 设置面板选择的工作区 ID 存入 MeoW 凭据设置记录；Host 每次发送前读取最新设置并解析 DSH 工作区注册表，保存后立即生效，无需重启。
- 工作区层级由 DSH 工作区的规范化路径推导：每个工作区归属于路径最近的已注册祖先目录。Host 每次匹配时都会把已保存的父工作区 ID 展开为当前整棵子树，因此勾选父级后新注册的子工作区也自动被排除；名称前缀相似但不在父目录下的路径不会误排除。
- 匹配顺序与呼吸灯一致：先看工作区成员关系（`workspace.sessionIds` 包含该会话），再按规范化后的会话 `cwd` 与会话路径/工作区路径匹配；工作区注册表不可用时排除不生效（fail-open，不会影响其他通知规则）。
- 所有发送路径统一过滤：审批/提问提醒、完成/目标通知、`meow_notify` 模型工具、`/meow test` 会话命令。被排除时返回 `reason:'excluded_workspace'`，不调用 MeoW、不打开回复轮询、不占用限频/发送队列、不写历史。
- 设置面板的“发送测试通知”没有会话或工作区上下文，始终只按测试口径发送；已有历史记录不会被重新过滤或删除。

## 限制与边界（v1）

- **目标平台**：只面向鸿蒙手机（HarmonyOS）上的 MeoW 应用；其他平台的 MeoW 版本未经验证、不在适配目标内，也不是通用推送方案。
- 不跨 DSH 重启恢复回复轮询；进程关闭期间的手机回复不保证送达。
- **只有主 Agent 参与通知**：只接受普通 root session；subagent 来源的审批/提问请求、`session/event`（运行/完成）、`goal/changed`、`meow_notify` 工具调用与 `/meow test` 命令全部忽略，不发送、不打开回复任务、不写通知历史；工具/命令返回 `subagent_unsupported`。
- 每个会话同一时刻最多一条等待回复的通知；新通知会关闭并尽力 close 旧 MeoW 任务。用户在 DSH 里自己发新消息（仅 `source.kind === 'user'` 的真实用户输入）时，会取消该会话等待中的回复任务（本插件注入的消息除外）；goal、schedule、subagent-settled、session-auto-resume 等来源不会取消。
- 手机文字不会结束原审批/提问；审批仅通过显式“允许一次”或（不勾选时）`agent_choice` 内的精确拒绝词生效，其他纯文本仅补充。
- MeoW 的回复选项界面始终是多选（App 会显示“请选择，可多选”），公开协议没有单选开关。审批通知现在只提供一个“允许一次”选项：勾选并发送 = 允许一次（可带附言）；不勾选时，`agent_choice` 的 `choice.text` 经 trim、大小写不敏感、去末尾简单标点后若恰为“拒绝”“reject”或“deny”= 拒绝，且不会把该词再注入为附言；不勾选 + 其他文字仅作补充并继续等待。识别仅针对 `agent_choice` 的 `choice.text`；纯文本消息（无 choice）仍只作补充，不变。显式 legacy `selectedOptionIds:['reject']` 仍兼容；同时选 `allow`+`reject`、重复/未知选项或空选择 + 空文字均无效并继续等待；DSH 单选题同样拒绝同时选多项，多选题保持多选。
- MeoW App 的“完成后发送可回复通知”复选框会回传 `notifyOnCompletion`；当前插件**未接入**该标记，勾选不会额外触发完成通知。任务完成通知仍由 DSH `turn/end` 条件与“手机回复规则 → 任务完成”独立控制。
- `meow_notify` 的 `options` 在 MeoW 手机端同样是多选，可能一次返回多个 `selectionLabels`，插件会按返回内容原样注入；tool schema 不变。
- 设置面板的“发送测试通知”只验证送达：使用已保存的设置（未保存的输入不会用于测试），始终发送普通推送（无 `taskId` / `replyOptions` / `Authorization`），不轮询、不接收手机回复，也不再调用 `closeTask`（不存在远端回复任务）；**即使有 DSH 客户端在前台聚焦也仍发送**（显式测试旁路）。若需测试手机回复，请在会话中使用 `/meow test`；它始终允许回复并开启轮询，手机回复注入当前会话后停止轮询，同样不受前台静默影响。
- 关闭手机回复规则后新发起的通知只会普通推送；MeoW 手机端是否仍显示回复入口取决于服务端，**待真机验证**。即使仍显示或返回回复头，插件也不会轮询或接收回复，历史显示“无需回复”。
- 若在通知发送流程中切换手机回复规则，该条通知可能仍按切换前的规则完成（手机可能收到旧的选择/回复提示文案，甚至仍可回复这一条）；后续通知按最新设置发送。
- `enabled=false` 时手机作答/提醒停止；配置缺失时设置面板仍可用。
- 设置写入依赖 DSH `credentials` 服务，设置路由依赖 `webServer` 服务；缺失时通知仍可用兜底配置，保存会报“凭据服务不可用”。
- 完成通知在 `turn/end` 为 error/aborted 等时不发送。
- 电脑端卡片撤回依赖 `req.signal` 可被替换为合并信号；若请求对象不可写，仍会竞速但无法主动撤回卡片。
- 通知历史只保留最近 `historyMaxEntries` 条；不会跨插件重装/文件删除恢复已清空记录，也不提供页面删除/导出/重发（v1 只读查看）。历史记录不阻塞发送：记录或写入失败只警告，不影响通知结果。

## 故障排查

- `/meow status` 看配置来源和是否配置；`未配置` → 在设置面板填写昵称与 API Key 并保存。
- 401：API Key 无效；403：昵称与 Key 不匹配或没有权限；413：内容过长，缩短标题/正文/选项；429：等 `retryAfterSec` 后重试。
- 手机收不到：先确认 MeoW 昵称完全一致、API Key 是 MeoW Agent Key，再用“发送测试通知”。
- 设置面板打不开：确认当前 profile 有 `webServer` 且插件设置路由已注册（默认 owner 鉴权，未登录/非 owner 会被拒绝）。
- 日志中只出现失败类别与 HTTP 状态，不含 API Key；插件不会打印完整消息正文。

## 开发与测试

```sh
node --test test/*.test.mjs
node --check index.js client.js lib/*.js
```

测试使用本地 `node:http` 假 MeoW 服务与 fake ctx/fake credentials，不会调用真实 MeoW。运行时仅使用 Node 内置模块（`engines.node >=22`）；`@deepseek-ai/dsh-tools` 的 `defineTool` 与 `@deepseek-ai/dsh-llm` 的 `createUserMessage` 会在运行时从已安装 DSH 解析，解析不到时使用等价的原始 ToolDefinition 与本地消息工厂。

## MeoW API 来源

按设计时的 MeoW Agent 助手接口实现（对应鸿蒙手机上的 MeoW 应用；其他平台版本未经验证）：

- 推送（允许回复）：`POST {baseUrl}/{encodeURIComponent(nickname)}`，Bearer API Key，JSON 字段 `title, msg, category, taskId, replyOptions?`。
- 普通推送（不允许回复）：同一路径不带 `Authorization`，JSON 仅 `title, msg, category`，不含 `taskId` / `replyOptions`；`buildPushPayload` 在未提供非空 `taskId` 时省略这两个字段。
- 拉取回复：`POST {manageBaseUrl}/agent/replies/pull`，body `{taskId, nickname}`；`200` 消息体 `{messageId, text, expiresAt}`，`204` 空，`410` 已关闭，`429` 带 `Retry-After`。
- 关闭任务：`POST {manageBaseUrl}/agent/tasks/close`，body `{taskId, nickname}`。
- 回复头：`X-MeoW-Reply-Enabled`、`X-MeoW-Reply-Question-Id`（大小写不敏感）；仅在本次 `allowReply:true` 时解析，普通推送即使收到也忽略。
- 选项回复为 `agent_choice` JSON：`{kind, questionId, selectedOptionIds, text, notifyOnCompletion}`，严格校验后才当作结构化选择；否则按文字处理。
- HTTP 请求 15 秒超时，`redirect: 'manual'`，不跟随重定向以免把 `Authorization` 带到异源。

默认推送地址 `https://api.chuckfang.com`，管理端 `https://api.chuckfang.com:12500`。

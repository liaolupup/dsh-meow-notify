# MeoW 通知 · dsh-meow-notify

> **平台说明**：本插件对接的是**鸿蒙手机（HarmonyOS）上的 MeoW 应用**，解决“离开电脑后，手机上收不到 DSH 通知”的痛点。它不是通用推送方案；其他平台的 MeoW 版本未经验证，也不在适配目标内。

DeepSeek Harness（DSH）插件：面向鸿蒙手机上的 MeoW 应用，把 **授权请求、待确认提问、任务完成、目标完成与模型主动通知** 推送到手机，默认支持手机作答/授权（可在设置中关闭），把通知历史、工作区排除与前台静默放在插件页的设置面板里。

![MeoW 通知设置面板（深色主题，示例数据）](docs/screenshots/01-settings-dark.png)

> 截图均为示例数据，展示真实插件界面与 DSH 深/浅色主题；不代表任何真实账号、密钥或历史记录。

## 功能概览

- **自动提醒**：工具授权、待确认提问（含计划审批等）到达时经 MeoW 推送到手机；等待 `debounceMs`（默认 8 秒）期间电脑端已处理或请求取消则不发送。
- **手机作答/授权（默认开启）**：`remoteDecisions` 默认 `true`，且“操作授权”“待确认提问”回复规则默认开启，可在手机上允许一次、拒绝或回答提问。关闭“允许手机直接作答/授权”或对应回复规则后只提醒、不轮询、不接受手机回复；开启时，能访问该 MeoW 设备或通道的人都可以替你作答。
- **任务与模型通知**：完成/目标完成通知默认只推送；`meow_notify` 模型工具可主动发通知，同样受回复规则、限频与去重约束（见下文“模型通知（`meow_notify`）”）。
- **通知标题前缀**：发送时在通知标题前加可配置前缀，默认 `【DSH】`；例如 `MeoW 通知测试` 显示为 `【DSH】 MeoW 通知测试`（前缀与标题之间恰好一个 ASCII 空格）。可在 **插件 → MeoW 通知 → 设置** 自定义或留空；空前缀输出原始标题且不会留下开头空格。审批/提问提醒、完成/目标完成、`meow_notify`、`/meow test` 与设置面板“发送测试通知”均生效（含模型通知与测试通知）；通知历史保存实际发送的带前缀标题。
- **通知历史**：在 **插件 → MeoW 通知 → 设置 → 通知历史** 查看成功发送的记录、回复状态与详情，可筛选、搜索、分页。
- **排除工作区**：按 DSH 工作区树多选，勾选父工作区会排除整个子树（包括之后新注册的子工作区）。
- **前台静默**：默认开启；任意 DSH 客户端可见且聚焦时，普通对话的模型通知与系统通知不发送、不写历史、不消耗额度。由 DSH Schedule 到期提醒启动的 `meow_notify` 与显式测试不受此限制。
- **只通知主 Agent**：子 Agent 的审批/提问、运行/完成、目标完成与工具调用全部忽略。
- **命令**：`/meow status`、`/meow test`、`/meow mute [分钟]`、`/meow unmute`。

完整行为、配置项、安全口径与 v1 边界见 [详细说明（中文）](docs/DETAIL.zh.md) · [English](docs/DETAIL.md)。

## 截图

| 设置面板：深色 | 设置面板：浅色 |
|---|---|
| ![设置面板深色主题（示例数据）](docs/screenshots/01-settings-dark.png) | ![设置面板浅色主题（示例数据）](docs/screenshots/02-settings-light.png) |
| **排除工作区** | **通知历史** |
| ![工作区树多选（示例数据）](docs/screenshots/03-workspace-tree-dark.png) | ![通知历史（示例数据）](docs/screenshots/04-history-dark.png) |

## 安装

要求 DSH `>=0.3.0-rc.5 <0.5.0-0`、Node `>=22`，并需要**鸿蒙手机上的 MeoW 应用**；没有运行时 npm 依赖，也不需要构建。

```sh
# 从 npm 安装到 profile（示例 profile 为 desktop）
dsh plugin --profile desktop add dsh-meow-notify

# 或直接安装本地源码目录
dsh plugin --profile desktop add /path/to/dsh-meow-notify
```

> **发布状态**：`1.0.3` 已发布到 npm（2026-12-29），可直接使用上方 npm 命令安装。

### Plugins → Discover 索引源

在 DSH 中先到 **Plugins → 实验性插件** 启用 **Custom plugin indexes**，再到 **Plugins → Discover → Add index source** 添加：

- 社区市场索引：`https://dshopen.org/index.json`。已提交 dshopen.org [收录申请 #1296](https://github.com/polang233/dsh-plugin-index/issues/1296)，等待维护者审核；收录前添加该索引不会立即出现本插件。
- 本仓库索引：`https://github.com/liaolupup/dsh-meow-notify`。仓库已创建并包含 `index.json`，可直接作为 Git 索引源添加。

## 最少配置步骤

1. 安装并启用插件，打开 **插件 → MeoW 通知 → 设置**（默认是“通知设置”标签）。
2. 填写 **MeoW 昵称**（需与 MeoW 中完全一致）与 **API Key**（MeoW Agent API Key，`mw_` 开头；只写不回显），点击 **保存**。
3. 点击 **发送测试通知**，确认手机收到（默认标题为 `【DSH】 MeoW 通知测试`）。
4. 核对 **允许手机直接作答/授权**（默认开启，只提醒时可关闭）与“手机回复规则”，或到“通知历史”标签页查看成功发送的记录、在“排除工作区”卡片中选择不通知的工作区。

**通知标题前缀**（`titlePrefix`）可在同一“通知”卡片中修改，默认 `【DSH】`；留空则不加前缀（输出原始标题、不会留下开头空格），前缀与标题之间会自动保留一个空格。该设置对所有通知类型（含 `meow_notify` 模型通知与两种测试通知）生效，并同样显示在通知历史中；最多 32 个 UTF-16 单元且不能包含控制字符。

配置保存在本机 DSH 凭据库，无需手工创建密钥文件；环境变量与密钥文件仅作兜底，详见[详细说明](docs/DETAIL.zh.md#安装与配置)。

## 模型通知（`meow_notify`）

`meow_notify` 是本插件注册给**主 Agent** 的工具，用于在“用户可能离开电脑”的节点主动发一条手机通知。你可以在对话里直接要求模型，例如：

> 这件事完成后用 meow_notify 通知我。

模型也可以在适合的节点自行调用；子 Agent 的调用无效（返回 `subagent_unsupported`）。紧急且需要用户立即在 DSH 内确认的问题仍建议使用 `ask_user_question`（插件会按配置自动提醒）。

**参数**

- `title`（必填）：通知标题（实际发送时会加上“通知标题前缀”，默认 `【DSH】`）。
- `message`（必填）：通知正文。
- `expectReply`（可选布尔，默认 `true`）：是否期待手机回复。
- `options`（可选字符串数组，最多 8 个）：手机快捷选项；仅在 `expectReply=true` 且设置已开启“模型通知（meow_notify）”回复规则（`replyPolicy.tool=true`）时才随通知附带，否则按普通推送发送，`options` 会被丢弃、不附带。

只推送、不等待回复：

```json
{"title":"周报已生成","message":"本周周报已生成，请查看。","expectReply":false}
```

带快捷选项、等待手机回复：

```json
{
  "title": "周报已生成",
  "message": "本周周报已生成，请选择下一步。",
  "expectReply": true,
  "options": ["现在查看", "稍后提醒我"]
}
```

**要接收手机回复，必须先开启“模型通知（`meow_notify`）”：插件 → MeoW 通知 → 设置 → 手机回复规则 → 打开“模型通知（meow_notify）”并保存。** 该类默认关闭，所以即使模型传入 `expectReply: true`，默认也只发送普通推送、返回 `replyEnabled: false`、不轮询；开启后，手机上的选项或文字回复会作为用户消息回到原会话。

**返回值**：成功发送时返回 `{sent:true, replyEnabled, ...}`；失败/跳过时通常只有 `{sent:false, reason?, ...}`（不一定含 `replyEnabled`）。

- `sent: true`：已交给 MeoW。
- `replyEnabled`（仅成功发送的返回中可能出现）：`true` 表示本次通知会等待手机回复（需要 `expectReply` 为 true 且“模型通知”回复规则已开启）；`false` 表示不等待回复。
- `sent: false` 时 `reason` 可能是 `foreground`（前台静默跳过）、`excluded_workspace`（工作区被排除）、`rate_limited` / `duplicate`（限频或重复）、`disabled`、`muted`、`not_configured`、`invalid_arguments`、`subagent_unsupported` 等。
- `retryAfterSec`：被限频时建议等待的秒数；`status`：MeoW HTTP 状态（如有）。

**前台静默**默认开启：普通对话中，只要任意 DSH 客户端页面可见且聚焦，`meow_notify` 就会被跳过（`sent:false, reason:'foreground'`），不写通知历史，离开前台后也不补发。要验证或使用，可在设置面板点击 **发送测试通知**，或在会话中使用 `/meow test`（显式测试仍会发送），也可以在设置里暂时关闭 **DSH 在前台时不推送普通对话和系统通知**。由 **DSH Schedule 到期提醒** 启动的自动化回合中的 `meow_notify` 即使聚焦也会发送（豁免），但仍受 `enabled`、静音、限频/去重、全局发送队列、工作区排除与回复规则约束。

**限频与去重**：同一会话约 90 秒最多一次、每小时最多 8 条；相同标题+正文 10 分钟内不重复。请不要用它刷进度。成功发送的模型通知会进入 **插件 → MeoW 通知 → 设置 → 通知历史** 的“模型通知”类型。

更完整的参数、返回值、判定与边界见[详细说明（中文）](docs/DETAIL.zh.md) · [English](docs/DETAIL.md)。

## 隐私与安全

- **API Key 只在本机**：保存在 DSH 凭据库；插件日志不打印 API Key 或完整消息正文，`/meow status` 不显示 Key。
- **通知会经 MeoW 远端接口发送**：推送、回复轮询与关闭任务请求发往 MeoW 接口（默认 `api.chuckfang.com`），通知正文会包含会话标题、问题或选项摘要等；请勿发送不希望离开本机的敏感内容。
- **手机作答有风险**：默认开启（`remoteDecisions: true`，可在设置中关闭）。开启时，能访问该 MeoW 设备或通知通道的人可代你允许一次、拒绝或回答提问；纯文字回复永远不算授权，Observe 模式不接收手机回复。只需提醒时请关闭“允许手机直接作答/授权”或相应回复规则。
- **通知历史只在本机**：`$DSH_HOME/meow-notify-history.json` 包含发出的消息正文与手机回复，不含 API Key/昵称/请求头，请按个人隐私保护；可在停用插件后删除该文件清空。
- **只通知主 Agent**，并支持按工作区树排除整个子树；被排除或被前台静默的发送不调用 MeoW、不写历史。

## 开发与验证

```sh
npm test            # node:test 行为测试 + 打包契约测试
npm run check       # node --check index.js client.js lib/*.js
npm run pack:check  # npm pack --dry-run
npm run market:index  # 根据 package/locale/icon 重新生成 index.json
```

测试使用本地 `node:http` 假 MeoW 服务，不会调用真实 MeoW。发布到 npm、更新索引、创建 GitHub 仓库与社区市场收录流程见 [docs/RELEASING.md](docs/RELEASING.md)。

## 许可证

[MIT](LICENSE) © 2026 leisurexl

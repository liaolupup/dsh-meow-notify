# 发布与维护

## 当前状态

- 包版本为 `1.0.0`；npm 上只有已撤回的 `0.0.1` 占位版本，`1.0.0` 将是首个正式版本。
- 规划的 GitHub 仓库 `https://github.com/liaolupup/dsh-meow-notify` **尚未创建**；社区市场 dshopen.org 的收录申请**尚未提交**。
- 下面的 GitHub 仓库创建、npm 发布与社区市场提交步骤尚未执行，需要维护者在真正发布时手动完成；发布整理本身不自动提交、推送或发布。

## 发布前

1. 更新 `package.json` 的 `version`（已发布版本不可覆盖）。
2. 同步 `package.json` 的 `description`、`keywords` 与 `locale/{zh,en}.json` 的展示元数据、`docs/` 与截图，并保持“面向鸿蒙手机（HarmonyOS）MeoW 应用”的平台定位一致；`docs/RELEASING.md` 中的状态只写真实情况。
3. 更新 `index.json` 前确认其中的 `versions[0].version` 与 `package.json` 一致。
4. 运行检查：

```sh
npm test
npm run check
npm run pack:check   # 等价于 npm pack --dry-run
```

5. 确认 npm 登录状态与官方 registry：

```sh
npm whoami --registry=https://registry.npmjs.org/
```

## 发布到 npm

本机默认 registry 可能是国内镜像，发布时显式指定官方 registry。尚未登录时先登录；发布整理本身不代替维护者发布：

```sh
npm login --registry=https://registry.npmjs.org/
npm whoami --registry=https://registry.npmjs.org/
npm publish --registry=https://registry.npmjs.org/
```

npm 当前要求发布时完成 2FA（security key / passkey）。在真实终端中执行，npm 会打印授权链接并打开浏览器，确认后自动继续发布。TOTP 验证器方式已不再支持新增。

新包首次发布后 registry 可能先出现 `0.0.0-stage` 占位版本并提示 processing；等待 1–3 分钟后用 `--prefer-online` 验证：

```sh
npm view dsh-meow-notify version --registry=https://registry.npmjs.org/ --prefer-online
```

## 更新索引

发布后更新 `index.json` 的版本与发布时间：

```sh
npm run market:index
# 也可指定实际发布时间（Unix 秒）：
PUBLISH_TIMESTAMP=$(date +%s) npm run market:index
# 或：node scripts/make-market-index.mjs --timestamp <unix-seconds>
```

脚本读取本包的 `package.json`、`locale/{zh,en}.json` 与 `icon.svg`，生成 DSH 插件索引 format 1 的 `index.json`：图标 base64 内联、中英标题/描述与 `package.json` 一致，`versions[0]` 写入当前版本、发布时间、`source: {type: 'npm'}` 与 `engines.dsh`。发布新版后重新运行脚本，提交并推送更新后的 `index.json`。

## 创建并推送 GitHub 仓库

规划的仓库地址为 `https://github.com/liaolupup/dsh-meow-notify`，目前尚未创建。真正发布时：

1. 在 GitHub 创建公开仓库 `liaolupup/dsh-meow-notify`（例如 `gh repo create liaolupup/dsh-meow-notify --public --description "MeoW Notifications — DeepSeek Harness plugin"`，也可在网页创建）。
2. 初始化并推送本目录（本目录当前没有 `.git`；以下命令仅在发布时由维护者执行）：

```sh
git init -b main
git add .
git commit -m "Release dsh-meow-notify 1.0.0"
git remote add origin https://github.com/liaolupup/dsh-meow-notify.git
git push -u origin main
```

> `AGENTS.md` 含本机真实路径，已加入 `.gitignore`，请保留在本地、不要提交；`git add .` 会跳过被忽略的它（可用 `git check-ignore -v AGENTS.md` 确认），不要把它加入暂存区。`npm pack` 的文件白名单也不包含它。

3. 确认仓库地址可访问后，再把 `https://github.com/liaolupup/dsh-meow-notify` 作为 DSH 的 Git 索引源。可在 **Plugins → 实验性插件** 启用 **Custom plugin indexes**，再到 **Plugins → Discover → Add index source** 添加。

## 社区插件市场

DSH 官方 Discover 只读取用户自行添加的索引源，当前没有官方集中收录后台。先在 Discover 添加社区市场索引源：

```text
https://dshopen.org/index.json
```

社区开放市场 dshopen.org 的收录申请模板：

- 提交模板：https://github.com/polang233/dsh-plugin-index/issues/new?template=plugin-add.yml

本插件的收录申请**尚未提交**，也**尚未收录**；npm 发布并创建 GitHub 仓库后，按模板提交仓库、npm 包名与版本信息，再以维护者处理结果为准。提交后不要误写为“已提交/已收录”，应以实际 Issue 状态更新本文件。社区市场默认跟随 npm 的 `latest`；发布新版本后可在原 Issue 回复版本号，方便维护者复核；新版本如需「已审查」标签可能需要重新审查。

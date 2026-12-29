import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = name => fs.readFileSync(path.join(ROOT, name), 'utf8')
const exists = name => fs.existsSync(path.join(ROOT, name))
const pkg = JSON.parse(read('package.json'))
const zhMeta = () => JSON.parse(read('locale/zh.json')).meta
const enMeta = () => JSON.parse(read('locale/en.json')).meta
const SCREENSHOTS = [
  'docs/screenshots/01-settings-dark.png',
  'docs/screenshots/02-settings-light.png',
  'docs/screenshots/03-workspace-tree-dark.png',
  'docs/screenshots/04-history-dark.png',
]

test('package is a self-contained public DSH bundle with release metadata and no runtime dependencies', () => {
  assert.equal(pkg.name, 'dsh-meow-notify')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.notEqual(pkg.private, true)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.author, 'leisurexl')
  assert.equal(pkg.repository && pkg.repository.type, 'git')
  assert.equal(pkg.repository && pkg.repository.url, 'git+https://github.com/liaolupup/dsh-meow-notify.git')
  assert.equal(pkg.homepage, 'https://github.com/liaolupup/dsh-meow-notify#readme')
  assert.equal(pkg.bugs && pkg.bugs.url, 'https://github.com/liaolupup/dsh-meow-notify/issues')
  assert.equal(pkg.publishConfig && pkg.publishConfig.access, 'public')
  assert.equal(pkg.engines && pkg.engines.dsh, '>=0.3.0-rc.5 <0.5.0-0')
  assert.equal(pkg.engines && pkg.engines.node, '>=22')

  for (const keyword of ['deepseek-harness', 'dsh', 'dsh-plugin', 'notification', '通知', 'harmonyos', 'harmonyos-phone', 'hmos', '鸿蒙', '鸿蒙手机', '鸿蒙通知']) {
    assert.ok(pkg.keywords.includes(keyword), `keywords must include ${keyword}`)
  }
  assert.ok(pkg.keywords.some(keyword => /[\u4e00-\u9fff]/.test(keyword)), 'Chinese keywords are present')
  assert.ok(pkg.description.includes('HarmonyOS'), 'package description names the target platform')

  assert.equal(pkg.dependencies, undefined)
  assert.equal(pkg.devDependencies, undefined)
  assert.equal(pkg.peerDependencies, undefined)
  assert.equal(pkg.optionalDependencies, undefined)

  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./package.json'], './package.json')

  const requiredFiles = ['index.js', 'client.js', 'lib', 'cordis.patch.yml', 'locale', 'README.md', 'icon.svg', 'LICENSE', 'docs', 'index.json', 'scripts']
  for (const entry of requiredFiles) {
    assert.ok(pkg.files.includes(entry), `files must include ${entry}`)
  }
  assert.ok(pkg.files.includes('lib'), 'files must ship the runtime lib directory')
  for (const entry of pkg.files) {
    assert.ok(requiredFiles.includes(entry), `unexpected files entry ${entry}`)
    assert.ok(exists(entry), `files entry must exist: ${entry}`)
  }
  assert.equal(pkg.files.includes('AGENTS.md'), false, 'local agent instructions must never ship in the npm package')
  assert.equal(pkg.scripts.test, 'node --test test/*.test.mjs')
  assert.equal(pkg.scripts.check, 'node --check index.js client.js lib/*.js')
  assert.equal(pkg.scripts['pack:check'], 'npm pack --dry-run')
  assert.equal(pkg.scripts['market:index'], 'node scripts/make-market-index.mjs')

  assert.equal(pkg.dsh.manifestVersion, 1)
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert.deepEqual(pkg.dsh.client.inject, [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-plugin-manager',
    '@deepseek-ai/dsh-client-ui-workspace',
  ])

  const license = read('LICENSE')
  assert.ok(license.startsWith('MIT License'))
  assert.ok(license.includes('Copyright (c) 2026 leisurexl'))
  assert.ok(license.includes('Permission is hereby granted'))

  const patch = read('cordis.patch.yml')
  assert.ok(patch.includes('- insert:'))
  assert.ok(patch.includes('id: dsh-meow-notify'))
  assert.ok(patch.includes('name: dsh-meow-notify'))
  assert.ok(!patch.includes('config:'))

  const gitignore = read('.gitignore')
  for (const entry of ['node_modules/', 'AGENTS.md', '.DS_Store', '*.tgz', 'npm-debug.log*', 'coverage/', '.npmrc', '.env', '.env.*', '.plugin-market-cache/']) {
    assert.ok(gitignore.includes(entry), `.gitignore must include ${entry}`)
  }
  assert.ok(gitignore.split(/\r?\n/).includes('AGENTS.md'), 'AGENTS.md must be ignored on its own line')

  const ci = read('.github/workflows/ci.yml')
  assert.ok(ci.includes('node-version: 22'))
  assert.ok(ci.includes('npm test'))
  assert.ok(ci.includes('npm run check'))
  assert.ok(ci.includes('npm pack --dry-run'))
})

test('host entry, locale metadata, detail documents, icon, README, and release docs satisfy the published contract', async () => {
  const host = await import('../index.js')
  assert.equal(host.name, 'dsh-meow-notify')
  assert.equal(typeof host.apply, 'function')

  const zh = zhMeta()
  const en = enMeta()
  assert.equal(zh.title, 'MeoW 通知')
  assert.ok(en.title.includes('MeoW'))
  assert.equal(zh.detail, 'docs/DETAIL.zh.md')
  assert.equal(en.detail, 'docs/DETAIL.md')
  for (const [name, meta, needles] of [
    ['zh', zh, ['MeoW', '设置', '通知历史', 'API Key', '子 Agent', '工作区', '鸿蒙手机', 'HarmonyOS', 'MeoW 应用', '其他平台', '未经验证']],
    ['en', en, ['MeoW', 'Settings', 'Notification history', 'API key', 'subagent', 'workspace', 'HarmonyOS', '鸿蒙手机', 'MeoW app', 'other platforms', 'not verified']],
  ]) {
    assert.ok(meta.description.length >= 120, `${name} description should be a complete market blurb`)
    assert.ok(exists(meta.detail), `${name} detail document must exist`)
    const detail = read(meta.detail)
    assert.ok(detail.length > 500, `${name} detail document must be non-trivial`)
    assert.ok(detail.includes('remoteDecisions'), `${name} detail must document the remote decision guard`)
    assert.ok(detail.includes('API Key') || detail.includes('API key'), `${name} detail must document API key handling`)
    for (const needle of needles) {
      assert.ok(meta.description.includes(needle), `${name} description must mention ${needle}`)
    }
  }
  assert.ok(read('docs/DETAIL.zh.md').includes('主 Agent'))
  assert.ok(read('docs/DETAIL.md').includes('subagent'))
  const zhDetail = read('docs/DETAIL.zh.md')
  const enDetail = read('docs/DETAIL.md')
  for (const needle of [
    '平台范围', '鸿蒙手机（HarmonyOS）上的 MeoW 应用', '## 模型通知（`meow_notify`）',
    'subagent_unsupported', 'expectReply', 'replyEnabled', 'rate_limited', 'foreground',
    '"title":"周报已生成"', 'DSH Schedule 到期提醒', '约 90 秒', '每小时最多 8 条', '10 分钟内不重复',
    'titlePrefix', '【DSH】 MeoW 通知测试',
  ]) {
    assert.ok(zhDetail.includes(needle), `Chinese detail must include ${needle}`)
  }
  for (const needle of [
    'Platform scope', 'MeoW app on HarmonyOS phones', '## Sending model notifications (`meow_notify`)',
    'subagent_unsupported', 'expectReply', 'replyEnabled', 'rate_limited', 'foreground',
    '"title":"Weekly report is ready"', 'DSH Schedule due-reminder exemption', '90 seconds', 'at most 8 per hour', 'within 10 minutes',
    'titlePrefix', '【DSH】 MeoW 通知测试',
  ]) {
    assert.ok(enDetail.includes(needle), `English detail must include ${needle}`)
  }
  for (const [name, detail] of [['zh', zhDetail], ['en', enDetail]]) {
    assert.equal(detail.includes('Host-only'), false, `${name} detail must not call the plugin Host-only`)
    assert.equal(detail.includes('不阻塞当前回合'), false, `${name} detail must not claim a non-blocking send`)
    assert.equal(detail.includes('does not block the current turn'), false, `${name} detail must not claim a non-blocking send`)
  }
  assert.ok(zhDetail.includes('Host 通知服务与 Web 设置面板'))
  assert.ok(enDetail.includes('Host notification service and a Web plugin settings client'))
  assert.ok(zhDetail.includes('最终标题清理后'), 'Chinese detail must state the accurate prefix combination point')
  assert.ok(enDetail.includes('after the final title cleanup'), 'English detail must state the accurate prefix combination point')
  assert.equal(zhDetail.includes('最多 32 个字符'), false)
  assert.equal(enDetail.includes('32-character limit'), false)
  assert.ok(zhDetail.includes('不会等待手机回复') && zhDetail.includes('15 秒'))
  assert.ok(enDetail.includes('does not wait for a phone reply') && enDetail.includes('15 seconds'))
  assert.ok(zhDetail.includes('replyPolicy.tool=true') && enDetail.includes('replyPolicy.tool=true'))
  assert.equal(read('index.js').includes('Host-only'), false)
  assert.ok(read('index.js').includes('Host notification service and a Web settings client'))

  const icon = read('icon.svg')
  assert.ok(icon.trimStart().startsWith('<svg'))
  assert.ok(icon.includes('xmlns="http://www.w3.org/2000/svg"'))
  assert.ok(icon.includes('viewBox="0 0 36 36"'))
  assert.ok(!/<script|<foreignObject|<style|<image|\son[a-z]+\s*=|xlink:href/i.test(icon))
  assert.ok(!/https?:\/\//.test(icon.replace('http://www.w3.org/2000/svg', '')), 'icon must not load remote resources')
  assert.ok(Buffer.byteLength(icon, 'utf8') < 256 * 1024)

  const readme = read('README.md')
  assert.ok(readme.includes('# MeoW 通知'))
  assert.ok(readme.includes('插件 → MeoW 通知 → 设置'))
  assert.ok(readme.includes('dsh plugin --profile desktop add dsh-meow-notify'))
  assert.ok(readme.includes('dsh plugin --profile desktop add /path/to/dsh-meow-notify'))
  assert.ok(readme.includes('https://dshopen.org/index.json'))
  assert.ok(readme.includes('https://github.com/liaolupup/dsh-meow-notify'))
  assert.ok(readme.includes('Plugins → Discover'))
  assert.ok(readme.includes('1.0.3` 已发布到 npm'))
  assert.ok(readme.includes('收录申请 #1296'))
  assert.ok(readme.includes('可直接作为 Git 索引源添加'))
  assert.ok(readme.includes('示例数据'))
  assert.ok(readme.includes('docs/DETAIL.zh.md'))
  assert.ok(readme.includes('docs/DETAIL.md'))
  assert.ok(readme.includes('docs/RELEASING.md'))
  assert.ok(readme.includes('npm test'))
  assert.ok(readme.includes('npm run check'))
  assert.ok(readme.includes('npm pack --dry-run'))
  assert.ok(readme.includes('MIT'))
  for (const needle of [
    '平台说明', '鸿蒙手机（HarmonyOS）上的 MeoW 应用', '不是通用推送', '其他平台的 MeoW 版本未经验证',
    '## 模型通知（`meow_notify`）', '这件事完成后用 meow_notify 通知我', 'ask_user_question',
    '`title`（必填）', '`message`（必填）', '`expectReply`', '`options`', '最多 8 个',
    '"title":"周报已生成"', '手机回复规则', 'replyEnabled', 'foreground', 'excluded_workspace',
    'rate_limited', '`retryAfterSec`', '`status`', 'DSH Schedule 到期提醒', '/meow test', '约 90 秒',
    '每小时最多 8 条', '10 分钟内不重复', '通知历史',
    '成功发送时返回 `{sent:true, replyEnabled, ...}`', '失败/跳过时通常只有 `{sent:false, reason?, ...}`', 'replyPolicy.tool=true',
    '通知标题前缀', '`titlePrefix`', '【DSH】 MeoW 通知测试', '留空',
    '最多 32 个 UTF-16 单元',
  ]) {
    assert.ok(readme.includes(needle), `README must include ${needle}`)
  }
  assert.equal(readme.includes('最多 32 个字符'), false)

  const screenshots = [...new Set([...readme.matchAll(/docs\/screenshots\/[A-Za-z0-9._/-]+\.png/g)].map(match => match[0]))]
  for (const screenshot of SCREENSHOTS) {
    assert.ok(screenshots.includes(screenshot), `README must reference ${screenshot}`)
  }
  for (const screenshot of screenshots) {
    assert.ok(exists(screenshot), `${screenshot} must exist`)
    const image = fs.readFileSync(path.join(ROOT, screenshot))
    assert.ok(image.length > 8, `${screenshot} must not be empty`)
    assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${screenshot} must have a PNG signature`)
  }

  const releasing = read('docs/RELEASING.md')
  for (const needle of [
    'npm login',
    'npm publish --registry=https://registry.npmjs.org/',
    '2FA',
    'npm view dsh-meow-notify version --registry=https://registry.npmjs.org/ --prefer-online',
    'npm run market:index',
    'git push origin main',
    'https://github.com/liaolupup/dsh-meow-notify',
    'Plugins → Discover',
    'Add index source',
    'https://dshopen.org/index.json',
    'https://github.com/polang233/dsh-plugin-index/issues/new?template=plugin-add.yml',
    '已创建公开仓库',
    '收录申请已提交',
    'issues/1296',
    'AGENTS.md',
    '保留在本地',
    'git check-ignore -v AGENTS.md',
  ]) {
    assert.ok(releasing.includes(needle), `RELEASING.md must include ${needle}`)
  }
  assert.ok(releasing.includes('尚未收录'), 'RELEASING must not claim the community market has already listed the plugin')
  assert.ok(releasing.includes('`1.0.3`'), 'RELEASING current status must name the new version')
  assert.ok(releasing.includes('`1.0.0`'), 'RELEASING keeps the previously published version fact')
})

test('market index is format 1 and mirrors package, locale, and icon metadata without local paths', () => {
  const index = JSON.parse(read('index.json'))
  assert.equal(index.format, 1)
  assert.deepEqual(index.title, { en: 'MeoW Notifications', zh: 'MeoW 通知' })
  assert.equal(typeof index.description.en, 'string')
  assert.equal(typeof index.description.zh, 'string')
  assert.ok(index.description.en.length > 0 && index.description.zh.length > 0)
  assert.ok(index.description.zh.includes('鸿蒙') && index.description.zh.includes('HarmonyOS'))
  assert.ok(index.description.en.includes('HarmonyOS') && index.description.en.toLowerCase().includes('other-platform meow'))
  assert.equal(index.plugins.length, 1)
  const plugin = index.plugins[0]
  assert.equal(plugin.name, pkg.name)
  assert.equal(plugin.author, pkg.author)
  assert.equal(plugin.homepage, pkg.homepage)
  assert.deepEqual(plugin.repository, { url: 'https://github.com/liaolupup/dsh-meow-notify' })
  assert.deepEqual(plugin.metadata && plugin.metadata.keywords, pkg.keywords)
  for (const keyword of ['harmonyos', 'hmos', '鸿蒙', '鸿蒙手机']) {
    assert.ok(plugin.metadata.keywords.includes(keyword), `market keywords must include ${keyword}`)
  }
  assert.equal(plugin.title.zh, zhMeta().title)
  assert.equal(plugin.title.en, enMeta().title)
  assert.equal(plugin.description.zh, zhMeta().description)
  assert.equal(plugin.description.en, enMeta().description)
  assert.ok(plugin.description.zh.includes('鸿蒙') && plugin.description.en.includes('HarmonyOS'))
  assert.ok(plugin.icon.startsWith('data:image/svg+xml;base64,'))
  const decoded = Buffer.from(plugin.icon.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8')
  assert.equal(decoded, read('icon.svg'))
  assert.equal(plugin.versions.length, 1)
  const version = plugin.versions[0]
  assert.equal(version.version, pkg.version)
  assert.ok(Number.isInteger(version.publishTimestamp) && version.publishTimestamp > 0)
  assert.deepEqual(version.source, { type: 'npm' })
  assert.equal(version.engines.dsh, pkg.engines.dsh)

  const serialized = JSON.stringify(index)
  assert.equal(serialized.includes('/Users/'), false)
  assert.equal(serialized.includes('/home/'), false)
  assert.equal(serialized.includes('file://'), false)
  assert.equal(serialized.includes('mw_'), false)
  assert.equal(serialized.includes(os.homedir()), false)
})

test('make-market-index reproduces the committed index and honours argument and env timestamps', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-meow-notify-market-index-'))
  const run = (args = [], extraEnv = {}) => spawnSync(
    process.execPath,
    ['scripts/make-market-index.mjs', ...args],
    { cwd: temp, encoding: 'utf8', env: { ...process.env, ...extraEnv } },
  )
  try {
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(temp, 'package.json'))
    fs.copyFileSync(path.join(ROOT, 'icon.svg'), path.join(temp, 'icon.svg'))
    fs.cpSync(path.join(ROOT, 'locale'), path.join(temp, 'locale'), { recursive: true })
    fs.cpSync(path.join(ROOT, 'scripts'), path.join(temp, 'scripts'), { recursive: true })
    const committed = JSON.parse(read('index.json'))
    const readGenerated = () => JSON.parse(fs.readFileSync(path.join(temp, 'index.json'), 'utf8'))

    const fromArg = run(['--timestamp', String(committed.plugins[0].versions[0].publishTimestamp)])
    assert.equal(fromArg.status, 0, fromArg.stderr)
    assert.deepEqual(readGenerated(), committed)

    const envTimestamp = committed.plugins[0].versions[0].publishTimestamp + 1
    const fromEnv = run([], { PUBLISH_TIMESTAMP: String(envTimestamp) })
    assert.equal(fromEnv.status, 0, fromEnv.stderr)
    const envIndex = readGenerated()
    assert.equal(envIndex.plugins[0].versions[0].publishTimestamp, envTimestamp)
    assert.deepEqual({ ...envIndex.plugins[0].versions[0], publishTimestamp: 0 },
      { ...committed.plugins[0].versions[0], publishTimestamp: 0 })

    const argTimestamp = envTimestamp + 10
    const argWins = run(['--timestamp', String(argTimestamp)], { PUBLISH_TIMESTAMP: String(envTimestamp) })
    assert.equal(argWins.status, 0, argWins.stderr)
    assert.equal(readGenerated().plugins[0].versions[0].publishTimestamp, argTimestamp)

    const invalid = run(['--timestamp', 'not-a-number'])
    assert.notEqual(invalid.status, 0)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

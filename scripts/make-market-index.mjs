#!/usr/bin/env node
// Build the format-1 DSH plugin market index for this package.
// Usage: node scripts/make-market-index.mjs [--timestamp <unix-seconds>]
// The timestamp can also be supplied through the PUBLISH_TIMESTAMP env var.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const args = process.argv.slice(2)
const tIndex = args.indexOf('--timestamp')
const rawTimestamp = tIndex >= 0 && args[tIndex + 1]
  ? args[tIndex + 1]
  : process.env.PUBLISH_TIMESTAMP
const timestamp = rawTimestamp === undefined || rawTimestamp === ''
  ? Math.floor(Date.now() / 1000)
  : Number(rawTimestamp)
if (!Number.isInteger(timestamp) || timestamp <= 0) throw new Error('invalid publish timestamp')
const icon = 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(root, 'icon.svg')).toString('base64')
const zh = JSON.parse(fs.readFileSync(path.join(root, 'locale/zh.json'), 'utf8')).meta
const en = JSON.parse(fs.readFileSync(path.join(root, 'locale/en.json'), 'utf8')).meta
const plugin = {
  name: pkg.name,
  title: { en: en.title, zh: zh.title },
  description: { en: en.description, zh: zh.description },
  icon,
  author: pkg.author,
  ...(Array.isArray(pkg.keywords) && pkg.keywords.length > 0
    ? { metadata: { keywords: pkg.keywords } }
    : {}),
  ...(pkg.homepage ? { homepage: pkg.homepage } : {}),
  ...(pkg.repository && typeof pkg.repository === 'object' && pkg.repository.url
    ? { repository: { url: String(pkg.repository.url).replace(/^git\+/, '').replace(/\.git$/, '') } }
    : {}),
  versions: [{
    version: pkg.version,
    publishTimestamp: timestamp,
    source: { type: 'npm' },
    engines: { dsh: pkg.engines.dsh },
  }],
}
const index = {
  format: 1,
  title: { en: 'MeoW Notifications', zh: 'MeoW 通知' },
  description: {
    en: 'MeoW Notifications — a DeepSeek Harness plugin for the MeoW app on HarmonyOS phones: pushes approvals, questions, and task updates to your phone through MeoW. Other-platform MeoW versions are not verified or supported targets.',
    zh: 'MeoW 通知：面向鸿蒙手机（HarmonyOS）上 MeoW 应用的 DeepSeek Harness 插件，通过 MeoW 推送授权、提问与任务动态；其他平台 MeoW 版本未经验证，不在适配目标内。',
  },
  plugins: [plugin],
}
fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify(index, null, 2) + '\n')
console.log('wrote index.json for', pkg.name + '@' + pkg.version, 'timestamp', timestamp)

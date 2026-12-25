/**
 * dsh-meow-notify — Client half.
 *
 * A settings page under Settings → MeoW notifications. It only talks to the
 * Host plugin's owner-authenticated routes; it never reads or writes the DSH
 * credentials service directly. Only React from the browser module table and
 * `--dsw-alias-*` theme tokens are used.
 */
window.__ModuleLoader__.load({
  id: 'dsh-meow-notify',
  factory(require) {
    'use strict'
    const React = require('react')
    const h = React.createElement
    const useMeowLayoutEffect = typeof React.useLayoutEffect === 'function'
      ? React.useLayoutEffect
      : React.useEffect

    const NS = 'dsh-meow-notify'
    const ROUTES = {
      config: '/dsh-meow-notify/config',
      test: '/dsh-meow-notify/test',
      history: '/dsh-meow-notify/history',
      presence: '/dsh-meow-notify/presence',
    }
    const REPLY_POLICY_KEYS = ['approval', 'question', 'completion', 'goal', 'tool']
    const DEFAULT_REPLY_POLICY = {
      approval: true,
      question: true,
      completion: false,
      goal: false,
      tool: false,
    }
    const DEFAULT_TITLE_PREFIX = '【DSH】'
    const TITLE_PREFIX_MAX_UNITS = 32

    function normalizeReplyPolicy(value) {
      const input = value && typeof value === 'object' ? value : {}
      const result = {}
      for (let i = 0; i < REPLY_POLICY_KEYS.length; i++) {
        const key = REPLY_POLICY_KEYS[i]
        result[key] = typeof input[key] === 'boolean' ? input[key] : DEFAULT_REPLY_POLICY[key]
      }
      return result
    }

    const meowWorkspacesSelector = function (state) { return state }
    function meowFormat(t, key, values) {
      const template = typeof t === 'function' ? t(key) : key
      return String(template).replace(/\{(\w+)\}/g, function (match, name) {
        return values && Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match
      })
    }

    function meowText(value) {
      return typeof value === 'string' ? value.trim() : ''
    }

    function meowBasename(value) {
      const text = meowText(value)
      if (text.length === 0) return ''
      const parts = text.split(/[\\/]+/).filter(Boolean)
      return parts.length > 0 ? parts[parts.length - 1] : ''
    }

    function meowFolderPath(value) {
      const raw = meowText(value)
      if (!raw) return ''
      const windows = /^[A-Za-z]:[/\\]/.test(raw) || raw.startsWith('\\\\')
      const normalized = windows ? raw.replace(/\\/g, '/') : raw
      return normalized.replace(/\/+$/, '') || normalized
    }

    function normalizeMeowExcludedWorkspaces(value) {
      const list = Array.isArray(value) ? value : []
      const seen = new Set()
      const normalized = []
      for (const entry of list) {
        if (typeof entry !== 'string') continue
        const id = entry.trim()
        if (!id || seen.has(id)) continue
        seen.add(id)
        normalized.push(id)
      }
      return normalized
    }

    /**
     * Mirror DSH's workspace tree: nest each workspace under its nearest
     * registered ancestor directory. WorkspaceView has no parent field, so the
     * hierarchy is derived from normalized paths and returned depth-first.
     */
    function meowWorkspaceOutline(workspaces) {
      const list = []
      const seenIds = new Set()
      for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
        if (!workspace || typeof workspace !== 'object') continue
        const workspaceId = meowText(workspace.workspaceId) || meowText(workspace.id)
        if (!workspaceId || seenIds.has(workspaceId)) continue
        seenIds.add(workspaceId)
        list.push({
          workspace: workspace,
          workspaceId: workspaceId,
          path: meowFolderPath(workspace.path),
          hasPath: Boolean(meowText(workspace.path)),
        })
      }
      const pathOwners = new Map()
      for (const node of list) {
        if (node.hasPath) pathOwners.set(node.path, node.workspaceId)
      }
      const parentById = new Map()
      const childrenById = new Map()
      const workspaceById = new Map()
      for (const node of list) {
        workspaceById.set(node.workspaceId, node.workspace)
        let parentId
        if (node.hasPath) {
          let ownerPath
          let ownerLength = -1
          for (const candidate of list) {
            if (!candidate.hasPath) continue
            if (candidate.path === node.path) continue
            if (candidate.path.length <= ownerLength) continue
            const prefix = candidate.path === '/' ? '/' : candidate.path + '/'
            if (!node.path.startsWith(prefix)) continue
            ownerPath = candidate.path
            ownerLength = candidate.path.length
          }
          if (ownerPath !== undefined) parentId = pathOwners.get(ownerPath)
        }
        parentById.set(node.workspaceId, parentId)
        if (parentId !== undefined) {
          const siblings = childrenById.get(parentId)
          if (siblings) siblings.push(node.workspaceId)
          else childrenById.set(parentId, [node.workspaceId])
        }
      }
      const entries = []
      const visit = function (workspaceId, depth) {
        entries.push({
          workspace: workspaceById.get(workspaceId),
          workspaceId: workspaceId,
          depth: depth,
          parentId: parentById.get(workspaceId),
        })
        for (const childId of childrenById.get(workspaceId) || []) visit(childId, depth + 1)
      }
      for (const node of list) {
        if (parentById.get(node.workspaceId) === undefined) visit(node.workspaceId, 0)
      }
      return { entries, parentById, childrenById }
    }

    function meowExcludedWorkspaceSet(excludedWorkspaces, workspaces) {
      const excluded = new Set(normalizeMeowExcludedWorkspaces(excludedWorkspaces))
      if (excluded.size === 0) return excluded
      const outline = meowWorkspaceOutline(workspaces)
      for (const entry of outline.entries) {
        if (excluded.has(entry.workspaceId)) continue
        let parentId = entry.parentId
        while (parentId !== undefined) {
          if (excluded.has(parentId)) {
            excluded.add(entry.workspaceId)
            break
          }
          parentId = outline.parentById.get(parentId)
        }
      }
      return excluded
    }

    /**
     * Checking a parent replaces its descendant picks with the parent (whole
     * subtree); unchecking clears the whole subtree. Children inherited from
     * an excluded ancestor cannot be toggled separately.
     */
    function meowToggleExcludedWorkspace(excludedWorkspaces, workspaceId, workspaces) {
      const current = normalizeMeowExcludedWorkspaces(excludedWorkspaces)
      const id = meowText(workspaceId)
      if (!id) return current
      const outline = meowWorkspaceOutline(workspaces)
      if (!outline.parentById.has(id)) return current
      let parentId = outline.parentById.get(id)
      while (parentId !== undefined) {
        if (current.indexOf(parentId) >= 0) return current
        parentId = outline.parentById.get(parentId)
      }
      const subtree = new Set()
      const collect = function (currentId) {
        subtree.add(currentId)
        for (const childId of outline.childrenById.get(currentId) || []) collect(childId)
      }
      collect(id)
      const next = current.filter(function (entry) { return !subtree.has(entry) })
      if (current.indexOf(id) < 0) next.push(id)
      return normalizeMeowExcludedWorkspaces(next)
    }

    const PRESENCE_HEARTBEAT_MS = 10_000
    const PRESENCE_CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

    function presenceClientId() {
      // A fresh id per page load keeps copied tabs (which inherit
      // sessionStorage) from sharing presence and cancelling each other.
      let id = ''
      try {
        const cryptoApi = typeof crypto !== 'undefined'
          ? crypto
          : (typeof window !== 'undefined' ? window.crypto : undefined)
        if (cryptoApi && typeof cryptoApi.randomUUID === 'function') id = cryptoApi.randomUUID()
      } catch {
        id = ''
      }
      if (!id || !PRESENCE_CLIENT_ID_PATTERN.test(id)) {
        id = 'dsh-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12)
      }
      return id
    }

    /**
     * Report this tab's "visible and focused" state to the Host. Best effort:
     * no DOM/fetch in VM tests means a safe no-op; all errors are swallowed.
     */
    function installPresenceReporter() {
      if (typeof document === 'undefined' || typeof window === 'undefined') return undefined
      const fetchImpl = typeof fetch === 'function'
        ? fetch
        : (typeof window.fetch === 'function' ? window.fetch.bind(window) : null)
      if (typeof fetchImpl !== 'function') return undefined
      if (typeof window.addEventListener !== 'function' || typeof document.addEventListener !== 'function') return undefined

      const clientId = presenceClientId()
      let stopped = false
      let lastReported = null
      let intervalId = null

      const isFocused = () => {
        try {
          return document.visibilityState === 'visible' && document.hasFocus() === true
        } catch {
          return false
        }
      }
      const postPresence = (focused, keepalive) => {
        try {
          const pending = fetchImpl(ROUTES.presence, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ clientId, focused: focused === true }),
            keepalive: keepalive === true,
          })
          if (pending && typeof pending.catch === 'function') pending.catch(function () {})
        } catch {
          // Presence reporting must never break the client UI.
        }
      }
      const onChange = () => {
        if (stopped) return
        const focused = isFocused()
        if (focused || lastReported !== focused) {
          lastReported = focused
          postPresence(focused, false)
        }
      }
      const onPageHide = () => {
        if (stopped) return
        lastReported = false
        postPresence(false, true)
      }
      const heartbeat = () => {
        if (stopped) return
        const focused = isFocused()
        if (focused) {
          lastReported = true
          postPresence(true, false)
        } else if (lastReported === true) {
          lastReported = false
          postPresence(false, false)
        }
      }
      const listeners = [
        [window, 'focus', onChange],
        [window, 'blur', onChange],
        [document, 'visibilitychange', onChange],
        [window, 'pageshow', onChange],
        [window, 'pagehide', onPageHide],
      ]
      for (const [target, event, listener] of listeners) target.addEventListener(event, listener)

      const initialFocused = isFocused()
      lastReported = initialFocused
      postPresence(initialFocused, false)
      intervalId = typeof setInterval === 'function' ? setInterval(heartbeat, PRESENCE_HEARTBEAT_MS) : null

      let cleaned = false
      return function cleanupPresenceReporter() {
        if (cleaned) return
        cleaned = true
        stopped = true
        for (const [target, event, listener] of listeners) {
          try {
            target.removeEventListener?.(event, listener)
          } catch {
            // ignore
          }
        }
        if (intervalId !== null) {
          try {
            clearInterval(intervalId)
          } catch {
            // ignore
          }
          intervalId = null
        }
        lastReported = false
        postPresence(false, true)
      }
    }

    const DICTS =     {
      "zh": {
        "nav": "MeoW 通知",
        "title": "MeoW 通知",
        "loading": "加载中…",
        "loadError": "读取设置失败：",
        "retry": "重试",
        "group.notifications": "通知",
        "enabled": "启用通知",
        "suppressWhenFocused": "DSH 在前台时不推送普通对话和系统通知",
        "titlePrefix": "通知标题前缀",
        "titlePrefix.placeholder": "默认 【DSH】",
        "titlePrefix.hint": "默认 【DSH】；留空则不加前缀（标题前不会留下空格）。前缀与标题之间会自动加一个空格，最多 32 个 UTF-16 单元。",
        "nickname": "MeoW 昵称",
        "nickname.placeholder": "与 MeoW 中接收通知的昵称一致",
        "apiKey": "API Key",
        "apiKey.placeholder": "粘贴 MeoW Agent API Key（mw_ 开头）",
        "apiKey.configured": "已配置，留空保持不变",
        "apiKey.missing": "尚未配置",
        "clearKey": "清除",
        "clearKeyConfirm": "再次点击确认清除",
        "cancel": "取消",
        "group.remote": "手机作答与回复",
        "remoteDecisions": "允许手机直接作答/授权",
        "remote.warning": "开启后，能访问该 MeoW 设备的人可替你作答或授权。",
        "group.replyPolicy": "手机回复规则",
        "replyPolicy.approval": "操作授权",
        "replyPolicy.question": "待确认提问",
        "replyPolicy.completion": "任务完成",
        "replyPolicy.goal": "目标完成",
        "replyPolicy.tool": "模型通知（meow_notify）",
        "replyPolicy.remoteRequired": "操作授权与待确认提问需先开启“允许手机直接作答/授权”。",
        "save": "保存",
        "saving": "正在保存…",
        "test": "发送测试通知",
        "testing": "正在发送…",
        "saved": "已保存",
        "noChanges": "没有更改",
        "test.sent": "测试通知已发送。",
        "error.generic": "操作失败，请重试。",
        "error.network": "无法连接服务，请重试。",
        "error.http": "请求失败，请重试。",
        "history.nav": "通知历史",
        "history.title": "通知历史",
        "tab.settings": "通知设置",
        "tab.listLabel": "MeoW 通知页面",
        "exclude.label": "排除工作区",
        "exclude.description": "排除某个工作区会同时排除它的子工作区；这些会话不会发送 MeoW 通知，也不会写入通知历史；保存后生效。",
        "exclude.placeholder": "选择要排除的工作区",
        "exclude.selected": "已排除 {count} 个工作区",
        "exclude.clear": "清除",
        "exclude.empty": "暂无可排除的工作区",
        "history.loading": "加载中…",
        "history.loadError": "读取失败。",
        "history.retry": "重试",
        "history.refresh": "刷新",
        "history.pagePrev": "上一页",
        "history.pageNext": "下一页",
        "history.pageLabel": "分页",
        "history.pageNumberPrefix": "第 ",
        "history.pageNumberSuffix": " 页",
        "history.pageStatusPrefix": "第 ",
        "history.pageStatusMiddle": " / ",
        "history.pageStatusSuffix": " 页",
        "history.searchLabel": "搜索",
        "history.searchPlaceholder": "搜索消息、工作空间…",
        "history.filter.type": "消息类型",
        "history.filter.reply": "回复状态",
        "history.filter.allTypes": "全部类型",
        "history.filter.allReplies": "全部回复状态",
        "history.filter.replied": "已回复",
        "history.filter.unreplied": "未回复",
        "history.filter.noReply": "无需回复",
        "history.totalPrefix": "共 ",
        "history.totalSuffix": " 条",
        "history.empty": "暂无通知记录",
        "history.kind.approval": "操作授权",
        "history.kind.question": "待确认提问",
        "history.kind.completion": "任务完成",
        "history.kind.goal": "目标完成",
        "history.kind.tool": "模型通知",
        "history.kind.test-command": "会话测试",
        "history.kind.test-page": "设置页测试",
        "history.kind.unknown": "其他",
        "history.col.time": "时间",
        "history.col.type": "类型",
        "history.col.message": "消息",
        "history.col.reply": "回复",
        "history.col.workspace": "工作空间/会话",
        "history.col.actions": "展开",
        "history.reply.replied": "已回复",
        "history.reply.waiting": "等待中",
        "history.reply.expired": "已超时",
        "history.reply.cancelled": "已取消",
        "history.reply.replaced": "已替换",
        "history.reply.no-reply": "无需回复",
        "history.details": "展开",
        "history.collapse": "收起",
        "history.yes": "是",
        "history.no": "否",
        "history.status.sent": "已发送",
        "history.status.replied": "已回复",
        "history.status.expired": "已超时",
        "history.status.closed": "已关闭",
        "history.status.replaced": "已替换",
        "history.status.cancelled": "已取消",
        "history.status.unknown": "未知",
        "history.field.title": "标题",
        "history.field.message": "正文",
        "history.field.type": "类型",
        "history.field.status": "状态",
        "history.field.sentAt": "发送",
        "history.field.repliedAt": "首次回复",
        "history.field.closedAt": "关闭",
        "history.field.closeReason": "关闭原因",
        "history.field.replyEnabled": "已启用回复",
        "history.field.expectReply": "期待回复",
        "history.field.category": "分类",
        "history.field.workspacePath": "工作空间路径",
        "history.field.workspaceName": "工作空间",
        "history.field.sessionTitle": "会话",
        "history.field.sessionId": "会话 ID",
        "history.field.agentId": "Agent ID",
        "history.field.taskId": "任务 ID",
        "history.field.questionId": "问题 ID",
        "history.field.replies": "回复内容",
        "history.repliesEmpty": "暂无回复",
        "history.selectionPrefix": "选择：",
        "subtitle": "在手机上接收 DSH 通知，并可选让手机回复或作答。",
        "replyPolicy.note": "关闭后仅推送，不接收回复。",
        "history.reset": "重置"
      },
      "en": {
        "nav": "MeoW notifications",
        "title": "MeoW notifications",
        "loading": "Loading…",
        "loadError": "Could not load settings: ",
        "retry": "Retry",
        "group.notifications": "Notifications",
        "enabled": "Enable notifications",
        "suppressWhenFocused": "Don't notify ordinary chats or system notices while DSH is focused",
        "titlePrefix": "Notification title prefix",
        "titlePrefix.placeholder": "Default: 【DSH】",
        "titlePrefix.hint": "Default 【DSH】; leave blank to add no prefix (no leading space is left). One space is added between the prefix and the title; up to 32 UTF-16 units.",
        "nickname": "MeoW nickname",
        "nickname.placeholder": "Match the nickname that receives notifications in MeoW",
        "apiKey": "API key",
        "apiKey.placeholder": "Paste your MeoW Agent API key (mw_…)",
        "apiKey.configured": "Configured — leave blank to keep it",
        "apiKey.missing": "Not configured",
        "clearKey": "Clear",
        "clearKeyConfirm": "Click again to confirm",
        "cancel": "Cancel",
        "group.remote": "Phone answers and replies",
        "remoteDecisions": "Allow phone answers and approvals",
        "remote.warning": "When on, anyone with access to this MeoW device can answer or approve for you.",
        "group.replyPolicy": "Phone reply rules",
        "replyPolicy.approval": "Action approvals",
        "replyPolicy.question": "Pending questions",
        "replyPolicy.completion": "Task completed",
        "replyPolicy.goal": "Goal completed",
        "replyPolicy.tool": "Model notifications (meow_notify)",
        "replyPolicy.remoteRequired": "Action approvals and pending questions require “Allow phone answers and approvals”.",
        "save": "Save",
        "saving": "Saving…",
        "test": "Send test notification",
        "testing": "Sending…",
        "saved": "Saved",
        "noChanges": "No changes",
        "test.sent": "Test notification sent.",
        "error.generic": "Something went wrong. Try again.",
        "error.network": "Could not reach the service. Try again.",
        "error.http": "Request failed. Try again.",
        "history.nav": "Notification history",
        "history.title": "Notification history",
        "tab.settings": "Notification settings",
        "tab.listLabel": "MeoW notification pages",
        "exclude.label": "Excluded workspaces",
        "exclude.description": "Excluding a workspace also excludes its child workspaces; those sessions will not send MeoW notifications or be recorded in notification history. Saved settings apply immediately.",
        "exclude.placeholder": "Select workspaces to exclude",
        "exclude.selected": "Excluded: {count}",
        "exclude.clear": "Clear",
        "exclude.empty": "No workspaces available",
        "history.loading": "Loading…",
        "history.loadError": "Could not load history.",
        "history.retry": "Retry",
        "history.refresh": "Refresh",
        "history.pagePrev": "Previous",
        "history.pageNext": "Next",
        "history.pageLabel": "Pagination",
        "history.pageNumberPrefix": "Page ",
        "history.pageNumberSuffix": "",
        "history.pageStatusPrefix": "Page ",
        "history.pageStatusMiddle": " of ",
        "history.pageStatusSuffix": "",
        "history.searchLabel": "Search",
        "history.searchPlaceholder": "Search messages, workspaces…",
        "history.filter.type": "Message type",
        "history.filter.reply": "Reply status",
        "history.filter.allTypes": "All types",
        "history.filter.allReplies": "All reply states",
        "history.filter.replied": "Replied",
        "history.filter.unreplied": "Unreplied",
        "history.filter.noReply": "No reply needed",
        "history.totalPrefix": "",
        "history.totalSuffix": " total",
        "history.empty": "No notifications yet.",
        "history.kind.approval": "Action approval",
        "history.kind.question": "Pending question",
        "history.kind.completion": "Task completed",
        "history.kind.goal": "Goal completed",
        "history.kind.tool": "Model notification",
        "history.kind.test-command": "Conversation test",
        "history.kind.test-page": "Settings test",
        "history.kind.unknown": "Other",
        "history.col.time": "Time",
        "history.col.type": "Type",
        "history.col.message": "Message",
        "history.col.reply": "Reply",
        "history.col.workspace": "Workspace / session",
        "history.col.actions": "Expand",
        "history.reply.replied": "Replied",
        "history.reply.waiting": "Waiting",
        "history.reply.expired": "Expired",
        "history.reply.cancelled": "Cancelled",
        "history.reply.replaced": "Replaced",
        "history.reply.no-reply": "No reply needed",
        "history.details": "Expand",
        "history.collapse": "Collapse",
        "history.yes": "Yes",
        "history.no": "No",
        "history.status.sent": "Sent",
        "history.status.replied": "Replied",
        "history.status.expired": "Expired",
        "history.status.closed": "Closed",
        "history.status.replaced": "Replaced",
        "history.status.cancelled": "Cancelled",
        "history.status.unknown": "Unknown",
        "history.field.title": "Title",
        "history.field.message": "Message",
        "history.field.type": "Type",
        "history.field.status": "Status",
        "history.field.sentAt": "Sent",
        "history.field.repliedAt": "First reply",
        "history.field.closedAt": "Closed",
        "history.field.closeReason": "Close reason",
        "history.field.replyEnabled": "Reply enabled",
        "history.field.expectReply": "Reply expected",
        "history.field.category": "Category",
        "history.field.workspacePath": "Workspace path",
        "history.field.workspaceName": "Workspace",
        "history.field.sessionTitle": "Session",
        "history.field.sessionId": "Session ID",
        "history.field.agentId": "Agent ID",
        "history.field.taskId": "Task ID",
        "history.field.questionId": "Question ID",
        "history.field.replies": "Replies",
        "history.repliesEmpty": "No replies",
        "history.selectionPrefix": "Selected: ",
        "subtitle": "Get DSH notifications on your phone, with optional phone replies and answers.",
        "replyPolicy.note": "When off, push only; replies are not accepted.",
        "history.reset": "Reset"
      }
    }

    function fallbackText(key) {
      const language = typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '') ? 'zh' : 'en'
      const dict = DICTS[language] || DICTS.en
      return dict[key] !== undefined ? dict[key] : (DICTS.en[key] !== undefined ? DICTS.en[key] : key)
    }

    async function requestJson(url, options) {
      const response = await fetch(url, Object.assign({
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      }, options || {}))
      let body = null
      try {
        body = await response.json()
      } catch (error) {
        body = null
      }
      return { response, body }
    }

    function postJson(url, payload) {
      return requestJson(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload || {}),
      })
    }

    const CSS = [
      ".dsh-meow-settings{box-sizing:border-box;display:flex;flex-direction:column;gap:20px;max-width:720px;min-width:0;padding:8px 0 4px;color:var(--dsw-alias-label-primary,inherit);font-size:13px;line-height:1.5}",
      ".dsh-meow-header{display:flex;flex-direction:column;gap:4px;flex-shrink:0}",
      ".dsh-meow-title{margin:0;font-size:18px;line-height:28px;font-weight:500}",
      ".dsh-meow-subtitle{margin:0;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-secondary,inherit)}",
      ".dsh-meow-muted{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:1.5}",
      ".dsh-meow-group{display:flex;flex-direction:column;gap:8px;min-width:0}",
      ".dsh-meow-group-head{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0}",
      ".dsh-meow-group-title{margin:0;font-size:13px;line-height:22px;font-weight:500;color:var(--dsw-alias-label-primary,inherit)}",
      ".dsh-meow-card{display:flex;flex-direction:column;min-width:0;padding:0 16px;border:0.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(128,128,128,0.32)));border-radius:var(--dsw-radius-xl,20px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.12)))}",
      ".dsh-meow-card>*{padding:12px 0}",
      ".dsh-meow-card>*+*{border-top:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.3))}",
      ".dsh-meow-subhead{margin:0;font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary,inherit)}",
      ".dsh-meow-field{display:flex;flex-direction:column;gap:6px;min-width:0}",
      ".dsh-meow-field-row{display:flex;align-items:center;justify-content:space-between;gap:16px;min-width:0}",
      ".dsh-meow-field-text{display:flex;flex-direction:column;gap:2px;min-width:0}",
      ".dsh-meow-field-title{font-size:13px;line-height:1.5;font-weight:500}",
      ".dsh-meow-label{font-size:13px;line-height:1.5;font-weight:500}",
      ".dsh-meow-input{box-sizing:border-box;width:100%;height:34px;padding:0 12px;border-radius:var(--dsw-radius-md,12px);border:0.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,0.32));background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,0.12));color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;line-height:1.5}",
      ".dsh-meow-input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:1px;border-color:var(--dsw-alias-state-business-primary,#4d6bfe)}",
      ".dsh-meow-input:disabled{opacity:0.5;cursor:default}",
      ".dsh-meow-input::placeholder{color:var(--dsw-alias-label-tertiary,inherit)}",
      ".dsh-meow-input option{background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,0.12));color:var(--dsw-alias-label-primary,inherit)}",
      ".dsh-meow-hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,inherit);overflow-wrap:anywhere}",
      ".dsh-meow-switch{position:relative;flex:none;box-sizing:border-box;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3,rgba(128,128,128,0.4));cursor:pointer;transition:background 0.15s ease}",
      ".dsh-meow-switch[data-on=true]{background:var(--dsw-alias-button-primary-fill,#4d6bfe);border-color:transparent}",
      ".dsh-meow-switch:disabled{opacity:0.5;cursor:default}",
      ".dsh-meow-switch:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:2px}",
      ".dsh-meow-switch-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-switch-thumb,var(--dsw-alias-label-primary-foreground,#fff));transition:transform 0.12s ease}",
      ".dsh-meow-switch[data-on=true] .dsh-meow-switch-knob{transform:translateX(16px);background:var(--dsw-alias-label-primary-foreground,#fff)}",
      ".dsh-meow-warning{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:0.5px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b45309) 28%,transparent);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-state-warn-tertiary,rgba(217,119,6,0.12));color:var(--dsw-alias-label-primary,inherit);font-size:12px;line-height:1.5}",
      ".dsh-meow-warning-title{font-weight:600;color:var(--dsw-alias-label-primary,inherit)}",
      ".dsh-meow-policy-section{display:flex;flex-direction:column;gap:8px;min-width:0}",
      ".dsh-meow-policy-list{display:flex;flex-direction:column;gap:0}",
      ".dsh-meow-policy-list .dsh-meow-field-row{min-height:32px;gap:6px}",
      ".dsh-meow-policy-list .dsh-meow-field-row+.dsh-meow-field-row{border-top:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.3))}",
      ".dsh-meow-policy-row-inactive{opacity:0.5}",
      ".dsh-meow-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}",
      ".dsh-meow-button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:34px;padding:0 14px;border-radius:var(--dsw-radius-md,12px);font:inherit;font-size:13px;line-height:1.5;font-weight:500;cursor:pointer;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.3));background:transparent;color:var(--dsw-alias-label-primary,inherit)}",
      ".dsh-meow-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.12))}",
      ".dsh-meow-button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:1px}",
      ".dsh-meow-button:disabled{opacity:0.5;cursor:default}",
      ".dsh-meow-button-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill,#4d6bfe);color:var(--dsw-alias-label-primary-foreground,#fff)}",
      ".dsh-meow-button-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#3f5ae0)}",
      ".dsh-meow-button-danger{border-color:transparent;color:var(--dsw-alias-state-error-primary,#d93025)}",
      ".dsh-meow-inline{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}",
      ".dsh-meow-inline .dsh-meow-input{flex:1 1 200px;width:auto;min-width:0}",
      ".dsh-meow-notice{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 12px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.3));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,0.06));color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:1.5;overflow-wrap:anywhere}",
      ".dsh-meow-notice-error{color:var(--dsw-alias-state-error-primary,#d93025);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d93025) 30%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d93025) 8%,transparent)}",
      ".dsh-meow-notice-success{color:var(--dsw-alias-label-primary,inherit);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#188038) 30%,transparent);background:var(--dsw-alias-state-success-tertiary,rgba(24,128,56,0.12))}",
      ".dsh-meow-notice-info{color:var(--dsw-alias-label-secondary,inherit)}",
      ".dsh-meow-history{display:flex;flex-direction:column;gap:12px;height:100%;min-height:0;max-width:1080px;min-width:0;color:var(--dsw-alias-label-primary,inherit);font-size:13px;line-height:1.5}",
      ".dsh-meow-settings[data-active-tab=history]{max-width:1080px;height:100%;min-height:0;overflow:hidden}",
      ".dsh-meow-tabs{display:inline-flex;align-items:center;gap:2px;align-self:flex-start;flex-shrink:0;max-width:100%;padding:4px;border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.08));overflow:auto}",
      ".dsh-meow-tab{appearance:none;box-sizing:border-box;border:0;border-radius:var(--dsw-radius-sm,8px);height:28px;padding:0 16px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:13px;line-height:20px;font-weight:500;white-space:nowrap;cursor:pointer;transition:color 0.12s ease}",
      ".dsh-meow-tab:hover{background:transparent;color:var(--dsw-alias-label-primary,inherit)}",
      ".dsh-meow-tab:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:-2px}",
      ".dsh-meow-tab[aria-selected=true]{background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,0.06));color:var(--dsw-alias-label-primary,inherit);box-shadow:var(--dsw-elevation-soft,0 1px 2px rgba(0,0,0,0.12))}",
      ".dsh-meow-tab-panel{display:flex;flex-direction:column;gap:18px;min-width:0;min-height:0}",
      ".dsh-meow-settings[data-active-tab=history] .dsh-meow-tab-panel{flex:1 1 auto;min-height:0}",
      ".dsh-meow-history-embedded{height:100%;max-width:none;min-height:0;gap:12px}",
      ".dsh-meow-exclude{position:relative;display:flex;flex-direction:column;gap:8px;min-width:0}",
      ".dsh-meow-exclude-clear{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.3));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;line-height:1.5;font-weight:500;cursor:pointer}",
      ".dsh-meow-exclude-clear:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.12))}",
      ".dsh-meow-exclude-clear:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:1px}",
      ".dsh-meow-exclude-clear:disabled{opacity:0.5;cursor:default}",
      ".dsh-meow-exclude-desc{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,inherit)}",
      ".dsh-meow-exclude-control{position:relative}",
      ".dsh-meow-exclude-trigger{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;height:34px;padding:0 12px;border:0.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,0.32));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,0.12));color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;line-height:1.5;text-align:left;cursor:pointer}",
      ".dsh-meow-exclude-trigger:hover:not(:disabled){border-color:var(--dsw-alias-border-l3,rgba(128,128,128,0.3))}",
      ".dsh-meow-exclude-trigger:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:1px;border-color:var(--dsw-alias-state-business-primary,#4d6bfe)}",
      ".dsh-meow-exclude-trigger:disabled{opacity:0.5;cursor:default}",
      ".dsh-meow-exclude-control.is-open .dsh-meow-exclude-trigger{border-color:var(--dsw-alias-state-business-primary,#4d6bfe)}",
      ".dsh-meow-exclude-value{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".dsh-meow-exclude-chevron{flex:none;color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:1}",
      ".dsh-meow-exclude-menu{position:absolute;z-index:20;bottom:calc(100% + 4px);left:0;right:0;display:flex;flex-direction:column;gap:2px;max-height:240px;overflow:auto;padding:6px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.3));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,0.12));box-shadow:0 8px 24px rgba(0,0,0,0.18),0 2px 6px rgba(0,0,0,0.08)}",
      ".dsh-meow-exclude-option{box-sizing:border-box;display:flex;align-items:flex-start;gap:8px;width:100%;min-height:34px;padding:7px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;line-height:1.4;text-align:left;cursor:pointer}",
      ".dsh-meow-exclude-option:hover,.dsh-meow-exclude-option:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.12));outline:none}",
      ".dsh-meow-exclude-option:focus-visible{box-shadow:inset 0 0 0 1.5px var(--dsw-alias-state-business-primary,#4d6bfe)}",
      ".dsh-meow-exclude-option.is-selected{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 8%,transparent)}",
      ".dsh-meow-exclude-option:disabled{cursor:default;opacity:0.5}",
      ".dsh-meow-exclude-option:disabled:not(.is-selected):hover{background:transparent}",
      ".dsh-meow-exclude-option:disabled:focus-visible{box-shadow:none}",
      ".dsh-meow-exclude-check{box-sizing:border-box;flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;margin-top:1px;border:0.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,0.4));border-radius:var(--dsw-radius-xs,4px);background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,0.06));color:var(--dsw-alias-label-primary-foreground,#fff);font-size:12px;font-weight:600;line-height:1}",
      ".dsh-meow-exclude-option.is-selected .dsh-meow-exclude-check{border-color:var(--dsw-alias-button-primary-fill,#4d6bfe);background:var(--dsw-alias-button-primary-fill,#4d6bfe);color:var(--dsw-alias-label-primary-foreground,#fff)}",
      ".dsh-meow-exclude-option-text{display:flex;flex-direction:column;gap:2px;min-width:0}",
      ".dsh-meow-exclude-option-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:1.4}",
      ".dsh-meow-exclude-option-path{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:1.4;color:var(--dsw-alias-label-secondary,inherit)}",
      ".dsh-meow-exclude-empty{padding:10px;color:var(--dsw-alias-label-secondary,inherit);font-size:12px;text-align:center}",
      ".dsh-meow-history>*{flex-shrink:0}",
      ".dsh-meow-history-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px}",
      ".dsh-meow-history-filter{flex:0 1 136px;min-width:120px}",
      ".dsh-meow-history-search{flex:1 1 160px;min-width:160px}",
      ".dsh-meow-history-toolbar .dsh-meow-button{min-height:34px}",
      ".dsh-meow-history-summary{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:1.5}",
      ".dsh-meow-history-table-wrap{flex:1 1 auto;min-height:0;min-width:0;overflow-x:auto;overflow-y:auto;overscroll-behavior:contain;container-type:inline-size;border:0.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(128,128,128,0.32)));border-radius:var(--dsw-radius-xl,20px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.12)))}",
      ".dsh-meow-history-table{width:100%;min-width:0;border-collapse:collapse;table-layout:fixed;font-size:12.5px}",
      ".dsh-meow-history-table th{padding:8px 6px;text-align:left;font-size:12px;font-weight:500;color:var(--dsw-alias-label-tertiary,inherit);border-bottom:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.3));white-space:normal;line-height:1.35}",
      ".dsh-meow-history-table thead th{position:sticky;top:0;z-index:1;background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.12)))}",
      ".dsh-meow-history-table td{padding:9px 6px;vertical-align:top;border-bottom:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.3));overflow-wrap:anywhere}",
      ".dsh-meow-history-table tbody tr:last-child td{border-bottom:0}",
      ".dsh-meow-history-table tbody tr.dsh-meow-history-row:hover td{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.12))}",
      ".dsh-meow-history-col-time{width:80px}",
      ".dsh-meow-history-col-type{width:96px}",
      ".dsh-meow-history-col-reply{width:84px}",
      ".dsh-meow-history-col-workspace{width:108px}",
      ".dsh-meow-history-col-actions{width:78px}",
      ".dsh-meow-history-time{white-space:normal;color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:1.45}",
      ".dsh-meow-history-message-title{font-weight:500;color:var(--dsw-alias-label-primary,inherit);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".dsh-meow-history-message-body{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-wrap;color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:1.45}",
      ".dsh-meow-history-chip{display:inline-flex;align-items:center;padding:1px 8px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.18));border-radius:999px;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,0.06));color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:1.5;white-space:nowrap}",
      ".dsh-meow-history-table .dsh-meow-history-chip{max-width:100%;white-space:normal;text-align:left;line-height:1.35}",
      ".dsh-meow-history-table .dsh-meow-button{padding:4px 8px;min-height:28px;font-size:12px;white-space:nowrap}",
      "@container (max-width:520px){.dsh-meow-history-table{min-width:700px}}",
      ".dsh-meow-history-reply-replied{color:var(--dsw-alias-label-primary,inherit)}",
      ".dsh-meow-history-reply-replied::before{content:'';display:inline-block;width:6px;height:6px;margin-right:4px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#188038)}",
      ".dsh-meow-history-reply-cancelled,.dsh-meow-history-reply-expired,.dsh-meow-history-reply-replaced{color:var(--dsw-alias-label-secondary,inherit)}",
      ".dsh-meow-history-reply-no-reply{color:var(--dsw-alias-label-tertiary,inherit)}",
      ".dsh-meow-history-workspace-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}",
      ".dsh-meow-history-workspace-session{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--dsw-alias-label-tertiary,inherit)}",
      ".dsh-meow-history-detail{display:grid;grid-template-columns:minmax(96px,150px) minmax(0,1fr);gap:4px 10px;margin:0;padding:10px 12px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.18));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.12));font-size:12px}",
      ".dsh-meow-history-detail dt{color:var(--dsw-alias-label-tertiary,inherit);font-weight:500}",
      ".dsh-meow-history-detail dd{margin:0;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere}",
      ".dsh-meow-history-pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:0;font:inherit}",
      ".dsh-meow-history-replies{display:flex;flex-direction:column;gap:8px}",
      ".dsh-meow-history-reply{padding:8px 10px;border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,0.06));border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.18))}",
      ".dsh-meow-history-reply-meta{display:flex;flex-wrap:wrap;gap:6px;font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);margin-bottom:4px}",
      ".dsh-meow-history-reply-text{white-space:pre-wrap;overflow-wrap:anywhere}",
      ".dsh-meow-history-empty{padding:28px 16px;border-radius:var(--dsw-radius-xl,20px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.12)));border:0.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(128,128,128,0.32)));color:var(--dsw-alias-label-secondary,inherit);text-align:center}",
      ".dsh-meow-history-pager{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px;padding:6px 0}",
      ".dsh-meow-history-pager button{min-width:30px}",
      ".dsh-meow-history-pager .dsh-meow-button{min-width:30px;min-height:28px;padding:0 8px;font-size:12px;border-radius:var(--dsw-radius-sm,8px)}",
      ".dsh-meow-history-page-gap{min-width:20px;text-align:center;font-size:12px;color:var(--dsw-alias-label-tertiary,inherit)}",
      ".dsh-meow-history-page-status{margin-left:4px;font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}",
      ".dsh-meow-history-detail-row td{background:var(--dsw-alias-bg-base,transparent)}",
    ].join('')

    function MeowSettings(props) {
      const t = props && typeof props.t === 'function' ? props.t : fallbackText
      const localeId = props && typeof props.localeId === 'string' ? props.localeId : ''
      const useWorkspaces = props && props.useWorkspaces
      const workspaceSnapshot = typeof useWorkspaces === 'function' ? useWorkspaces(meowWorkspacesSelector) : null
      const workspaces = workspaceSnapshot && Array.isArray(workspaceSnapshot.items)
        ? workspaceSnapshot.items.filter(function (workspace) {
          return workspace && typeof workspace.workspaceId === 'string' && workspace.workspaceId.length > 0
        })
        : []
      const [view, setView] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [loadError, setLoadError] = React.useState('')
      const [enabled, setEnabled] = React.useState(true)
      const [remoteDecisions, setRemoteDecisions] = React.useState(true)
      const [replyPolicy, setReplyPolicy] = React.useState(Object.assign({}, DEFAULT_REPLY_POLICY))
      const [nickname, setNickname] = React.useState('')
      const [apiKey, setApiKey] = React.useState('')
      const [busy, setBusy] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [confirmClear, setConfirmClear] = React.useState(false)
      const [suppressWhenFocused, setSuppressWhenFocused] = React.useState(true)
      const [tab, setTab] = React.useState('settings')
      const [excludedWorkspaces, setExcludedWorkspaces] = React.useState([])
      const [excludeOpen, setExcludeOpen] = React.useState(false)
      const [titlePrefix, setTitlePrefix] = React.useState(DEFAULT_TITLE_PREFIX)
      const excludeControlRef = React.useRef(null)
      const historyRootRef = React.useRef(null)

      const applyView = React.useCallback(function (nextView) {
        setView(nextView)
        setEnabled(nextView.enabled !== false)
        setRemoteDecisions(nextView.remoteDecisions === true)
        setSuppressWhenFocused(nextView.suppressWhenFocused !== false)
        setReplyPolicy(normalizeReplyPolicy(nextView.replyPolicy))
        setNickname(typeof nextView.nickname === 'string' ? nextView.nickname : '')
        setExcludedWorkspaces(Array.isArray(nextView.excludedWorkspaces) ? nextView.excludedWorkspaces.slice() : [])
        setTitlePrefix(typeof nextView.titlePrefix === 'string' ? nextView.titlePrefix : DEFAULT_TITLE_PREFIX)
        setApiKey('')
      }, [])

      const loadSettings = React.useCallback(async function () {
        setLoading(true)
        setLoadError('')
        try {
          const { response, body } = await requestJson(ROUTES.config, { method: 'GET' })
          if (!response.ok || !body || body.ok !== true || !body.config) {
            throw new Error(body && body.error ? body.error : 'HTTP ' + String(response.status))
          }
          applyView(body.config)
        } catch (error) {
          setLoadError(error instanceof Error && error.message ? error.message : '')
        } finally {
          setLoading(false)
        }
      }, [applyView])

      React.useEffect(function () {
        void loadSettings()
      }, [loadSettings])

      React.useEffect(function () {
        if (!excludeOpen) return
        if (typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function') return
        const handlePointerDown = function (event) {
          const root = excludeControlRef.current
          if (root && typeof root.contains === 'function' && event && event.target && root.contains(event.target)) return
          setExcludeOpen(false)
        }
        document.addEventListener('pointerdown', handlePointerDown)
        return function () { document.removeEventListener('pointerdown', handlePointerDown) }
      }, [excludeOpen])

      useMeowLayoutEffect(function () {
        if (tab !== 'history') return undefined
        const root = historyRootRef.current
        if (!root) return undefined

        const findViewport = function () {
          let node = root.parentElement
          while (node) {
            const styles = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
              ? window.getComputedStyle(node)
              : null
            if (styles && (styles.overflowY === 'auto' || styles.overflowY === 'scroll') && node.clientHeight > 0) {
              return { node: node, styles: styles }
            }
            node = node.parentElement
          }
          return null
        }
        const fit = function () {
          const viewport = findViewport()
          if (!viewport) {
            root.style.removeProperty('height')
            return
          }
          const paddingTop = parseFloat(viewport.styles.paddingTop) || 0
          const paddingBottom = parseFloat(viewport.styles.paddingBottom) || 0
          const height = Math.max(0, viewport.node.clientHeight - paddingTop - paddingBottom)
          if (height > 0) root.style.height = String(height) + 'px'
          else root.style.removeProperty('height')
        }

        fit()
        const viewport = findViewport()
        let observer = null
        if (viewport && typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(fit)
          observer.observe(viewport.node)
        }
        const onWindowResize = function () { fit() }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', onWindowResize)
        }
        return function () {
          if (observer) observer.disconnect()
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('resize', onWindowResize)
          }
          root.style.removeProperty('height')
        }
      }, [tab])

      async function saveSettings() {
        setBusy('save')
        setNotice(null)
        try {
          const patch = {}
          if (view) {
            if (enabled !== view.enabled) patch.enabled = enabled
            if (remoteDecisions !== view.remoteDecisions) patch.remoteDecisions = remoteDecisions
            if (suppressWhenFocused !== (view.suppressWhenFocused !== false)) {
              patch.suppressWhenFocused = suppressWhenFocused
            }
            const savedTitlePrefix = typeof view.titlePrefix === 'string' ? view.titlePrefix : DEFAULT_TITLE_PREFIX
            if (titlePrefix.trim() !== savedTitlePrefix) patch.titlePrefix = titlePrefix.trim()
            if (nickname.trim() !== (view.nickname || '')) patch.nickname = nickname.trim()
            const savedPolicy = normalizeReplyPolicy(view.replyPolicy)
            const policyChanged = REPLY_POLICY_KEYS.some(function (key) {
              return replyPolicy[key] !== savedPolicy[key]
            })
            if (policyChanged) patch.replyPolicy = normalizeReplyPolicy(replyPolicy)
            const savedExcluded = Array.isArray(view.excludedWorkspaces) ? view.excludedWorkspaces : []
            const excludedChanged = excludedWorkspaces.length !== savedExcluded.length
              || excludedWorkspaces.some(function (id, index) { return id !== savedExcluded[index] })
            if (excludedChanged) patch.excludedWorkspaces = excludedWorkspaces.slice()
          } else {
            patch.enabled = enabled
            patch.remoteDecisions = remoteDecisions
            patch.suppressWhenFocused = suppressWhenFocused
            patch.titlePrefix = titlePrefix.trim()
            patch.nickname = nickname.trim()
            patch.replyPolicy = normalizeReplyPolicy(replyPolicy)
            patch.excludedWorkspaces = excludedWorkspaces.slice()
          }
          const key = apiKey.trim()
          if (key.length > 0) patch.apiKey = key
          if (Object.keys(patch).length === 0) {
            setNotice({ kind: 'info', text: t('noChanges') })
            return
          }
          const { body } = await postJson(ROUTES.config, patch)
          if (body && body.ok === true && body.config) {
            applyView(body.config)
            setConfirmClear(false)
            setNotice({ kind: 'success', text: t('saved') })
          } else {
            setNotice({ kind: 'error', text: body && body.error ? body.error : t('error.generic') })
          }
        } catch (error) {
          setNotice({ kind: 'error', text: t('error.network') })
        } finally {
          setBusy(null)
        }
      }

      async function sendTest() {
        setBusy('test')
        setNotice(null)
        try {
          const { response, body } = await postJson(ROUTES.test, {})
          if (body && body.ok === true) {
            setNotice({ kind: 'success', text: t('test.sent') })
          } else {
            setNotice({ kind: 'error', text: body && body.error ? body.error : (response.ok ? t('error.generic') : t('error.http')) })
          }
        } catch (error) {
          setNotice({ kind: 'error', text: t('error.network') })
        } finally {
          setBusy(null)
        }
      }

      async function clearApiKey() {
        setBusy('clear')
        setNotice(null)
        try {
          const { body } = await postJson(ROUTES.config, { clearApiKey: true })
          if (body && body.ok === true && body.config) {
            applyView(body.config)
            setConfirmClear(false)
            setNotice({ kind: 'success', text: t('saved') })
          } else {
            setNotice({ kind: 'error', text: body && body.error ? body.error : t('error.generic') })
          }
        } catch (error) {
          setNotice({ kind: 'error', text: t('error.network') })
        } finally {
          setBusy(null)
        }
      }

      function onClearClick() {
        if (busy !== null) return
        if (!confirmClear) {
          setConfirmClear(true)
          return
        }
        void clearApiKey()
      }

      function toggleExcludedWorkspace(workspaceId) {
        setExcludedWorkspaces(function (previous) {
          return meowToggleExcludedWorkspace(previous, workspaceId, workspaces)
        })
      }
      function clearExcludedWorkspaces() {
        setExcludedWorkspaces([])
      }
      const disabled = busy !== null || loading
      const currentReplyPolicy = normalizeReplyPolicy(replyPolicy)
      const hasApiKey = Boolean(view && view.hasApiKey)
      const excludeOutline = meowWorkspaceOutline(workspaces)
      const excludedSet = new Set(normalizeMeowExcludedWorkspaces(excludedWorkspaces))
      const excludedWorkspaceSet = meowExcludedWorkspaceSet(excludedWorkspaces, workspaces)
      const excludeSummary = excludedWorkspaces.length === 0
        ? t('exclude.placeholder')
        : meowFormat(t, 'exclude.selected', { count: excludedWorkspaceSet.size })

      function onMeowTabKeyDown(event, currentTab) {
        if (!event) return
        const order = ['settings', 'history']
        const index = order.indexOf(currentTab)
        if (index < 0) return
        let nextTab
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextTab = order[(index + 1) % order.length]
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextTab = order[(index + order.length - 1) % order.length]
        else if (event.key === 'Home') nextTab = order[0]
        else if (event.key === 'End') nextTab = order[order.length - 1]
        else return
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
        setTab(nextTab)
        try {
          const parent = event.currentTarget ? event.currentTarget.parentElement : null
          const target = parent && typeof parent.querySelector === 'function'
            ? parent.querySelector('#dsh-meow-tab-' + nextTab)
            : null
          if (target && typeof target.focus === 'function') target.focus()
        } catch (error) {
          // Focus is best-effort; the tab switch itself must still happen.
        }
      }

      const noticeNode = notice
        ? h(
          'div',
          {
            className: 'dsh-meow-notice ' + (notice.kind === 'error' ? 'dsh-meow-notice-error' : notice.kind === 'success' ? 'dsh-meow-notice-success' : 'dsh-meow-notice-info'),
            role: notice.kind === 'error' ? 'alert' : 'status',
            'aria-live': 'polite',
          },
          notice.text,
        )
        : null

      const settingsContent = h(
        React.Fragment,
        null,
        loading
          ? h('p', { className: 'dsh-meow-muted', role: 'status' }, t('loading'))
          : null,
        loadError
          ? h(
            'div',
            { className: 'dsh-meow-notice dsh-meow-notice-error', role: 'alert' },
            h('span', null, t('loadError') + loadError),
            h('button', { type: 'button', className: 'dsh-meow-button', onClick: function () { void loadSettings() } }, t('retry')),
          )
          : null,
        !loading && view
          ? h(
            React.Fragment,
            null,
            h(
              'section',
              { className: 'dsh-meow-group' },
              h('div', { className: 'dsh-meow-group-head' }, h('h3', { className: 'dsh-meow-group-title' }, t('group.notifications'))),
              h(
                'div',
                { className: 'dsh-meow-card' },
                h(
                  'div',
                  { className: 'dsh-meow-field-row' },
                h(
                  'div',
                  { className: 'dsh-meow-field-text' },
                  h('div', { id: 'dsh-meow-enabled-label', className: 'dsh-meow-field-title' }, t('enabled')),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'switch',
                    'aria-checked': enabled ? 'true' : 'false',
                    'aria-labelledby': 'dsh-meow-enabled-label',
                    className: 'dsh-meow-switch',
                    'data-on': enabled ? 'true' : 'false',
                    disabled: disabled,
                    onClick: function () { setEnabled(function (value) { return !value }) },
                  },
                  h('span', { className: 'dsh-meow-switch-knob' }),
                ),
              ),
              h(
                'div',
                { className: 'dsh-meow-field-row' },
                h(
                  'div',
                  { className: 'dsh-meow-field-text' },
                  h('div', { id: 'dsh-meow-suppress-when-focused-label', className: 'dsh-meow-field-title' }, t('suppressWhenFocused')),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'switch',
                    'aria-checked': suppressWhenFocused ? 'true' : 'false',
                    'aria-labelledby': 'dsh-meow-suppress-when-focused-label',
                    className: 'dsh-meow-switch',
                    'data-on': suppressWhenFocused ? 'true' : 'false',
                    disabled: disabled,
                    onClick: function () { setSuppressWhenFocused(function (value) { return !value }) },
                  },
                  h('span', { className: 'dsh-meow-switch-knob' }),
                ),
              ),
              h(
                'div',
                { className: 'dsh-meow-field' },
                h('label', { htmlFor: 'dsh-meow-title-prefix', className: 'dsh-meow-label' }, t('titlePrefix')),
                h('input', {
                  id: 'dsh-meow-title-prefix',
                  className: 'dsh-meow-input',
                  type: 'text',
                  value: titlePrefix,
                  placeholder: t('titlePrefix.placeholder'),
                  maxLength: TITLE_PREFIX_MAX_UNITS,
                  autoComplete: 'off',
                  spellCheck: false,
                  disabled: disabled,
                  'aria-describedby': 'dsh-meow-title-prefix-hint',
                  onChange: function (event) { setTitlePrefix(event.target.value) },
                }),
                h(
                  'div',
                  { id: 'dsh-meow-title-prefix-hint', className: 'dsh-meow-hint' },
                  t('titlePrefix.hint'),
                ),
              ),
              h(
                'div',
                { className: 'dsh-meow-field' },
                h('label', { htmlFor: 'dsh-meow-nickname', className: 'dsh-meow-label' }, t('nickname')),
                h('input', {
                  id: 'dsh-meow-nickname',
                  className: 'dsh-meow-input',
                  type: 'text',
                  value: nickname,
                  placeholder: t('nickname.placeholder'),
                  autoComplete: 'off',
                  spellCheck: false,
                  disabled: disabled,
                  onChange: function (event) { setNickname(event.target.value) },
                }),
              ),
              h(
                'div',
                { className: 'dsh-meow-field' },
                h('label', { htmlFor: 'dsh-meow-api-key', className: 'dsh-meow-label' }, t('apiKey')),
                h(
                  'div',
                  { className: 'dsh-meow-inline' },
                  h('input', {
                    id: 'dsh-meow-api-key',
                    className: 'dsh-meow-input',
                    type: 'password',
                    value: apiKey,
                    placeholder: hasApiKey ? t('apiKey.configured') : t('apiKey.placeholder'),
                    autoComplete: 'new-password',
                    spellCheck: false,
                    disabled: disabled,
                    'aria-describedby': 'dsh-meow-api-key-status',
                    onChange: function (event) { setApiKey(event.target.value) },
                  }),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-meow-button dsh-meow-button-danger',
                      disabled: disabled || !hasApiKey,
                      onClick: onClearClick,
                    },
                    confirmClear ? t('clearKeyConfirm') : t('clearKey'),
                  ),
                  confirmClear
                    ? h(
                      'button',
                      { type: 'button', className: 'dsh-meow-button', disabled: disabled, onClick: function () { setConfirmClear(false) } },
                      t('cancel'),
                    )
                    : null,
                ),
                h(
                  'div',
                  { id: 'dsh-meow-api-key-status', className: 'dsh-meow-hint' },
                  hasApiKey ? t('apiKey.configured') : t('apiKey.missing'),
                ),
              ),
              h(
                'div',
                { className: 'dsh-meow-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-meow-button dsh-meow-button-primary',
                    disabled: disabled,
                    onClick: function () { void saveSettings() },
                  },
                  busy === 'save' ? t('saving') : t('save'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-meow-button',
                    disabled: disabled,
                    onClick: function () { void sendTest() },
                  },
                  busy === 'test' ? t('testing') : t('test'),
                ),
              ),
            ),
            noticeNode,
            ),
            h(
              'section',
              { className: 'dsh-meow-group' },
              h('div', { className: 'dsh-meow-group-head' }, h('h3', { className: 'dsh-meow-group-title' }, t('group.remote'))),
              h(
                'div',
                { className: 'dsh-meow-card' },
                h(
                  'div',
                  { className: 'dsh-meow-field-row' },
                h(
                  'div',
                  { className: 'dsh-meow-field-text' },
                  h('div', { id: 'dsh-meow-remote-label', className: 'dsh-meow-field-title' }, t('remoteDecisions')),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'switch',
                    'aria-checked': remoteDecisions ? 'true' : 'false',
                    'aria-labelledby': 'dsh-meow-remote-label',
                    className: 'dsh-meow-switch',
                    'data-on': remoteDecisions ? 'true' : 'false',
                    disabled: disabled,
                    onClick: function () { setRemoteDecisions(function (value) { return !value }) },
                  },
                  h('span', { className: 'dsh-meow-switch-knob' }),
                ),
              ),
              remoteDecisions
                ? h(
                  'div',
                  { className: 'dsh-meow-row' },
                  h('div', { className: 'dsh-meow-warning', role: 'note' }, t('remote.warning')),
                )
                : null,
              h(
                'div',
                { className: 'dsh-meow-policy-section' },
                h('h4', { className: 'dsh-meow-subhead' }, t('group.replyPolicy')),
                !remoteDecisions
                ? h(
                  'div',
                  { id: 'dsh-meow-reply-policy-remote-note', className: 'dsh-meow-hint', role: 'note' },
                  t('replyPolicy.remoteRequired'),
                )
                : null,
              h(
                'div',
                { className: 'dsh-meow-policy-list' },
                REPLY_POLICY_KEYS.map(function (key) {
                  const on = currentReplyPolicy[key] === true
                  const inactive = (key === 'approval' || key === 'question') && !remoteDecisions
                  const labelId = 'dsh-meow-reply-policy-' + key + '-label'
                  return h(
                    'div',
                    { className: 'dsh-meow-field-row' + (inactive ? ' dsh-meow-policy-row-inactive' : ''), key: key },
                    h(
                      'div',
                      { className: 'dsh-meow-field-text' },
                      h('div', { id: labelId, className: 'dsh-meow-field-title' }, t('replyPolicy.' + key)),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        role: 'switch',
                        'aria-checked': on ? 'true' : 'false',
                        'aria-labelledby': labelId,
                        className: 'dsh-meow-switch',
                        'data-on': on ? 'true' : 'false',
                        disabled: disabled || inactive,
                        ...(inactive ? { 'aria-describedby': 'dsh-meow-reply-policy-remote-note' } : {}),
                        onClick: function () {
                          setReplyPolicy(function (previous) {
                            const next = normalizeReplyPolicy(previous)
                            next[key] = !next[key]
                            return next
                          })
                        },
                      },
                      h('span', { className: 'dsh-meow-switch-knob' }),
                    ),
                  )
                }),
              ),
              h('div', { className: 'dsh-meow-hint' }, t('replyPolicy.note')),
              ),
            ),
            ),
            h(
              'section',
              { className: 'dsh-meow-group' },
              h(
                'div',
                { className: 'dsh-meow-group-head' },
                h('h3', {
                  className: 'dsh-meow-group-title',
                  id: 'dsh-meow-exclude-label',
                }, t('exclude.label')),
                excludedWorkspaces.length > 0
                  ? h('button', {
                    type: 'button',
                    className: 'dsh-meow-exclude-clear',
                    disabled: disabled,
                    onClick: clearExcludedWorkspaces,
                  }, t('exclude.clear'))
                  : null,
              ),
              h(
                'div',
                { className: 'dsh-meow-card' },
                h(
                  'div',
                  { className: 'dsh-meow-exclude' },
                  h('p', { className: 'dsh-meow-exclude-desc' }, t('exclude.description')),
                h(
                  'div',
                  {
                    className: 'dsh-meow-exclude-control' + (excludeOpen ? ' is-open' : ''),
                    ref: excludeControlRef,
                    onKeyDown: function (event) {
                      if (event && event.key === 'Escape' && excludeOpen) {
                        if (typeof event.stopPropagation === 'function') event.stopPropagation()
                        setExcludeOpen(false)
                      }
                    },
                  },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-meow-exclude-trigger',
                      'aria-expanded': excludeOpen ? 'true' : 'false',
                      'aria-controls': 'dsh-meow-exclude-menu',
                      'aria-labelledby': 'dsh-meow-exclude-label dsh-meow-exclude-summary',
                      disabled: disabled,
                      onClick: function () { setExcludeOpen(!excludeOpen) },
                    },
                    h('span', {
                      className: 'dsh-meow-exclude-value',
                      id: 'dsh-meow-exclude-summary',
                    }, excludeSummary),
                    h('span', { className: 'dsh-meow-exclude-chevron', 'aria-hidden': 'true' }, '▾'),
                  ),
                  excludeOpen
                    ? h(
                      'div',
                      {
                        className: 'dsh-meow-exclude-menu',
                        id: 'dsh-meow-exclude-menu',
                        role: 'group',
                        'aria-labelledby': 'dsh-meow-exclude-label',
                      },
                      excludeOutline.entries.length === 0
                        ? h('div', { className: 'dsh-meow-exclude-empty' }, t('exclude.empty'))
                        : excludeOutline.entries.map(function (entry) {
                          const workspace = entry.workspace
                          const workspaceId = entry.workspaceId
                          let inherited = false
                          let ancestorId = entry.parentId
                          while (ancestorId !== undefined) {
                            if (excludedSet.has(ancestorId)) {
                              inherited = true
                              break
                            }
                            ancestorId = excludeOutline.parentById.get(ancestorId)
                          }
                          const checked = inherited || excludedSet.has(workspaceId)
                          const workspacePath = meowText(workspace.path)
                          const workspaceTitle = meowText(workspace.title)
                            || meowBasename(workspacePath)
                            || workspacePath
                            || workspaceId
                          return h(
                            'button',
                            {
                              key: workspaceId,
                              type: 'button',
                              role: 'checkbox',
                              'aria-checked': checked ? 'true' : 'false',
                              'aria-disabled': inherited ? 'true' : undefined,
                              className: 'dsh-meow-exclude-option' + (checked ? ' is-selected' : ''),
                              'data-workspace-id': workspaceId,
                              'data-depth': String(entry.depth),
                              'data-inherited': inherited ? 'true' : 'false',
                              style: { paddingLeft: (8 + entry.depth * 12) + 'px' },
                              disabled: disabled || inherited,
                              onClick: function () {
                                if (!inherited && !disabled) toggleExcludedWorkspace(workspaceId)
                              },
                            },
                            h('span', { className: 'dsh-meow-exclude-check', 'aria-hidden': 'true' }, checked ? '✓' : ''),
                            h(
                              'span',
                              { className: 'dsh-meow-exclude-option-text' },
                              h('span', { className: 'dsh-meow-exclude-option-title' }, workspaceTitle),
                              workspacePath && workspacePath !== workspaceTitle
                                ? h('span', { className: 'dsh-meow-exclude-option-path' }, workspacePath)
                                : null,
                            ),
                          )
                        }),
                    )
                    : null,
                ),
              ),
            ),
          ),
          )
          : null,
      )
      const settingsPanel = h(
        'div',
        {
          id: 'dsh-meow-panel-settings',
          className: 'dsh-meow-tab-panel',
          role: 'tabpanel',
          'aria-labelledby': 'dsh-meow-tab-settings',
        },
        settingsContent,
      )
      const historyPanel = h(
        'div',
        {
          id: 'dsh-meow-panel-history',
          className: 'dsh-meow-tab-panel',
          role: 'tabpanel',
          'aria-labelledby': 'dsh-meow-tab-history',
        },
        h(MeowHistory, { t: t, localeId: localeId, embedded: true }),
      )
      return h(
        'section',
        {
          className: 'dsh-meow-settings',
          ref: historyRootRef,
          'aria-labelledby': 'dsh-meow-title',
          'data-active-tab': tab,
        },
        h('style', null, CSS),
        h(
          'div',
          { className: 'dsh-meow-header' },
          h('h2', { id: 'dsh-meow-title', className: 'dsh-meow-title' }, t('title')),
          h('p', { className: 'dsh-meow-subtitle' }, t('subtitle')),
        ),
        h(
          'div',
          { className: 'dsh-meow-tabs', role: 'tablist', 'aria-label': t('tab.listLabel') },
          h('button', {
            type: 'button',
            role: 'tab',
            id: 'dsh-meow-tab-settings',
            className: 'dsh-meow-tab',
            'aria-selected': tab === 'settings' ? 'true' : 'false',
            'aria-controls': 'dsh-meow-panel-settings',
            tabIndex: tab === 'settings' ? 0 : -1,
            onClick: function () { setTab('settings') },
            onKeyDown: function (event) { onMeowTabKeyDown(event, 'settings') },
          }, t('tab.settings')),
          h('button', {
            type: 'button',
            role: 'tab',
            id: 'dsh-meow-tab-history',
            className: 'dsh-meow-tab',
            'aria-selected': tab === 'history' ? 'true' : 'false',
            'aria-controls': 'dsh-meow-panel-history',
            tabIndex: tab === 'history' ? 0 : -1,
            onClick: function () { setTab('history') },
            onKeyDown: function (event) { onMeowTabKeyDown(event, 'history') },
          }, t('history.nav')),
        ),
        tab === 'history' ? historyPanel : settingsPanel,
      )
    }

    const HISTORY_KINDS = ['approval', 'question', 'completion', 'goal', 'tool', 'test-command', 'test-page']
    const HISTORY_STATUSES = ['sent', 'replied', 'expired', 'closed', 'replaced', 'cancelled']
    const HISTORY_PAGE_SIZE = 20

    function historyPageNumbers(current, totalPages) {
      if (totalPages <= 7) {
        const all = []
        for (let n = 1; n <= totalPages; n++) all.push(n)
        return all
      }
      const windowed = new Set([1, totalPages, current - 1, current, current + 1])
      if (current <= 3) {
        windowed.add(2)
        windowed.add(3)
        windowed.add(4)
      }
      if (current >= totalPages - 2) {
        windowed.add(totalPages - 1)
        windowed.add(totalPages - 2)
        windowed.add(totalPages - 3)
      }
      const numbers = Array.from(windowed)
        .filter(function (n) { return n >= 1 && n <= totalPages })
        .sort(function (a, b) { return a - b })
      const result = []
      for (let i = 0; i < numbers.length; i++) {
        if (i > 0 && numbers[i] - numbers[i - 1] > 1) result.push('…')
        result.push(numbers[i])
      }
      return result
    }

    function historyLanguage(localeId) {
      let candidate = typeof localeId === 'string' ? localeId.trim() : ''
      if (candidate.length === 0) {
        try {
          candidate = typeof navigator !== 'undefined' && navigator.language ? String(navigator.language) : ''
        } catch (error) {
          candidate = ''
        }
      }
      const tag = candidate.replace(/_/g, '-')
      if (/^zh(?:-|$)/i.test(tag)) return 'zh-CN'
      if (/^en(?:-|$)/i.test(tag)) return 'en-US'
      return tag.length > 0 ? tag : 'en-US'
    }

    function formatHistoryTime(ms, language, long) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
      const date = new Date(ms)
      try {
        return new Intl.DateTimeFormat(language || 'en-US', long
          ? { dateStyle: 'medium', timeStyle: 'medium' }
          : { dateStyle: 'medium', timeStyle: 'short' }).format(date)
      } catch (error) {
        try {
          return date.toLocaleString()
        } catch (fallbackError) {
          return String(ms)
        }
      }
    }

    function historyDateTimeAttr(ms) {
      try {
        if (typeof ms !== 'number' || !Number.isFinite(ms)) return undefined
        return new Date(ms).toISOString()
      } catch (error) {
        return undefined
      }
    }

    function historyBasename(value) {
      if (typeof value !== 'string' || value.trim().length === 0) return ''
      const parts = value.trim().split(/[\\/]+/).filter(Boolean)
      return parts.length > 0 ? parts[parts.length - 1] : ''
    }

    function historyKindLabel(t, kind) {
      return t('history.kind.' + (HISTORY_KINDS.indexOf(kind) >= 0 ? kind : 'unknown'))
    }

    function historyStatusLabel(t, status) {
      return t('history.status.' + (HISTORY_STATUSES.indexOf(status) >= 0 ? status : 'unknown'))
    }

    function historyReplyState(entry) {
      if (entry.replied === true) return 'replied'
      if (entry.replyEnabled !== true || entry.expectReply === false) return 'no-reply'
      if (entry.status === 'expired') return 'expired'
      if (entry.status === 'replaced') return 'replaced'
      if (entry.status === 'replied') return 'replied'
      if (entry.status === 'cancelled' || entry.status === 'closed') return 'cancelled'
      return 'waiting'
    }

    function MeowHistory(props) {
      const t = props && typeof props.t === 'function' ? props.t : fallbackText
      const embedded = Boolean(props && props.embedded === true)
      const language = historyLanguage(props && props.localeId)
      const [entries, setEntries] = React.useState([])
      const [total, setTotal] = React.useState(0)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState('')
      const [typeFilter, setTypeFilter] = React.useState('')
      const [replyFilter, setReplyFilter] = React.useState('')
      const [searchInput, setSearchInput] = React.useState('')
      const [appliedSearch, setAppliedSearch] = React.useState('')
      const [expandedId, setExpandedId] = React.useState(null)
      const [page, setPage] = React.useState(1)
      const requestSeq = React.useRef(0)

      const buildUrl = React.useCallback(function (offset, filters) {
        const params = new URLSearchParams()
        params.set('limit', String(HISTORY_PAGE_SIZE))
        params.set('offset', String(offset))
        if (filters.type) params.set('type', filters.type)
        if (filters.reply) params.set('reply', filters.reply)
        if (filters.q) params.set('q', filters.q)
        return ROUTES.history + '?' + params.toString()
      }, [])

      const fetchPage = React.useCallback(async function (pageNumber, filters) {
        const sequence = ++requestSeq.current
        const safePageNumber = Number.isInteger(pageNumber) && pageNumber > 0 ? pageNumber : 1
        const offset = (safePageNumber - 1) * HISTORY_PAGE_SIZE
        setLoading(true)
        setError('')
        setEntries([])
        setTotal(0)
        try {
          const result = await requestJson(buildUrl(offset, filters), { method: 'GET' })
          if (sequence !== requestSeq.current) return
          if (!result.response || result.response.ok !== true || !result.body || result.body.ok !== true) {
            const message = result.body && typeof result.body.error === 'string' && result.body.error.length > 0
              ? result.body.error
              : 'load-failed'
            setError(message)
            return
          }
          const list = Array.isArray(result.body.entries) ? result.body.entries : []
          const responseOffset = typeof result.body.offset === 'number' && Number.isFinite(result.body.offset)
            ? result.body.offset
            : offset
          const rawTotal = typeof result.body.total === 'number' && Number.isFinite(result.body.total)
            ? result.body.total
            : list.length
          const serverTotal = Math.max(0, Math.floor(rawTotal))
          if (serverTotal === 0) {
            setEntries([])
            setTotal(0)
            if (safePageNumber > 1) setPage(1)
            return
          }
          const totalPages = Math.max(1, Math.ceil(serverTotal / HISTORY_PAGE_SIZE))
          if (safePageNumber > totalPages || responseOffset >= serverTotal) {
            const target = Math.min(totalPages, Math.max(1, safePageNumber))
            if (target !== safePageNumber) {
              setPage(target)
              return
            }
          }
          setEntries(list)
          setTotal(serverTotal)
        } catch (err) {
          if (sequence === requestSeq.current) setError('network')
        } finally {
          if (sequence === requestSeq.current) setLoading(false)
        }
      }, [buildUrl])

      React.useEffect(function () {
        const trimmed = searchInput.trim()
        if (trimmed === appliedSearch) return undefined
        const timer = setTimeout(function () {
          setPage(1)
          setAppliedSearch(trimmed)
          setExpandedId(null)
        }, 250)
        return function () { clearTimeout(timer) }
      }, [searchInput, appliedSearch])

      React.useEffect(function () {
        setExpandedId(null)
        void fetchPage(page, { type: typeFilter, reply: replyFilter, q: appliedSearch })
      }, [page, typeFilter, replyFilter, appliedSearch, fetchPage])

      const filters = { type: typeFilter, reply: replyFilter, q: appliedSearch }
      const refresh = function () {
        void fetchPage(page, filters)
      }
      const clearFilters = function () {
        setTypeFilter('')
        setReplyFilter('')
        setSearchInput('')
        setAppliedSearch('')
        setExpandedId(null)
        setPage(1)
      }
      const toggleDetails = function (key) {
        setExpandedId(function (previous) { return previous === key ? null : key })
      }
      const hasActiveFilters = Boolean(typeFilter || replyFilter || appliedSearch)
      const errorText = error === 'network' ? t('error.network') : t('history.loadError')

      const typeOptions = [
        h('option', { key: 'all', value: '' }, t('history.filter.allTypes')),
      ].concat(HISTORY_KINDS.map(function (kind) {
        return h('option', { key: kind, value: kind }, historyKindLabel(t, kind))
      }))
      const replyOptions = [
        ['', 'history.filter.allReplies'],
        ['replied', 'history.filter.replied'],
        ['unreplied', 'history.filter.unreplied'],
        ['no-reply', 'history.filter.noReply'],
      ].map(function (pair) {
        return h('option', { key: pair[0] || 'all', value: pair[0] }, t(pair[1]))
      })
      const totalPages = Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE))
      const pageItems = historyPageNumbers(page, totalPages)

      return h(
        'div',
        { className: 'dsh-meow-history' + (embedded ? ' dsh-meow-history-embedded' : '') },
        embedded ? null : h('style', null, CSS),
        embedded ? null : h(
          'div',
          { className: 'dsh-meow-header' },
          h('h2', { className: 'dsh-meow-title' }, t('history.title')),
        ),
        h(
          'div',
          { className: 'dsh-meow-history-toolbar', role: 'search' },
          h('input', {
            id: 'dsh-meow-history-search',
            className: 'dsh-meow-input dsh-meow-history-search',
            type: 'search',
            value: searchInput,
            'aria-label': t('history.searchLabel'),
            placeholder: t('history.searchPlaceholder'),
            autoComplete: 'off',
            spellCheck: false,
            onChange: function (event) { setSearchInput(event.target.value) },
          }),
          h('select', {
            id: 'dsh-meow-history-type',
            className: 'dsh-meow-input dsh-meow-history-filter',
            'aria-label': t('history.filter.type'),
            value: typeFilter,
            onChange: function (event) {
              setTypeFilter(event.target.value)
              setPage(1)
              setExpandedId(null)
            },
          }, typeOptions),
          h('select', {
            id: 'dsh-meow-history-reply',
            className: 'dsh-meow-input dsh-meow-history-filter',
            'aria-label': t('history.filter.reply'),
            value: replyFilter,
            onChange: function (event) {
              setReplyFilter(event.target.value)
              setPage(1)
              setExpandedId(null)
            },
          }, replyOptions),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-meow-button',
              disabled: loading,
              onClick: refresh,
            },
            t('history.refresh'),
          ),
          hasActiveFilters || searchInput.trim().length > 0
            ? h(
              'button',
              { type: 'button', className: 'dsh-meow-button', onClick: clearFilters },
              t('history.reset'),
            )
            : null,
        ),
        !loading && !error
          ? h(
            'div',
            { className: 'dsh-meow-history-summary', 'aria-live': 'polite' },
            t('history.totalPrefix') + String(total) + t('history.totalSuffix'),
          )
          : null,
        error
          ? h(
            'div',
            { className: 'dsh-meow-notice dsh-meow-notice-error', role: 'alert' },
            h('span', null, errorText),
            h(
              'button',
              { type: 'button', className: 'dsh-meow-button', onClick: refresh },
              t('history.retry'),
            ),
          )
          : null,
        loading
          ? h('div', { className: 'dsh-meow-history-empty', role: 'status' }, t('history.loading'))
          : !error && entries.length === 0
            ? h(
              'div',
              { className: 'dsh-meow-history-empty' },
              t('history.empty'),
            )
            : null,
        !loading && entries.length > 0
          ? h(
            'div',
            { className: 'dsh-meow-history-table-wrap' },
            h(
              'table',
              { className: 'dsh-meow-history-table' },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  h('th', { scope: 'col', className: 'dsh-meow-history-col-time' }, t('history.col.time')),
                  h('th', { scope: 'col', className: 'dsh-meow-history-col-type' }, t('history.col.type')),
                  h('th', { scope: 'col' }, t('history.col.message')),
                  h('th', { scope: 'col', className: 'dsh-meow-history-col-reply' }, t('history.col.reply')),
                  h('th', { scope: 'col', className: 'dsh-meow-history-col-workspace' }, t('history.col.workspace')),
                  h('th', { scope: 'col', className: 'dsh-meow-history-col-actions' }, t('history.col.actions')),
                ),
              ),
              h(
                'tbody',
                null,
                entries.map(function (rawEntry, index) {
                  const entry = rawEntry && typeof rawEntry === 'object' ? rawEntry : {}
                  const key = entry.id || entry.taskId || String(index)
                  const expanded = expandedId === key
                  const detailId = 'dsh-meow-history-detail-' + index
                  const replyState = historyReplyState(entry)
                  const replies = Array.isArray(entry.replies) ? entry.replies : []
                  const workspaceName = entry.workspaceName || historyBasename(entry.workspacePath) || '—'
                  const yesNo = function (value) { return value === true ? t('history.yes') : t('history.no') }
                  const valueOrDash = function (value) {
                    return typeof value === 'string' && value.length > 0 ? value : '—'
                  }
                  const detailFields = [
                    ['title', t('history.field.title'), h('pre', { className: 'dsh-meow-history-pre' }, typeof entry.title === 'string' ? entry.title : '')],
                    ['message', t('history.field.message'), h('pre', { className: 'dsh-meow-history-pre' }, typeof entry.message === 'string' ? entry.message : '')],
                    ['type', t('history.field.type'), historyKindLabel(t, entry.kind)],
                    ['status', t('history.field.status'), historyStatusLabel(t, entry.status)],
                    ['sentAt', t('history.field.sentAt'), formatHistoryTime(entry.sentAt, language, true)],
                    ['repliedAt', t('history.field.repliedAt'), formatHistoryTime(entry.repliedAt, language, true)],
                    ['closedAt', t('history.field.closedAt'), formatHistoryTime(entry.closedAt, language, true)],
                    ['closeReason', t('history.field.closeReason'), valueOrDash(entry.closeReason)],
                    ['replyEnabled', t('history.field.replyEnabled'), yesNo(entry.replyEnabled)],
                    ['expectReply', t('history.field.expectReply'), yesNo(entry.expectReply)],
                    ['category', t('history.field.category'), valueOrDash(entry.category)],
                    ['workspacePath', t('history.field.workspacePath'), valueOrDash(entry.workspacePath)],
                    ['workspaceName', t('history.field.workspaceName'), valueOrDash(entry.workspaceName)],
                    ['sessionTitle', t('history.field.sessionTitle'), valueOrDash(entry.sessionTitle)],
                    ['sessionId', t('history.field.sessionId'), valueOrDash(entry.sessionId)],
                    ['agentId', t('history.field.agentId'), valueOrDash(entry.agentId)],
                    ['taskId', t('history.field.taskId'), valueOrDash(entry.taskId)],
                    ['questionId', t('history.field.questionId'), valueOrDash(entry.questionId)],
                    ['replies', t('history.field.replies'), replies.length === 0
                      ? h('span', null, t('history.repliesEmpty'))
                      : h(
                        'div',
                        { className: 'dsh-meow-history-replies' },
                        replies.map(function (rawReply, replyIndex) {
                          const reply = rawReply && typeof rawReply === 'object' ? rawReply : {}
                          const labels = Array.isArray(reply.selectionLabels)
                            ? reply.selectionLabels.filter(function (label) { return typeof label === 'string' && label.length > 0 })
                            : []
                          const replyText = typeof reply.text === 'string' ? reply.text : ''
                          return h(
                            'div',
                            { className: 'dsh-meow-history-reply', key: replyIndex },
                            h(
                              'div',
                              { className: 'dsh-meow-history-reply-meta' },
                              h('span', null, formatHistoryTime(reply.at, language, true)),
                              labels.length > 0
                                ? h('span', null, t('history.selectionPrefix') + labels.join('、'))
                                : null,
                            ),
                            replyText.length > 0
                              ? h('div', { className: 'dsh-meow-history-reply-text' }, replyText)
                              : null,
                          )
                        }),
                      )],
                  ]
                  const detailRow = h(
                    'tr',
                    { className: 'dsh-meow-history-detail-row' },
                    h(
                      'td',
                      { colSpan: 6, id: detailId },
                      h(
                        'dl',
                        { className: 'dsh-meow-history-detail' },
                        detailFields.map(function (field) {
                          return h(
                            React.Fragment,
                            { key: field[0] },
                            h('dt', null, field[1]),
                            h('dd', null, field[2]),
                          )
                        }),
                      ),
                    ),
                  )
                  return h(
                    React.Fragment,
                    { key: key },
                    h(
                      'tr',
                      { className: 'dsh-meow-history-row' },
                      h(
                        'td',
                        null,
                        h(
                          'time',
                          {
                            className: 'dsh-meow-history-time',
                            dateTime: historyDateTimeAttr(entry.sentAt),
                            title: formatHistoryTime(entry.sentAt, language, true),
                          },
                          formatHistoryTime(entry.sentAt, language, false),
                        ),
                      ),
                      h('td', null, h('span', { className: 'dsh-meow-history-chip' }, historyKindLabel(t, entry.kind))),
                      h(
                        'td',
                        null,
                        h(
                          'div',
                          { className: 'dsh-meow-history-message' },
                          h(
                            'div',
                            {
                              className: 'dsh-meow-history-message-title',
                              title: typeof entry.title === 'string' ? entry.title : '',
                            },
                            typeof entry.title === 'string' && entry.title.length > 0 ? entry.title : '—',
                          ),
                          typeof entry.message === 'string' && entry.message.length > 0
                            ? h('div', { className: 'dsh-meow-history-message-body' }, entry.message)
                            : null,
                        ),
                      ),
                      h(
                        'td',
                        null,
                        h(
                          'span',
                          { className: 'dsh-meow-history-chip dsh-meow-history-reply-' + replyState },
                          t('history.reply.' + replyState),
                        ),
                      ),
                      h(
                        'td',
                        null,
                        h(
                          'div',
                          { className: 'dsh-meow-history-workspace', title: typeof entry.workspacePath === 'string' ? entry.workspacePath : '' },
                          h('div', { className: 'dsh-meow-history-workspace-name' }, workspaceName),
                          typeof entry.sessionTitle === 'string' && entry.sessionTitle.length > 0
                            ? h('div', { className: 'dsh-meow-history-workspace-session' }, entry.sessionTitle)
                            : null,
                        ),
                      ),
                      h(
                        'td',
                        null,
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'dsh-meow-button',
                            'aria-expanded': expanded ? 'true' : 'false',
                            'aria-label': (expanded ? t('history.collapse') : t('history.details')) + ': '
                              + (typeof entry.title === 'string' && entry.title.length > 0 ? entry.title : String(key)),
                            ...(expanded ? { 'aria-controls': detailId } : {}),
                            onClick: function () { toggleDetails(key) },
                          },
                          expanded ? t('history.collapse') : t('history.details'),
                        ),
                      ),
                    ),
                    expanded ? detailRow : null,
                  )
                }),
              ),
            ),
          )
          : null,
        !loading && !error && totalPages > 1
          ? h(
            'nav',
            { className: 'dsh-meow-history-pager', 'aria-label': t('history.pageLabel') },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-meow-button',
                disabled: loading || page <= 1,
                onClick: function () { setPage(page - 1); setExpandedId(null) },
              },
              t('history.pagePrev'),
            ),
            pageItems.map(function (item, index) {
              if (item === '…') {
                return h(
                  'span',
                  { key: 'gap-' + index, className: 'dsh-meow-history-page-gap', 'aria-hidden': 'true' },
                  '…',
                )
              }
              const current = item === page
              return h(
                'button',
                {
                  key: 'page-' + item,
                  type: 'button',
                  className: 'dsh-meow-button' + (current ? ' dsh-meow-button-primary' : ''),
                  'aria-current': current ? 'page' : undefined,
                  'aria-label': t('history.pageNumberPrefix') + String(item) + t('history.pageNumberSuffix'),
                  disabled: loading,
                  onClick: function () {
                    if (!current) {
                      setPage(item)
                      setExpandedId(null)
                    }
                  },
                },
                String(item),
              )
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-meow-button',
                disabled: loading || page >= totalPages,
                onClick: function () { setPage(page + 1); setExpandedId(null) },
              },
              t('history.pageNext'),
            ),
            h(
              'span',
              { className: 'dsh-meow-history-page-status', 'aria-live': 'polite' },
              t('history.pageStatusPrefix') + String(page) + t('history.pageStatusMiddle')
                + String(totalPages) + t('history.pageStatusSuffix'),
            ),
          )
          : null,
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        if (typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return ctx.locale.register(NS, { zh: DICTS.zh, en: DICTS.en })
          }, 'dsh-meow-notify: locale dictionaries')
        } else if (ctx.locale && typeof ctx.locale.register === 'function') {
          ctx.locale.register(NS, { zh: DICTS.zh, en: DICTS.en })
        }
        if (typeof ctx.effect === 'function') {
          ctx.effect(function () { return installPresenceReporter() }, 'dsh-meow-notify: presence reporter')
        } else {
          installPresenceReporter()
        }
        const t = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : fallbackText
        const readActiveLocale = function () {
          try {
            const locale = ctx.locale
            if (!locale) return ''
            let snapshot
            if (typeof locale.getSnapshot === 'function') snapshot = locale.getSnapshot()
            else if (typeof locale.getLocale === 'function') snapshot = locale.getLocale()
            return snapshot && typeof snapshot.active === 'string' ? snapshot.active : ''
          } catch (error) {
            return ''
          }
        }
        const MeowSettingsSection = function (props) {
          return h(MeowSettings, Object.assign({}, props || {}, {
            localeId: readActiveLocale() || (props && props.localeId) || '',
          }))
        }
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({
            name: 'settings.section',
            id: 'meow-notify',
            order: 60,
            label: function () { return t('nav') },
            locale: NS,
          }, MeowSettingsSection)
        })
      },
      __test: {
        MeowSettings,
        MeowHistory,
        meowWorkspaceOutline,
        meowExcludedWorkspaceSet,
        meowToggleExcludedWorkspace,
      },
    }
  },
})

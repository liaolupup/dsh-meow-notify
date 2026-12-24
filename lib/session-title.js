/**
 * Resolve a short session title for completion notifications.
 *
 * Preference:
 * 1. the live DSH `sessionTitle` service projection, when mounted;
 * 2. the newest `session/title` event in the session log;
 * 3. the basename of `session.header.cwd`;
 * 4. an empty string (callers fall back to their generic title).
 */

export function createSessionTitleResolver(ctx) {
  return (session) => {
    try {
      const service = ctx?.get?.('sessionTitle')
      const snapshot = service?.get?.(session)
      if (snapshot && typeof snapshot.title === 'string' && snapshot.title.trim().length > 0) {
        return snapshot.title.trim()
      }
    } catch {
      // service absent or not usable for this session; fall through
    }
    try {
      if (typeof session?.snapshotEvents === 'function') {
        const events = session.snapshotEvents()
        if (Array.isArray(events)) {
          for (let i = events.length - 1; i >= 0; i--) {
            const event = events[i]
            if (event?.type === 'session/title'
              && typeof event.data?.title === 'string'
              && event.data.title.trim().length > 0) {
              return event.data.title.trim()
            }
          }
        }
      }
    } catch {
      // snapshot unavailable; fall through to cwd
    }
    try {
      const cwd = session?.header?.cwd
      if (typeof cwd === 'string' && cwd.trim().length > 0) {
        const parts = cwd.trim().split(/[\\/]+/).filter(Boolean)
        if (parts.length > 0) return parts[parts.length - 1]
      }
    } catch {
      // ignore
    }
    return ''
  }
}

export interface FanqieTarget {
  bookId?: string
  chapterId?: string
}

/**
 * 从用户输入里识别番茄小说的链接或 book_id。
 * 支持：纯数字 book_id、/page/<book_id>、/book/<book_id>、/reader/<chapterId>、
 * URL 里的 book_id 查询参数，以及带分享文案的整段消息。识别不了返回 null。
 */
export function parseFanqieTarget(input: string): FanqieTarget | null {
  const text = (input || '').trim()
  if (!text) return null
  if (/^\d{16,}$/.test(text)) return { bookId: text }

  const urlMatch = text.match(/(?:https?:\/\/)?(?:[a-z0-9-]+\.)*fanqienovel\.com\/[^\s"'<>，。！？；、）】]+/i)
  if (urlMatch) {
    const raw = urlMatch[0].replace(/[.,;!?)\]]+$/, '')
    let url: URL
    try {
      url = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw)
    } catch {
      return null
    }
    for (const key of ['book_id', 'bookId', 'item_id', 'itemId']) {
      const value = url.searchParams.get(key)
      if (value && /^\d{16,}$/.test(value)) return { bookId: value }
    }
    let path = url.pathname
    try {
      path = decodeURIComponent(path)
    } catch { /* 保留原始路径 */ }
    const page = path.match(/\/(?:page|book|information|detail)\/(\d{16,})/i)
    if (page) return { bookId: page[1] }
    const reader = path.match(/\/reader\/(\d{16,})/i)
    if (reader) return { chapterId: reader[1] }
    const any = path.match(/\/(\d{16,})(?:\/|$)/)
    if (any) return { bookId: any[1] }
    return null
  }

  const explicit = text.match(/(?:book[_ -]?id|item[_ -]?id)\s*[=:：]\s*(\d{16,})/i)
  return explicit ? { bookId: explicit[1] } : null
}

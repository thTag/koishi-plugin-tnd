export interface FanqieTarget {
  bookId?: string
  chapterId?: string
  /** 需要先跟随跳转才能拿到 book_id 的番茄分享短链 */
  shareUrl?: string
}

/**
 * 从用户输入里识别番茄小说的链接或 book_id。
 * 支持：纯数字 book_id、/page/<book_id>、/book/<book_id>、/reader/<chapterId>、
 * changdunovel.com / fqnovel.com 的分享短链、/ug/pages/book-share?book_id=...、
 * URL 里的 book_id 查询参数，以及带分享文案的整段消息。识别不了返回 null。
 */
export function parseFanqieTarget(input: string): FanqieTarget | null {
  const text = (input || '').trim()
  if (!text) return null
  if (/^\d{16,}$/.test(text)) return { bookId: text }

  const urlMatch = text.match(/(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:fanqienovel|changdunovel|fqnovel)\.com\/[^\s"'<>，。！？；、）】]+/i)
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
    // 短篇分享页把真正的 book_id 放在 report_params.content_id 里（content_id_key=book_id）
    const report = url.searchParams.get('report_params')
    if (report) {
      try {
        const params = JSON.parse(report)
        const key = String(params?.content_id_key || '')
        const contentId = String(params?.content_id || '')
        if ((!key || /^book_?id$/i.test(key)) && /^\d{16,}$/.test(contentId)) return { bookId: contentId }
      } catch { /* report_params 不是 JSON 时忽略 */ }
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
    // 分享短链（如 changdunovel.com/t/v-xxxx/）需要跟随跳转才能拿到 book_id
    return { shareUrl: url.href }
  }

  const explicit = text.match(/(?:book[_ -]?id|item[_ -]?id)\s*[=:：]\s*(\d{16,})/i)
  return explicit ? { bookId: explicit[1] } : null
}

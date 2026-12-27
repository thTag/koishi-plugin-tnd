import { Context, Schema, h } from 'koishi'
import { setTimeout as sleep } from 'timers/promises'
import { TndApi, TndError } from './api'
import { parseFanqieTarget } from './parse'
import type { BookItem, Job, Preview, TndConfig } from './types'
import {
  formatBytes,
  imageElement,
  markdownResult,
  previewText,
  qqMarkdownMessage,
  quickReplies,
  renderPreviewImage,
  renderSearchImage,
  responseMode,
  sendLong,
  textResult,
} from './render'
import { friendlySendError, sendNovelFile } from './transfer'
import { sendUsageLog } from './usage'

export const name = 'novel-downloader'
// puppeteer 是可选依赖：装了就能出图，没装自动降级为文字。
// 这里不 declare module 覆盖 Context.puppeteer，避免和 koishi-plugin-puppeteer 的类型冲突。
export const inject = { required: [], optional: ['puppeteer'] }

export interface Config extends TndConfig {}

export const Config: Schema<Config> = Schema.object({
  apiBase: Schema.string().required().description('你自己部署的 TND 服务地址，如 http://127.0.0.1:18423；若服务端设了 TOMATO_WEB_BASE_PATH，把前缀一并写上（如 http://127.0.0.1:18423/tomato），漏写会自动探测 /tomato'),
  apiPassword: Schema.string().description('TND 服务密码锁密码（TOMATO_WEB_PASSWORD），服务未加锁时留空'),
  maxSearchResults: Schema.number().default(20).min(1).max(50).description('搜索结果最大显示数量'),
  initialWait: Schema.number().default(8000).description('创建任务后首次轮询前的等待时间 (毫秒)'),
  pollInterval: Schema.number().default(5000).description('进度查询频率：向 TND 查询任务进度的间隔 (毫秒)'),
  progressNotifyInterval: Schema.number().default(30000).min(1000).description('下载进度推送最小间隔 (毫秒)，越大越不刷屏'),
  jobTimeout: Schema.number().default(600000).description('单个任务最长等待时间 (毫秒)'),
  fileSendMaxRetries: Schema.number().default(3).min(1).description('文件发送失败最大重试次数'),
  transferMode: Schema.union([
    Schema.const('auto').description('有密码锁时走临时文件，否则直接传下载直链'),
    Schema.const('url').description('把 TND 下载直链交给适配器自行下载（省流量）'),
    Schema.const('file').description('先下载到临时文件再上传（兼容性最好）'),
    Schema.const('base64').description('转成 base64:// 交给适配器（大文件吃内存）'),
  ] as const).default('auto').description('文件传输方式'),
  cleanupJob: Schema.boolean().default(true).description('下载完成后删除服务端任务记录（文件保留）'),
  quickDownload: Schema.boolean().default(true).description('搜索后直接回复数字即可下载'),
  autoDownload: Schema.boolean().default(true).description('消息里直接发番茄链接/分享短链或 book_id 时自动开始下载'),
  linkNotice: Schema.boolean().default(true).description('检测到番茄链接时先发送一条解析提示'),
  linkNoticeText: Schema.string().default('检测到番茄小说链接，正在解析').description('解析提示的文本（linkNotice 开启时生效）'),
  progressNotify: Schema.boolean().default(true).description('是否推送下载进度（关闭后只在完成或失败时回复）'),
  cooldown: Schema.number().default(15).description('同一用户两条下载命令的最小间隔 (秒)，0 关闭'),
  maxConcurrentJobs: Schema.number().default(1).min(1).description('全局并行下载数；TND 2.4.17+ / 2.5.x 服务端只允许 1 个活跃任务，插件会自动串行'),
  usageLogEnabled: Schema.boolean().default(false).description('开启使用记录：用户触发下载时向指定群组/个人发送一条记录'),
  usageLogGroups: Schema.array(Schema.string()).default([]).description('接收使用记录的群号，可填多个；跨平台/多机器人用 平台:群号，如 onebot:123456'),
  usageLogUsers: Schema.array(Schema.string()).default([]).description('接收使用记录的个人号，可填多个；跨平台/多机器人用 平台:用户号，如 onebot:114514'),
  usageLogNickname: Schema.boolean().default(true).description('使用记录中附带用户昵称（昵称与用户号相同时省略）'),
  usageLogTimeZone: Schema.string().default('Asia/Shanghai').description('使用记录时间所用时区（IANA 名称，如 Asia/Shanghai）'),
  maxTextLength: Schema.number().default(1800).min(200).description('单条消息最大字符数'),
  enableImage: Schema.boolean().default(false).description('将搜索结果渲染为图片（需要 koishi-plugin-puppeteer）'),
  imageWidth: Schema.number().default(800).description('图片宽度'),
  debug: Schema.boolean().default(false).description('开启调试日志'),
})

const CACHE_TTL = 10 * 60 * 1000
const CACHE_LIMIT = 200
const FILE_EXT = ['txt', 'epub', 'pdf', 'zip']

export function apply(ctx: Context, config: Config) {
  const api = new TndApi(ctx, config)
  const searchCache = new Map<string, { items: BookItem[]; at: number }>()
  const previewCache = new Map<string, { preview: Preview; at: number }>()
  const lastUsed = new Map<string, number>()
  // 下载任务统一排队；TND 2.5.x 服务端只允许一个活跃任务，插件按版本自动串行
  const pendingDownloads: { session: any; target: string; options: any; userId: string }[] = []
  const busyUsers = new Set<string>()
  let activeDownloads = 0
  // 用户 -> 正在跑的任务，供 tnd 取消 使用
  const activeJobs = new Map<string, { id: number; cancelled: boolean }>()
  let runningJobs = 0

  // 便于在日志里确认插件只加载了一份、指向哪个服务
  ctx.logger.info('novel-downloader 已加载 → %s', api.base)

  // 起服务后自检一次：把 base path 探测结果和版本写进日志，连不上时给出能照做的原因
  setTimeout(() => {
    void (async () => {
      try {
        const status = await api.status()
        ctx.logger.info('TND 连接正常：v%s（%s）', status.version, await api.baseUrl())
      } catch (e: any) {
        ctx.logger.warn('TND 连接自检失败：%s', e.message)
      }
    })()
  }, 0)

  // 容器默认只输出 INFO 及以上，调试开关必须走 info 才看得见
  const debug = (...args: any[]) => {
    if (config.debug) ctx.logger.info('[tnd]', ...args)
  }

  function cacheSet<T>(map: Map<string, { at: number } & T>, key: string, value: T) {
    map.delete(key)
    map.set(key, { ...value, at: Date.now() })
    while (map.size > CACHE_LIMIT) map.delete(map.keys().next().value!)
  }

  function cacheGet<T>(map: Map<string, { at: number } & T>, key: string): T | null {
    const hit = map.get(key)
    if (!hit) return null
    if (Date.now() - hit.at > CACHE_TTL) {
      map.delete(key)
      return null
    }
    return hit
  }

  async function searchBooks(keyword: string) {
    const items = await api.search(keyword)
    return items.filter((item) => item.book_id && item.title)
  }

  async function getPreview(bookId: string) {
    const cached = cacheGet(previewCache, bookId)
    if (cached) return cached.preview
    const preview = await api.preview(bookId)
    cacheSet(previewCache, bookId, { preview })
    return preview
  }

  /** 解析番茄 /reader/<chapterId> 链接：抓取阅读页拿到真正的 book_id。 */
  async function resolveReaderBookId(chapterId: string): Promise<string> {
    let res: Response
    try {
      res = await fetch(`https://fanqienovel.com/reader/${chapterId}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' },
        signal: AbortSignal.timeout(15000),
      })
    } catch (e: any) {
      throw new TndError(`无法访问番茄章节页解析 book_id：${e.message}`)
    }
    if (!res.ok) throw new TndError(`无法打开番茄章节页（HTTP ${res.status}），请改用 /page/<book_id> 链接`)
    const html = await res.text()
    const match = html.match(/["']?book_?id["']?\s*[:=]\s*["']?(\d{16,})/i)
    if (!match) throw new TndError('无法从番茄章节链接解析出 book_id，请改用 /page/<book_id> 链接')
    return match[1]
  }

  /** 跟进番茄分享短链（changdunovel.com/t/...、fqnovel.com/...）的跳转，直到拿到 book_id。 */
  async function resolveShareBookId(shareUrl: string): Promise<string> {
    let current = shareUrl
    for (let step = 0; step < 5; step++) {
      const parsed = parseFanqieTarget(current)
      if (parsed?.bookId) return parsed.bookId
      if (parsed?.chapterId) return resolveReaderBookId(parsed.chapterId)
      let res: Response
      try {
        res = await fetch(current, {
          redirect: 'manual',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36',
          },
          signal: AbortSignal.timeout(15000),
        })
      } catch (e: any) {
        throw new TndError(`无法访问番茄分享链接：${e.message}`)
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        if (!location) break
        current = new URL(location, current).href
        continue
      }
      if (!res.ok) throw new TndError(`番茄分享链接返回 HTTP ${res.status}`)
      const html = await res.text()
      const match = html.match(/["']?book_?id["']?\s*[:=]\s*["']?(\d{16,})/i)
      if (match) return match[1]
      const fromUrl = parseFanqieTarget(current)
      if (fromUrl?.bookId) return fromUrl.bookId
      if (fromUrl?.chapterId) return resolveReaderBookId(fromUrl.chapterId)
      break
    }
    throw new TndError('无法解析番茄分享链接，请改用 /page/<book_id> 链接或直接发 book_id')
  }

  /** 解析 target：番茄链接/book_id，或搜索序号。 */
  async function notifyLinkDetected(session: any, target: string) {
    if (config.linkNotice === false) return
    const text = String(target ?? '').trim()
    if (!/(?:fanqienovel|changdunovel|fqnovel)\.com/i.test(text)) return
    if (!parseFanqieTarget(text)) return
    await session?.send(config.linkNoticeText || '检测到番茄小说链接，正在解析').catch(() => {})
  }

  async function resolveTarget(session: any, target: string): Promise<BookItem | Preview> {
    const text = String(target ?? '').trim()
    const parsed = parseFanqieTarget(text)
    if (parsed?.bookId) return getPreview(parsed.bookId)
    if (parsed?.chapterId) return getPreview(await resolveReaderBookId(parsed.chapterId))
    if (parsed?.shareUrl) return getPreview(await resolveShareBookId(parsed.shareUrl))
    if (/(?:fanqienovel|changdunovel|fqnovel)\.com/i.test(text)) throw new TndError('无法识别这个番茄链接，请使用 /page/<book_id>、/reader/<chapterId> 链接或直接发 book_id')
    const cached = cacheGet(searchCache, String(session?.userId || 'global'))
    if (!cached?.items?.length) throw new TndError('未找到搜索结果，请先使用 tnd 搜索')
    const index = parseInt(target, 10)
    if (!Number.isFinite(index) || index < 1 || index > cached.items.length) {
      throw new TndError(`序号无效，请输入 1-${cached.items.length}`)
    }
    return cached.items[index - 1]
  }

  function parseRange(text?: string, total?: number): { start: number; end: number } | null {
    if (!text) return null
    const [rawStart, rawEnd] = text.split('-').map((part) => part.trim())
    const start = rawStart === '' || rawStart === undefined ? 1 : parseInt(rawStart, 10)
    const end = rawEnd === '' || rawEnd === undefined ? (total || 0) : parseInt(rawEnd, 10)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start) {
      throw new TndError(`章节范围无效：${text}（示例 1-50）`)
    }
    if (total && end > total) throw new TndError(`章节范围超出总数 ${total}`)
    return { start, end }
  }

  function guardCooldown(userId: string) {
    if (!config.cooldown) return
    const last = lastUsed.get(userId) || 0
    const wait = config.cooldown * 1000 - (Date.now() - last)
    if (wait > 0) throw new TndError(`操作太快，请 ${Math.ceil(wait / 1000)} 秒后再试`)
  }

  function progressLine(job: Job) {
    const saved = job.progress?.saved_chapters || 0
    const total = job.progress?.chapter_total || 0
    const pct = total ? Math.round((saved / total) * 100) : 0
    return `📥 正在下载「${job.title || job.book_id}」：${saved}/${total} 章（${pct}%）`
  }

  /** 分片睡眠，期间盯着取消标记。 */
  async function sleepInterruptible(ms: number, userId: string) {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (activeJobs.get(userId)?.cancelled) return
      await sleep(Math.min(250, Math.max(end - Date.now(), 0)))
    }
  }

  /** 轮询任务直到结束；返回最终 Job。 */
  async function waitForJob(session: any, userId: string, jobId: number, options: { format?: string; name?: string }) {
    const deadline = Date.now() + config.jobTimeout
    const progressInterval = Math.max(config.progressNotifyInterval ?? 30_000, 1000)
    let lastNotify = Date.now()
    let lastSaved = -1
    let lastPct = -1
    let lastState = ''
    let nameChosen = false
    let formatChosen = false

    await sleepInterruptible(Math.max(config.initialWait, 0), userId)

    while (Date.now() < deadline) {
      if (activeJobs.get(userId)?.cancelled) throw new TndError('下载已取消')
      let job: Job | undefined
      try {
        job = await api.findJob(jobId)
      } catch (e: any) {
        debug('轮询失败: %s', e.message)
      }
      if (!job) {
        await sleep(config.pollInterval)
        continue
      }

      // 服务端要求人工选择书名/格式时自动应答
      const nameOptions = job.book_name_options || []
      if (nameOptions.length && !nameChosen) {
        const picked = nameOptions.find((option) => option.value === options.name || option.label === options.name) || nameOptions[0]
        await api.chooseBookName(jobId, picked.value).catch((e) => debug('选择书名失败: %s', e.message))
        nameChosen = true
      }
      const formatOptions = job.format_options || []
      if (formatOptions.length && !formatChosen) {
        const wanted = options.format?.toLowerCase()
        const picked = formatOptions.find((option) => option.value === wanted || option.label === wanted) || formatOptions[0]
        await api.chooseFormat(jobId, picked.value).catch((e) => debug('选择格式失败: %s', e.message))
        formatChosen = true
      }

      const state = String(job.state || '')
      if (state !== lastState) {
        debug('任务 %d 状态: %s', jobId, state)
        lastState = state
      }
      if (state === 'done') return job
      if (state === 'failed') throw new TndError(job.message || '服务端下载失败')
      if (state === 'canceled') throw new TndError('任务已被取消')

      const saved = job.progress?.saved_chapters || 0
      const total = job.progress?.chapter_total || 0
      const pct = total ? Math.round((saved / total) * 100) : 0
      if (config.progressNotify !== false && saved > 0 && saved !== lastSaved && pct !== lastPct && Date.now() - lastNotify >= progressInterval) {
        lastSaved = saved
        lastPct = pct
        lastNotify = Date.now()
        await session.send(progressLine(job)).catch(() => {})
      }
      await sleepInterruptible(config.pollInterval, userId)
    }

    await api.cancelJob(jobId).catch(() => {})
    throw new TndError(`等待超时（${Math.round(config.jobTimeout / 1000)} 秒），任务 ${jobId} 已取消`)
  }

  /** 在服务端目录里找刚生成的文件（文件名/扩展名/时间三重匹配）。 */
  async function locateOutput(job: Job, title: string): Promise<{ rel: string; name: string; dir?: boolean; size?: number }> {
    const titles = [title, job.title, job.book_id].filter(Boolean).map((value) => String(value))
    let rootPath = ''
    try {
      const [full, status] = await Promise.all([api.fullConfig(), api.status()])
      const savePath = (full?.save_path || '').replace(/\/+$/, '')
      const saveDir = (status?.save_dir || '').replace(/\/+$/, '')
      if (savePath && saveDir && savePath.startsWith(saveDir + '/')) rootPath = savePath.slice(saveDir.length + 1)
      else if (savePath) rootPath = savePath.replace(/^\/+/, '')
    } catch { /* 无权限时按根目录找 */ }

    const deadline = Date.now() + 90_000
    let scanned = false
    while (Date.now() < deadline) {
      let items = [] as Awaited<ReturnType<typeof api.library>>
      try {
        items = await api.library(rootPath, !scanned)
        scanned = true
      } catch (e: any) {
        debug('读取目录失败: %s', e.message)
      }
      const created = (job.created_ms || 0) - 5000
      const matched = items.find((item) => {
        if (item.kind !== 'file' && item.kind !== 'dir') return false
        const ext = (item.name.split('.').pop() || '').toLowerCase()
        if (item.kind === 'file' && !FILE_EXT.includes(ext)) return false
        if (created && (item.modified_ms || 0) < created) return false
        return titles.some((title) => item.name.startsWith(title))
      })
      if (matched) return { rel: matched.rel_path, name: matched.name, dir: matched.kind === 'dir', size: matched.size }
      await sleep(3000)
    }
    throw new TndError('任务已完成，但没在服务端目录里找到生成的文件')
  }

  const tnd = ctx.command('tnd', '番茄小说下载器')
    .usage([
      '用法：',
      '  tnd 搜索 斗破苍穹      搜索小说',
      '  tnd 预览 1             看简介再决定',
      '  tnd 下载 1             下载第 1 个结果',
      '  tnd 下载 1 --range 1-50  只下前 50 章',
      '  tnd 取消               取消当前下载',
      '',
      '搜索后直接回数字 1-20 也能下载。',
    ].join('\n'))

  // ========== 搜索 ==========
  const searchCmd = tnd.subcommand('.搜索 <keyword:text>', '搜索小说')
  searchCmd.alias('.search')
  searchCmd.usage('用法：tnd 搜索 斗破苍穹')
  searchCmd.example('tnd 搜索 斗破苍穹')
  searchCmd.action(async ({ session }, keyword) => {
    if (!keyword?.trim()) return '用法：tnd 搜索 小说名'
    const userId = String(session?.userId || 'global')
    try {
      const items = await searchBooks(keyword.trim())
      if (!items.length) return '没有找到相关小说。'
      cacheSet(searchCache, userId, { items })

      if (responseMode(session) === 'onebot' || responseMode(session) === 'unknown') {
        const image = await renderSearchImage(ctx, keyword, items, config)
        if (image) return imageElement(image)
        await sendLong(session, textResult(items, keyword, config.maxSearchResults), config.maxTextLength)
        return
      }
      if (responseMode(session) === 'qq') {
        const image = await renderSearchImage(ctx, keyword, items, config)
        if (image) return imageElement(image)
        const rows = quickReplies(items, config.maxSearchResults)
        return qqMarkdownMessage(markdownResult(items, keyword, config.maxSearchResults), rows)
      }
      const image = await renderSearchImage(ctx, keyword, items, config)
      if (image) return imageElement(image)
      if (responseMode(session) === 'telegram') {
        return h('message', { type: 'markdown' }, markdownResult(items, keyword, config.maxSearchResults))
      }
      return textResult(items, keyword, config.maxSearchResults)
    } catch (e: any) {
      ctx.logger.warn('搜索失败: %s', e.message)
      return `搜索失败: ${e.message}`
    }
  })

  // ========== 预览 ==========
  const previewCmd = tnd.subcommand('.预览 <target>', '预览小说信息')
  previewCmd.alias('.preview')
  previewCmd.usage('用法：tnd 预览 1（序号来自上一次搜索）')
  previewCmd.example('tnd 预览 1')
  previewCmd.action(async ({ session }, target) => {
    if (!target) return '用法：tnd 预览 <序号|book_id>'
    await notifyLinkDetected(session, target)
    try {
      const book = await resolveTarget(session, target)
      const preview = 'book_name' in book ? book : await getPreview(book.book_id)
      const image = await renderPreviewImage(ctx, preview, config.imageWidth)
      if (image) return imageElement(image)
      const text = previewText(preview)
      await sendLong(session, text, config.maxTextLength)
    } catch (e: any) {
      return `预览失败: ${e.message}`
    }
  })

  // ========== 下载 ==========
  function maxConcurrentDownloads() {
    const configured = Math.max(config.maxConcurrentJobs || 1, 1)
    const match = api.serverVersion?.match(/^v?(\d+)\.(\d+)\.(\d+)/)
    if (!match) return 1
    const [major, minor, patch] = match.slice(1, 4).map(Number)
    // TND 2.4.17 起 /api/jobs 只允许一个 Queued/Running 任务，客户端必须串行
    if (major > 2 || (major === 2 && (minor > 4 || (minor === 4 && patch >= 17)))) return 1
    return configured
  }

  async function executeDownload(session: any, target: string, options: any = {}, fromQueue = false) {
    const userId = String(session?.userId || 'global')

    try {
      await notifyLinkDetected(session, target)
      if (!fromQueue) guardCooldown(userId)

      const resolved = await resolveTarget(session, target)
      const preview = 'book_name' in resolved ? resolved : null
      const book: BookItem = preview
        ? { book_id: preview.book_id, title: preview.book_name, author: preview.author }
        : (resolved as BookItem)

      const range = parseRange(options?.range, preview?.chapter_count)
      if (config.usageLogEnabled) {
        void sendUsageLog(ctx, session, book, config, range || undefined).catch((e: any) => {
          ctx.logger.warn('使用记录发送异常: %s', e?.message || e)
        })
      }
      const job = await api.createJob(book.book_id, range || undefined)
      lastUsed.set(userId, Date.now())
      activeJobs.set(userId, { id: job.id, cancelled: false })
      runningJobs++

      try {
        await session?.send(`📥 已创建任务 #${job.id}：${book.title}${range ? `（第 ${range.start}-${range.end} 章）` : ''}，开始下载...`)
        const finished = await waitForJob(session, userId, job.id, { format: options?.format, name: options?.name })
        const saved = finished.progress?.saved_chapters || 0
        const total = finished.progress?.chapter_total || 0
        if (total && saved < total) {
          await session?.send(`⚠️ 有 ${total - saved} 章失败，继续发送已下载的 ${saved} 章`).catch(() => {})
        }
        const output = await locateOutput(finished, book.title)
        const extension = output.dir ? 'zip' : (output.name.split('.').pop() || 'txt')
        let fileName = options?.name || output.name
        if (!fileName.toLowerCase().endsWith('.' + extension)) fileName += '.' + extension
        const sizeText = formatBytes(output.size)
        await session?.send(`✅ 下载完成：${output.name}（${sizeText}），正在发送${output.dir ? '压缩包' : '文件'}...`).catch(() => {})
        let message: any
        try {
          const result = await sendNovelFile(ctx, session, api, output.rel, fileName, config, { zipped: output.dir, sizeText })
          if (typeof result === 'string') message = result
          else {
            // 非 OneBot 适配器由我们自己发送，才能捕获「没权限发文件」这类错误。
            // 注意 session.send 会吞异常（只打 warn），必须直接调 bot.sendMessage。
            await session.bot.sendMessage(session.channelId, h.normalize(result), session.event?.referrer, { session })
            message = `✅ 文件「${fileName}」已发送（大小 ${sizeText}）`
          }
        } catch (e: any) {
          const hint = friendlySendError(e)
          const link = output.dir ? api.zipUrl(output.rel) : api.downloadUrl(output.rel)
          ctx.logger.warn('文件发送失败 %s: %s', fileName, e.message)
          return [
            `❌ 文件「${fileName}」发送失败${hint ? '：' + hint + '。' : '。'}`,
            `文件已生成在服务器，可点这里手动下载：${link}`,
            `（原始错误：${e.message}）`,
          ].join('\n')
        }
        if (config.cleanupJob) api.deleteJob(job.id).catch((e) => ctx.logger.warn('清理任务 %d 失败: %s', job.id, e.message))
        return message
      } finally {
        const active = activeJobs.get(userId)
        if (active?.id === job.id) activeJobs.delete(userId)
        runningJobs = Math.max(runningJobs - 1, 0)
      }
    } catch (e: any) {
      if (e instanceof TndError) return e.message === '下载已取消' ? '' : e.message
      ctx.logger.warn('下载失败: %s', e.message)
      return `下载失败: ${e.message}`
    }
  }

  /** 按可用并发槽和用户串行约束启动排队任务。 */
  function scheduleDownloads() {
    const limit = maxConcurrentDownloads()
    while (activeDownloads < limit) {
      const index = pendingDownloads.findIndex((task) => !busyUsers.has(task.userId))
      if (index < 0) break
      const [task] = pendingDownloads.splice(index, 1)
      activeDownloads++
      busyUsers.add(task.userId)
      void (async () => {
        let result: any
        try {
          result = await executeDownload(task.session, task.target, task.options, true)
        } catch (e: any) {
          result = `下载失败: ${e.message}`
        }
        try {
          if (result) await task.session?.send(result).catch(() => {})
        } finally {
          activeDownloads = Math.max(activeDownloads - 1, 0)
          busyUsers.delete(task.userId)
          scheduleDownloads()
        }
      })()
    }
  }

  async function runDownload(session: any, target: string, options: any = {}) {
    if (!target) return '用法：tnd 下载 序号 [--range 1-50]'
    const userId = String(session?.userId || 'global')
    if (activeDownloads >= maxConcurrentDownloads() || pendingDownloads.length || busyUsers.has(userId)) {
      pendingDownloads.push({ session, target, options, userId })
      const ahead = pendingDownloads.length - 1 + activeDownloads
      scheduleDownloads()
      return `📚 已加入下载队列（前面还有 ${ahead} 个任务），当前任务完成后会自动开始`
    }
    activeDownloads++
    busyUsers.add(userId)
    let result: any
    try {
      result = await executeDownload(session, target, options)
    } finally {
      activeDownloads = Math.max(activeDownloads - 1, 0)
      busyUsers.delete(userId)
      scheduleDownloads()
    }
    return result
  }

  const downloadCmd = tnd.subcommand('.下载 <target>', '下载小说')
    .option('format', '-f <format:string> 输出格式（txt/epub/pdf），服务端要求选择时生效')
    .option('range', '-r <range:string> 章节范围，如 1-50')
    .option('name', '-n <name:string> 指定文件名')
  downloadCmd.alias('.download')
  downloadCmd.usage('用法：tnd 下载 1（序号来自上一次搜索）')
  downloadCmd.example('tnd 下载 1 --range 1-50')
  downloadCmd.action(({ session, options }, target) => runDownload(session, target, options))

  const cancelCmd = tnd.subcommand('.取消', '取消当前下载')
  cancelCmd.alias('.cancel')
  cancelCmd.usage('用法：tnd 取消（取消自己正在进行的下载）')
  cancelCmd.example('tnd 取消')
  cancelCmd.action(async ({ session }) => {
    const userId = String(session?.userId || 'global')
    const active = activeJobs.get(userId)
    if (!active) return '你当前没有正在进行的下载。'
    if (active.cancelled) return `任务 #${active.id} 正在取消中。`
    active.cancelled = true
    try {
      await api.cancelJob(active.id)
    } catch (e: any) {
      active.cancelled = false
      return `取消失败: ${e.message}`
    }
    return `🛑 已取消任务 #${active.id}，不再等待下载`
  })

  // 自动识别番茄链接/book_id，以及搜索后直接回数字下载
  if (config.quickDownload || config.autoDownload !== false) {
    ctx.middleware(async (session, next) => {
      const text = session.content?.trim()
      if (!text) return next()
      if (config.autoDownload !== false && !/^[/!.]?tnd(?:\s|$)/i.test(text) && parseFanqieTarget(text)) {
        return runDownload(session, text)
      }
      if (!config.quickDownload || !/^\d{1,2}$/.test(text)) return next()
      const cached = cacheGet(searchCache, String(session.userId || 'global'))
      if (!cached?.items?.length) return next()
      const index = parseInt(text, 10)
      if (index < 1 || index > cached.items.length) return `序号无效，请输入 1-${cached.items.length}`
      return runDownload(session, text)
    }, true)
  }
}

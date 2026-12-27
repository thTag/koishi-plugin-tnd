import type { Context } from 'koishi'
import type { BookItem, TndConfig } from './types'

export interface UsageRange {
  start: number
  end: number
}

export interface UsageTarget {
  kind: 'group' | 'user'
  platform?: string
  id: string
}

let warnedNoTargets = false

/** 解析 平台:目标 形式；private: 前缀留给私聊频道本身，不当作平台。 */
function splitUsageTarget(raw: string): { platform?: string; id: string } | null {
  const text = String(raw ?? '').trim()
  if (!text) return null
  const index = text.indexOf(':')
  if (index > 0) {
    const prefix = text.slice(0, index).trim()
    const rest = text.slice(index + 1).trim()
    if (prefix !== 'private' && rest) return { platform: prefix, id: rest }
  }
  return { id: text }
}

export function usageTargets(config: TndConfig): UsageTarget[] {
  const result: UsageTarget[] = []
  const seen = new Set<string>()
  const add = (kind: 'group' | 'user', raw: string) => {
    const parsed = splitUsageTarget(raw)
    if (!parsed) return
    const key = `${kind}:${parsed.platform || ''}:${parsed.id}`
    if (seen.has(key)) return
    seen.add(key)
    result.push({ kind, ...parsed })
  }
  for (const raw of config.usageLogGroups || []) add('group', raw)
  for (const raw of config.usageLogUsers || []) add('user', raw)
  return result
}

export function formatUsageTime(date: Date, timeZone = 'Asia/Shanghai') {
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }
  try {
    return new Intl.DateTimeFormat('sv-SE', { ...options, timeZone: timeZone || 'Asia/Shanghai' }).format(date)
  } catch {
    return new Intl.DateTimeFormat('sv-SE', { ...options, timeZone: 'Asia/Shanghai' }).format(date)
  }
}

function usageUserName(session: any, userId: string) {
  const raw = session?.author?.name || session?.event?.user?.name || session?.username
  if (typeof raw !== 'string') return ''
  const name = raw.replace(/\s+/g, ' ').trim().slice(0, 24)
  return name && name !== userId ? name : ''
}

export function formatUsageLog(session: any, book: BookItem, config: TndConfig, range?: UsageRange, now = new Date()) {
  const userId = String(session?.userId || session?.author?.id || '未知')
  const nickname = config.usageLogNickname === false ? '' : usageUserName(session, userId)
  const user = nickname ? `${userId}/${nickname}` : userId
  const group = session?.guildId ? ` 群(${String(session.guildId)})` : ''
  const title = String(book.title || '').replace(/\s+/g, ' ').trim() || book.book_id
  const rangeText = range ? ` 区间(${range.start}-${range.end})` : ''
  return `[${formatUsageTime(now, config.usageLogTimeZone)}] [tnd] 用户(${user})${group} 目标(${book.book_id}): ${title}${rangeText}`
}

function candidateBots(ctx: Context, session: any, platform?: string) {
  const bots: any[] = Array.isArray((ctx as any).bots) ? (ctx as any).bots : []
  const targetPlatform = platform || session?.bot?.platform || session?.platform
  let candidates = targetPlatform ? bots.filter((bot) => bot?.platform === targetPlatform) : []
  if (!platform && session?.bot) {
    candidates = [session.bot, ...candidates.filter((bot) => bot !== session.bot)]
  }
  if (!candidates.length && !platform) candidates = bots.slice()
  const rank = (bot: any) => (bot?.isActive !== false ? 2 : 0) + (bot?.hidden ? 0 : 1)
  return candidates.sort((a, b) => rank(b) - rank(a))
}

function userChannelIds(bot: any, id: string) {
  const text = String(id)
  if (text.startsWith('private:')) return [text]
  const platform = String(bot?.platform || '').toLowerCase()
  if (platform.includes('onebot') || platform.includes('llonebot') || platform.includes('napcat')) {
    return [`private:${text}`]
  }
  return [text, `private:${text}`]
}

async function sendToTarget(ctx: Context, session: any, target: UsageTarget, text: string) {
  const bots = candidateBots(ctx, session, target.platform)
  if (!bots.length) throw new Error(`找不到平台 ${target.platform || session?.bot?.platform || '未知'} 的机器人`)
  let lastError: any
  for (const bot of bots) {
    const channelIds = target.kind === 'group' ? [target.id] : userChannelIds(bot, target.id)
    for (const channelId of channelIds) {
      try {
        await bot.sendMessage(channelId, text)
        return
      } catch (error) {
        lastError = error
      }
    }
  }
  throw lastError || new Error('没有可用的发送机器人')
}

export async function sendUsageLog(ctx: Context, session: any, book: BookItem, config: TndConfig, range?: UsageRange) {
  if (!config.usageLogEnabled) return
  const targets = usageTargets(config)
  if (!targets.length) {
    if (!warnedNoTargets) {
      warnedNoTargets = true
      ctx.logger.warn('使用记录已开启，但未配置 usageLogGroups / usageLogUsers')
    }
    return
  }
  const text = formatUsageLog(session, book, config, range)
  await Promise.all(targets.map(async (target) => {
    try {
      await sendToTarget(ctx, session, target, text)
    } catch (error: any) {
      ctx.logger.warn('使用记录发送失败（%s %s）: %s', target.kind, target.id, error?.message || error)
    }
  }))
}

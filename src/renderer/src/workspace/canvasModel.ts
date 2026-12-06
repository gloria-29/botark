import type { MuseApproval, PlatformId } from '@adapters/types'
import {
  isHumanRoomMessage,
  normalizeMentionName,
  stripFinalPrefix,
  type CollabRoom,
  type RoomMessage
} from '@/rooms/model'
import { isToolRequest } from '@/rooms/toolRequests'
import type { Bot, BotAccount, BotActivity, ChatMediaPart, ChatMessage } from '@/types'
import { isRoomFinalDeliverable } from './roomTasks'

export type NeedsYouKind = 'approval' | 'failed' | 'no-reply' | 'room-error' | 'unread' | 'final'

export interface NeedsYouItem {
  id: string
  kind: NeedsYouKind
  priority: number
  title: string
  detail?: string
  at: number
  botId?: string
  roomId?: string
  messageId?: string
  accountId?: string
  platformId?: PlatformId
  approval?: MuseApproval
}

export interface WorkingItem {
  id: string
  targetKind: 'bot' | 'room'
  targetId: string
  name: string
  platformId?: PlatformId
  botIds: string[]
  statusText: string
  detail?: string
  progress?: { current: number; total: number }
  toolName?: string
  busy: boolean
}

export type ArtifactKind = 'final' | 'document' | 'code' | 'image' | 'file' | 'html'

export interface ArtifactItem {
  id: string
  kind: ArtifactKind
  title: string
  previewText?: string
  language?: string
  code?: string
  html?: string
  media?: ChatMediaPart[]
  botId?: string
  roomId?: string
  messageId: string
  authorBotId?: string
  authorName: string
  platformId?: PlatformId
  createdAt: number
}

export interface CanvasSummary {
  needsYouCount: number
  workingCount: number
  artifactCount: number
  onlineAccounts: number
  errorAccounts: number
}

export interface CollectNeedsYouInput {
  bots: Bot[]
  accounts: Record<string, BotAccount>
  messages: Record<string, ChatMessage[]>
  rooms: CollabRoom[]
  roomErrors: Record<string, string | undefined>
  approvals?: Array<{ accountId: string; platformId: PlatformId; approval: MuseApproval; botId?: string }>
}

export interface CollectWorkingNowInput {
  bots: Bot[]
  accounts: Record<string, BotAccount>
  messages: Record<string, ChatMessage[]>
  typing: Record<string, boolean>
  activity: Record<string, BotActivity>
  rooms: CollabRoom[]
  speakers: Record<string, string | undefined>
  turnProgress: Record<string, { turn: number; limit: number } | undefined>
  liveReplies: Record<string, RoomMessage | undefined>
  webSessionByBot?: Record<string, boolean>
}

export interface CollectArtifactsInput {
  bots: Bot[]
  messages: Record<string, ChatMessage[]>
  rooms: CollabRoom[]
}

export interface ArtifactFilter {
  kind?: ArtifactKind | 'all'
  query?: string
  authorBotId?: string
  roomId?: string
}

const DIRECT_SCAN_LIMIT = 30
const ARTIFACT_LIMIT = 100
const SNIPPET_LENGTH = 180

const TERMINAL_APPROVAL_STATUSES = new Set([
  'approved',
  'allowed',
  'denied',
  'rejected',
  'timed_out',
  'expired',
  'cancelled',
  'canceled',
  'resolved',
  'decided'
])

interface ScannedFence {
  language?: string
  code: string
  start: number
  end: number
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function snippet(text: string, maxLength = SNIPPET_LENGTH): string | undefined {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return undefined
  if (collapsed.length <= maxLength) return collapsed
  return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`
}

function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
}

function cleanInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function scanFences(text: string): ScannedFence[] {
  const parts = text.split(/(\r?\n)/)
  const fences: ScannedFence[] = []
  let offset = 0
  let open:
    | { char: string; length: number; language?: string; bodyStart: number; start: number }
    | undefined

  const pushFence = (end: number, bodyEnd: number) => {
    if (!open) return
    const code = text.slice(open.bodyStart, bodyEnd).replace(/\r\n/g, '\n').replace(/\n+$/, '')
    fences.push({
      ...(open.language ? { language: open.language } : {}),
      code,
      start: open.start,
      end
    })
    open = undefined
  }

  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]!
    const newline = parts[i + 1] ?? ''
    const lineEnd = offset + line.length + newline.length
    if (!open) {
      const match = /^[ \t]*(`{3,}|~{3,})[ \t]*(.*)$/.exec(line)
      if (match) {
        const marker = match[1]!
        const info = match[2]!.trim()
        if (!marker.startsWith('`') || !info.includes('`')) {
          const rawLanguage = info.split(/[\s,{]+/)[0]?.replace(/^\./, '') ?? ''
          open = {
            char: marker[0]!,
            length: marker.length,
            ...(rawLanguage ? { language: rawLanguage.toLowerCase() } : {}),
            bodyStart: lineEnd,
            start: offset
          }
        }
      }
    } else {
      const closing = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (closing && closing[1]![0] === open.char && closing[1]!.length >= open.length) {
        pushFence(lineEnd, offset)
      }
    }
    offset = lineEnd
  }
  if (open) pushFence(text.length, text.length)
  return fences
}

function stripFencedCodeBlocks(text: string): string {
  const fences = scanFences(text)
  if (!fences.length) return text
  let result = ''
  let cursor = 0
  for (const fence of fences) {
    result += `${text.slice(cursor, fence.start)}\n`
    cursor = fence.end
  }
  return result + text.slice(cursor)
}

export function extractFirstHeading(text: string): string | undefined {
  const htmlTitle = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(text) ?? /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(text)
  if (htmlTitle) {
    const cleaned = cleanInlineMarkdown(stripHtml(htmlTitle[1]!))
    if (cleaned) return cleaned
  }
  const prose = stripFencedCodeBlocks(text)
  const match = /^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(prose)
  if (!match) return undefined
  return cleanInlineMarkdown(match[1]!) || undefined
}

function firstMeaningfulLine(text: string): string | undefined {
  for (const rawLine of stripFencedCodeBlocks(text).split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed) || /^[|\s:-]+$/.test(trimmed)) continue
    const stripped = trimmed
      .replace(/^(?:>\s*)+/, '')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^(?:[-*+]|\d+\.)\s+/, '')
      .replace(/^\|/, '')
    const cleaned = cleanInlineMarkdown(stripped)
    if (cleaned) return cleaned
  }
  return undefined
}

function deriveTitle(text: string, fallback: string): string {
  const heading = extractFirstHeading(text) ?? firstMeaningfulLine(text) ?? fallback
  return heading.length > 80 ? `${heading.slice(0, 79).trimEnd()}…` : heading
}

function isSubstantialMarkdown(text: string): boolean {
  const prose = stripFencedCodeBlocks(text).trim()
  if (prose.length < 200) return false
  return (
    /^#{1,6}[ \t]+\S/m.test(prose) ||
    /^[ \t]*\|.+\|[ \t]*$/m.test(prose) ||
    /^[ \t]*\|?.+\|[ \t]*:?-{3,}/m.test(prose) ||
    /^[ \t]*(?:[-*+]|\d+\.)[ \t]+\S/m.test(prose)
  )
}

function mediaBaseName(part: ChatMediaPart): string {
  const name = part.name?.trim()
  if (name) return name
  const tail = part.path.split(/[\\/]/).filter(Boolean).at(-1)
  return tail || (part.kind === 'image' ? 'Image' : 'File')
}

function mediaSummary(media: readonly ChatMediaPart[] | undefined): string | undefined {
  if (!media?.length) return undefined
  const first = mediaBaseName(media[0]!)
  return media.length > 1 ? `${first} (+${media.length - 1})` : first
}

function messagePreview(text: string, media?: readonly ChatMediaPart[]): string | undefined {
  return snippet(text) ?? mediaSummary(media)
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
}

function isSupersededDirectTurn(recent: readonly ChatMessage[], failedIndex: number): boolean {
  for (let i = failedIndex + 1; i < recent.length; i++) {
    const newer = recent[i]!
    if (newer.role === 'bot') return true
    if (newer.delivery === 'sent' || newer.delivery === 'accepted') return true
  }
  return false
}

export function collectNeedsYou(input: CollectNeedsYouInput): NeedsYouItem[] {
  const items: NeedsYouItem[] = []
  const botsWithActiveFailure = new Set<string>()

  for (const entry of input.approvals ?? []) {
    const status = entry.approval.status.trim().toLowerCase()
    if (TERMINAL_APPROVAL_STATUSES.has(status)) continue
    const botId = entry.botId ?? input.bots.find((bot) => bot.accountIds.includes(entry.accountId))?.id
    const detail = entry.approval.detail ?? entry.approval.reason
    items.push({
      id: `approval:${entry.accountId}:${entry.approval.id}`,
      kind: 'approval',
      priority: 0,
      title: entry.approval.title,
      ...(detail ? { detail } : {}),
      at: 0,
      ...(botId ? { botId } : {}),
      accountId: entry.accountId,
      platformId: entry.platformId,
      approval: entry.approval
    })
  }

  for (const bot of input.bots) {
    const chatMessages = input.messages[bot.id] ?? []
    const recent = chatMessages.slice(-DIRECT_SCAN_LIMIT)
    for (let i = 0; i < recent.length; i++) {
      const message = recent[i]!
      if (message.role !== 'user' || (message.delivery !== 'failed' && message.delivery !== 'no-reply')) continue
      if (isSupersededDirectTurn(recent, i)) continue
      const kind = message.delivery
      const preview = snippet(message.text)
      const detail = [message.error, preview].filter(Boolean).join(' · ')
      items.push({
        id: `${kind}:${message.id}`,
        kind,
        priority: kind === 'failed' ? 1 : 2,
        title: kind === 'failed' ? 'Message not sent' : 'Delivered, but no reply',
        ...(detail ? { detail } : {}),
        at: message.createdAt,
        botId: bot.id,
        messageId: message.id,
        accountId: message.accountId,
        platformId: bot.platformId
      })
      botsWithActiveFailure.add(bot.id)
    }

    if (bot.unread > 0 && !botsWithActiveFailure.has(bot.id)) {
      const latestBotMessage = chatMessages.findLast((message) => message.role === 'bot')
      const detail = latestBotMessage
        ? messagePreview(latestBotMessage.text, latestBotMessage.media)
        : `${bot.unread} unread`
      items.push({
        id: `unread:${bot.id}`,
        kind: 'unread',
        priority: 3,
        title: bot.name,
        ...(detail ? { detail } : {}),
        at: latestBotMessage?.createdAt ?? 0,
        botId: bot.id,
        ...(latestBotMessage ? { messageId: latestBotMessage.id } : {}),
        accountId: bot.activeAccountId,
        platformId: bot.platformId
      })
    }
  }

  for (const room of input.rooms) {
    const noticeIndex = room.messages.findLastIndex((message) => message.notice === true)
    const latestNotice = noticeIndex >= 0 ? room.messages[noticeIndex] : undefined
    const roomError = input.roomErrors[room.id]?.trim()
    if (roomError) {
      const at = latestNotice?.createdAt ?? room.messages.at(-1)?.createdAt ?? room.createdAt ?? 0
      items.push({
        id: `room-error:${room.id}`,
        kind: 'room-error',
        priority: 2,
        title: room.title,
        detail: roomError,
        at,
        roomId: room.id,
        ...(latestNotice ? { messageId: latestNotice.id } : {})
      })
    } else if (latestNotice && noticeIndex >= 0) {
      const resolvedLater = room.messages
        .slice(noticeIndex + 1)
        .some((message) => isHumanRoomMessage(message) || isRoomFinalDeliverable(room, message))
      if (!resolvedLater) {
        items.push({
          id: `room-error:${room.id}`,
          kind: 'room-error',
          priority: 2,
          title: room.title,
          detail: latestNotice.text,
          at: latestNotice.createdAt ?? 0,
          roomId: room.id,
          messageId: latestNotice.id
        })
      }
    }

    const lastHumanIndex = room.messages.findLastIndex(isHumanRoomMessage)
    const finalIndex = room.messages.findLastIndex((message) => isRoomFinalDeliverable(room, message))
    if (finalIndex >= 0) {
      const finalMessage = room.messages[finalIndex]!
      const belongsToCurrentRound = room.finalId === finalMessage.id || finalIndex > lastHumanIndex
      if (belongsToCurrentRound) {
        const body = stripFinalPrefix(finalMessage.text).trim()
        const author = room.members.find((member) => member.botId === finalMessage.authorBotId)
        const detail = messagePreview(body, finalMessage.media)
        items.push({
          id: `final:${room.id}:${finalMessage.id}`,
          kind: 'final',
          priority: 4,
          title: deriveTitle(body, room.title),
          ...(detail ? { detail } : {}),
          at: finalMessage.createdAt ?? 0,
          roomId: room.id,
          messageId: finalMessage.id,
          ...(finalMessage.authorBotId ? { botId: finalMessage.authorBotId } : {}),
          ...(author ? { platformId: author.platform } : {})
        })
      }
    }
  }

  items.sort((a, b) => a.priority - b.priority || b.at - a.at || compareStrings(a.id, b.id))
  return items
}

function findRunningToolName(messages: readonly ChatMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const tools = messages[i]!.tools
    if (!tools?.length) continue
    for (let j = tools.length - 1; j >= 0; j--) {
      const tool = tools[j]!
      if (tool.status === 'running') return tool.name
    }
  }
  return undefined
}

export function collectWorkingNow(input: CollectWorkingNowInput): WorkingItem[] {
  const items: WorkingItem[] = []

  for (const bot of input.bots) {
    const activity = input.activity[bot.activeAccountId]
    const typing = input.typing[bot.id] === true
    if (!typing && !activity?.busy) continue

    const chatMessages = input.messages[bot.id] ?? []
    const toolName = findRunningToolName(chatMessages)
    const emoji = activity?.emoji ? `${activity.emoji} ` : ''
    const statusText = activity?.text
      ? `${emoji}${activity.text}`
      : toolName
        ? `Running ${toolName}…`
        : activity?.busy
          ? `${emoji}Working…`
          : 'Typing…'
    const latestUser = chatMessages.findLast((message) => message.role === 'user')
    const detail = activity?.ctaLabel ?? (latestUser ? messagePreview(latestUser.text) : undefined)

    items.push({
      id: `bot:${bot.id}`,
      targetKind: 'bot',
      targetId: bot.id,
      name: bot.name,
      platformId: bot.platformId,
      botIds: [bot.id],
      statusText,
      ...(detail ? { detail } : {}),
      ...(toolName ? { toolName } : {}),
      busy: true
    })
  }

  for (const room of input.rooms) {
    const speaker = input.speakers[room.id]?.trim()
    if (!speaker) continue
    const member =
      room.members.find((candidate) => candidate.name === speaker) ??
      room.members.find((candidate) => normalizeMentionName(candidate.name) === normalizeMentionName(speaker))
    const progress = input.turnProgress[room.id]
    const liveReply = input.liveReplies[room.id]
    const livePreview = liveReply ? messagePreview(stripFinalPrefix(liveReply.text), liveReply.media) : undefined
    const brief = room.messages.findLast(isHumanRoomMessage)?.text.trim() || room.brief.trim()
    const detail = livePreview ?? (brief ? snippet(brief) : undefined)

    items.push({
      id: `room:${room.id}`,
      targetKind: 'room',
      targetId: room.id,
      name: room.title,
      ...(member ? { platformId: member.platform } : {}),
      botIds: member ? [member.botId] : [],
      statusText: `@${speaker}…`,
      ...(detail ? { detail } : {}),
      ...(progress ? { progress: { current: progress.turn, total: progress.limit } } : {}),
      busy: true
    })
  }

  return items
}

function codeBlockTitle(messageText: string, fence: ScannedFence): string {
  const before = stripFencedCodeBlocks(messageText.slice(0, fence.start))
  const headings = [...before.matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm)]
  const nearestHeading = headings.at(-1)?.[1]
  if (nearestHeading) {
    const cleaned = cleanInlineMarkdown(nearestHeading)
    if (cleaned) return cleaned
  }
  const firstCodeLine = fence.code.split('\n').find((line) => line.trim())?.trim() ?? ''
  const comment = /^(?:\/\/|#|\/\*+|<!--)\s*(.+?)\s*(?:\*\/|-->)?$/.exec(firstCodeLine)
  if (comment?.[1]) return comment[1]
  return fence.language ? `${fence.language} code` : firstMeaningfulLine(fence.code) ?? 'Code block'
}

function pushMediaArtifacts(
  media: readonly ChatMediaPart[] | undefined,
  context: Omit<ArtifactItem, 'id' | 'kind' | 'title' | 'media'>,
  idPrefix: string,
  textPreview?: string
): ArtifactItem[] {
  if (!media?.length) return []
  const result: ArtifactItem[] = []
  for (const kind of ['image', 'file'] as const) {
    const parts = media.filter((part) => part.kind === kind)
    if (!parts.length) continue
    const first = parts[0]!
    const base = mediaBaseName(first)
    result.push({
      ...context,
      id: `${idPrefix}:media:${kind}`,
      kind,
      title: parts.length > 1 ? `${base} (+${parts.length - 1})` : base,
      ...(textPreview ? { previewText: textPreview } : {}),
      media: [...parts]
    })
  }
  return result
}

function extractDirectArtifacts(message: ChatMessage, bot: Bot | undefined): ArtifactItem[] {
  const context = {
    botId: message.botId,
    messageId: message.id,
    authorBotId: message.botId,
    authorName: bot?.name ?? message.botId,
    ...(bot ? { platformId: bot.platformId } : {}),
    createdAt: message.createdAt
  }
  const items: ArtifactItem[] = []

  for (const widget of message.richWidgets ?? []) {
    if (widget.kind === 'markdown') {
      items.push({
        ...context,
        id: `widget:${message.id}:${widget.widgetId}`,
        kind: 'document',
        title: widget.title?.trim() || deriveTitle(widget.markdown, 'Markdown document'),
        previewText: widget.markdown
      })
    } else if (widget.kind === 'html') {
      const preview = snippet(stripHtml(widget.html))
      items.push({
        ...context,
        id: `widget:${message.id}:${widget.widgetId}`,
        kind: 'html',
        title: deriveTitle(widget.html, 'HTML artifact'),
        html: widget.html,
        ...(preview ? { previewText: preview } : {})
      })
    } else if (widget.kind === 'slides') {
      items.push({
        ...context,
        id: `widget:${message.id}:${widget.widgetId}`,
        kind: 'document',
        title: widget.label.trim() || widget.slug,
        previewText: widget.path ?? widget.slug
      })
    }
  }

  if (isSubstantialMarkdown(message.text)) {
    items.push({
      ...context,
      id: `doc:${message.id}`,
      kind: 'document',
      title: deriveTitle(message.text, 'Report'),
      previewText: message.text
    })
  }

  for (const [index, fence] of scanFences(message.text).entries()) {
    if (!fence.code.trim()) continue
    items.push({
      ...context,
      id: `code:${message.id}:${index}`,
      kind: 'code',
      title: codeBlockTitle(message.text, fence),
      ...(fence.language ? { language: fence.language } : {}),
      code: fence.code,
      previewText: snippet(fence.code)
    })
  }

  items.push(
    ...pushMediaArtifacts(message.media, context, `dm:${message.id}`, snippet(stripFinalPrefix(message.text)))
  )
  return items
}

function extractRoomArtifacts(room: CollabRoom, message: RoomMessage): ArtifactItem[] {
  const member = room.members.find((candidate) => candidate.botId === message.authorBotId)
  const context = {
    roomId: room.id,
    messageId: message.id,
    ...(message.authorBotId ? { authorBotId: message.authorBotId } : {}),
    authorName: message.author,
    ...(member ? { platformId: member.platform } : {}),
    createdAt: message.createdAt ?? 0
  }
  const items: ArtifactItem[] = []
  const body = stripFinalPrefix(message.text).trim()
  const preview = snippet(body)

  if (isRoomFinalDeliverable(room, message)) {
    items.push({
      ...context,
      id: `final:${room.id}:${message.id}`,
      kind: 'final',
      title: deriveTitle(body, room.title),
      ...(preview ? { previewText: preview } : {}),
      ...(message.media?.length ? { media: [...message.media] } : {})
    })
  } else if (isSubstantialMarkdown(body)) {
    items.push({
      ...context,
      id: `doc:${room.id}:${message.id}`,
      kind: 'document',
      title: deriveTitle(body, room.title),
      previewText: body
    })
  }

  for (const [index, fence] of scanFences(message.text).entries()) {
    if (!fence.code.trim()) continue
    items.push({
      ...context,
      id: `code:${room.id}:${message.id}:${index}`,
      kind: 'code',
      title: codeBlockTitle(message.text, fence),
      ...(fence.language ? { language: fence.language } : {}),
      code: fence.code,
      previewText: snippet(fence.code)
    })
  }

  items.push(...pushMediaArtifacts(message.media, context, `room:${room.id}:${message.id}`, preview))
  return items
}

export function collectArtifacts(input: CollectArtifactsInput): ArtifactItem[] {
  const botsById = new Map(input.bots.map((bot) => [bot.id, bot]))
  const items: ArtifactItem[] = []

  for (const [botId, chatMessages] of Object.entries(input.messages)) {
    const bot = botsById.get(botId)
    for (let i = chatMessages.length - 1; i >= 0; i--) {
      const message = chatMessages[i]!
      if (message.role !== 'bot') continue
      items.push(...extractDirectArtifacts(message, bot))
    }
  }

  for (const room of input.rooms) {
    for (let i = room.messages.length - 1; i >= 0; i--) {
      const message = room.messages[i]!
      if (!message.authorBotId || message.notice || isToolRequest(message.text)) continue
      items.push(...extractRoomArtifacts(room, message))
    }
  }

  items.sort((a, b) => b.createdAt - a.createdAt)
  return items.slice(0, ARTIFACT_LIMIT)
}

export function filterArtifacts(items: readonly ArtifactItem[], filter: ArtifactFilter): ArtifactItem[] {
  const tokens = filter.query?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? []
  return items.filter((item) => {
    if (filter.kind && filter.kind !== 'all' && item.kind !== filter.kind) return false
    if (filter.authorBotId && item.authorBotId !== filter.authorBotId && item.botId !== filter.authorBotId) {
      return false
    }
    if (filter.roomId && item.roomId !== filter.roomId) return false
    if (tokens.length > 0) {
      const haystack = [
        item.title,
        item.previewText,
        item.code,
        item.language,
        item.html,
        item.authorName,
        ...(item.media?.flatMap((part) => [part.name ?? baseName(part.path), part.path, part.mimeType]) ?? [])
      ]
        .filter(Boolean)
        .join('\n')
        .toLowerCase()
      if (!tokens.every((token) => haystack.includes(token))) return false
    }
    return true
  })
}

export function summarizeCanvas(input: {
  needsYou: readonly NeedsYouItem[]
  working: readonly WorkingItem[]
  artifacts: readonly ArtifactItem[]
  accounts: Record<string, BotAccount>
}): CanvasSummary {
  let onlineAccounts = 0
  let errorAccounts = 0
  for (const account of Object.values(input.accounts)) {
    if (account.status === 'online' || account.status === 'busy' || account.status === 'attention') onlineAccounts++
    else if (account.status === 'error') errorAccounts++
  }
  return {
    needsYouCount: input.needsYou.length,
    workingCount: input.working.length,
    artifactCount: input.artifacts.length,
    onlineAccounts,
    errorAccounts
  }
}

function shallowEqualInputs(a: object, b: object): boolean {
  if (a === b) return true
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false
    const left: unknown = Reflect.get(a, key)
    const right: unknown = Reflect.get(b, key)
    if (!Object.is(left, right)) return false
  }
  return true
}

export function memoizeWorkspaceSelector<Input extends object, Output>(
  compute: (input: Input) => Output
): (input: Input) => Output {
  let lastInput: Input | undefined
  let lastOutput: Output
  return (input: Input): Output => {
    if (lastInput !== undefined && shallowEqualInputs(lastInput, input)) return lastOutput
    lastOutput = compute(input)
    lastInput = input
    return lastOutput
  }
}

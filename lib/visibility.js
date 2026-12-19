// 0.13 段落可见性：把「作者在对话里已经看到这段正文」变成可核验的宿主凭据。
// 只读当前会话的 surface 快照，不读会话文件、不写任何数据、不改正文。
import { createHash } from 'node:crypto'
import { fail, nowIso } from './schema.js'

export const DISPLAY_NORMALIZATION = 'lf-boundary-v1'
export const DISPLAY_RECEIPT_KIND = 'assistant-surface'
export const DISPLAY_RECEIPT_VERSION = 1

/**
 * 只做两件事：CRLF/CR 统一为 LF；去掉首尾空行。
 * 不动行内空格、缩进、标点和正文字符——展示与登记必须逐字一致。
 */
export function normalizeDisplayText(text) {
  if (typeof text !== 'string') return ''
  return text.replace(/\r\n?/g, '\n').replace(/^\n+/, '').replace(/\n+$/, '')
}

export function displayHash(text) {
  return createHash('sha256').update(normalizeDisplayText(text), 'utf8').digest('hex')
}

function messageIdOf(message, index) {
  return typeof message?.id === 'string' && message.id ? message.id : `#${index}`
}

function isAssistantMessage(message) {
  if (!message || message.role !== 'assistant') return false
  // sourceKind 由宿主适配层归一：只认模型产出的助手消息，排除命令回执、系统消息。
  return message.sourceKind === undefined || message.sourceKind === null || message.sourceKind === 'model'
}

function extractText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  const indices = []
  const parts = []
  blocks.forEach((block, index) => {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      indices.push(index)
      parts.push(block.text)
    }
  })
  return { text: parts.join(''), indices }
}

/** 一段正文在最近一条展示消息里与目标文本的第一个差异，只用于给模型可执行的修复提示。 */
function diffHint(shown, target) {
  const limit = Math.min(shown.length, target.length)
  let index = 0
  while (index < limit && shown[index] === target[index]) index += 1
  const from = Math.max(0, index - 20)
  const window = (text) => text.slice(from, Math.min(text.length, index + 30)).replace(/\n/g, '⏎')
  return `第 ${index + 1} 个字符起不一致：对话里是「${window(shown)}」，登记的是「${window(target)}」`
}

/**
 * 在本次调用的会话快照里找「作者刚看到的正文」。
 *
 * 只搜当前回合（最后一条 user 消息之后）：作者拍板会开启新回合，
 * 因此拍板之前生成的正文不会被拿来给拍板之后的段落当凭据。
 * 从最新一条向前找，找到第一条与目标正文完全一致（归一化后）的助手消息。
 */
export function findDisplayCandidate(snapshot, text, { consumedIds = [], cursorIndex = -1 } = {}) {
  const target = normalizeDisplayText(text)
  if (target === '') return { status: 'empty' }
  if (snapshot?.origin === 'subagent') return { status: 'subagent' }
  const messages = Array.isArray(snapshot?.messages) ? snapshot.messages : []
  if (messages.length === 0) return { status: 'unavailable' }

  let turnStart = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') {
      turnStart = index + 1
      break
    }
  }

  let sawAssistantText = false
  let nearest = null
  for (let index = messages.length - 1; index >= turnStart; index -= 1) {
    const message = messages[index]
    if (!isAssistantMessage(message)) continue
    const extracted = extractText(message)
    const normalized = normalizeDisplayText(extracted.text)
    if (normalized === '') continue
    sawAssistantText = true
    if (nearest === null) {
      nearest = { messageId: messageIdOf(message, index), messageIndex: index, text: normalized }
    }
    if (normalized !== target) continue
    const messageId = messageIdOf(message, index)
    if (index <= cursorIndex) {
      return { status: 'out-of-step', messageId, messageIndex: index }
    }
    if (consumedIds.includes(messageId)) {
      return { status: 'consumed', messageId, messageIndex: index }
    }
    return {
      status: 'matched',
      sessionId: snapshot?.sessionId ?? null,
      messageId,
      messageIndex: index,
      textBlockIndices: extracted.indices,
      text: normalized,
    }
  }
  if (!sawAssistantText) return { status: 'missing' }
  return { status: 'mismatch', nearest }
}

/** 把拍板工具给出的原始结果转成可展示、可复核的段落凭据。 */
export function makeDisplayReceipt(candidate) {
  return {
    version: DISPLAY_RECEIPT_VERSION,
    kind: DISPLAY_RECEIPT_KIND,
    sessionId: candidate.sessionId ?? null,
    messageId: candidate.messageId,
    messageIndex: candidate.messageIndex,
    textBlockIndices: [...(candidate.textBlockIndices ?? [])],
    normalization: DISPLAY_NORMALIZATION,
    displayHash: displayHash(candidate.text),
    boundAt: nowIso(),
  }
}

const RECOVERY = '先把这一段完整正文直接发在对话里（普通正文，不要摘要、不要代码围栏），再调这个工具登记。'

/**
 * 判定失败一律拒绝登记：宁可让模型重发一次，也不把工具参数冒充成「作者看到了」。
 * @param {object} candidate - findDisplayCandidate 的结果
 * @param {{ chapter?: number, scope?: string }} options
 */
export function assertDisplayCandidate(candidate, { chapter = null, scope = 'segment', text = '' } = {}) {
  const at = chapter === null ? '' : `第 ${chapter} 章`
  switch (candidate?.status) {
    case 'matched':
      return candidate
    case 'unavailable':
      fail(
        'chat-evidence-unavailable',
        `${at}${scope}登记前读不到当前会话的正文消息（宿主的 sessions/sessionQuery 服务不可用）。`
        + '本次没有登记，也没有写账本；恢复读取能力后重试，或由作者显式关闭可见性校验。',
      )
      break
    case 'empty':
      fail('chat-evidence-required', `${at}${scope}是空的：先把正文写出来，再登记。`)
      break
    case 'missing':
      fail(
        'chat-evidence-required',
        `${at}这一段正文还没有在对话里出现过，作者看不到。${RECOVERY}`,
      )
      break
    case 'mismatch':
      fail(
        'chat-evidence-mismatch',
        `第 ${chapter} 章最近展示的正文和这次要登记的内容不一致。${candidate.nearest ? `${diffHint(candidate.nearest.text, normalizeDisplayText(text))}；` : ''}`
        + '文件是对的 → 把这一段全文原样重发在对话里再登记；对话是对的 → 先修正正文文件里还没登记的尾段。',
      )
      break
    case 'consumed':
      fail(
        'chat-evidence-consumed',
        `${at}这条对话正文已经被另一段登记用过了，一段正文只能对应一次登记。`
        + '请把新的一段重新发在对话里，再登记。',
      )
      break
    case 'subagent':
      fail(
        'chat-evidence-subagent',
        `${at}当前是子代理会话，这一段正文没有进入作者的主会话。`
        + '由主会话的代理把正文展示给作者，再由主会话登记；子代理不要登记段落。',
      )
      break
    case 'out-of-step':
      fail(
        'chat-evidence-out-of-step',
        `${at}匹配到的正文早于本段的登记/拍板边界，不能拿来当这一段的展示凭据。`
        + '请在当前步骤重新展示这一段，再登记。',
      )
      break
    default:
      fail('chat-evidence-unavailable', `${at}无法确认这一段已经在对话里展示，本次没有登记。`)
  }
  return null
}

/** 消息只能在同一本书中登记一次。序号只能在同一会话、同一章的时间线上比较。 */
export function displayConsumption(segments, chapter, sessionId = null) {
  const consumedIds = new Set()
  let cursorIndex = -1
  for (const segment of segments ?? []) {
    const receipt = segment?.displayReceipt
    if (!receipt || typeof receipt.messageId !== 'string') continue
    if ((receipt.sessionId ?? null) !== (sessionId ?? null)) continue
    consumedIds.add(receipt.messageId)
    if (Number(segment.chapter) !== Number(chapter)) continue
    if (Number.isInteger(receipt.messageIndex) && receipt.messageIndex > cursorIndex) {
      cursorIndex = receipt.messageIndex
    }
  }
  return { consumedIds: [...consumedIds], cursorIndex }
}

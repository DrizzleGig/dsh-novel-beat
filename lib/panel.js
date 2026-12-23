// lib/panel.js — v0.8.0 右栏「拍板台」的只读读模型。
// 纯函数优先：buildOverview / buildChapter 不写盘、不读正文，只消费 book.json；
// readChapterTitles 只读目录名，用来给章节补标题。
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { DECISION_STATUS, OPEN_DECISION_STATUSES, SEGMENT_STATUS } from './schema.js'
import { resolveWorkspaceRoot, computeRevision } from './store.js'

const CHAPTER_FILE = /^第\s*(\d+)\s*章[\s_:-]*(.*?)\.(?:md|txt)$/i

/** 面板里的作者原文只取前 2000 字；完整原文留在账本，截断时前端会提示。 */
export const CUSTOM_TEXT_LIMIT = 2000

export function clipCustom(value) {
  if (typeof value !== 'string') return { text: null, truncated: false }
  if (value.length <= CUSTOM_TEXT_LIMIT) return { text: value, truncated: false }
  return { text: `${value.slice(0, CUSTOM_TEXT_LIMIT)}…`, truncated: true }
}

/** `第10章_太子雪清河.md` → { chapter: 10, title: '太子雪清河' }；不匹配返回 null。 */
export function parseChapterFileName(name) {
  if (typeof name !== 'string') return null
  const match = CHAPTER_FILE.exec(name)
  if (!match) return null
  const chapter = Number(match[1])
  if (!Number.isInteger(chapter) || chapter < 1) return null
  const title = match[2]
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!title) return null
  return { chapter, title }
}

/** 从书名目录下的 `正文/` 和根目录扫「第N章_标题.md」，只读目录名。 */
export async function readChapterTitles(dir) {
  const root = resolveWorkspaceRoot(dir)
  const titles = new Map()
  for (const folder of ['正文', '']) {
    let entries
    try {
      entries = await readdir(join(root, folder), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const parsed = parseChapterFileName(entry.name)
      if (!parsed || !parsed.title) continue
      if (!titles.has(parsed.chapter)) titles.set(parsed.chapter, parsed.title)
    }
  }
  return titles
}

/** 只扫描目录名定位正文，正文/ 优先；路径相对工作区根且统一用 /。 */
export async function findChapterFile(dir, chapter) {
  if (!Number.isInteger(chapter) || chapter < 1) return null
  const root = resolveWorkspaceRoot(dir)
  for (const folder of ['正文', '']) {
    let entries
    try {
      entries = await readdir(join(root, folder), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const match = CHAPTER_FILE.exec(entry.name)
      if (!match || Number(match[1]) !== chapter) continue
      return {
        file: folder ? `${folder}/${entry.name}` : entry.name,
        title: parseChapterFileName(entry.name)?.title ?? '',
      }
    }
  }
  return null
}

function titleFor(chapter, chapterTitles, data) {
  if (chapterTitles instanceof Map && chapterTitles.has(chapter)) return chapterTitles.get(chapter)
  if (chapterTitles && typeof chapterTitles === 'object' && chapterTitles[chapter]) return chapterTitles[chapter]
  for (const segment of data?.segments ?? []) {
    if (segment.chapter !== chapter || typeof segment.file !== 'string') continue
    const parsed = parseChapterFileName(basename(segment.file))
    if (parsed?.title) return parsed.title
  }
  return `第 ${chapter} 章`
}

function allChapterNumbers(data) {
  const numbers = new Set()
  for (const decision of data?.decisions ?? []) {
    if (Number.isInteger(decision.chapter)) numbers.add(decision.chapter)
  }
  for (const segment of data?.segments ?? []) {
    if (Number.isInteger(segment.chapter)) numbers.add(segment.chapter)
  }
  for (const key of Object.keys(data?.chapters ?? {})) {
    const value = Number(key)
    if (Number.isInteger(value) && value > 0) numbers.add(value)
  }
  return [...numbers].sort((left, right) => right - left)
}

function liveSegmentFor(data, decision) {
  if (typeof decision.segmentId === 'string' && decision.segmentId) {
    const owned = (data?.segments ?? []).find((segment) => segment.id === decision.segmentId)
    if (owned) return owned
  }
  return (data?.segments ?? []).find(
    (segment) => segment.status !== SEGMENT_STATUS.REVERTED
      && Array.isArray(segment.decisionIds)
      && segment.decisionIds.includes(decision.id),
  ) ?? null
}

function isLegacy(decision) {
  return decision?.legacy === true || decision?.legacyReceipt === true
}

function isOpen(decision) {
  return OPEN_DECISION_STATUSES.includes(decision.status)
}

function byDecisionOrder(left, right) {
  return String(left.id).localeCompare(String(right.id), 'en', { numeric: true })
}

function cascadeFor(data, segment) {
  if (!segment) return []
  const start = Number.isInteger(segment.offsetStart) ? segment.offsetStart : 0
  return (data?.segments ?? [])
    .filter((entry) => entry.status === SEGMENT_STATUS.COMMITTED
      && entry.file === segment.file
      && Number.isInteger(entry.offsetStart)
      && entry.offsetStart >= start)
    .sort((left, right) => (left.offsetStart ?? 0) - (right.offsetStart ?? 0))
}

function laterChapters(data, chapter) {
  return allChapterNumbers(data)
    .filter((value) => value > chapter)
    .sort((left, right) => left - right)
}

/** 轻量影响：卡片上的「作废 N 段 / M 字」，不读正文、不重定位。 */
function previewRevert(data, decision, segment) {
  const cascade = cascadeFor(data, segment)
  if (cascade.length === 0) return null
  const decisionIds = new Set()
  for (const entry of cascade) {
    for (const id of entry.decisionIds ?? []) decisionIds.add(id)
  }
  const charsBySegment = cascade.reduce((sum, entry) => sum + (Number(entry.chars) || 0), 0)
  const lastEnd = cascade.reduce((max, entry) => Math.max(max, Number(entry.offsetEnd) || 0), 0)
  const start = Number(segment.offsetStart) || 0
  // 预览优先用「最后一段终点 − 目标起点」：与 executeRevert 的截断长度一致，
  // 也把段间空白算进去（b10-2 真实删 1,222 字，两段 chars 相加只有 1,220）。
  const chars = lastEnd > start ? lastEnd - start : charsBySegment
  const canonEntries = (data?.canon ?? []).filter((entry) => decisionIds.has(entry.decisionId)).length
  return {
    segments: cascade.length,
    chars,
    canonEntries,
    decisionIds: [...decisionIds].sort((left, right) => String(left).localeCompare(String(right), 'en', { numeric: true })),
    laterChapters: laterChapters(data, decision.chapter),
  }
}

function safeEvidence(ref) {
  if (!ref || typeof ref !== 'object') return null
  return {
    kind: String(ref.kind ?? ''),
    quote: String(ref.quote ?? ''),
    ...(ref.file ? { file: String(ref.file) } : {}),
    ...(Number.isInteger(ref.offsetStart) ? { offsetStart: ref.offsetStart } : {}),
    ...(Number.isInteger(ref.offsetEnd) ? { offsetEnd: ref.offsetEnd } : {}),
    ...(typeof ref.hash === 'string' ? { hash: ref.hash } : {}),
    ...(ref.sourceId ? { sourceId: String(ref.sourceId) } : {}),
    ...(ref.segmentId ? { segmentId: String(ref.segmentId) } : {}),
    ...(Number.isInteger(ref.chapter) ? { chapter: ref.chapter } : {}),
  }
}

function safeClaims(claims) {
  if (!Array.isArray(claims)) return []
  return claims.map((claim) => ({
    text: String(claim?.text ?? ''),
    basis: claim?.basis === 'known-fact' ? 'known-fact' : 'inference',
    sourceRefs: (claim?.sourceRefs ?? []).map(safeEvidence).filter(Boolean),
  }))
}

function minimalChanges(changes) {
  if (!Array.isArray(changes)) return []
  return changes.map((change) => ({
    entity: String(change?.entity ?? ''),
    key: String(change?.key ?? ''),
    ...(change?.entityLabel ? { entityLabel: String(change.entityLabel) } : {}),
    ...(change?.keyLabel ? { keyLabel: String(change.keyLabel) } : {}),
    ...(change?.from === undefined || change?.from === null ? {} : { from: String(change.from) }),
    ...(change?.fromLabel ? { fromLabel: String(change.fromLabel) } : {}),
    to: String(change?.to ?? ''),
    ...(change?.toLabel ? { toLabel: String(change.toLabel) } : {}),
    evidence: (change?.evidence ?? []).map(safeEvidence).filter(Boolean),
  })).filter((change) => change.entity && change.key && change.to)
}

/** 只读快照：书名 / 模式 / 统计 / 按章摘要。 */
export function buildOverview({ book, data, on = false, chapterTitles = null, transactionStatus = null, now = new Date().toISOString() }) {
  const decisions = data?.decisions ?? []
  const segments = data?.segments ?? []
  const chapters = allChapterNumbers(data).map((chapter) => {
    const chapterDecisions = decisions.filter((decision) => decision.chapter === chapter)
    const chapterSegments = segments.filter(
      (segment) => segment.chapter === chapter && segment.status !== SEGMENT_STATUS.REVERTED,
    )
    const committed = chapterDecisions.filter((decision) => decision.status === DECISION_STATUS.COMMITTED).length
    const open = chapterDecisions.filter(isOpen).length
    const noAnchor = chapterDecisions.filter((decision) => !liveSegmentFor(data, decision)).length
    const chars = chapterSegments.reduce((sum, segment) => sum + (Number(segment.chars) || 0), 0)
    const state = data?.chapters?.[String(chapter)] ?? {}
    return {
      chapter,
      title: titleFor(chapter, chapterTitles, data),
      decisions: chapterDecisions.length,
      committed,
      open,
      segments: chapterSegments.length,
      chars,
      noAnchor,
      legacy: chapterDecisions.some(isLegacy),
      stale: state.stale ?? null,
      verifiedAt: state.verifiedAt ?? null,
      continuationCheckRequired: state.continuationCheckRequired === true,
      writingMode: state.writingMode === 'segment-loop' ? 'segment-loop' : 'legacy',
      mergeHash: state.mergeReceipt?.chapterHash ?? null,
      mergedAt: state.mergeReceipt?.at ?? null,
    }
  })

  const currentChapter = chapters.find((chapter) => chapter.open > 0)?.chapter
    ?? chapters[0]?.chapter
    ?? null
  const liveSegments = segments.filter((segment) => segment.status !== SEGMENT_STATUS.REVERTED)
  return {
    ok: true,
    on: on === true,
    book: book ?? null,
    meta: data?.meta ?? null,
    stats: {
      chapters: chapters.length,
      decisions: decisions.length,
      committed: decisions.filter((decision) => decision.status === DECISION_STATUS.COMMITTED).length,
      open: decisions.filter(isOpen).length,
      segments: liveSegments.length,
      chars: liveSegments.reduce((sum, segment) => sum + (Number(segment.chars) || 0), 0),
    },
    chapters,
    currentChapter,
    bookUpdatedAt: data?.updatedAt ?? null,
    revision: computeRevision(data),
    ledgerHash: data?.integrity?.ledgerHash ?? transactionStatus?.currentLedgerHash ?? null,
    transactionStatus: transactionStatus ?? null,
    generatedAt: now,
    warnings: [],
  }
}

/** 单章读模型：决策、选项、段落、canon、义务、轻量回退影响。 */
export function buildChapter({ book, data, chapter, chapterTitles = null, evidenceStatus = {}, rejectedCandidates = [], now = new Date().toISOString() }) {
  const decisions = (data?.decisions ?? [])
    .filter((decision) => decision.chapter === chapter)
    .sort(byDecisionOrder)
  const segments = (data?.segments ?? [])
    .filter((segment) => segment.chapter === chapter)
    .sort((left, right) => (left.offsetStart ?? 0) - (right.offsetStart ?? 0))
  const decisionIds = new Set(decisions.map((decision) => decision.id))

  const mapped = decisions.map((decision, index) => {
    const segment = liveSegmentFor(data, decision)
    const chosen = decision.chosen ?? null
    const evidence = evidenceStatus?.[decision.id] ?? { status: 'unverified', valid: null, code: null, message: null }
    const receipt = (data?.requests ?? []).find((request) => request.id === decision.requestId) ?? null
    const attempts = (data?.requests ?? []).filter((request) => request.decisionId === decision.id).length
    const canRevert = decision.status === DECISION_STATUS.COMMITTED
      && segment?.status === SEGMENT_STATUS.COMMITTED
      && !isLegacy(decision)
      && evidence.valid !== false
    const revert = canRevert ? previewRevert(data, decision, segment) : null
    return {
      id: decision.id,
      chapter: decision.chapter,
      seq: index + 1,
      title: decision.title,
      kind: decision.kind,
      change: decision.change,
      status: decision.status,
      gate: decision.gate ? {
        entity: String(decision.gate.entity ?? ''),
        key: String(decision.gate.key ?? ''),
        entityLabel: String(decision.gate.entityLabel ?? ''),
        keyLabel: String(decision.gate.keyLabel ?? ''),
        from: String(decision.gate.from ?? ''),
        fromLabel: String(decision.gate.fromLabel ?? ''),
        to: String(decision.gate.to ?? ''),
        toLabel: String(decision.gate.toLabel ?? ''),
        reason: String(decision.gate.reason ?? decision.change ?? ''),
        evidence: (decision.gate.evidence ?? []).map(safeEvidence).filter(Boolean),
      } : null,
      sourceRefs: (decision.sourceRefs ?? []).map(safeEvidence).filter(Boolean),
      evidenceStatus: evidence,
      canCommit: evidence.valid !== false,
      legacy: isLegacy(decision),
      recommendation: decision.recommendation ?? null,
      routing: decision.routing ?? null,
      previousChoice: decision.previousChoice ?? null,
      reopenCount: Number(decision.reopenCount) || 0,
      // 0.11.0：作者自写走向的原文与待补状态（右栏要能看到"作者自定"）。
      // 面板只读、只取前 2000 字；完整原文留在账本里，避免长文本每次投影都拖慢渲染。
      ...(() => {
        const answer = clipCustom(decision.answerText)
        const pending = decision.pendingCustom && typeof decision.pendingCustom === 'object'
          ? clipCustom(decision.pendingCustom.text)
          : null
        return {
          answerText: answer.text,
          answerTextTruncated: answer.truncated,
          pendingCustom: pending && decision.pendingCustom
            ? {
              text: pending.text ?? '',
              truncated: pending.truncated,
              at: decision.pendingCustom.at ?? null,
            }
            : null,
        }
      })(),
      chosen: chosen ? {
        label: String(chosen.label ?? ''),
        impact: String(chosen.impact ?? ''),
        custom: chosen.custom === true,
        ...(() => {
          const custom = clipCustom(chosen.customText)
          return { customText: custom.text, customTruncated: custom.truncated }
        })(),
        source: typeof chosen.source === 'string' ? chosen.source : null,
        basedOnOptionId: typeof chosen.basedOnOptionId === 'string' ? chosen.basedOnOptionId : null,
        action: String(chosen.action ?? ''),
        costs: Array.isArray(chosen.costs) ? chosen.costs.map(String) : [],
        outcomes: safeClaims(chosen.outcomes),
        informationGain: safeClaims(chosen.informationGain),
        risks: safeClaims(chosen.risks),
        changes: minimalChanges(chosen.changes),
        forbidden: Array.isArray(chosen.forbidden) ? chosen.forbidden.map(String) : [],
      } : null,
      options: (decision.options ?? []).map((option) => ({
        ...(typeof option?.id === 'string' ? { id: option.id } : {}),
        label: String(option?.label ?? ''),
        impact: String(option?.impact ?? ''),
        action: String(option?.action ?? ''),
        costs: Array.isArray(option?.costs) ? option.costs.map(String) : [],
        outcomes: safeClaims(option?.outcomes),
        informationGain: safeClaims(option?.informationGain),
        risks: safeClaims(option?.risks),
        changes: minimalChanges(option?.changes),
        forbidden: Array.isArray(option?.forbidden) ? option.forbidden.map(String) : [],
        obligations: Array.isArray(option?.obligations) ? option.obligations.map((item) => ({
          text: String(item?.text ?? ''),
          dueChapter: item?.dueChapter ?? null,
        })) : [],
      })).filter((option) => option.label),
      segment: segment ? {
        id: segment.id,
        file: segment.file,
        offsetStart: segment.offsetStart,
        offsetEnd: segment.offsetEnd,
        chars: segment.chars,
        status: segment.status,
        hasSnapshot: Boolean(segment.revisionId),
      } : null,
      receipt: receipt ? {
        id: receipt.id,
        origin: receipt.origin ?? null,
        policy: receipt.policy ?? null,
        askedAt: receipt.askedAt ?? null,
        answeredAt: receipt.answeredAt ?? null,
      } : null,
      attempts,
      canRevert,
      revert,
      revertBlockedReason: canRevert
        ? null
        : (evidence.valid === false
          ? 'stale-evidence'
          : (decision.status !== DECISION_STATUS.COMMITTED
          ? 'not-committed'
          : (isLegacy(decision) ? 'legacy' : 'no-segment'))),
    }
  })

  return {
    ok: true,
    book: book ?? null,
    chapter,
    title: titleFor(chapter, chapterTitles, data),
    decisions: mapped,
    segments: segments.map((segment) => ({
      id: segment.id,
      file: segment.file,
      offsetStart: segment.offsetStart,
      offsetEnd: segment.offsetEnd,
      chars: segment.chars,
      status: segment.status,
      decisionIds: segment.decisionIds ?? [],
      revisionId: segment.revisionId ?? null,
    })),
    canon: (data?.canon ?? [])
      .filter((entry) => entry.chapter === chapter || decisionIds.has(entry.decisionId))
      .map((entry) => ({
        entity: entry.entity,
        key: entry.key,
        value: entry.value,
        chapter: entry.chapter ?? null,
        decisionId: entry.decisionId ?? null,
      })),
    obligations: (data?.obligations ?? [])
      .filter((entry) => decisionIds.has(entry.sourceDecision) || entry.dueChapter === chapter)
      .map((entry) => ({
        id: entry.id,
        text: entry.text,
        status: entry.status,
        dueChapter: entry.dueChapter ?? null,
        sourceDecision: entry.sourceDecision ?? null,
      })),
    revision: computeRevision(data),
    generatedAt: now,
    warnings: [],
    voiceFit: { available: false, status: 'unavailable', label: '仅建议/未接入', profileVersion: null },
    rejectedCandidates: (rejectedCandidates ?? []).map((entry) => ({
      id: String(entry.id ?? ''),
      title: String(entry.title ?? ''),
      reason: String(entry.reason ?? ''),
      options: (entry.options ?? []).map((option) => ({ label: String(option.label ?? ''), action: String(option.action ?? '') })),
      at: Number.isFinite(entry.at) ? entry.at : null,
    })),
  }
}

export { titleFor, allChapterNumbers, liveSegmentFor, cascadeFor, laterChapters, isLegacy }

/** 最近一次把这条决策作为 target 的回退 revision（旧线快照的索引）。 */
export function latestReopenRevision(data, decisionId) {
  if (typeof decisionId !== 'string' || !decisionId) return null
  return [...(data?.revisions ?? [])].reverse().find((entry) => entry.kind === 'revert'
    && entry.reopen === true
    && Array.isArray(entry.recommitted)
    && entry.recommitted.includes(decisionId)
    && typeof entry.snapshot === 'string') ?? null
}

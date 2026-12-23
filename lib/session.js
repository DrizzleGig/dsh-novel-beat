import { DECISION_STATUS, OPEN_DECISION_STATUSES, TASK_STATE } from './schema.js'

/** 故事总控是否已安装（装了它就是总开关，本插件自己的开关降级为「独立模式」的偏好）。 */
export function conductorInstalled(ctx) {
  try {
    const conductor = ctx.get?.('novelConductor')
    return typeof conductor?.isDriving === 'function'
  } catch {
    return false
  }
}

/**
 * 本会话的实际生效状态：
 *   装了 conductor → 只看它接管没接管（beat 自己的按钮优先级更低，此时不生效）；
 *   没装 conductor → 看本插件自己的开关（独立模式，和以前完全一样）。
 */
export function effectiveOn(ctx, manualOn, key) {
  if (!conductorInstalled(ctx)) return manualOn
  if (!key) return false
  try {
    return ctx.get('novelConductor').isDriving(key) === true
  } catch {
    return false
  }
}

/** 从账本里推断"当前正在写哪一章、还有几个决策没拍板"。 */
export function gateFromBook(data) {
  if (!data) return { chapter: null, open: 0, chapters: {} }

  // 按章汇总：guard 认得出目标文件是"第 N 章"时，就用这份数据判第 N 章。
  // awaitingSegment：已拍板但还没 beat_segment 登记——这时允许写（正在写那一段），不算"还有没问的岔路"。
  const chapters = {}
  for (const decision of data.decisions ?? []) {
    const key = String(decision.chapter)
    const entry = chapters[key]
      ?? (chapters[key] = { total: 0, open: 0, awaitingSegment: 0, pendingConfirm: 0, pendingCustom: 0, needsCheck: false })
    entry.total += 1
    if (decision.status === DECISION_STATUS.ANSWERED && decision.pendingChoice) {
      // 作者选了一个会改设定的选项，正等作者确认"能不能改"——这时不能往下写。
      entry.pendingConfirm += 1
    } else if (decision.status === DECISION_STATUS.ANSWERED && decision.pendingCustom) {
      // 0.11.0：作者自己写了走向，原文已入账，但模型还没补结构化 changes——补完之前不能写正文。
      entry.pendingCustom += 1
    } else if (OPEN_DECISION_STATUSES.includes(decision.status)) {
      entry.open += 1
    } else if (
      decision.status === DECISION_STATUS.COMMITTED
      && !decision.segmentId
      && decision.legacyReceipt !== true
    ) {
      entry.awaitingSegment += 1
    }
  }
  // 刚登记完一段正文 → 下一次写正文前必须先做一次续写检查（详见 lib/enforce.js）。
  for (const [key, state] of Object.entries(data.chapters ?? {})) {
    if (state?.continuationCheckRequired !== true) continue
    const entry = chapters[key] ?? (chapters[key] = { total: 0, open: 0, awaitingSegment: 0, pendingCustom: 0, needsCheck: false })
    entry.needsCheck = true
  }

  const activeTask = [...(data.tasks ?? [])]
    .reverse()
    .find((task) => task.state !== TASK_STATE.COMPLETED)
  if (activeTask) {
    return {
      chapter: activeTask.chapter,
      open: chapters[String(activeTask.chapter)]?.open ?? 0,
      chapters,
    }
  }
  const openChapters = Object.keys(chapters)
    .filter((key) => chapters[key].open > 0)
    .map(Number)
  if (openChapters.length > 0) {
    const chapter = Math.max(...openChapters)
    return { chapter, open: chapters[String(chapter)].open, chapters }
  }
  // 退空当前章后仍停在该章，重复回退不能转而截断上一个还有正文的章节。
  const lastWrite = data.audit?.findLast((entry) => Number.isInteger(entry.chapter)
    && ['commit', 'decide', 'segment', 'revert', 'rewind', 'segment-loop-append', 'segment-loop-revert'].includes(entry.action))
  const chapter = lastWrite?.chapter ?? data.decisions?.at(-1)?.chapter ?? data.segments?.at(-1)?.chapter ?? null
  return { chapter, open: 0, chapters }
}

// 状态轮询仅传递版本标记，避免输入框定期加载整本书。
const activity = new Map()
export function setActivity(id, current) {
  if (current == null) activity.delete(id)
  else activity.set(id, current)
}
export function sessionActivity(id) {
  return activity.get(id) ?? null
}

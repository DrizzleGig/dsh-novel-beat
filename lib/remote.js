/**
 * Host half of the composer "拍板" button.
 *
 * The Client half cannot call a Host command directly with a session id; it
 * mounts this Typert remote instead. The remote resolves the real Agent from
 * the session id, reads the persisted mode for status, and delegates the
 * toggle to the existing /beat command so the command and the button share
 * exactly one implementation.
 */
var __runInitializers = (this && this.__runInitializers) || function (thisArg, initializers, value) {
  var useValue = arguments.length > 2
  for (var i = 0; i < initializers.length; i++) {
    value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg)
  }
  return useValue ? value : void 0
}
var __esDecorate = (this && this.__esDecorate) || function (ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
  function accept(f) { if (f !== void 0 && typeof f !== 'function') throw new TypeError('Function expected'); return f }
  var kind = contextIn.kind, key = kind === 'getter' ? 'get' : kind === 'setter' ? 'set' : 'value'
  var target = !descriptorIn && ctor ? contextIn['static'] ? ctor : ctor.prototype : null
  var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {})
  var _, done = false
  for (var i = decorators.length - 1; i >= 0; i--) {
    var context = {}
    for (var p in contextIn) context[p] = p === 'access' ? {} : contextIn[p]
    for (var p in contextIn.access) context.access[p] = contextIn.access[p]
    context.addInitializer = function (f) { if (done) throw new TypeError('Cannot add initializers after decoration has completed'); extraInitializers.push(accept(f || null)) }
    var result = (0, decorators[i])(kind === 'accessor' ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context)
    if (kind === 'accessor') {
      if (result === void 0) continue
      if (result === null || typeof result !== 'object') throw new TypeError('Object expected')
      if (_ = accept(result.get)) descriptor.get = _
      if (_ = accept(result.set)) descriptor.set = _
      if (_ = accept(result.init)) initializers.unshift(_)
    } else if (_ = accept(result)) {
      if (kind === 'field') initializers.unshift(_)
      else descriptor[key] = _
    }
  }
  if (target) Object.defineProperty(target, contextIn.name, descriptor)
  done = true
}

import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId } from '@deepseek-ai/dsh-session'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DESCRIPTORS } from './remote-contract.js'
import { ROOT, bookDir, computeRevision, getSessionMode, readActiveBook, resolveWorkspaceRoot } from './store.js'
import { LEGACY_SCHEMA_VERSION, SCHEMA_VERSION, computeLedgerHash, migrateBookV1ToV2, migrateBookV2ToV3, validateBook } from './schema.js'
import { participationView, setParticipation, clearGrant } from './participation.js'
import { conductorInstalled, effectiveOn, gateFromBook, sessionActivity } from './session.js'
import { liveChapterSegments, executeRevert } from './tools.js'
import { buildChapter, buildOverview, findChapterFile, latestReopenRevision, readChapterTitles } from './panel.js'
import { buildTimeline } from './timeline.js'
import { buildHealth } from './health.js'
import { buildSearch } from './search.js'
import { planRewind, executeRewind } from './rewind.js'
import { normalizeNewlines, resolveBodyFile } from './segment.js'
import { hashRawBytes, isBookWriteBlockedSync, readTransactionStatus } from './transaction.js'
import { validateDecisionEvidence } from './decision-gate.js'
import { readRejectedCandidates } from './rejection-cache.js'
import { applyVoiceFit, loadConfirmedVoice } from './voice-fit.js'
import { buildResumeRequest, promptSession } from './resume.js'

function readChapterOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    return { ok: false, code: 'bad-options', message: 'options 必须是 JSON object。' }
  }
  if (options.chapter == null) return { chapter: null }
  const raw = options.chapter
  const chapter = typeof raw === 'number' || (typeof raw === 'string' && raw.trim()) ? Number(raw) : NaN
  if (!Number.isInteger(chapter) || chapter < 1 || chapter > 9999) {
    return { ok: false, code: 'bad-chapter', message: 'chapter 必须是 1–9999 的整数。' }
  }
  return { chapter }
}

// 与 overview 一样按最近 book.json 选书；search 的旧账兼容仅在内存进行。
async function readSearchBook(dir) {
  const root = resolveWorkspaceRoot(dir)
  const candidates = []
  for (const entry of await readdir(join(root, ROOT), { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue
    try {
      const info = await stat(join(root, ROOT, entry.name, 'book.json'))
      if (info.isFile()) candidates.push({ book: entry.name, mtime: info.mtimeMs })
    } catch {
      // 与 overview 一致：无 book.json 的目录不参与选书。
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime)
  const book = candidates[0]?.book
  if (!book) return null
  const raw = JSON.parse(await readFile(join(bookDir(root, book), 'book.json'), 'utf8'))
  const now = raw.updatedAt ?? raw.createdAt ?? '1970-01-01T00:00:00.000Z'
  let data = raw.schemaVersion === LEGACY_SCHEMA_VERSION
    ? migrateBookV1ToV2(raw, { now })
    : raw
  if (data.schemaVersion === 2) data = migrateBookV2ToV3(data, { now })
  validateBook(data)
  if (raw.schemaVersion === SCHEMA_VERSION && computeLedgerHash(raw) !== raw.integrity.ledgerHash) return null
  return { book, data }
}

let BeatRemote = (() => {
  let _classSuper = TypertRemoteService
  let _instanceExtraInitializers = []
  let _status_decorators
  let _setMode_decorators
  let _panel_decorators
  let _revertLast_decorators
  let _overview_decorators
  let _chapter_decorators
  let _impact_decorators
  let _rewind_decorators
  let _resume_decorators
  let _oldLine_decorators
  let _timeline_decorators
  let _health_decorators
  let _search_decorators
  let _setParticipation_decorators
  return class BeatRemote extends _classSuper {
    static {
      const _metadata = typeof Symbol === 'function' && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0
      _status_decorators = [Remote('status')]
      _setMode_decorators = [Remote('setMode')]
      _panel_decorators = [Remote('panel')]
      _revertLast_decorators = [Remote('revertLast')]
      _overview_decorators = [Remote('overview')]
      _chapter_decorators = [Remote('chapter')]
      _impact_decorators = [Remote('impact')]
      _rewind_decorators = [Remote('rewind')]
      _resume_decorators = [Remote('resume')]
      _oldLine_decorators = [Remote('oldLine')]
      _timeline_decorators = [Remote('timeline')]
      _health_decorators = [Remote('health')]
      _search_decorators = [Remote('search')]
      _setParticipation_decorators = [Remote('setParticipation')]
      __esDecorate(this, null, _status_decorators, { kind: 'method', name: 'status', static: false, private: false, access: { has: (obj) => 'status' in obj, get: (obj) => obj.status }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _setMode_decorators, { kind: 'method', name: 'setMode', static: false, private: false, access: { has: (obj) => 'setMode' in obj, get: (obj) => obj.setMode }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _panel_decorators, { kind: 'method', name: 'panel', static: false, private: false, access: { has: (obj) => 'panel' in obj, get: (obj) => obj.panel }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _revertLast_decorators, { kind: 'method', name: 'revertLast', static: false, private: false, access: { has: (obj) => 'revertLast' in obj, get: (obj) => obj.revertLast }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _overview_decorators, { kind: 'method', name: 'overview', static: false, private: false, access: { has: (obj) => 'overview' in obj, get: (obj) => obj.overview }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _chapter_decorators, { kind: 'method', name: 'chapter', static: false, private: false, access: { has: (obj) => 'chapter' in obj, get: (obj) => obj.chapter }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _impact_decorators, { kind: 'method', name: 'impact', static: false, private: false, access: { has: (obj) => 'impact' in obj, get: (obj) => obj.impact }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _rewind_decorators, { kind: 'method', name: 'rewind', static: false, private: false, access: { has: (obj) => 'rewind' in obj, get: (obj) => obj.rewind }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _resume_decorators, { kind: 'method', name: 'resume', static: false, private: false, access: { has: (obj) => 'resume' in obj, get: (obj) => obj.resume }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _oldLine_decorators, { kind: 'method', name: 'oldLine', static: false, private: false, access: { has: (obj) => 'oldLine' in obj, get: (obj) => obj.oldLine }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _timeline_decorators, { kind: 'method', name: 'timeline', static: false, private: false, access: { has: (obj) => 'timeline' in obj, get: (obj) => obj.timeline }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _health_decorators, { kind: 'method', name: 'health', static: false, private: false, access: { has: (obj) => 'health' in obj, get: (obj) => obj.health }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _search_decorators, { kind: 'method', name: 'search', static: false, private: false, access: { has: (obj) => 'search' in obj, get: (obj) => obj.search }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _setParticipation_decorators, { kind: 'method', name: 'setParticipation', static: false, private: false, access: { has: (obj) => 'setParticipation' in obj, get: (obj) => obj.setParticipation }, metadata: _metadata }, null, _instanceExtraInitializers)
      if (_metadata) Object.defineProperty(this, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: _metadata })
    }

    static inject = ['agents', 'commands', 'workingDirectory', 'typert']

    constructor(ctx) {
      super(ctx, 'beatMode')
      __runInitializers(this, _instanceExtraInitializers)
      ctx.typert.register({
        package: 'dsh-novel-beat',
        face: 'host',
        schemas: [],
        model: { services: [], events: [], objects: [] },
        invocations: DESCRIPTORS,
      })
    }

    agent(id) {
      const agent = this.ctx.agents.get(SessionId(id))
      if (!agent) throw new Error('会话尚未加载或已关闭，请重新打开会话后重试。')
      return agent
    }

    async state(dir, agent) {
      const { mode } = await getSessionMode(dir, agent.id)
      const manual = mode === 'on'
      const managed = conductorInstalled(this.ctx)
      const effective = effectiveOn(this.ctx, manual, agent.id)
      if (!effective) clearGrant(agent.id)
      return { on: manual, effective, managed, activity: sessionActivity(agent.id), participation: participationView(dir, agent.id) }
    }

    async status(id) {
      const agent = this.agent(id)
      return this.state(await this.ctx.workingDirectory.ensure(agent), agent)
    }

    async setParticipation(id, options) {
      const agent = this.agent(id)
      const dir = await this.ctx.workingDirectory.ensure(agent)
      const { effective } = await this.state(dir, agent)
      const participation = await setParticipation(dir, agent.id, effective, options)
      return { ok: true, participation }
    }

    async setMode(id, on) {
      if (typeof on !== 'boolean') throw new Error('on 必须是布尔值。')
      const agent = this.agent(id)
      const result = await this.ctx.commands.execute(agent, on ? '/beat on' : '/beat off', [], new AbortController().signal)
      if (!result) throw new Error('/beat 命令未注册，请重载后端。')
      if (result.result.kind !== 'success') throw new Error(result.result.text || '/beat 命令执行失败。')
      // 回执统一回读**独立开关**：总控接管时命令文案里的「开启」是实际状态，不能拿来当按钮状态。
      const dir = await this.ctx.workingDirectory.ensure(agent)
      return this.state(dir, agent)
    }

    async panel(id) {
      const agent = this.agent(id)
      const dir = await this.ctx.workingDirectory.ensure(agent)
      const { effective: on } = await this.state(dir, agent)
      if (!on) return { on, text: '', chapter: null, segments: 0, chars: 0, lastId: null }
      const active = await readActiveBook(dir, { strict: true })
      if (!active?.data) return { on, text: '先展示并登记开场段，再为本章选择模式。', lastId: null }
      const { book, data } = active
      const chapter = gateFromBook(data).chapter
      const live = liveChapterSegments(data, chapter)
      const last = live.at(-1)
      const head = chapter ? `第 ${chapter} 章` : '尚未开始'
      const chars = last?.chars ?? last?.charCount ?? 0
      const text = last ? `${head} · ${live.length} 段 · 末段 ${chars} 字` : `${head} · 暂无段落`
      return { on, text, chapter, book, segments: live.length, chars, lastId: last?.id ?? null,
        revision: computeRevision(data), ledgerHash: data.integrity?.ledgerHash }
    }

    async overview(id) {
      const agent = this.agent(id)
      const dir = await this.ctx.workingDirectory.ensure(agent)
      const state = await this.state(dir, agent)
      const active = await readActiveBook(dir, { strict: true }).catch(async (error) => {
        const book = await latestBookName(dir)
        const tx = book && await readTransactionStatus(dir, book)
        if (!tx?.blocked) throw error
        return { book, data: null }
      })
      const book = active?.book ?? await latestBookName(dir)
      const transactionStatus = book ? await readTransactionStatus(dir, book) : null
      const chapterTitles = active?.data ? await readChapterTitles(dir).catch(() => new Map()) : null
      const model = buildOverview({ book: active?.book ?? (transactionStatus?.blocked ? book : null),
        data: active?.data, on: state.effective, chapterTitles, transactionStatus })
      return { ...model, manual: state.on, managed: state.managed, participation: state.participation,
        currentChapter: gateFromBook(active?.data).chapter ?? model.currentChapter }
    }

    async chapter(id, chapter) {
      const value = Number(chapter)
      if (!Number.isInteger(value) || value < 1 || value > 9999) {
        throw new Error('chapter 必须是 1–9999 的整数。')
      }
      const agent = this.agent(id)
      const dir = await this.ctx.workingDirectory.ensure(agent)
      const active = await readActiveBook(dir).catch(() => null)
      if (!active?.data) return buildChapter({ book: null, data: null, chapter: value })
      const chapterTitles = await readChapterTitles(dir).catch(() => new Map())
      const evidenceStatus = {}
      await Promise.all((active.data.decisions ?? [])
        .filter((decision) => decision.chapter === value && decision.gate)
        .map(async (decision) => {
          try {
            await validateDecisionEvidence(dir, active.data, decision)
            evidenceStatus[decision.id] = { status: 'valid', valid: true, code: null, message: null }
          } catch (error) {
            evidenceStatus[decision.id] = {
              status: 'invalid',
              valid: false,
              code: error?.code ?? 'evidence-unreadable',
              message: String(error?.message ?? error).slice(0, 300),
            }
          }
        }))
      const model = buildChapter({
        book: active.book,
        data: active.data,
        chapter: value,
        chapterTitles,
        evidenceStatus,
        rejectedCandidates: readRejectedCandidates(dir, active.book, value),
      })
      const voice = await loadConfirmedVoice({
        service: optionalVoiceService(this.ctx),
        cwd: dir,
        book: active.book,
        chapter: value,
      })
      return applyVoiceFit(model, voice)
    }

    async impact(id, decisionId, options = {}) {
      const agent = this.agent(id)
      const dir = await this.ctx.workingDirectory.ensure(agent)
      const selectedBook = await latestBookName(dir)
      if (selectedBook) {
        const transactionStatus = await readTransactionStatus(dir, selectedBook).catch(() => null)
        if (transactionStatus?.blocked || isBookWriteBlockedSync(dir, selectedBook)) {
          return {
            ok: false,
            code: transactionStatus?.quarantined ? 'book-quarantined' : 'transaction-recovery-pending',
            message: transactionStatus?.quarantine?.reason ?? transactionStatus?.error ?? '事务状态未确认，回退已暂停。',
            txId: transactionStatus?.latest?.txId ?? transactionStatus?.quarantine?.txId ?? null,
          }
        }
      }
      const active = await readActiveBook(dir).catch(() => null)
      if (!active?.data) return { ok: false, code: 'no-book', message: '这本书还没有账本。' }
      const data = active.data
      const decision = (data.decisions ?? []).find((entry) => entry.id === decisionId)
      if (!decision) return { ok: false, code: 'no-decision', message: `账本里找不到决策点 ${decisionId}。` }
      if (decision.legacy === true || decision.legacyReceipt === true) {
        return { ok: false, code: 'legacy', message: '0.6 旧账只记了选择，没有正文锚点；只能查看。' }
      }
      try {
        await validateDecisionEvidence(dir, data, decision)
      } catch (error) {
        return {
          ok: false,
          code: error?.code ?? 'stale-evidence',
          message: String(error?.message ?? error),
        }
      }
      const segment = (data.segments ?? []).find((entry) => entry.id === decision.segmentId)
        ?? (data.segments ?? []).find((entry) => entry.status === 'committed' && (entry.decisionIds ?? []).includes(decisionId))
      if (!segment) return { ok: false, code: 'no-segment', message: '这条决策没有正文锚点，不能回退。' }
      let body
      try {
        body = await resolveBodyFile(dir, segment.file)
      } catch (error) {
        return { ok: false, code: 'cannot-locate', message: `读不到正文：${error?.message ?? error}` }
      }
      const plan = planRewind({
        data,
        decisionId,
        choice: typeof options?.choice === 'string' && options.choice ? options.choice : 'keep',
        bodyText: body.text,
        fileLength: body.text.length,
      })
      if (!plan.ok) return plan
      const bodyBytes = await readFile(body.real)
      if (normalizeNewlines(bodyBytes.toString('utf8')) !== body.text) {
        return { ok: false, code: 'body-hash-conflict', message: '正文在影响预览期间发生变化，请刷新后重试。' }
      }
      return {
        ...plan,
        expectedRevision: computeRevision(data),
        expectedLedgerHash: data.integrity?.ledgerHash ?? null,
        expectedBodyHash: hashRawBytes(bodyBytes),
        expectedBookUpdatedAt: data.updatedAt ?? null,
      }
    }

    async rewind(id, decisionId, options = {}) {
      const agent = this.agent(id)
      const dir = await this.ctx.workingDirectory.ensure(agent)
      const { effective } = await this.state(dir, agent)
      if (!effective) return { ok: false, code: 'mode-off', message: '先开启拍板，再回退或改选。' }
      const selectedBook = await latestBookName(dir)
      if (selectedBook) {
        const transactionStatus = await readTransactionStatus(dir, selectedBook).catch(() => null)
        if (transactionStatus?.blocked || isBookWriteBlockedSync(dir, selectedBook)) {
          return {
            ok: false,
            code: transactionStatus?.quarantined ? 'book-quarantined' : 'transaction-recovery-pending',
            message: transactionStatus?.quarantine?.reason ?? transactionStatus?.error ?? '事务状态未确认，回退已暂停。',
            txId: transactionStatus?.latest?.txId ?? transactionStatus?.quarantine?.txId ?? null,
          }
        }
      }
      const active = await readActiveBook(dir).catch(() => null)
      if (!active?.data) return { ok: false, code: 'no-book', message: '这本书还没有账本。' }
      const choice = typeof options?.choice === 'string' && options.choice ? options.choice : 'keep'
      return executeRewind({
        dir,
        book: active.book,
        decisionId,
        choice,
        confirm: options?.confirm === true,
        snapshot: options?.snapshot !== false,
        expectedBookUpdatedAt: typeof options?.expectedBookUpdatedAt === 'string' ? options.expectedBookUpdatedAt : null,
        expectedRevision: Number.isInteger(options?.expectedRevision) ? options.expectedRevision : null,
        expectedBodyHash: typeof options?.expectedBodyHash === 'string' ? options.expectedBodyHash : null,
        expectedLedgerHash: typeof options?.expectedLedgerHash === 'string' ? options.expectedLedgerHash : null,
        agentId: agent.id,
      })
    }

    async resume(id, text) {
      const agent = this.agent(id)
      const controller = this.ctx.get('sessionController')
      let request
      try {
        request = buildResumeRequest({
          sessionId: agent.id,
          requestId: `beat-resume-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`,
          text,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        })
      } catch (error) {
        return { ok: false, code: error?.code ?? 'bad-text', message: String(error?.message ?? error) }
      }
      return promptSession(controller, request, new AbortController().signal)
    }

    async oldLine(id, decisionId) {
      const agent = this.agent(id)
      const dir = await this.ctx.workingDirectory.ensure(agent)
      const active = await readActiveBook(dir).catch(() => null)
      if (!active?.data) return { ok: false, code: 'no-book', message: '这本书还没有账本。' }
      const revision = latestReopenRevision(active.data, decisionId)
      if (!revision) return { ok: false, code: 'no-rewind', message: '这条决策还没有回退记录。' }
      if (!revision.snapshot.startsWith('rewinds/') || revision.snapshot.includes('..')) {
        return { ok: false, code: 'bad-snapshot', message: '旧线快照路径不合法。' }
      }
      try {
        const text = await readFile(join(bookDir(dir, active.book), revision.snapshot), 'utf8')
        return {
          ok: true,
          decisionId,
          revisionId: revision.id,
          createdAt: revision.createdAt ?? null,
          chars: text.length,
          text,
        }
      } catch (error) {
        return { ok: false, code: 'snapshot-missing', message: `读不到旧线快照：${error?.message ?? error}` }
      }
    }

    async timeline(id, options = {}) {
      const selected = readChapterOptions(options)
      if (selected.ok === false) return selected
      const agent = this.agent(id)
      const dir = await this.ctx.workingDirectory.ensure(agent)
      await getSessionMode(dir, agent.id)
      const active = await readActiveBook(dir).catch(() => null)
      if (!active?.data) return { ok: false, code: 'no-book', message: '这本书还没有账本。' }
      const chapterTitles = await readChapterTitles(dir).catch(() => new Map())
      return buildTimeline({
        book: active.book,
        data: active.data,
        chapter: selected.chapter,
        limit: options.limit,
        offset: options.offset,
        chapterTitles,
      })
    }

    async health(id, options = {}) {
      const selected = readChapterOptions(options)
      if (selected.ok === false) return selected
      const agent = this.agent(id)
      const dir = await this.ctx.workingDirectory.ensure(agent)
      await getSessionMode(dir, agent.id)
      const active = await readActiveBook(dir).catch(() => null)
      if (!active?.data) return { ok: false, code: 'no-book', message: '这本书还没有账本。' }
      const chapter = selected.chapter
        ?? active.data.decisions?.at(-1)?.chapter
        ?? active.data.segments?.at(-1)?.chapter
        ?? null
      let text = null
      try {
        // 已登记的路径优先。若文件消失或一章分散在多个文件，不能拿同名草稿替代。
        const files = new Set(liveChapterSegments(active.data, chapter).map((s) => s.file).filter(Boolean))
        const file = files.size === 1 ? [...files][0]
          : files.size === 0 ? (await findChapterFile(dir, chapter))?.file : null
        if (file) text = (await resolveBodyFile(dir, file)).text
      } catch {
        // 正文缺失、不可读或不在工作区内时，体检仍返回账本问题。
      }
      const chapterTitles = await readChapterTitles(dir).catch(() => new Map())
      return buildHealth({ book: active.book, data: active.data, chapter, text, chapterTitles })
    }

    async search(id, options = {}) {
      const selected = readChapterOptions(options)
      if (selected.ok === false) return selected
      for (const key of ['q', 'entity', 'status']) {
        if (options[key] !== undefined && typeof options[key] !== 'string') {
          return { ok: false, code: 'bad-options', message: `${key} 必须是字符串。` }
        }
      }
      if (options.limit !== undefined && (typeof options.limit !== 'number' || !Number.isFinite(options.limit))) {
        return { ok: false, code: 'bad-options', message: 'limit 必须是有限数字。' }
      }
      const agent = this.agent(id)
      const dir = await this.ctx.workingDirectory.ensure(agent)
      const active = await readSearchBook(dir).catch(() => null)
      if (!active?.data) return { ok: false, code: 'no-book', message: '这本书还没有账本。' }
      return buildSearch({
        book: active.book,
        data: active.data,
        q: options.q,
        entity: options.entity,
        status: options.status,
        chapter: selected.chapter,
        limit: options.limit,
      })
    }

    async revertLast(id, options) {
      const agent = this.agent(id)
      const dir = await this.ctx.workingDirectory.ensure(agent)
      const current = await this.panel(id)
      if (!current.on || !current.lastId || options?.confirm !== true ||
          ['book', 'chapter', 'lastId', 'revision', 'ledgerHash'].some((key) => current[key] !== options[key])) {
        return { ok: false, text: '段落已变化或未确认，请刷新后重新核对。' }
      }
      const result = await executeRevert({
        dir, book: current.book, chapter: current.chapter, segment: current.lastId,
        expectedRevision: current.revision, expectedLedgerHash: current.ledgerHash,
      }, { segmentLoop: process.env.DSH_NOVEL_BEAT_SEGMENT_LOOP === '1' })
      // 回退已落盘。刷新 guard 失败时不能提示用户重复执行。
      try {
        await this.ctx.commands.execute(agent, '/beat status', [], new AbortController().signal)
      } catch {
        return { ok: true, text: '已回退，请用 /beat status 刷新状态。' }
      }
      return { ok: true, text: result.message ?? '末段已回退。' }
    }
  }
})()

async function latestBookName(dir) {
  const root = join(resolveWorkspaceRoot(dir), ROOT)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return null
  }
  const candidates = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue
    try {
      const info = await stat(join(root, entry.name, 'book.json'))
      if (info.isFile()) candidates.push({ book: entry.name, mtime: info.mtimeMs })
    } catch {
      // A directory without a ledger is not an active book.
    }
  }
  candidates.sort((left, right) => right.mtime - left.mtime)
  return candidates[0]?.book ?? null
}

function optionalVoiceService(ctx) {
  try {
    return ctx?.get?.('novelVoice') ?? ctx?.novelVoice ?? null
  } catch {
    return null
  }
}

export default BeatRemote

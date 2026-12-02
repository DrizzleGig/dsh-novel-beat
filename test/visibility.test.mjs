// 0.13 段落可见性：展示凭据的提取、比对，以及 beat_segment / beat_append / beat_plan 的接线。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findDisplayCandidate,
  makeDisplayReceipt,
  normalizeDisplayText,
} from '../lib/visibility.js';
import { toolDefinitions } from '../lib/tools.js';
import { readBookData } from '../lib/store.js';
import { displaySnapshot, sessionMessages } from '../index.js';

const BOOK = '书';
const FILE = '正文/第1章.md';
const EXEC = { agent: { id: 'session-vis' }, callId: 'call-1', rootCallId: 'call-1' };

function assistant(id, text, extra = []) {
  return {
    id,
    role: 'assistant',
    sourceKind: 'model',
    content: [{ type: 'text', text }, ...extra],
  };
}

function user(id, text) {
  return { id, role: 'user', sourceKind: undefined, content: [{ type: 'text', text }] };
}

function snapshot(messages) {
  return { sessionId: 'session-vis', origin: null, messages };
}

function visibilityReturning(messages, { enabled = true, origin = null } = {}) {
  return {
    enabled,
    read: () => ({ sessionId: 'session-vis', origin, messages }),
  };
}

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'novel-beat-vis-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, '正文'), { recursive: true });
  return dir;
}

function toolMap(options) {
  return new Map(toolDefinitions(options).map((definition) => [definition.name, definition]));
}

test('normalizeDisplayText：只统一换行、去掉首尾空行，正文内部逐字保留', () => {
  assert.equal(normalizeDisplayText('甲\r\n乙\n\n'), '甲\n乙');
  assert.equal(normalizeDisplayText('\n\n乙\n甲'), '乙\n甲');
  assert.equal(normalizeDisplayText('甲 乙\n\n丙'), '甲 乙\n\n丙');
  assert.equal(normalizeDisplayText(12), '');
});

test('findDisplayCandidate：以最后一条 user 消息为界，从新往旧找完全一致的助手正文', () => {
  const messages = [
    user('u0', '第一章'),
    assistant('a0', '旧回合的正文，不该被复用'),
    user('u1', '继续'),
    assistant('a1', '第一段正文。'),
    assistant('a2', '第二段正文。'),
  ];
  const hit = findDisplayCandidate(snapshot(messages), '第二段正文。');
  assert.equal(hit.status, 'matched');
  assert.equal(hit.messageId, 'a2');
  assert.deepEqual(hit.textBlockIndices, [0]);

  const old = findDisplayCandidate(snapshot(messages), '旧回合的正文，不该被复用');
  assert.notEqual(old.status, 'matched', '拍板前的旧回合正文不能当凭据');
});

test('findDisplayCandidate：多 text block 顺序连接，reasoning/工具参数不算展示', () => {
  const messages = [
    user('u1', '继续'),
    {
      id: 'a1',
      role: 'assistant',
      sourceKind: 'model',
      content: [
        { type: 'reasoning', text: '先想想' },
        { type: 'text', text: '前半段。' },
        { type: 'text', text: '后半段。' },
        { type: 'tool-call', name: 'write', arguments: '{"content":"不是正文"}' },
      ],
    },
  ];
  const hit = findDisplayCandidate(snapshot(messages), '前半段。后半段。');
  assert.equal(hit.status, 'matched');
  assert.deepEqual(hit.textBlockIndices, [1, 2]);
});

test('findDisplayCandidate：消耗、越界、差异、缺失、子代理各自可识别', () => {
  const messages = [user('u1', '继续'), assistant('a1', '正文')];
  assert.equal(findDisplayCandidate(snapshot(messages), '正文', { consumedIds: ['a1'] }).status, 'consumed');
  assert.equal(findDisplayCandidate(snapshot(messages), '正文', { cursorIndex: 1 }).status, 'out-of-step');
  const mismatch = findDisplayCandidate(snapshot(messages), '正文（改过）');
  assert.equal(mismatch.status, 'mismatch');
  assert.equal(findDisplayCandidate(snapshot([user('u1', '继续')]), '正文').status, 'missing');
  assert.equal(findDisplayCandidate({ sessionId: 's', origin: 'subagent', messages }, '正文').status, 'subagent');
  assert.equal(findDisplayCandidate({ sessionId: 's', messages: [] }, '正文').status, 'unavailable');
});

test('displaySnapshot：优先用派生历史，投影缺失时回退 surface 事件，只取 append 的助手消息', () => {
  const derived = {
    id: 's1',
    header: { origin: null },
    deriveMessages: () => [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: '继续' }] },
      { id: 'a1', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '正文' }] },
    ],
  };
  const snap = displaySnapshot(derived);
  assert.equal(snap.messages.length, 2);
  assert.equal(snap.messages[1].sourceKind, 'model');

  const broken = {
    id: 's2',
    header: { origin: 'subagent' },
    deriveMessages: () => { throw new Error('missing projection') },
    surface: { nodes: [0, 1, 2], baseSeq: 0 },
    log: [
      { type: 'user/message', data: { message: { role: 'user', content: [] } } },
      { type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '回退正文' }] } } },
      { type: 'assistant/message', surfaceOp: 'shadowed', data: { message: { id: 'a3', role: 'assistant', content: [{ type: 'text', text: '被遮掉' }] } } },
    ],
  };
  const messages = sessionMessages(broken);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, 'a2');
  assert.equal(displaySnapshot(broken).origin, 'subagent');
});

test('makeDisplayReceipt：宿主生成凭据，不存第二份全文', () => {
  const candidate = { sessionId: 's1', messageId: 'a1', messageIndex: 3, textBlockIndices: [1], text: '正文。' };
  const receipt = makeDisplayReceipt(candidate);
  assert.equal(receipt.kind, 'assistant-surface');
  assert.equal(receipt.normalization, 'lf-boundary-v1');
  assert.equal(receipt.messageId, 'a1');
  assert.equal(receipt.textBlockIndices.length, 1);
  assert.equal(typeof receipt.displayHash, 'string');
  assert.equal(receipt.displayHash.length, 64);
  assert.equal(Object.hasOwn(receipt, 'text'), false, '凭据里不存正文');
});

test('beat_segment：对话里有完整正文才登记；全文回显、凭据入账', async (t) => {
  const dir = await workspace(t);
  const opening = '开场白。\n';
  const segmentText = `${'这一段正文。'.repeat(120)}`;
  await writeFile(join(dir, FILE), opening + segmentText, 'utf8');
  const tools = toolMap({ visibility: visibilityReturning([user('u1', '继续'), assistant('a1', segmentText)]) });

  const result = await tools.get('beat_segment').execute({
    dir, book: BOOK, chapter: 1, file: FILE, decisionIds: [], excerpt: segmentText,
  }, EXEC);

  assert.equal(result.ok, true);
  assert.equal(result.text, segmentText, '超过 600 字也完整回显');
  assert.equal(result.segment.displayReceipt.messageId, 'a1');
  assert.equal(result.segment.displayReceipt.normalization, 'lf-boundary-v1');

  const { data } = await readBookData(dir, BOOK);
  assert.equal(data.segments.length, 1);
  assert.equal(data.segments[0].displayReceipt.messageId, 'a1');
});

test('beat_segment：对话里没有这段正文时拒绝登记，账本不动', async (t) => {
  const dir = await workspace(t);
  const opening = '开场白。\n';
  const segmentText = '这一段正文。';
  await writeFile(join(dir, FILE), opening + segmentText, 'utf8');
  const tools = toolMap({ visibility: visibilityReturning([user('u1', '继续'), assistant('a1', '别的一段。')]) });

  await assert.rejects(
    () => tools.get('beat_segment').execute({
      dir, book: BOOK, chapter: 1, file: FILE, decisionIds: [], excerpt: segmentText,
    }, EXEC),
    (error) => error.code === 'chat-evidence-mismatch',
  );
  const { data } = await readBookData(dir, BOOK);
  assert.equal(data, null, '拒绝时连账本都不创建');
});

test('beat_segment：没有助手正文（只有工具参数）也拒绝', async (t) => {
  const dir = await workspace(t);
  const opening = '开场白。\n';
  const segmentText = '这一段正文。';
  await writeFile(join(dir, FILE), opening + segmentText, 'utf8');
  const tools = toolMap({ visibility: visibilityReturning([user('u1', '继续')]) });

  await assert.rejects(
    () => tools.get('beat_segment').execute({
      dir, book: BOOK, chapter: 1, file: FILE, decisionIds: [], excerpt: segmentText,
    }, EXEC),
    (error) => error.code === 'chat-evidence-required',
  );
});

test('beat_segment：宿主导不到会话时拒绝，不把工具参数当展示', async (t) => {
  const dir = await workspace(t);
  const opening = '开场白。\n';
  const segmentText = '这一段正文。';
  await writeFile(join(dir, FILE), opening + segmentText, 'utf8');
  const tools = toolMap({ visibility: { enabled: true, read: () => null } });

  await assert.rejects(
    () => tools.get('beat_segment').execute({
      dir, book: BOOK, chapter: 1, file: FILE, decisionIds: [], excerpt: segmentText,
    }, EXEC),
    (error) => error.code === 'chat-evidence-unavailable',
  );
});

test('beat_plan：新章没登记开场段时拒绝（带 exec 的生产路径）', async (t) => {
  const dir = await workspace(t);
  const tools = toolMap({ visibility: visibilityReturning([user('u1', '继续'), assistant('a1', '开场白。')]) });

  await assert.rejects(
    () => tools.get('beat_plan').execute({
      dir, book: BOOK, chapter: 1, beats: [],
      reason: '这里是过渡，没有真岔路', path: FILE,
    }, EXEC),
    (error) => error.code === 'opening-segment-required',
  );
});

test('beat_append：先展示再登记；未展示不写段落 artifact', async (t) => {
  const dir = await workspace(t);
  const text = '第一段正文。';
  const hidden = toolMap({ segmentLoop: true, visibility: visibilityReturning([user('u1', '继续')]) });
  const shown = toolMap({
    segmentLoop: true,
    visibility: visibilityReturning([user('u1', '继续'), assistant('a1', text)]),
  });
  const appendHidden = hidden.get('beat_append');
  const appendShown = shown.get('beat_append');
  assert.ok(appendHidden && appendShown, 'segment-loop 开启时注册 beat_append');

  await assert.rejects(
    () => appendHidden.execute({ dir, book: BOOK, chapter: 1, text, operationId: 'op-1', expectedRevision: 0 }, EXEC),
    (error) => error.code === 'chat-evidence-required',
  );

  const result = await appendShown.execute({ dir, book: BOOK, chapter: 1, text, operationId: 'op-2', expectedRevision: 0 }, EXEC);
  assert.equal(result.ok, true);
  assert.equal(result.text, text);
  assert.equal(result.segment.displayReceipt.messageId, 'a1');
});

// 0.13.2 通过真实命令、工具、磁盘和模拟会话验证回退目标与展示凭据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, displaySnapshot } from '../index.js';
import { readBookData, bookFilePath, resolveWorkspaceRoot } from '../lib/store.js';
import { toolDefinitions } from '../lib/tools.js';
import { evaluateWrite, chapterFromPath } from '../lib/enforce.js';
import { bodyPrefixBytes } from '../lib/segment.js';
import { restoreCanon } from '../lib/canon-history.js';
import { findDisplayCandidate } from '../lib/visibility.js';

const book = '模拟';
const file = (n) => '正文/第' + n + '章.md';
const user = { role: 'user', content: [] };
const msg = (id, text) => ({ id, role: 'assistant', content: [{ type: 'text', text }] });

async function simulate(t) {
  const dir = await mkdtemp(join(tmpdir(), 'beat-0132-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(resolveWorkspaceRoot(dir), dir);
  await mkdir(join(dir, '正文'));
  let handler, guard, snapshot, seq = 0;
  const agent = { id: 'A' };
  const services = {
    sessions: { get: () => null },
    commands: { register: (def) => { handler = def.handler; } },
    workingDirectory: { ensure: async () => dir, get: () => dir },
  };
  await apply({
    effect: (fn) => fn(), get: (key) => services[key] ?? null,
    tools: { register() {}, guard(fn) { guard = fn; } },
  });
  const command = (rawInput) => handler({ agent, rawInput });
  const tools = new Map(toolDefinitions({ visibility: { enabled: true, read: () => snapshot } }).map((tool) => [tool.name, tool]));
  const call = (name, chapter, args) => tools.get('beat_' + name).execute({ dir, book, chapter, ...args }, { agent });
  const text = (chapter) => readFile(join(dir, file(chapter)), 'utf8');
  const register = async (chapter, part, sessionId = 'A', index = ++seq, id = 'm' + index) => {
    snapshot = { sessionId, messages: [...Array(index).fill(user), msg(id, part)] };
    await writeFile(join(dir, file(chapter)), part, { flag: 'a' });
    return call('segment', chapter, { file: file(chapter), decisionIds: [], excerpt: part });
  };
  const contents = async () => (await readBookData(dir, book)).data;
  const writeGuard = () => guard({ agent, name: 'write', arguments: { file_path: file(1) } });
  assert.equal((await command('/beat on')).kind, 'success');
  return { dir, command, call, register, contents, text, writeGuard };
}

test('命令按本章有效段排序，退掉正确目标，重写后跳过旧段', async (t) => {
  const h = await simulate(t);
  await h.register(1, '保留第一章。');
  await h.register(2, '开头。');
  await h.register(2, '原结尾。');
  assert.match((await h.command('/beat status')).text, /独立开关：开/);
  assert.match((await h.command('/beat list')).text, /2\. s-0003/);
  assert.equal((await h.command('/beat revert 2')).kind, 'success');
  assert.equal(await h.text(2), '开头。');
  await h.register(2, '新结尾。');
  const list = await h.command('/beat list');
  assert.doesNotMatch(list.text, /s-0003/);
  assert.match(list.text, /2\. s-0004/);
  assert.equal((await h.command('/beat revert 1')).kind, 'success');
  assert.equal(await h.text(2), '');
  assert.equal((await h.command('/beat revert')).kind, 'error');
  assert.equal(await h.text(1), '保留第一章。');
});

test('非法回退、过期列表、跨章 ID 都不产生事务；省略参数仅退最后一段', async (t) => {
  const h = await simulate(t);
  const one = await h.register(1, '第一章。');
  await h.register(2, '第二章。');
  await h.command('/beat list');
  await h.register(2, '第二段。');
  assert.equal((await h.command('/beat revert 1')).kind, 'error');
  await h.command('/beat list');
  const before = await readFile(bookFilePath(h.dir, book));
  for (const arg of ['abc', '0', '-1', '!', '1!!', '2 abc', '3', '1.1', 's-0001']) {
    assert.equal((await h.command('/beat revert ' + arg)).kind, 'error', arg);
  }
  for (const args of [{ segment: one.segment.id }, { segment: '' }, { segment: null }, { segmnt: 's-0002' }]) {
    await assert.rejects(h.call('revert', 2, args));
  }
  assert.equal(await h.text(1), '第一章。');
  assert.equal(await h.text(2), '第二章。第二段。');
  assert.deepEqual(await readFile(bookFilePath(h.dir, book)), before);
  assert.ok(!(await readdir(join(h.dir, '.dsh-novel-beat', book))).includes('transactions'));
  assert.equal((await h.command('/beat revert')).kind, 'success');
  assert.equal(await h.text(2), '第二章。');
});

test('隔离中读账失败必须暂停正文，恢复后正常更新缓存', async (t) => {
  const h = await simulate(t);
  await h.register(1, '开场。');
  const path = bookFilePath(h.dir, book);
  const before = await readFile(path);
  const quarantine = join(h.dir, '.dsh-novel-beat', book, 'quarantine.json');
  await writeFile(quarantine, '{}');
  await writeFile(path, '{');
  await h.command('/beat status');
  assert.match(h.writeGuard(), /BOOK_QUARANTINED/);
  await writeFile(path, before);
  await h.command('/beat status');
  assert.match(h.writeGuard(), /BOOK_QUARANTINED/);
  await rm(quarantine);
  await h.command('/beat status');
  assert.match(h.writeGuard(), /CONTINUATION_CHECK/);
});

test('展示凭据按会话识别，同书跨章不能复用，切换会话允许从较小序号开始', async (t) => {
  const h = await simulate(t);
  await h.register(1, '一条消息。', 'A', 8, 'm');
  await assert.rejects(h.register(2, '一条消息。', 'A', 8, 'm'), { code: 'chat-evidence-consumed' });
  await h.call('plan', 1, { beats: [], reason: '没有分叉', path: file(1) });
  assert.equal((await h.register(1, '新会话。', 'B', 1, 'm')).ok, true);
});

test('原始事件降级保留用户回合边界，无法确认回合时拒绝登记', () => {
  const wrap = (message) => ({ type: message.role + '/message', data: { message }, surfaceOp: 'append' });
  const session = { id: 'A', deriveMessages() { throw Error(); }, log: [user, msg('old', '旧文'), user, msg('new', '新文')].map(wrap) };
  const snapshot = displaySnapshot(session);
  assert.notEqual(findDisplayCandidate(snapshot, '旧文').status, 'matched');
  assert.equal(findDisplayCandidate(snapshot, '新文').status, 'matched');
  assert.notEqual(findDisplayCandidate(displaySnapshot({ log: session.log.slice(-1) }), '新文').status, 'matched');
});

test('正文偏移保留 UTF-8 字节、BOM 与混合换行，禁止截断代理对', () => {
  const prefix = '\uFEFF🌙\r\n林青。\r门外。\n';
  const bytes = Buffer.from(prefix + '截断。');
  assert.deepEqual(bodyPrefixBytes(bytes, prefix.length - 1), Buffer.from(prefix));
  assert.throws(() => bodyPrefixBytes(bytes, 2), { code: 'bad-range' });
  assert.throws(() => bodyPrefixBytes(Buffer.from([255]), 1), { code: 'bad-range' });
});

test('四位章号和未识别章号统一执行续写检查', () => {
  for (const n of [999, 1000, 9999]) {
    assert.equal(chapterFromPath('第2章目录/' + file(n)), n);
    for (const path of [file(n), '正文/番外.md']) {
      const state = { on: true, chapter: n, chapters: { [n]: { needsCheck: true } } };
      assert.equal(evaluateWrite({ toolName: 'edit', args: { file_path: path }, cwd: tmpdir(), state }).detail.code, 'CONTINUATION_CHECK');
    }
  }
  assert.equal(chapterFromPath(file(10000)), null);
});

test('旧账按实际来源撤回同一字段的多次变化，后续章独立来源不受影响', () => {
  const field = { entity: '人物', key: '位置' };
  const decisions = ['门外', '院中', '屋内'].map((to, i, values) => ({
    id: ['z', 'a', 'm'][i], chapter: 1, segmentId: 's'+i, status: 'committed',
    chosen: { changes: [{ ...field, from: values[i - 1], to }] },
  }));
  const later = { ...field, key: '身份', decisionId: 'other', value: '医生' };
  const data = {
    decisions, segments: decisions.map((d) => ({ id: d.segmentId, status: 'committed' })),
    audit: decisions.map((d) => ({ action: 'commit', decisionId: d.id })),
    canon: [{ ...field, decisionId: 'm', value: '屋内' }, later],
  };
  const { canon } = restoreCanon(data, new Set(['a', 'm']), 'now');
  assert.equal(canon[0].value, '门外');
  assert.equal(canon[0].decisionId, 'z');
  assert.deepEqual(canon[1], later);
  assert.equal(data.canon[0].value, '屋内');
});

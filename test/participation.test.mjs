import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toolDefinitions, executeNext, executePlan, executeSegment, executeRevert, executeFork } from '../lib/tools.js';
import { hashText, verifyEvidenceRef } from '../lib/decision-gate.js';
import { readBookData } from '../lib/store.js';
import { clearGrant, participationView, setParticipation } from '../lib/participation.js';
import { buildChapter } from '../lib/panel.js';
import { buildTimeline } from '../lib/timeline.js';

const book = '渡口夜航';
const file = '渡口.md';
const chapter = 1;
const opening = '小满在渡口停下。';
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'beat-choices-'));
  const agent = { id: dir.split(/[\\/]/).at(-1) };
  t.after(async () => { clearGrant(agent.id); await rm(dir, { recursive: true, force: true }); });
  const args = { dir, book, chapter };
  const path = join(dir, file);
  await writeFile(path, opening);
  await executeSegment({ ...args, file, decisionIds: [], excerpt: opening }, { agent }, {
    visibility: { enabled: true, read: () => ({ sessionId: agent.id, messages: [
      { id: 'opening', role: 'assistant', content: [{ type: 'text', text: opening }] },
    ] }) },
  });
  const data = async () => (await readBookData(dir, book)).data;
  const view = () => participationView(dir, agent.id);
  async function authorize(mode, overrides = {}) {
    const current = await data();
    return setParticipation(dir, agent.id, true, {
      mode, book, chapter, expectedRevision: current.revision, expectedHash: current.integrity.ledgerHash, ...overrides,
    });
  }
  let calls = 0;
  const ask = async ({ questions: [q] }) => {
    calls++;
    return { answers: [{ id: q.id, selected: [q.options[0].label] }] };
  };
  const plan = (beat, props) => executePlan({ ...args, beats: [beat], append: true, ...props }, { exec: { agent }, requireGate: true });
  const next = (who = agent) => executeNext(args, { agent: who }, { ask });
  return { agent, args, dir, path, data, view, authorize, plan, next, calls: () => calls };
}

function proposal(key = 'location.current', kind = '动作', text = opening, n = 0) {
  const ref = { kind: 'body', file, hash: hashText(text), quote: opening, offsetStart: 0, offsetEnd: opening.length };
  const claim = (text) => ({ text, basis: 'inference', sourceRefs: [ref] });
  const delta = { entity: 'xiaoman' + n, key, from: 'dock', to: 'bridge', evidence: [ref] };
  const option = (label, to) => ({
    label, action: label, costs: ['多走半里路'], outcomes: [claim('能看到河岸')],
    risks: [claim('也许赶不上船')], informationGain: [], changes: [{ ...delta, to }],
  });
  return {
    kind, title: '从哪里过河' + n, gate: { ...delta, confidence: 0.95, reason: '路线影响抵达的先后' },
    options: [option('走栈桥', 'bridge'), option('走河堤', 'bank')],
    recommendation: { label: '走河堤', reason: '能从高处看清河岸' },
  };
}

for (const [mode, key, kind, auto] of [
  ['every', 'location.current', '动作', false],
  ['critical', 'location.current', '动作', true],
  ['critical', 'possession.holder', '得失', false],
  ['auto', 'possession.holder', '得失', true],
  ['auto', 'timeline.position', '时序', true],
  ['auto', 'identity.exposure', '动作', false],
  ['auto', 'relationship.stance', '关系', false],
]) {
  test(`${mode} ${key} → ${auto ? '采用第二项' : '交给作者'}，落盘重开可辨来源`, async (t) => {
    const f = await setup(t);
    assert.equal(f.view().mode, 'every');
    if (mode !== 'every') await f.authorize(mode);
    const tools = toolDefinitions({ ask: async ({ questions }) => ({
      answers: [{ id: questions[0].id, selected: ['走栈桥'] }],
    }), askAvailable: true });
    const run = (name, args) => tools.find((tool) => tool.name === name).execute(args, { agent: f.agent });
    await run('beat_plan', { ...f.args, beats: [proposal(key, kind)] });
    const result = await run('beat_next', f.args);
    const data = await f.data();
    const request = data.requests[0];
    assert.equal(request.origin, auto ? 'policy' : 'author');
    assert.equal(result.committed[0].choice, auto ? '走河堤' : '走栈桥');
    assert.equal(data.canon[0].value, auto ? 'bank' : 'bridge');
    assert.equal(await readFile(f.path, 'utf8'), opening);
    await assert.rejects(f.next(), { code: 'segment-required' });
    if (auto) {
      assert.equal(request.askedAt, null);
      assert.equal(request.policy.mode, mode);
      assert.equal(request.policy.reason, '能从高处看清河岸');
      assert.equal(f.view().remaining, 4);
      assert.equal(buildChapter({ book, data, chapter }).decisions[0].receipt.origin, 'policy');
      assert.match(JSON.stringify(buildTimeline({ book, data })), /授权内自动选择/);
      await assert.rejects(verifyEvidenceRef(f.dir, data, { kind: 'author', sourceId: request.id, quote: '走河堤' }, chapter), { code: 'stale-evidence' });
    }
  });
}

for (const scenario of ['旧题', '撤销', '重授', '其他会话', '低置信度', '推荐无理由', '推荐不匹配', '风险在另一项', '作者岔路', '到期']) {
  test(scenario + '只能手选', async (t) => {
    const f = await setup(t);
    if (scenario !== '旧题') await f.authorize('auto');
    const beat = proposal();
    if (scenario === '低置信度') beat.gate.confidence = 0.3;
    if (scenario === '推荐无理由') beat.recommendation.reason = ' ';
    if (scenario === '推荐不匹配') beat.recommendation.label = '第三条路';
    if (scenario === '风险在另一项') beat.options[0].risks[0].text = '可能导致主角死亡';
    const fork = scenario === '作者岔路' ? await executeFork({ ...f.args, text: '先走哪边？' }) : null;
    await f.plan(beat, fork ? { forkId: fork.fork.id } : {});
    if (scenario === '旧题' || scenario === '重授') await f.authorize('auto');
    if (scenario === '撤销') await f.authorize('every');
    if (scenario === '到期') {
      const expires = f.view().expiresAt;
      t.mock.method(Date, 'now', () => expires);
    }
    await f.next(scenario === '其他会话' ? { id: 'another' } : f.agent);
    assert.equal(f.calls(), 1);
    assert.equal((await f.data()).requests[0].origin, 'author');
  });
}

test('拒绝跨书、跨章、旧版、停用状态和非法模式授权', async (t) => {
  const f = await setup(t);
  for (const overrides of [{ chapter: 2 }, { book: '另一本书' }, { expectedRevision: 0 }, { expectedHash: 'old' }]) {
    await assert.rejects(f.authorize('auto', overrides), { code: 'revision-conflict' });
  }
  await assert.rejects(f.authorize('yes'), { code: 'bad-mode' });
  await assert.rejects(setParticipation(f.dir, f.agent.id, false, { mode: 'auto' }), { code: 'mode-off' });
  assert.equal(f.view().mode, 'every');
});

test('自动选择五次后，下一题回到人工；每轮都要求续写登记', async (t) => {
  const f = await setup(t);
  await f.authorize('auto');
  let text = opening;
  for (let i = 1; i <= 6; ++i) {
    await f.plan(proposal('location.current', '动作', text, i));
    const result = await f.next();
    const extra = '他又走了' + i + '步。';
    text += extra;
    await writeFile(f.path, text);
    await executeSegment({ ...f.args, file, excerpt: extra, decisionIds: [result.committed[0].id] });
  }
  assert.equal(f.calls(), 1);
  assert.equal(f.view().mode, 'every');
  assert.equal((await f.data()).requests.filter((r) => r.origin === 'policy').length, 5);
});

test('正文在提案后改变时禁止自动写账或扣次数', async (t) => {
  const f = await setup(t);
  await f.authorize('auto');
  await f.plan(proposal());
  await writeFile(f.path, opening.replace('小满', '小白'));
  await assert.rejects(f.next(), { code: 'stale-evidence' });
  assert.equal(f.view().remaining, 5);
  assert.equal((await f.data()).requests.length, 0);
});

test('回退不得静默截掉末段后未登记的手稿', async (t) => {
  const f = await setup(t);
  const extra = opening + '远处有灯。';
  await writeFile(f.path, extra);
  await assert.rejects(executeRevert(f.args), { code: 'unregistered-tail' });
  assert.equal(await readFile(f.path, 'utf8'), extra);
  assert.equal((await f.data()).segments[0].status, 'committed');
});

test('并发调用 beat_next 只记一次，第二次请求不能重复消耗授权', async (t) => {
  const f = await setup(t);
  await f.authorize('auto');
  await f.plan(proposal());
  const results = await Promise.allSettled([f.next(), f.next()]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(f.view().remaining, 4);
  assert.equal((await f.data()).requests.length, 1);
});

test('撤销能取消正在核对版本的授权', async (t) => {
  const f = await setup(t);
  const data = await f.data();
  const pending = setParticipation(f.dir, f.agent.id, true, {
    mode: 'auto', book, chapter, expectedRevision: data.revision, expectedHash: data.integrity.ledgerHash,
  });
  clearGrant(f.agent.id);
  await assert.rejects(pending, { code: 'grant-cancelled' });
  assert.equal(f.view().mode, 'every');
});

test('人工回答等待期间正文若变化，拒绝落账', async (t) => {
  const f = await setup(t);
  const [id] = (await f.plan(proposal())).ids;
  await assert.rejects(executeNext(f.args, { agent: f.agent }, {
    ask: async () => {
      await writeFile(f.path, opening + '意料之外的新正文。');
      return { answers: [{ id, selected: ['走河堤'] }] };
    },
  }), { code: 'body-hash-conflict' });
  assert.equal((await f.data()).requests.length, 0);
});

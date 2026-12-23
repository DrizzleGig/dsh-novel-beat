// 本地交互回归。需要 React 18、Playwright 与已安装的 Edge，均从外部测试环境解析。
// 只替换 DSH 服务与传输层。命令、工具、React 组件和磁盘账本均使用当前源码。
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.js';
import { readBookData } from '../lib/store.js';
import { hashText } from '../lib/decision-gate.js';
import { DESCRIPTORS } from '../lib/remote-contract.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const root = dirname(fileURLToPath(new URL('../client.js', import.meta.url)));
const react = (name) => join(dirname(require.resolve(name)), 'umd', name + '.production.min.js');
const hooks = registerHooks({
  resolve(name, ctx, next) {
    const code = {
      '@deepseek-ai/dsh-session': 'export const SessionId=id=>id',
      '@deepseek-ai/dsh-typert-protocol': 'export const Remote=()=>()=>{};export class TypertRemoteService{constructor(ctx){this.ctx=ctx}}',
    }[name];
    return code ? { url: 'data:text/javascript,' + encodeURIComponent(code), shortCircuit: true } : next(name, ctx);
  },
});
const { default: Remote } = await import('../lib/remote.js');
hooks.deregister();

const dir = await mkdtemp(join(tmpdir(), 'beat-edge-'));
const out = process.argv[2] ? resolve(process.argv[2]) : null;
if (out) await mkdir(out, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const agent = { id: 'edge-fixture' };
const session = { id: agent.id, deriveMessages: () => messages };
const messages = [];
const tools = new Map();
const events = new Map();
let command;
const ctx = {
  effect: (fn) => fn(), on: (name, fn) => events.set(name, fn),
  agents: { get: (key) => ({ id: key }), list: () => [] },
  commands: { register(def) { command = def; }, execute: async (agent, rawInput) => ({ result: await command.handler({ agent, rawInput }) }) },
  workingDirectory: { ensure: async () => dir, get: () => dir },
  tools: { register: (def) => tools.set(def.name, def) },
  sessions: { get: () => session }, typert: { register() {} },
  get(name) { return this[name] ?? null; },
  userQuestions: { ask: () => assert.fail('该场景应在授权内采用推荐') },
};
const remote = new Remote(ctx);
const page = await browser.newPage({ viewport: { width: 420, height: 850 } });
const errors = [];
page.on('pageerror', (err) => errors.push(err.message));
page.setDefaultTimeout(6000);
const book = '渡口夜航';
const chapter = 1;
const file = '第一章.md';
const text = '小满在渡口停下。';
const extra = '她沿着河堤往北走。';
const entry = join(dir, file);
const base = { dir, book, chapter };
async function execute(name, props) {
  const args = { ...base, ...props };
  const exec = { name, agent, arguments: args };
  const value = await tools.get(name).execute(args, exec);
  await events.get('tools/result')(exec, { value });
  return value;
}
async function segment(prose, decisionIds) {
  messages.push({ id: 'msg-' + messages.length, role: 'assistant', content: [{ type: 'text', text: prose }] });
  await writeFile(entry, decisionIds.length ? text + prose : prose);
  return execute('beat_segment', { file, decisionIds, excerpt: prose });
}

try {
  await apply(ctx);
  await page.exposeFunction('invoke', async (method, ...args) => {
    const desc = DESCRIPTORS.find((d) => d.method === method);
    assert.ok(desc);
    desc.parameters.forEach((param, i) => param.codec.create().parse(args[i]));
    const value = await remote[method](...args);
    return { ok: true, value: desc.result.create().parse(value) };
  });
  await page.setContent(`<style>*{box-sizing:border-box}body{margin:0;font:14px 'Microsoft YaHei',sans-serif}
    #tools{padding:8px 12px;display:flex;align-items:center;justify-content:space-between}
    #dock{padding:0 12px}#side{height:calc(100vh - 90px);border-top:1px solid #ddd}button{font:inherit}</style>
    <div id="tools"><div id="left"></div><div id="open"></div></div><div id="dock"></div><div id="side" hidden></div>`);
  await page.addScriptTag({ path: react('react') });
  await page.addScriptTag({ path: react('react-dom') });
  await page.evaluate(() => { window.__ModuleLoader__ = { load: (m) => { window.factory = m.factory; } }; });
  await page.addScriptTag({ path: join(root, 'client.js') });
  const signatures = await page.evaluate(async () => {
    const slots = {};
    const service = {};
    let coldStart = true;
    let signatures;
    const context = {
      effect: (fn) => fn(), inject: (_, fn) => fn(context),
      remote: { async $mount({ descriptors }) {
        signatures = descriptors.map(({ method, parameters }) => [method, ...parameters.map((p) => p.name)]);
        for (const { method } of descriptors) service[method] = (...args) => {
          if (method === 'panel' && coldStart) {
            coldStart = false;
            return Promise.reject(new Error('会话尚未加载'));
          }
          return window.invoke(method, ...args);
        };
      } },
      slots: { inject: (_, fn) => fn(), register: (options, component) => { slots[options.name] = { options, component }; } },
      get: (name) => ({
        'remote.beatMode': service, sidebarRightTabs: { register() {} },
        sidebarRight: { openTab: () => { document.querySelector('#side').hidden = false; } },
      })[name],
    };
    await window.factory(() => React).apply(context);
    const render = (target, slot) => {
      const { component, options } = slots[slot];
      const root = ReactDOM.createRoot(document.getElementById(target));
      const update = (sessionId) => root.render(React.createElement(component, options.inject?.(sessionId) ?? { sessionId }));
      update('edge-fixture');
      return update;
    };
    render('left', 'conversation.input.left');
    render('dock', 'conversation.input.dock');
    render('open', 'conversation.session.header.utilities');
    window.sessionSwitch = render('side', 'sidebar.right.pane.tab');
    return signatures;
  });
  assert.deepEqual(signatures, DESCRIPTORS.map((d) => [d.method, ...d.parameters.map((p) => p.name)]));
  const side = page.locator('#side');
  const click = (name) => side.getByRole('button', { name, exact: true }).click();
  const snap = async (name) => {
    if (out) await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth ||
      [...document.querySelectorAll('.beat-root,.beat-choices,.beat-head,.beat-tabs,.beat-consent')].some((el) => el.scrollWidth > el.clientWidth + 1)), false, name + ' 横向溢出');
  };
  await page.getByRole('button', { name: '打开拍板台' }).click();
  await side.getByText('从第一个岔路开始').waitFor();
  await snap('01-start');
  await page.locator('#left button').click();
  await side.getByText('拍板已就绪').waitFor();
  assert.equal((await remote.status(agent.id)).effective, true);
  const dock = page.locator('#dock');
  await dock.getByRole('button', { name: '打开拍板台选择模式' }).waitFor();
  assert.doesNotMatch(await dock.innerText(), /会话尚未加载/);
  await page.locator('#side').evaluate((el) => { el.hidden = true; });
  await dock.getByRole('button', { name: '打开拍板台选择模式' }).click();
  await side.getByText('拍板已就绪').waitFor();
  await segment(text, []);
  await side.getByText(book, { exact: true }).waitFor({ timeout: 12000 });
  const mode = (rawInput) => command.handler({ agent, rawInput });
  assert.equal((await mode('/beat mode auto 2 渡口夜航')).kind, 'error');
  assert.equal((await mode('/beat mode 半自动 1 渡口夜航')).kind, 'success');
  assert.match((await mode('/beat status')).text, /半自动/);
  assert.match((await mode('/beat mode 手动')).text, /撤销/);
  await click('半自动');
  await snap('02-authorize');
  await click('取消');
  assert.equal((await remote.status(agent.id)).participation.mode, 'every');
  await click('半自动');
  await side.getByText('确认授权').waitFor();
  await side.evaluate((el) => { el.hidden = true; });
  await side.getByText('确认授权').waitFor({ state: 'detached' });
  await dock.getByRole('button', { name: '打开拍板台选择模式' }).click();
  assert.equal((await remote.status(agent.id)).participation.mode, 'every');
  await click('半自动');
  await click('确认授权');
  await side.getByText(/还可代选 5 次/).waitFor();
  await page.locator('#left').getByText(/半自动/).waitFor();
  const ref = { kind: 'body', file, hash: hashText(text), quote: text, offsetStart: 0, offsetEnd: text.length };
  const delta = { entity: 'xiaoman', entityLabel: '小满', key: 'location.current', from: 'dock', fromLabel: '渡口',
    to: 'bridge', toLabel: '栈桥', evidence: [ref] };
  const claim = (text) => ({ text, basis: 'inference', sourceRefs: [ref] });
  const option = (label, to, toLabel) => ({
    label, action: label, costs: ['多走半里路'], outcomes: [claim('能看到河岸')],
    risks: [claim('可能赶不上船')], informationGain: [], changes: [{ ...delta, to, toLabel }],
  });
  const plan = await execute('beat_plan', { beats: [{
    title: '小满从哪里过河？', kind: '动作', gate: { ...delta, reason: '路线影响她何时抵达码头', confidence: .9 },
    options: [option('走栈桥', 'bridge', '栈桥'), option('走河堤', 'bank', '河堤')],
    recommendation: { label: '走河堤', reason: '从高处能看清河岸' },
  }] });
  await click('刷新账本');
  await side.locator('.beat-dec').waitFor();
  await side.getByRole('tab', { name: /体检/ }).click();
  await side.getByRole('button', { name: '查看对应决策' }).first().click();
  await side.locator('.beat-stage-title').getByText('小满从哪里过河？').waitFor();
  await click('收起详情');
  assert.equal((await execute('beat_next', {})).origin, 'policy');
  await segment(extra, plan.ids);
  await click('刷新账本');
  await side.getByText(/还可代选 4 次/).waitFor();
  await side.locator('.beat-dec').getByText('走河堤').waitFor();
  await snap('03-map');
  await side.locator('.beat-dec').first().click();
  await side.getByText('授权内自动选择', { exact: true }).waitFor();
  await snap('04-detail');
  await side.getByRole('tab', { name: /时间线/ }).click();
  await side.getByText(/授权内自动选择/).first().waitFor();
  await side.getByRole('tab', { name: /体检/ }).click();
  await side.locator('.beat-hl').waitFor();
  await side.getByRole('tab', { name: /决策地图/ }).click();
  await click('全自动');
  await click('确认授权');
  await page.locator('#left').getByText(/全自动/).waitFor();
  await click('底色主题');
  await click('夜墨');
  await page.setViewportSize({ width: 300, height: 670 });
  await snap('05-narrow');
  await click('手动选择');
  await page.locator('#left').getByText(/手动选择/).waitFor();
  await click('全自动');
  await side.getByText('确认授权').waitFor();
  await page.evaluate(() => window.sessionSwitch('another-session'));
  await side.getByRole('button', { name: '开启拍板' }).waitFor();
  assert.equal(await side.getByText('确认授权').count(), 0);
  await page.evaluate(() => window.sessionSwitch('edge-fixture'));
  await side.getByRole('button', { name: '关闭拍板' }).waitFor();
  await page.getByRole('button', { name: '回退末段' }).click();
  await page.locator('#dock').getByText('取消', { exact: true }).click();
  assert.equal(await readFile(entry, 'utf8'), text + extra);
  await page.getByRole('button', { name: '回退末段' }).click();
  await page.getByRole('button', { name: '确认回退' }).click();
  await page.locator('#dock').getByText(/末段 8 字/).waitFor();
  assert.equal(await readFile(entry, 'utf8'), text);
  assert.equal((await readBookData(dir, book)).data.segments.at(-1).status, 'reverted');
  await click('关闭拍板');
  await page.locator('#left').getByText('开启拍板').waitFor();
  assert.equal((await remote.status(agent.id)).effective, false);
  assert.deepEqual(errors, []);
  console.log('PASS Edge ' + browser.version() + ' · 真实 React / 插件命令、工具和 Remote / 隔离合成书稿');
} catch (error) {
  console.error(errors, await page.locator('body').innerText().catch(() => ''));
  if (out) await page.screenshot({ path: join(out, 'debug.png') });
  throw error;
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}

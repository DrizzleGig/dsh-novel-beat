// 授权只在宿主内存有效。账本记录提案与选择，不能恢复授权。
import { randomUUID } from 'node:crypto';
import { computeRevision, readActiveBook, resolveWorkspaceRoot } from './store.js';
import { gateFromBook } from './session.js';
import { DECISION_STATUS, OPEN_DECISION_STATUSES, fail } from './schema.js';

const grants = new Map();
const pending = new Map();
const labels = { every: '手动选择', critical: '半自动', auto: '全自动' };

export function clearGrant(sessionId) {
  pending.delete(sessionId);
  grants.delete(sessionId);
}

function lookup(dir, sessionId) {
  const grant = grants.get(sessionId);
  if (!grant) return null;
  if (grant.expiresAt <= Date.now() || grant.remaining <= 0 || grant.root !== resolveWorkspaceRoot(dir)) {
    clearGrant(sessionId);
    return null;
  }
  return grant;
}

export function participationView(dir, sessionId) {
  const grant = lookup(dir, sessionId);
  if (!grant) return { mode: 'every', label: labels.every };
  const { mode, book, chapter, remaining, expiresAt } = grant;
  return { mode, label: labels[mode], book, chapter, remaining, expiresAt };
}

export function participationText(view) {
  if (view.mode === 'every') return '手动选择 · 每个岔路由你确认';
  return `${view.label} · 《${view.book}》第 ${view.chapter} 章 · 还可自动选 ${view.remaining} 次，${new Date(view.expiresAt).toLocaleTimeString('zh-CN')} 到期`;
}

// 仅从作者命令和客户端调用。beat_* 工具不接受授权参数。
export async function setParticipation(dir, sessionId, on, options) {
  if (!sessionId) fail('bad-session', '会话不可用。');
  const mode = options?.mode;
  if (mode === 'every') {
    clearGrant(sessionId);
    return participationView(dir, sessionId);
  }
  if (!['critical', 'auto'].includes(mode)) fail('bad-mode', '请选择手动、半自动或全自动。');
  if (!on) fail('mode-off', '请先开启拍板。');
  const token = Symbol();
  pending.set(sessionId, token);
  let active;
  try {
    active = await readActiveBook(dir, { strict: true });
    if (pending.get(sessionId) !== token) fail('grant-cancelled', '授权已取消或被新请求替代。');
  } finally {
    if (pending.get(sessionId) === token) pending.delete(sessionId);
  }
  const chapter = gateFromBook(active?.data).chapter;
  if (!active?.data || !chapter) fail('no-chapter', '登记开场段后，再为本章授权。');
  const { book, data } = active;
  if (options.book !== book || options.chapter !== chapter || options.expectedRevision !== computeRevision(data)
      || !options.expectedHash || options.expectedHash !== data.integrity?.ledgerHash) {
    fail('revision-conflict', '书、章节或账本已变化，请刷新后再授权。');
  }
  const state = data.chapters?.[chapter];
  if (state?.stale || state?.writingMode === 'segment-loop') fail('manual-only', '待复核章和实验段落循环只支持手动选择。');
  grants.set(sessionId, {
    id: randomUUID(), mode, root: resolveWorkspaceRoot(dir), book, chapter,
    remaining: 5, expiresAt: Date.now() + 30 * 60_000,
  });
  return participationView(dir, sessionId);
}

// 推荐只说明倾向。所有分支都要核对状态差分、代价和风险。
const sensitive = /死亡|死去|身亡|杀|重伤|牺牲|不可逆|永远|永久|失去生命|自尽|决裂|背叛|曝光|泄露|泄密|暴露|揭穿|真相|秘密|承诺|誓言|结局|终局|主线|灭亡|毁灭|高危|高风险|\b(?:death|kill|fatal|irreversible|betrayal|reveal)\b/iu;
function highRisk(decision) {
  const gate = decision.gate;
  const text = [decision.title, decision.change, gate.reason, gate.entityLabel, gate.fromLabel, gate.toLabel, decision.recommendation.reason];
  for (const option of decision.options) {
    if (option.obligations?.length || option.forbidden?.length || option.changes.length !== 1) return true;
    const [delta] = option.changes;
    if (delta.entity !== gate.entity || delta.key !== gate.key || delta.from !== gate.from) return true;
    text.push(option.label, option.action, ...option.costs, delta.from, delta.to, delta.toLabel,
      ...[...option.risks, ...option.outcomes, ...option.informationGain].map((claim) => claim.text));
  }
  return text.some((part) => sensitive.test(part ?? ''));
}

export function routeProposal(dir, sessionId, data, decision, { reset, fork, loop }) {
  const grant = lookup(dir, sessionId);
  const manual = (reason) => ({ mode: grant?.mode ?? 'every', reason });
  if (!grant) return manual('手动选择');
  if (grant.book !== data.book || grant.chapter !== decision.chapter) return manual('超出授权的书或章节');
  if (reset || fork || loop || !decision.gate || data.chapters?.[decision.chapter]?.stale
      || data.decisions.some((d) => d.chapter === decision.chapter && OPEN_DECISION_STATUSES.includes(d.status))) {
    return manual('作者插入、重排、旧流程或存在其他待处理选择');
  }
  if (!decision.recommendation) return manual('缺少唯一推荐或推荐理由');
  if (decision.gate.confidence < 0.8 || highRisk(decision)) return manual('影响较大或依据不足');
  const local = decision.gate.key === 'location.current' && ['动作', '状态'].includes(decision.kind);
  const material = (decision.gate.key === 'timeline.position' && decision.kind === '时序')
    || (['possession.quantity', 'possession.holder'].includes(decision.gate.key) && decision.kind === '得失');
  if (!local && !(grant.mode === 'auto' && material)) return manual('这个剧情取舍需要你决定');
  return {
    mode: grant.mode, grantId: grant.id, revision: computeRevision(data) + 1,
    reason: local ? '局部位置变化' : '本章时序或物品取舍',
  };
}

export function automaticChoice(dir, sessionId, data, decision) {
  const grant = lookup(dir, sessionId);
  const route = decision.routing;
  if (!grant || route?.grantId !== grant.id || route.revision !== computeRevision(data)
      || decision.status !== DECISION_STATUS.PROPOSED || decision.reopenedAt || decision.reopenCount
      || decision.previousChoice || decision.requestId || !decision.recommendation
      || grant.mode !== route.mode || grant.book !== data.book || grant.chapter !== decision.chapter
      || data.forks?.some((fork) => fork.decisionId === decision.id)
      || data.requests.some((request) => request.decisionId === decision.id)) return null;
  const option = decision.options.find((entry) => entry.id === decision.recommendation.optionId);
  if (!option || !decision.recommendation.reason?.trim() || decision.recommendation.label !== option.label) return null;
  const verified = routeProposal(dir, sessionId, {
    ...data, decisions: data.decisions.filter((item) => item.id !== decision.id),
  }, decision, {});
  if (verified.grantId !== grant.id) return null;
  return { option, grant };
}

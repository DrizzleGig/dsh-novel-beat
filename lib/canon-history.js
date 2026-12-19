// 设定快照在拍板时生成。登记正文时 canon 已是新值，不能再作为回退依据。
import { DECISION_STATUS, fail } from './schema.js';

function sameKey(a, b) {
  return a.entity === b.entity && a.key === b.key;
}

export function captureCanonBefore(canon, decision, changes) {
  const before = [];
  for (const { entity, key } of changes) {
    const field = { entity, key };
    if (before.some((entry) => sameKey(entry, field))) continue;
    const current = canon.find((entry) => sameKey(entry, field));
    // 同一决策重拍要保留首次改动前的来源，不能让快照指向自己。
    if (current?.decisionId === decision.id) {
      const original = decision.canonBefore?.find((entry) => sameKey(entry, field));
      if (original) before.push(original);
      continue;
    }
    before.push({ entity, key, previous: current ? { ...current } : null });
  }
  return before;
}

// 旧账只有变化声明。按拍板顺序寻找最后一次有效写入，不按决策 ID 排序。
// 如果无法确认来源，只沿用旧版的 from 值，不虚构决策编号。
function legacyHistory(data) {
  const order = new Map();
  for (const [index, event] of (data.audit ?? []).entries()) {
    if (['commit', 'decide', 'supersede'].includes(event.action)) order.set(event.decisionId, index);
  }
  const decisions = data.decisions.filter((decision) => decision.status === DECISION_STATUS.COMMITTED);
  decisions.sort((a, b) => (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1));
  const live = new Set(data.segments?.filter((s) => s.status === 'committed').map((s) => s.id));
  const previous = new Map();
  const latest = new Map();
  for (const decision of decisions) {
    const fields = new Map();
    previous.set(decision.id, fields);
    for (const change of decision.chosen?.changes ?? []) {
      const key = JSON.stringify([change.entity, change.key]);
      const prior = latest.get(key);
      if (prior && prior.value === change.from) fields.set(key, prior);
      if (live.has(decision.segmentId) && prior?.value !== change.to) {
        latest.set(key, {
          entity: change.entity, key: change.key, value: change.to, chapter: decision.chapter,
          decisionId: decision.id, updatedAt: decision.committedAt ?? decision.decidedAt,
        });
      }
    }
  }
  return previous;
}

/** 工具、面板预览和执行、段落循环均沿同一条来源链退到第一个保留的版本。 */
export function restoreCanon(data, removedIds, at) {
  const decisions = new Map(data.decisions.map((decision) => [decision.id, decision]));
  let legacy;
  let restored = 0;
  const canon = [];
  for (const original of data.canon ?? []) {
    let entry = original;
    const visited = new Set();
    while (entry && removedIds.has(entry.decisionId)) {
      const decision = decisions.get(entry.decisionId);
      if (!decision || visited.has(decision.id)) fail('book-corrupt', '设定来源缺失或存在循环，无法安全回退。');
      visited.add(decision.id);
      restored += 1;
      const snap = decision.canonBefore?.find((item) => sameKey(item, entry));
      if (snap?.previous) {
        if (!sameKey(snap.previous, entry)) fail('book-corrupt', '回退快照与设定字段不匹配。');
        entry = snap.previous;
        continue;
      }
      const change = decision.chosen?.changes?.find((item) => sameKey(item, entry));
      if (!snap) {
        legacy ??= legacyHistory(data);
        const prior = legacy.get(decision.id)?.get(JSON.stringify([entry.entity, entry.key]));
        if (prior) {
          entry = prior;
          continue;
        }
      }
      // 兼容旧式决策的显式起点。新结构化决策有空快照时，应撤销新增条目。
      entry = change?.from != null && (!snap || !decision.gate)
        ? { ...entry, value: change.from, decisionId: null, updatedAt: at }
        : null;
    }
    if (entry) canon.push({ ...entry });
  }
  return { canon, restored };
}

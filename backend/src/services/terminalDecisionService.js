/**
 * M78 / RQ-285~286 终局决策台账：把「开门还是停止」从人肉读文档变成可机读、可断言的状态。
 *
 * 背景（本服务要根治的那类空转）：
 *   产品需求表从 v42 起反复写同一句话——「请 owner 拍板：A 开放 or B 停止」。
 *   v43/v44 两次「建议暂停」无人响应；v45（2026-12-16）是第 3 次提请，明确写
 *   「第 45 版唯一该做的是拍板，不是再写第 46 版」「若仍无，建议直接停止本自动化」。
 *   但 45 版里「是否已经拍板」完全靠人读 3000 行文档判断——这本身就是空转得以持续的机制：
 *   没有一条机器可读的「决策是否已生效」信号，自动化每版都只能重新问一遍。
 *
 * 本服务只做一件事：**把决策记录归一成结构化台账，并回答三个可回归的问题**：
 *   1. 是否出现一条「具名 + 带日期 + 当前生效」的正式决策？（auditDecisionLedger）
 *   2. 若仍无决策，逾期到了哪一级升级提醒？（escalationOf）
 *   3. 本系列自动化是否还应继续复跑？（seriesVerdict）——这是 v45「建议停止」的机读版本。
 *
 * 设计约束（对齐 telemetryFreshnessService / activityRegressionService 既有范式）：
 *   - 纯函数，取数在调用方（本服务不连 DB、不读文件）；verifyRelease 负责注入台账与 owner 状态。
 *   - warn-only 定位：未拍板是「运营/决策状态」，不是发布失败；不阻断构建与部署。
 *   - 不伪称完成人侧动作：本服务只暴露状态与升级信号，绝不代替 owner「拍板」。
 *   - 空值/非法值一律先判空（v10 identityOf「Number(null)===0」、v7「只读函数判 null」教训）。
 */

/** 两个合法终局分支（对应需求表 RQ-285 的 A/B 二选一）。 */
export const DECISION_BRANCHES = Object.freeze({
  A_OPEN: 'A_OPEN',
  B_STOP: 'B_STOP',
});

/** 构成一条正式决策所必需的字段；缺任一即不构成（防「有人说了句但没具名没日期」被当成拍板）。 */
export const DECISION_REQUIRED_FIELDS = Object.freeze([
  'branch',
  'owner',
  'decidedAt',
  'effectiveDate',
  'statement',
  'active',
]);

/** 占位符 owner：写了等于没写，不构成「具名责任人」。 */
const PLACEHOLDER_OWNERS = new Set(['', '-', 'tbd', 'todo', '待定', '待补充', 'n/a', 'na', 'none', 'null', 'xxx']);

/**
 * 安全解析决策日期：null/空串/非法日期 → null（不返回 0 或今天，避免凭空造出一个决策日）。
 * 只接受 YYYY-MM-DD 或可被 Date 解析的日期串；返回 ISO 日期（YYYY-MM-DD）。
 * @param {*} v
 * @returns {string|null}
 */
export function decisionDateOf(v) {
  if (v == null || v === '') return null;
  const raw = String(v).trim();
  if (!raw) return null;
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) return null;
  const iso = new Date(t).toISOString();
  return iso.slice(0, 10);
}

/**
 * 归一一条决策记录；不构成记录时返回 null。
 * 大小写/空白不敏感：branch 归一为 A_OPEN/B_STOP，owner 去空白，日期转 ISO。
 * @param {*} raw
 * @returns {object|null}
 */
export function normalizeDecision(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const branchRaw = raw.branch == null ? '' : String(raw.branch).trim().toUpperCase().replace(/[\s-]+/g, '_');
  const branch = branchRaw === 'A' || branchRaw === 'A_OPEN' || branchRaw === 'OPEN'
    ? DECISION_BRANCHES.A_OPEN
    : branchRaw === 'B' || branchRaw === 'B_STOP' || branchRaw === 'STOP'
      ? DECISION_BRANCHES.B_STOP
      : null;
  const owner = raw.owner == null ? '' : String(raw.owner).trim();
  const decidedAt = decisionDateOf(raw.decidedAt ?? raw.decided_at);
  const effectiveDate = decisionDateOf(raw.effectiveDate ?? raw.effective_date);
  const statement = raw.statement == null ? '' : String(raw.statement).trim();
  const active = raw.active === true || raw.active === 'true' || raw.active === 1;
  return { branch, owner, decidedAt, effectiveDate, statement, active };
}

/**
 * 是否构成「具名 + 带日期 + 当前生效」的正式决策（RQ-285 验收标准）。
 * 六项必须全部满足：分支合法、owner 具名非占位、决策日与生效日均合法、
 * 生效日不早于决策日、有决策声明、当前生效。
 * @param {*} decision 原始或已归一的决策记录
 * @returns {boolean}
 */
export function isFormalDecision(decision) {
  const d = decision && decision.branch !== undefined ? decision : normalizeDecision(decision);
  if (!d) return false;
  if (d.branch !== DECISION_BRANCHES.A_OPEN && d.branch !== DECISION_BRANCHES.B_STOP) return false;
  const owner = d.owner == null ? '' : String(d.owner).trim().toLowerCase();
  if (!owner || PLACEHOLDER_OWNERS.has(owner)) return false;
  const decidedAt = decisionDateOf(d.decidedAt);
  const effectiveDate = decisionDateOf(d.effectiveDate);
  if (!decidedAt || !effectiveDate) return false;
  if (effectiveDate < decidedAt) return false; // 不能生效于决策之前
  if (!d.statement || !String(d.statement).trim()) return false;
  return d.active === true || d.active === 'true' || d.active === 1;
}

/**
 * 审计决策台账（纯函数）：在多条记录里找出「当前生效的正式决策」。
 *
 * @param {object} o
 * @param {Array<object>} [o.decisions] 决策记录数组（原始或归一形状均可）
 * @param {Date} [o.now]                固定时钟，便于测试
 * @returns {{
 *   hasFormalDecision:boolean, branch:string|null, state:string,
 *   formal:object|null, recordCount:number, formalCount:number,
 *   reasons:string[], note:string
 * }}
 *   state: 'undecided' | 'open' | 'stopped' | 'ambiguous'
 */
export function auditDecisionLedger(o = {}) {
  const src = o && typeof o === 'object' ? o : {};
  const list = Array.isArray(src.decisions) ? src.decisions.filter((d) => d && typeof d === 'object') : [];
  const normalized = list.map((d) => (d.branch !== undefined && d.active !== undefined ? d : normalizeDecision(d))).filter(Boolean);
  const formal = normalized.filter(isFormalDecision);
  const activeFormal = formal.filter((d) => d.active === true || d.active === 'true' || d.active === 1);

  const reasons = [];
  if (list.length === 0) reasons.push('台账为空：无任何决策记录。');
  else if (formal.length === 0) reasons.push(`${list.length} 条记录均不满足「具名+带日期+生效」要件，不构成正式决策。`);

  let state;
  let note;
  if (activeFormal.length === 0) {
    state = 'undecided';
    note = reasons.join('') || '无当前生效的正式决策。';
  } else {
    const open = activeFormal.filter((d) => d.branch === DECISION_BRANCHES.A_OPEN);
    const stop = activeFormal.filter((d) => d.branch === DECISION_BRANCHES.B_STOP);
    if (open.length > 0 && stop.length > 0) {
      state = 'ambiguous';
      note = '同时存在生效的 A 开放与 B 停止决策，口径矛盾，须人工消除二义性后再执行。';
    } else if (open.length > 0) {
      state = 'open';
      note = `已拍板 A 开放：owner=${open[0].owner}，生效日=${open[0].effectiveDate}。`;
    } else {
      state = 'stopped';
      note = `已拍板 B 停止：owner=${stop[0].owner}，生效日=${stop[0].effectiveDate}；本系列自动化应暂停。`;
    }
  }

  const chosen = activeFormal.length === 1 ? activeFormal[0] : null;
  return {
    hasFormalDecision: activeFormal.length === 1 && state !== 'ambiguous',
    branch: state === 'open' ? DECISION_BRANCHES.A_OPEN : state === 'stopped' ? DECISION_BRANCHES.B_STOP : null,
    state,
    formal: chosen,
    recordCount: list.length,
    formalCount: formal.length,
    reasons,
    note,
  };
}

/** 升级阈值（天）：逾期越久提醒越硬；>14 天建议直接停止自动化。同 RQ-160「到期应升级而非滚下一版」。 */
export const ESCALATION_THRESHOLDS = Object.freeze({ remind: 0, escalate: 7, stopReview: 14 });

/**
 * 决策到期的自动升级提醒（纯函数）。
 *
 * @param {object} o
 * @param {object} [o.ledger]    auditDecisionLedger 的返回
 * @param {object} [o.owner]     ownerState 的返回（{state, daysLeft, owner, deadline}）
 * @param {number} [o.remindersMade] 已提请次数（默认 3，保持历史口径）；调用方可传真实次数避免文案永远停在旧值（F-153）
 * @returns {{level:'none'|'remind'|'escalate'|'stop-review', daysOverdue:number, message:string, shouldEscalate:boolean}}
 *   level 恒不阻断发布，仅在 warn 里表达（同 checkActivityRegression）。
 */
export function escalationOf(o = {}) {
  const src = o && typeof o === 'object' ? o : {};
  const ledger = src.ledger && typeof src.ledger === 'object'
    ? src.ledger
    : auditDecisionLedger({ decisions: src.decisions });
  const own = src.owner && typeof src.owner === 'object' ? src.owner : {};
  const reminders = typeof src.remindersMade === 'number' && Number.isFinite(src.remindersMade) && src.remindersMade > 0
    ? Math.floor(src.remindersMade) : 3;

  if (ledger.hasFormalDecision) {
    return { level: 'none', daysOverdue: 0, shouldEscalate: false, message: '终局决策已正式拍板，无需升级提醒。' };
  }
  const daysLeft = typeof own.daysLeft === 'number' && Number.isFinite(own.daysLeft) ? own.daysLeft : null;
  const daysOverdue = daysLeft != null && daysLeft < 0 ? -daysLeft : 0;
  const ownerState = own.state || (ownerStateUnknown(own) ? 'none' : 'ok');

  let level;
  let message;
  if (ownerState === 'overdue' || daysOverdue > 0) {
    if (daysOverdue > ESCALATION_THRESHOLDS.stopReview) {
      level = 'stop-review';
      message = `终局决策逾期 ${daysOverdue} 天仍未拍板（第 ${reminders} 次提请无人响应）：应停止本评审自动化，提请 owner 拍板或正式决议不开放。`;
    } else if (daysOverdue >= ESCALATION_THRESHOLDS.escalate) {
      level = 'escalate';
      message = `终局决策逾期 ${daysOverdue} 天：按 RQ-160 升级给责任人，不再滚动到下一版。`;
    } else {
      level = 'remind';
      message = `终局决策已逾期 ${daysOverdue} 天：提醒 owner 尽快拍板 A 或 B。`;
    }
  } else if (ownerState === 'no-owner' || ownerState === 'none' || ownerState === 'no-deadline') {
    level = 'escalate';
    message = `终局决策无有效责任人/截止日（状态 ${ownerState}）：根因是没有 owner，须先指定具名责任人。`;
  } else {
    level = 'remind';
    message = '终局决策尚未拍板：请在截止日前明确 A 开放或 B 停止。';
  }
  return { level, daysOverdue, shouldEscalate: level !== 'none', message };
}

function ownerStateUnknown(own) {
  return own.owner == null && own.deadline == null && own.daysLeft == null;
}

/**
 * 本系列是否还应继续复跑（v45「建议停止本自动化」的机读版本）。
 *
 * 判定顺序（严格）：
 *   B 停止 → 暂停系列（shouldContinue=false，verdict=B_PAUSE_SERIES）
 *   A 开放 + 公网 ready → 继续（A_PROCEED）
 *   A 开放但公网未就绪 → 等待运维（A_WAITING_PUBLIC，不应继续空转产评审）
 *   无正式决策 + 逾期 → 升级/停止（ESCALATE，应停止自动化提请拍板）
 *   无正式决策 + 未到期 → 等待（WAITING）
 *
 * @returns {{verdict:string, shouldContinue:boolean, reason:string, branch:string|null}}
 */
export function seriesVerdict(o = {}) {
  const src = o && typeof o === 'object' ? o : {};
  const ledger = src.ledger && typeof src.ledger === 'object'
    ? src.ledger
    : auditDecisionLedger({ decisions: src.decisions });
  const own = src.owner && typeof src.owner === 'object' ? src.owner : {};
  const publicReady = src.publicReady === true;
  const esc = escalationOf({ ledger, owner: own });

  if (ledger.state === 'ambiguous') {
    return { verdict: 'AMBIGUOUS', shouldContinue: false, reason: ledger.note, branch: null };
  }
  if (ledger.state === 'stopped') {
    return { verdict: 'B_PAUSE_SERIES', shouldContinue: false, reason: '已正式拍板 B 停止：立即暂停本评审自动化并归档。', branch: DECISION_BRANCHES.B_STOP };
  }
  if (ledger.state === 'open') {
    return publicReady
      ? { verdict: 'A_PROCEED', shouldContinue: true, reason: '已拍板 A 开放且公网就绪：进入阶段一（洗读数、引真人）。', branch: DECISION_BRANCHES.A_OPEN }
      : { verdict: 'A_WAITING_PUBLIC', shouldContinue: false, reason: '已拍板 A 开放但公网未就绪：等待运维打通域名/HTTPS，不再空转产评审。', branch: DECISION_BRANCHES.A_OPEN };
  }
  return {
    verdict: esc.level === 'stop-review' || esc.level === 'escalate' ? 'ESCALATE' : 'WAITING',
    shouldContinue: false,
    reason: esc.message,
    branch: null,
  };
}

export default {
  DECISION_BRANCHES,
  DECISION_REQUIRED_FIELDS,
  ESCALATION_THRESHOLDS,
  decisionDateOf,
  normalizeDecision,
  isFormalDecision,
  auditDecisionLedger,
  escalationOf,
  seriesVerdict,
};

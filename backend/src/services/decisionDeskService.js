/**
 * M83 / RQ-292 决策台账方向校正（反 F-153 / F-136′）。
 *
 * 背景（本服务要根治的那类空转，见需求表 v46 F-153）：
 *   v51 的 terminalDecisionService 把「是否拍板」做成了可机读状态，但它只有纯函数、
 *   没有对外端点、decisions 恒空、每次发布只输出一行 warn——于是「提醒拍板」这件事
 *   本身被工程化成一台永远 warn、永远不会触发的永动机：机器每秒在喊，warn 不会变成决定。
 *
 *   v46 的纠偏不是「再建一台机器」，而是把台账从「永远 warn」改成
 *    ① 具名待办（谁 / 在什么时候 / 该做什么 / 升级给谁）
 *    ② 到期升级阶梯（而不是无限滚到下一版）
 *    ③ 明确区分「工程态」与「决策态」——工程健康（测试全绿/三容器 healthy）≠ 决策已拍板。
 *
 * 本服务只做一件事：把 terminalDecisionService 的三件套（ledger/escalation/series）
 * 组装成一份「人可以直接拿去执行」的决策看板，并显式保留「这是人工项、代码不代替拍板」。
 *
 * 设计约束（对齐 terminalDecisionService / telemetryFreshnessService 既有范式）：
 *   - 纯函数，取数在调用方；本服务不连 DB、不读文件、不发网络请求。
 *   - 空值一律先判空（v10 identityOf「Number(null)===0」、v13 reconcileConsistency 教训）。
 *   - 不伪称完成人侧动作：decisionGap 恒由 hasFormalDecision 推导，不受工程态影响。
 *   - 坚定的两态分离：engineeringState 只描述工程信号，decisionState 只描述决策信号，
 *     两者互不推导（否则就退回 F-153「工程绿灯掩盖决策死锁」）。
 */

import {
  auditDecisionLedger,
  escalationOf,
  seriesVerdict,
  DECISION_BRANCHES,
  ESCALATION_THRESHOLDS,
} from './terminalDecisionService.js';

/** 工程态：只由调用方注入的工程信号决定，与决策是否拍板无关。 */
export const ENGINEERING_STATES = Object.freeze({
  HEALTHY: 'healthy',
  ATTENTION: 'attention',
});

/** 决策态直接复用 ledger.state，这里给出可读枚举，避免下游硬编码字符串。 */
export const DECISION_STATES = Object.freeze({
  UNDECIDED: 'undecided',
  OPEN: 'open',
  STOPPED: 'stopped',
  AMBIGUOUS: 'ambiguous',
});

/** 与 terminalDecisionService 同口径的占位 owner（写了等于没写）。 */
const PLACEHOLDER_OWNERS = new Set(['', '-', 'tbd', 'todo', '待定', '待补充', 'n/a', 'na', 'none', 'null', 'xxx']);

/** 安全取具名 owner；占位/空值返回 null（绝不返回 0 或 'undefined'，v10 同族教训）。 */
function namedOwnerOf(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s || PLACEHOLDER_OWNERS.has(s.toLowerCase())) return null;
  return s;
}

/**
 * 由工程信号算工程态（纯函数）。
 * 约定：signals 为 null/空对象时未知 → attention（保守，不把「没查」当成「健康」）。
 *
 * @param {object} [signals] {healthy?:boolean, testsPassed?:number, testsFailed?:number, containersHealthy?:boolean}
 * @returns {{state:'healthy'|'attention', signals:object, note:string}}
 */
export function engineeringStateOf(signals = {}) {
  const s = signals && typeof signals === 'object' ? signals : {};
  const hasSignal = s.healthy === true || s.healthy === false
    || typeof s.testsFailed === 'number'
    || s.containersHealthy === true || s.containersHealthy === false;
  if (!hasSignal) {
    return {
      state: ENGINEERING_STATES.ATTENTION,
      signals: {},
      note: '未提供工程信号，按「未知=需关注」保守处理，不推断为健康。',
    };
  }
  const failed = typeof s.testsFailed === 'number' && Number.isFinite(s.testsFailed) ? s.testsFailed : 0;
  const healthy = s.healthy === true && failed === 0 && s.containersHealthy !== false;
  const state = healthy ? ENGINEERING_STATES.HEALTHY : ENGINEERING_STATES.ATTENTION;
  const note = healthy
    ? '工程侧：构建/测试/容器均正常。这只是工程态，不代表决策已拍板。'
    : '工程侧：存在失败项或信号不完整；工程态与决策态相互独立。';
  return { state, signals: { ...s }, note };
}

/**
 * 到期升级阶梯：从「无限 warn」改为「按逾期天数给出明确的升级对象与动作」。
 *
 * @param {object} o {level, daysOverdue, owner}
 * @returns {Array<{level:string, audience:string, action:string, when:string}>}
 */
export function escalationPathOf(o = {}) {
  const src = o && typeof o === 'object' ? o : {};
  const owner = namedOwnerOf(src.owner) || '项目负责人（owner 尚未具名）';
  const days = typeof src.daysOverdue === 'number' && Number.isFinite(src.daysOverdue) ? src.daysOverdue : 0;
  const level = src.level || 'none';

  if (level === 'none') return [];

  const path = [];
  // 台阶 1：始终先回到具名责任人本人
  path.push({
    level: 'remind',
    audience: owner,
    action: '拍板 A 开放（给新日期+owner）或 B 停止（暂停本系列），写入文档末章并具名带日期。',
    when: '立即',
  });
  if (days >= ESCALATION_THRESHOLDS.escalate) {
    path.push({
      level: 'escalate',
      audience: '项目负责人',
      action: `决策已逾期 ${days} 天：升级给项目负责人，指定具名 owner 与新截止日，不再滚动到下一版评审。`,
      when: `逾期 ≥ ${ESCALATION_THRESHOLDS.escalate} 天`,
    });
  }
  if (days > ESCALATION_THRESHOLDS.stopReview) {
    path.push({
      level: 'stop-review',
      audience: '干系人 / 项目发起人',
      action: `决策已逾期 ${days} 天（连续多版无人拍板）：正式决议停止本评审自动化，或由具名人限期拍板。`,
      when: `逾期 > ${ESCALATION_THRESHOLDS.stopReview} 天`,
    });
  }
  return path;
}

/**
 * 具名待办：把当前决策态翻译成「谁 / 何时 / 做什么 / 升级给谁」一条可执行待办。
 * 这是 RQ-292 验收标准的落点——无决策且逾期时显示 owner 与升级路径，而非仅 warn 文本。
 *
 * @param {object} o {ledger, escalation, owner, publicReady}
 * @returns {object|null} 无决策缺口时返回 null
 */
export function namedTodoOf(o = {}) {
  const src = o && typeof o === 'object' ? o : {};
  const ledger = src.ledger && typeof src.ledger === 'object'
    ? src.ledger : auditDecisionLedger({ decisions: src.decisions });
  const owner = namedOwnerOf(src.owner && typeof src.owner === 'object' ? src.owner.owner : src.owner);
  const deadline = src.owner && typeof src.owner === 'object'
    ? (src.owner.deadline ?? null) : null;
  const esc = src.escalation && typeof src.escalation === 'object'
    ? src.escalation : escalationOf({ ledger, owner: src.owner || {} });
  const daysOverdue = typeof esc.daysOverdue === 'number' && Number.isFinite(esc.daysOverdue) ? esc.daysOverdue : 0;
  const escalateTo = escalationPathOf({ level: esc.level, daysOverdue, owner });

  // 已有正式决策：待办变成「执行分支」，不再是「拍板」本身
  if (ledger.state === DECISION_STATES.STOPPED) {
    return {
      kind: 'execute-stop',
      owner,
      deadline: ledger.formal ? ledger.formal.effectiveDate : deadline,
      action: '执行 B 停止：停止声明、数据归档、RQ-160 责任归档，并暂停本评审自动化。',
      escalateTo,
      level: 'none',
      daysOverdue: 0,
      humanAction: true,
    };
  }
  if (ledger.state === DECISION_STATES.OPEN) {
    return {
      kind: src.publicReady === true ? 'enter-stage-one' : 'open-public-entry',
      owner,
      deadline: ledger.formal ? ledger.formal.effectiveDate : deadline,
      action: src.publicReady === true
        ? '进入阶段一：洗读数、引 ≥5 外部真人、验证诚实体切线。'
        : '执行 A 开放：owner 重认领 + 新截止日 + 域名/HTTPS/反代 + 手机 4G 冒烟。',
      escalateTo,
      level: src.publicReady === true ? 'none' : esc.level,
      daysOverdue,
      humanAction: true,
    };
  }
  if (ledger.state === DECISION_STATES.AMBIGUOUS) {
    return {
      kind: 'resolve-ambiguity',
      owner,
      deadline,
      action: '同时存在生效的 A 与 B 决策：先由具名人消除二义性，再执行。',
      escalateTo,
      level: 'escalate',
      daysOverdue,
      humanAction: true,
    };
  }
  // 无正式决策（undecided）——核心场景：给具名待办 + 升级路径，而不是一行 warn
  return {
    kind: 'decide',
    owner, // null 表示连 owner 都没有，action 里要显式说「先指定 owner」
    deadline,
    action: owner
      ? '拍板 A 开放（具名+新日期）或 B 停止（暂停本系列），写入文档末章。'
      : '先指定具名 owner 与新截止日，再拍板 A 开放或 B 停止（当前 owner 为占位/缺失）。',
    escalateTo,
    level: esc.level,
    daysOverdue,
    humanAction: true,
  };
}

/**
 * 构建决策看板（纯函数，RQ-292 主入口）。
 *
 * @param {object} o
 * @param {Array<object>} [o.decisions]        决策记录（原始或归一形状）
 * @param {object} [o.ledger]                  已算好的 auditDecisionLedger 返回（优先于 decisions）
 * @param {object} [o.owner]                   ownerState 返回（{state,daysLeft,owner,deadline}）
 * @param {boolean} [o.publicReady]            公网 gate 是否已就绪（A 分支执行待办用）
 * @param {object} [o.engineeringSignals]      工程信号（与决策态严格分离）
 * @param {number} [o.remindersMade]           已提请次数（默认透传 escalationOf 的 3；端点可传真实值）
 * @returns {{
 *   decisionState:string, engineeringState:string, decisionGap:boolean,
 *   isHumanAction:boolean, namedTodo:object|null, escalation:object,
 *   escalationPath:Array, series:object, twoTrack:object, note:string
 * }}
 */
export function buildDecisionDesk(o = {}) {
  const src = o && typeof o === 'object' ? o : {};
  const ledger = src.ledger && typeof src.ledger === 'object'
    ? src.ledger : auditDecisionLedger({ decisions: src.decisions });
  const own = src.owner && typeof src.owner === 'object' ? src.owner : {};
  const escalationOpts = { ledger, owner: own };
  if (typeof src.remindersMade === 'number') escalationOpts.remindersMade = src.remindersMade;
  const escalation = escalationOf(escalationOpts);
  const series = seriesVerdict({ ledger, owner: own, publicReady: src.publicReady === true });
  const eng = engineeringStateOf(src.engineeringSignals);
  const decisionGap = ledger.hasFormalDecision !== true;

  const namedTodo = namedTodoOf({ ledger, escalation, owner: own, publicReady: src.publicReady === true });

  // 两态分离：各自的 note 互不引用对方的结论。工程绿灯绝不推出「决策已拍」。
  const twoTrack = {
    engineering: {
      state: eng.state,
      isHealthy: eng.state === ENGINEERING_STATES.HEALTHY,
      note: eng.note,
    },
    decision: {
      state: ledger.state,
      isDecided: ledger.hasFormalDecision === true,
      note: ledger.note,
    },
    independent: true, // 显式声明：两态独立判定，不存在一方推出另一方
  };

  const note = decisionGap
    ? `决策缺位（第 ${ledger.recordCount} 次记录仍无正式决议）：${escalation.message} 工程态=${eng.state} 仅为工程信号，不代表决策已拍板。`
    : `决策已生效（${ledger.state}）：${ledger.note} 工程态=${eng.state}，与决策态独立。`;

  return {
    decisionState: ledger.state,
    engineeringState: eng.state,
    decisionGap,
    isHumanAction: true, // 决策恒为人工项；看板只暴露待办，绝不代替拍板
    namedTodo,
    escalation,
    escalationPath: escalationPathOf({
      level: escalation.level,
      daysOverdue: escalation.daysOverdue,
      owner: own.owner,
    }),
    series,
    twoTrack,
    note,
  };
}

export default {
  ENGINEERING_STATES,
  DECISION_STATES,
  engineeringStateOf,
  escalationPathOf,
  namedTodoOf,
  buildDecisionDesk,
};

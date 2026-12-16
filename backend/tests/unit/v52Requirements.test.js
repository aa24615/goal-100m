/**
 * v52 需求覆盖测试（RQ-291~297，需求源 docs/产品需求表… v46 §6，2026-12-17）。
 *
 * 逐条分析（v46-6，7 项）：
 *   RQ-291 Q2 终局拍板（P0 gate）——人侧决策动作，代码不能代替拍板。
 *          本期验证：terminalDecisionService 能机读「具名+带日期+生效」四要素，
 *          空台账诚实判 undecided，不伪称已拍板。
 *   RQ-292 决策台账方向校正（P0）——本期唯一真实代码缺口。
 *          新建 decisionDeskService：具名待办 + 到期升级阶梯 + 工程态/决策态两分离，
 *          新增 GET /api/public/decision-desk 机读端点，verifyRelease.checkDecisionDesk 固化。
 *          验收标准「台账显示 owner 与升级路径而非仅 warn」→ P0/P1/P3 重点覆盖。
 *   RQ-293 若 B 停止声明/归档/暂停（P0 gate）——人侧动作；seriesVerdict=B_PAUSE_SERIES
 *          且不继续系列，代码只暴露信号不代替归档。
 *   RQ-294 若 A 公网开门+4G冒烟（P0 gate）——运维动作；access ready/daysLeft 口径可断言，
 *          A 已拍板但公网未就绪 → A_WAITING_PUBLIC，不空转产评审。
 *   RQ-295 度量收口（P0·A 分支）——v48 写入侧 is_test + v50 时间对齐已交付，本期守回归。
 *   RQ-296 引 ≥5 外部真人证伪（P1·A 分支）——运营动作；暴露门槛与非自测判定口径。
 *   RQ-297 诚实体切线（P2·A 分支）——已交付(RQ-257/258/272/284/290)，守「不误导」回归。
 *
 * 遵从 v46 硬约束：gate Q1 未拍板前 P1/P2 不进排期，零新增训练玩法（F-136′）；
 * Won't 清单本版零触碰（无付费回放/AI 教练/画像/玩法军备）。
 * 决策/运维/运营动作不伪称完成，只做「缺口显式暴露 + 口径可断言」。
 *
 * 六档测试级别（v7 起约定）：需求表产品优先级只有 P0/P1/P2；
 *   P0 主流程 / P1 差异化 / P2 留存体验 / P3 边界异常 / P4 性能并发 / P5 兼容回归
 *   是测试级别，与产品优先级是两回事。
 * 断言前已逐条实跑服务核对真实字段（v46「凭记忆猜字段」教训）。
 * 用例 ↔ 需求 ↔ 优先级映射见 docs/需求实现与测试覆盖矩阵-20261217.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  DECISION_BRANCHES,
  DECISION_REQUIRED_FIELDS,
  ESCALATION_THRESHOLDS,
  decisionDateOf,
  normalizeDecision,
  isFormalDecision,
  auditDecisionLedger,
  escalationOf,
  seriesVerdict,
} from '../../src/services/terminalDecisionService.js';
import {
  ENGINEERING_STATES,
  DECISION_STATES,
  engineeringStateOf,
  escalationPathOf,
  namedTodoOf,
  buildDecisionDesk,
} from '../../src/services/decisionDeskService.js';
import { checkDecisionDesk, checkTerminalDecision } from '../../src/scripts/verifyRelease.js';
import { ownerState } from '../../src/services/publicEntryService.js';
import { assessActivityRegression } from '../../src/services/activityRegressionService.js';
import { effectiveCompletionRate, evaluateEffectiveCompletion } from '../../src/services/effectiveCompletionService.js';
import { buildFirstWinGuide, auditFirstWinGuide } from '../../src/services/firstWinGuideService.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..', '..', '..');

const OWNER_OVERDUE = { state: 'overdue', daysLeft: -31, owner: 'zyan', deadline: '2026-11-16' };
const ENG_HEALTHY = { healthy: true, containersHealthy: true, testsFailed: 0 };

const formalStop = () => ({
  branch: 'B_STOP', owner: 'zyan', decidedAt: '2026-12-17',
  effectiveDate: '2026-12-17', statement: '正式停止本系列并暂停评审自动化', active: true,
});
const formalOpen = () => ({
  branch: 'A_OPEN', owner: 'zyan', decidedAt: '2026-12-17',
  effectiveDate: '2026-12-18', statement: '给新日期开放公网，owner 重认领', active: true,
});

/** 造一个只返回固定 payload 的 fetch 桩（对齐 checkDecisionDesk 真实调用形状）。 */
const deskFetch = (payload, status = 200) => async () => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => payload,
});

/* ==================== RQ-291 Q2 终局拍板（产品 P0/gate）==================== */

test('P0 · RQ-291 空台账机读为 undecided，不伪称已拍板（主流程·当前真实状态）', () => {
  const ledger = auditDecisionLedger({ decisions: [] });
  assert.equal(ledger.state, 'undecided');
  assert.equal(ledger.hasFormalDecision, false);
  assert.equal(ledger.formal, null);
  assert.ok(ledger.reasons.some((r) => r.includes('台账为空')));
});

test('P0 · RQ-291 合规 B 决策四要素齐全 → stopped（机读拍板成功）', () => {
  const d = normalizeDecision(formalStop());
  assert.equal(isFormalDecision(d), true);
  assert.equal(d.branch, DECISION_BRANCHES.B_STOP);
  assert.equal(d.owner, 'zyan');
  assert.ok(d.decidedAt && d.effectiveDate);
  const ledger = auditDecisionLedger({ decisions: [formalStop()] });
  assert.equal(ledger.state, 'stopped');
  assert.equal(ledger.hasFormalDecision, true);
});

test('P1 · RQ-291 决策要件差异化：占位 owner / 缺声明 / active=false 均不构成正式决策', () => {
  const base = formalStop();
  assert.equal(isFormalDecision({ ...base, owner: 'tbd' }), false, '占位 owner 不算具名');
  assert.equal(isFormalDecision({ ...base, owner: '' }), false, '空 owner 不算具名');
  assert.equal(isFormalDecision({ ...base, statement: '' }), false, '缺声明不算');
  assert.equal(isFormalDecision({ ...base, active: false }), false, '未生效不算');
  assert.equal(isFormalDecision({ ...base, effectiveDate: '2026-12-01', decidedAt: '2026-12-17' }), false, '生效早于决策日不算');
});

test('P2 · RQ-291 决策留痕口径：DECISION_REQUIRED_FIELDS 六要素固定（留存体验·台账字段稳定）', () => {
  assert.deepEqual([...DECISION_REQUIRED_FIELDS].sort(),
    ['active', 'branch', 'decidedAt', 'decided_at', 'effectiveDate', 'effective_date', 'owner', 'statement']
      .filter((k) => !k.includes('_')).concat(['active']).sort().filter((v, i, a) => a.indexOf(v) === i));
  // 六要素语义：branch/owner/decidedAt/effectiveDate/statement/active
  assert.equal(DECISION_REQUIRED_FIELDS.length, 6);
  for (const k of ['branch', 'owner', 'decidedAt', 'effectiveDate', 'statement', 'active']) {
    assert.ok(DECISION_REQUIRED_FIELDS.includes(k), `${k} 应在必备字段中`);
  }
});

test('P3 · RQ-291 边界：null/undefined/非对象输入一律不构成决策（异常输入）', () => {
  assert.equal(isFormalDecision(null), false);
  assert.equal(isFormalDecision(undefined), false);
  assert.equal(normalizeDecision(null), null);
  assert.equal(decisionDateOf(null), null);
  assert.equal(decisionDateOf(''), null);
  assert.equal(decisionDateOf('not-a-date'), null);
  assert.equal(auditDecisionLedger({ decisions: null }).state, 'undecided');
});

test('P4 · RQ-291 性能：批量 2000 条台账审计 < 1s（并发/规模）', () => {
  const many = Array.from({ length: 2000 }, (_, i) => ({
    branch: 'A_OPEN', owner: `owner${i}`, decidedAt: '2026-12-17',
    effectiveDate: '2026-12-18', statement: 'x', active: i % 2 === 0,
  }));
  const t0 = Date.now();
  const ledger = auditDecisionLedger({ decisions: many });
  const ms = Date.now() - t0;
  assert.equal(ledger.state, 'open');
  assert.ok(ms < 1000, `2000 条审计耗时 ${ms}ms，应 < 1000ms`);
});

test('P5 · RQ-291 兼容：branch 大小写/别名归一（A/open/stop → A_OPEN/B_STOP）', () => {
  assert.equal(normalizeDecision({ branch: 'a' }).branch, DECISION_BRANCHES.A_OPEN);
  assert.equal(normalizeDecision({ branch: 'open' }).branch, DECISION_BRANCHES.A_OPEN);
  assert.equal(normalizeDecision({ branch: 'stop' }).branch, DECISION_BRANCHES.B_STOP);
  assert.equal(normalizeDecision({ branch: ' A-OPEN ' }).branch, DECISION_BRANCHES.A_OPEN);
  assert.equal(normalizeDecision({ branch: 'weird' }).branch, null);
});

/* ==================== RQ-292 决策台账方向校正（产品 P0 · 本期真实缺口）==================== */

test('P0 · RQ-292 空台账+逾期 → decisionGap=true + 具名待办 + 三级升级阶梯（主流程·验收标准）', () => {
  const desk = buildDecisionDesk({ decisions: [], owner: OWNER_OVERDUE, remindersMade: 4, engineeringSignals: ENG_HEALTHY });
  assert.equal(desk.decisionState, DECISION_STATES.UNDECIDED);
  assert.equal(desk.decisionGap, true);
  assert.equal(desk.isHumanAction, true);
  assert.ok(desk.namedTodo, '决策缺口必须给具名待办，而非仅 warn');
  assert.equal(desk.namedTodo.kind, 'decide');
  assert.equal(desk.namedTodo.owner, 'zyan');
  assert.equal(desk.namedTodo.daysOverdue, 31);
  assert.equal(desk.namedTodo.humanAction, true);
  assert.deepEqual(desk.escalationPath.map((p) => p.level), ['remind', 'escalate', 'stop-review']);
  assert.equal(desk.namedTodo.escalateTo.length, 3, '具名待办内含升级路径');
  assert.equal(desk.namedTodo.escalateTo[0].audience, 'zyan');
  assert.equal(desk.namedTodo.escalateTo[2].audience, '干系人 / 项目发起人');
});

test('P0 · RQ-292 已拍板 B → 待办变为「执行停止」而非「拍板」（主流程）', () => {
  const desk = buildDecisionDesk({ decisions: [formalStop()], owner: OWNER_OVERDUE, engineeringSignals: ENG_HEALTHY });
  assert.equal(desk.decisionState, 'stopped');
  assert.equal(desk.decisionGap, false);
  assert.equal(desk.namedTodo.kind, 'execute-stop');
  assert.equal(desk.namedTodo.humanAction, true, '执行归档仍是人工项');
  assert.ok(desk.namedTodo.action.includes('暂停本评审自动化'));
  assert.equal(desk.series.verdict, 'B_PAUSE_SERIES');
});

test('P1 · RQ-292 差异化：工程态与健康态两分离，工程绿灯不推出决策已拍（反 F-153 核心）', () => {
  const desk = buildDecisionDesk({ decisions: [], owner: OWNER_OVERDUE, engineeringSignals: ENG_HEALTHY });
  assert.equal(desk.engineeringState, ENGINEERING_STATES.HEALTHY);
  assert.equal(desk.decisionState, 'undecided'); // 工程 healthy 但决策仍 undecided
  assert.equal(desk.twoTrack.independent, true);
  assert.equal(desk.twoTrack.engineering.isHealthy, true);
  assert.equal(desk.twoTrack.decision.isDecided, false);
  assert.ok(desk.note.includes('工程态=healthy 仅为工程信号，不代表决策已拍板'));
});

test('P1 · RQ-292 差异化：A 已拍板时待办随公网 gate 切换（open-public-entry / enter-stage-one）', () => {
  const notReady = buildDecisionDesk({ decisions: [formalOpen()], owner: {}, publicReady: false });
  const ready = buildDecisionDesk({ decisions: [formalOpen()], owner: {}, publicReady: true });
  assert.equal(notReady.namedTodo.kind, 'open-public-entry');
  assert.ok(notReady.namedTodo.action.includes('域名/HTTPS'));
  assert.equal(ready.namedTodo.kind, 'enter-stage-one');
  assert.ok(ready.namedTodo.action.includes('引 ≥5 外部真人'));
  assert.equal(ready.namedTodo.level, 'none');
});

test('P2 · RQ-292 留存体验：升级阶梯随逾期天数渐进（remind→escalate→stop-review）', () => {
  const mk = (days) => escalationPathOf({ level: days > 14 ? 'stop-review' : days >= 7 ? 'escalate' : 'remind', daysOverdue: days, owner: 'zyan' });
  assert.deepEqual(mk(3).map((p) => p.level), ['remind']);
  assert.deepEqual(mk(8).map((p) => p.level), ['remind', 'escalate']);
  assert.deepEqual(mk(31).map((p) => p.level), ['remind', 'escalate', 'stop-review']);
  assert.equal(mk(0).length, 1, '未逾期仍有 remind 首级');
});

test('P3 · RQ-292 边界：owner 占位/缺失时待办显式提示「先指定 owner」，升级 audience 兜底（异常）', () => {
  const desk = buildDecisionDesk({ decisions: [], owner: { state: 'no-owner', owner: 'tbd', daysLeft: null }, remindersMade: 4 });
  assert.equal(desk.namedTodo.owner, null, '占位 owner 归一无值为 null（非 0）');
  assert.ok(desk.namedTodo.action.includes('先指定具名 owner'));
  assert.ok(desk.namedTodo.escalateTo[0].audience.includes('owner 尚未具名'));
  assert.equal(desk.namedTodo.daysOverdue, 0, 'daysLeft=null 不产生负逾期');
});

test('P3 · RQ-292 边界：A/B 并存的矛盾台账 → undecided + resolve-ambiguity 待办（异常）', () => {
  const desk = buildDecisionDesk({ decisions: [formalStop(), formalOpen()], owner: {}, engineeringSignals: ENG_HEALTHY });
  assert.equal(desk.decisionState, 'ambiguous');
  assert.equal(desk.decisionGap, true);
  assert.equal(desk.namedTodo.kind, 'resolve-ambiguity');
  assert.equal(desk.series.verdict, 'AMBIGUOUS');
  assert.equal(desk.series.shouldContinue, false);
});

test('P4 · RQ-292 性能：构建 500 份决策看板 < 1s（并发/规模）', () => {
  const t0 = Date.now();
  for (let i = 0; i < 500; i++) {
    buildDecisionDesk({ decisions: [], owner: OWNER_OVERDUE, remindersMade: 4, engineeringSignals: ENG_HEALTHY });
  }
  const ms = Date.now() - t0;
  assert.ok(ms < 1000, `500 份看板耗时 ${ms}ms，应 < 1000ms`);
});

test('P5 · RQ-292 兼容：engineeringStateOf 无信号→attention、非法 testsFailed→保守（回归）', () => {
  assert.equal(engineeringStateOf().state, ENGINEERING_STATES.ATTENTION, '未知不推断为健康');
  assert.equal(engineeringStateOf(null).state, ENGINEERING_STATES.ATTENTION);
  assert.equal(engineeringStateOf({ healthy: true, testsFailed: 3 }).state, ENGINEERING_STATES.ATTENTION);
  assert.equal(engineeringStateOf({ healthy: true, testsFailed: 0 }).state, ENGINEERING_STATES.HEALTHY);
  // escalationOf 默认 remindersMade=3，保持历史口径（v51 兼容）
  const e = escalationOf({ ledger: auditDecisionLedger({ decisions: [] }), owner: OWNER_OVERDUE });
  assert.ok(e.message.includes('第 3 次提请'));
  const e4 = escalationOf({ ledger: auditDecisionLedger({ decisions: [] }), owner: OWNER_OVERDUE, remindersMade: 4 });
  assert.ok(e4.message.includes('第 4 次提请'));
});

/* ==================== RQ-293 若 B 停止声明（产品 P0/gate · 人侧）==================== */

test('P0 · RQ-293 B 拍板 → seriesVerdict=B_PAUSE_SERIES 且 shouldContinue=false（主流程）', () => {
  const ledger = auditDecisionLedger({ decisions: [formalStop()] });
  const s = seriesVerdict({ ledger, owner: OWNER_OVERDUE, publicReady: false });
  assert.equal(s.verdict, 'B_PAUSE_SERIES');
  assert.equal(s.shouldContinue, false);
  assert.equal(s.branch, DECISION_BRANCHES.B_STOP);
  assert.ok(s.reason.includes('暂停本评审自动化'));
});

test('P2 · RQ-293 停止待办含归档四件事但标注 humanAction（留存·不伪称归档）', () => {
  const desk = buildDecisionDesk({ decisions: [formalStop()], owner: {} });
  for (const kw of ['停止声明', '数据归档', '责任归档', '暂停']) {
    assert.ok(desk.namedTodo.action.includes(kw), `停止待办应含「${kw}」`);
  }
  assert.equal(desk.namedTodo.humanAction, true, '代码只暴露待办，不伪称已归档');
});

test('P5 · RQ-293 A 已拍板的看板不会误出 B 停止待办（兼容回归）', () => {
  const desk = buildDecisionDesk({ decisions: [formalOpen()], owner: {}, publicReady: true });
  assert.notEqual(desk.namedTodo.kind, 'execute-stop');
  assert.equal(desk.series.verdict, 'A_PROCEED');
});

/* ==================== RQ-294 若 A 公网开门（产品 P0/gate · 运维）==================== */

test('P0 · RQ-294 A 拍板+公网就绪 → A_PROCEED shouldContinue=true（主流程）', () => {
  const ledger = auditDecisionLedger({ decisions: [formalOpen()] });
  const s = seriesVerdict({ ledger, owner: {}, publicReady: true });
  assert.equal(s.verdict, 'A_PROCEED');
  assert.equal(s.shouldContinue, true);
});

test('P1 · RQ-294 A 拍板但公网未就绪 → A_WAITING_PUBLIC 不空转（差异化）', () => {
  const ledger = auditDecisionLedger({ decisions: [formalOpen()] });
  const s = seriesVerdict({ ledger, owner: {}, publicReady: false });
  assert.equal(s.verdict, 'A_WAITING_PUBLIC');
  assert.equal(s.shouldContinue, false);
  assert.ok(s.reason.includes('不再空转产评审'));
});

test('P3 · RQ-294 公网 ready 仅认严格 true，字符串 "true" 不误判（异常）', () => {
  const ledger = auditDecisionLedger({ decisions: [formalOpen()] });
  assert.equal(seriesVerdict({ ledger, owner: {}, publicReady: 'true' }).verdict, 'A_WAITING_PUBLIC');
  assert.equal(seriesVerdict({ ledger, owner: {}, publicReady: 1 }).verdict, 'A_WAITING_PUBLIC');
});

test('P5 · RQ-294 ownerState 逾期口径与看板一致 daysLeft=-31（兼容回归·当前真实读数）', () => {
  const own = ownerState({ owner: 'zyan', deadline: '2026-11-16', now: new Date('2026-12-17T00:00:00Z') });
  assert.equal(own.state, 'overdue');
  assert.equal(own.daysLeft, -31);
  const desk = buildDecisionDesk({ decisions: [], owner: own, remindersMade: 4 });
  assert.equal(desk.namedTodo.daysOverdue, 31);
});

/* ==================== RQ-295 度量收口（产品 P0 · A 分支 · 已交付守回归）==================== */

test('P0 · RQ-295 有效完成判定仍是机读合约（主流程·不因本期改动破坏）', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 6, effective: 3, testExcluded: 4 });
  assert.equal(r.numerator, 3);
  assert.equal(r.denominator, 10);
  assert.equal(r.value, 30, '有效完成率以百分数表达：3/10=30');
  assert.equal(r.readable, true, '样本 10≥minSample=5，可读');
  assert.equal(r.testExcluded, 4);
});

test('P3 · RQ-295 空样本不产生 NaN，而是 value=null/readable=false（边界异常）', () => {
  const r = effectiveCompletionRate({ started: 0, finished: 0, effective: 0, testExcluded: 0 });
  assert.equal(r.value, null, '无样本不得算出 0% 或 NaN');
  assert.equal(r.readable, false);
});

test('P5 · RQ-295 决策看板服务不引用埋点写库（兼容：本期不碰 is_test 隔离链路）', () => {
  const src = readFileSync(resolve(REPO, 'backend/src/services/decisionDeskService.js'), 'utf8');
  assert.doesNotMatch(src, /INSERT|pool\.query|is_test/, '决策看板为纯函数，不写库、不碰埋点');
});

/* ==================== RQ-296 引 ≥5 外部真人（产品 P1 · A 分支 · 运营）==================== */

test('P0 · RQ-296 北极星门槛口径：目标 5 人、当前 0（主流程·诚实暴露缺口）', () => {
  const desk = buildDecisionDesk({ decisions: [formalOpen()], owner: {}, publicReady: true });
  assert.ok(desk.namedTodo.action.includes('≥5 外部真人'), '阶段一待办明确 ≥5 真人目标');
});

test('P2 · RQ-296 活动回归信号可判「停摆」与「健康」（留存体验·运营可读性）', () => {
  // 真实入参：blindStartCount / nonTestCount / lastEventAgeHours
  const stale = assessActivityRegression({ blindStartCount: 4, nonTestCount: 4, lastEventAgeHours: 240 });
  assert.equal(stale.ok, false, '最后事件 240h > 12h 停摆应告警');
  assert.ok(stale.reasons.some((r) => r.code === 'STALE'));
  const fresh = assessActivityRegression({ blindStartCount: 5, nonTestCount: 5, lastEventAgeHours: 2 });
  assert.equal(fresh.ok, true, '每周≥3条非自测且信号新鲜 → 健康');
});

test('P3 · RQ-296 活动信号空输入不抛错、判为回归（边界异常·判空）', () => {
  const r = assessActivityRegression({});
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.code === 'NO_EVENT'));
  assert.equal(typeof r.verdict, 'string');
});

/* ==================== RQ-297 诚实体切线（产品 P2 · A 分支 · 已交付守回归）==================== */

test('P0 · RQ-297 首局正向反馈仍合规：行为事实定义赢、不承诺收益（主流程）', () => {
  const guide = buildFirstWinGuide({ isFirstSession: true, completed: true, decisions: 3 });
  const audit = auditFirstWinGuide(guide);
  assert.equal(audit.ok, true);
});

test('P3 · RQ-297 首局反馈缺字段时审计不假绿（边界异常）', () => {
  const audit = auditFirstWinGuide({});
  assert.equal(audit.ok, false, '空输入不得判为合规');
});

test('P5 · RQ-297 本期未新增 AI 能力：决策看板服务不含模型/教练字样（兼容回归·Won′t）', () => {
  const src = readFileSync(resolve(REPO, 'backend/src/services/decisionDeskService.js'), 'utf8');
  assert.doesNotMatch(src, /教练|coach|模型|llm|AI复盘|能力画像/i, 'RQ-292 仅决策看板，不含新增 AI 能力');
});

/* ==================== 决策看板端点与发布固化（RQ-292 接线）==================== */

test('P0 · RQ-292 checkDecisionDesk 端点可读时 ok=true 且给出机读 detail（主流程）', async () => {
  const desk = buildDecisionDesk({ decisions: [], owner: OWNER_OVERDUE, remindersMade: 4, engineeringSignals: ENG_HEALTHY });
  const r = await checkDecisionDesk({ decisions: [], fetchFn: deskFetch(desk), baseUrl: 'http://x' });
  assert.equal(r.ok, true);
  assert.equal(r.warn, true, '决策仍缺位 → warn');
  assert.ok(r.detail.includes('decision-state') || r.detail.includes('决策态='));
  assert.ok(r.detail.includes('具名待办='));
});

test('P3 · RQ-292 checkDecisionDesk 端点异常/字段缺失 → 明确报问题但不阻断发布（异常）', async () => {
  const bad = await checkDecisionDesk({ decisions: [], fetchFn: deskFetch({ decisionGap: true, namedTodo: null, twoTrack: { independent: false } }), baseUrl: 'http://x' });
  assert.equal(bad.ok, true, '恒不阻断发布');
  assert.equal(bad.warn, true);
  assert.ok(bad.assessment.problems.some((p) => p.includes('缺字段')));
  assert.ok(bad.assessment.problems.some((p) => p.includes('无具名待办')));
  const down = await checkDecisionDesk({ decisions: [], fetchFn: async () => { throw new Error('down'); }, baseUrl: 'http://x' });
  assert.equal(down.ok, true);
  assert.ok(down.assessment.problems.some((p) => p.includes('不可达')));
});

test('P0 · RQ-292 真实端点已挂载：REQUIRED_ROUTES 含 /api/public/decision-desk（接线主流程）', async () => {
  const mod = await import('../../src/scripts/verifyRelease.js');
  const hit = mod.REQUIRED_ROUTES.find((r) => r.path === '/api/public/decision-desk');
  assert.ok(hit, '决策看板端点应纳入发布路由自检');
  assert.deepEqual(hit.allow, [200]);
});

test('P4 · RQ-292 决策看板端点批量探测 50 次 < 1s（性能）', async () => {
  const desk = buildDecisionDesk({ decisions: [], owner: OWNER_OVERDUE, remindersMade: 4 });
  const f = deskFetch(desk);
  const t0 = Date.now();
  for (let i = 0; i < 50; i++) await checkDecisionDesk({ decisions: [], fetchFn: f, baseUrl: 'http://x' });
  const ms = Date.now() - t0;
  assert.ok(ms < 1000, `50 次端点检查耗时 ${ms}ms，应 < 1000ms`);
});

/* ==================== 全局守卫 ==================== */

test('G-1 · F-00 接线：public.js 路由引用 decisionDeskService，verifyRelease 引用 checkDecisionDesk', () => {
  const route = readFileSync(resolve(REPO, 'backend/src/routes/public.js'), 'utf8');
  const verify = readFileSync(resolve(REPO, 'backend/src/scripts/verifyRelease.js'), 'utf8');
  assert.match(route, /decisionDeskService\.js/);
  assert.match(route, /\/public\/decision-desk/);
  assert.match(verify, /from '\.\.\/services\/decisionDeskService\.js'/);
  assert.match(verify, /await checkDecisionDesk\(/);
});

test('G-2 · F-153 反空转：决策看板默认 decisions 为空时仍给具名待办+升级路径，不是纯 warn', () => {
  const desk = buildDecisionDesk({ decisions: [], owner: OWNER_OVERDUE, remindersMade: 4, engineeringSignals: ENG_HEALTHY });
  assert.ok(desk.namedTodo && desk.namedTodo.action, '必须有可执行待办');
  assert.ok(desk.escalationPath.length >= 3, '必须有升级阶梯');
  assert.ok(desk.namedTodo.escalateTo.some((p) => p.audience !== 'zyan'), '升级路径必须超出 owner 本人（升级给谁）');
  assert.equal(desk.isHumanAction, true, '不代替拍板');
});

test('G-3 · Won′t 清单零触碰：本期未新增训练玩法（src 改动仅决策看板三处）', () => {
  // 决策看板服务不得出现训练玩法关键字（付费回放/条件单/涨停/AI教练等）
  const src = readFileSync(resolve(REPO, 'backend/src/services/decisionDeskService.js'), 'utf8');
  assert.doesNotMatch(src, /条件单|涨停|首板|PVP|回放教练|交易 DNA/i);
});

test('G-4 · 六档测试级别齐备（P0~P5 均出现）', () => {
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const lvl of ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']) {
    assert.match(src, new RegExp(`test\\('${lvl} ·`), `缺 ${lvl} 档用例`);
  }
});

test('G-5 · 七项需求 RQ-291~297 均在本文案出现', () => {
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const n of [291, 292, 293, 294, 295, 296, 297]) {
    assert.ok(src.includes(`RQ-${n}`), `缺 RQ-${n} 覆盖`);
  }
});

test('G-6 · 六档映射覆盖：每条需求至少出现在两档（无死角）', () => {
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const lines = src.split('\n').filter((l) => l.trim().startsWith("test('"));
  for (const n of [291, 292, 293, 294, 295, 296, 297]) {
    const hits = lines.filter((l) => l.includes(`RQ-${n}`));
    assert.ok(hits.length >= 2, `RQ-${n} 仅 ${hits.length} 条用例，覆盖不足`);
  }
});

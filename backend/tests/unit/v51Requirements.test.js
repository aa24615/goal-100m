/**
 * v51 需求覆盖测试（RQ-285~290，需求源 docs/产品需求表… v45 §6，2026-12-16）。
 *
 * 逐条分析（v45 §6，6 项）：
 *   RQ-285 Q2 终局拍板（P0 gate）——本期真实缺口：45 版里「是否拍板」全靠人读文档，
 *          无机器可读信号。本期新建 terminalDecisionService 决策台账，把「具名+带日期+
 *          当前生效的正式决策」「到期自动升级」「是否继续本系列」变成可断言状态。
 *   RQ-286 若 B 正式停止声明（P0 gate）——B 分支决策一旦生效，seriesVerdict 必须让
 *          本系列自动化暂停（shouldContinue=false），不伪称已归档（归档是人工动作）。
 *   RQ-287 若 A 公网开门 + 4G 冒烟（P0 gate）——运维动作，代码侧只判 ready 5/5 与
 *          域名口径；A 已拍板但公网未就绪 → A_WAITING_PUBLIC，不再空转产评审。
 *   RQ-288 度量诚实化（P0）——承接 RQ-275/276/282，v48 写入侧 is_test + v50 时间对齐
 *          审计已落地，本期守兼容回归（隔离判定/有效完成/活动信号不被破坏）。
 *   RQ-289 引 ≥5 外部真人（P1·A 分支）——运营动作，代码侧暴露非自测活动信号与目标门槛。
 *   RQ-290 诚实体切线（P2·A 分支）——已交付(RQ-257/258/272/284)，本期守回归不误导。
 *
 * 遵从需求表硬约束：gate G-0 未开前 P1/P2 不进排期，不新增训练玩法（F-136′）；
 * Won't 清单本版零触碰（无付费回放/AI 教练/画像/玩法军备竞赛）。
 * 决策/运维/运营动作不伪称完成，只做「缺口显式暴露 + 口径可断言」。
 *
 * 六档测试级别（v7 起约定）：需求表产品优先级只有 P0/P1/P2；
 *   P0 主流程 / P1 差异化 / P2 留存体验 / P3 边界异常 / P4 性能并发 / P5 兼容回归
 *   是测试级别，与产品优先级是两回事。
 * 断言前已逐条实跑服务核对真实字段（v46「凭记忆猜字段」教训）。
 * 用例 ↔ 需求 ↔ 优先级映射见 docs/需求实现与测试覆盖矩阵-20261216.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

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
import { checkTerminalDecision } from '../../src/scripts/verifyRelease.js';
import { ownerState, frozenGate, DEADLINE_WARN_DAYS } from '../../src/services/publicEntryService.js';
import { statusTruthfulness } from '../../src/services/stageZeroService.js';
import { resolvePublicAccess } from '../../src/services/publicAccessService.js';
import { assessActivityRegression, ACTIVITY_RULES } from '../../src/services/activityRegressionService.js';
import { effectiveCompletionRate, evaluateEffectiveCompletion } from '../../src/services/effectiveCompletionService.js';
import { buildFirstWinGuide, auditFirstWinGuide } from '../../src/services/firstWinGuideService.js';
import { UNIFIED_DISCLAIMER, auditDisclaimer } from '../../src/services/disclaimerService.js';

const NOW = new Date('2026-12-16T00:00:00Z'); // 固定时钟：v45 评审日，避免按运行日漂移
const OWNER_OVERDUE = { state: 'overdue', daysLeft: -30, owner: 'zyan', deadline: '2026-11-16' };

/** 一条合规的 B 停止正式决策夹具 */
const formalStop = () => ({
  branch: 'B_STOP', owner: 'zyan', decidedAt: '2026-12-16',
  effectiveDate: '2026-12-16', statement: '正式决议停止本系列并暂停评审自动化', active: true,
});
/** 一条合规的 A 开放正式决策夹具 */
const formalOpen = () => ({
  branch: 'A_OPEN', owner: 'zyan', decidedAt: '2026-12-16',
  effectiveDate: '2026-12-17', statement: '给新日期开放公网，owner 重认领', active: true,
});

/* ==================== RQ-285 Q2 终局拍板（产品 P0 / gate）· 本期真实缺口 ==================== */
test('P0 · RQ-285 空台账 → undecided + 逾期30天升级 stop-review + 不继续系列（本版真实状态）', () => {
  const ledger = auditDecisionLedger({ decisions: [] });
  assert.equal(ledger.state, 'undecided');
  assert.equal(ledger.hasFormalDecision, false);
  const esc = escalationOf({ ledger, owner: OWNER_OVERDUE });
  assert.equal(esc.level, 'stop-review');
  assert.equal(esc.daysOverdue, 30);
  const v = seriesVerdict({ ledger, owner: OWNER_OVERDUE, publicReady: false });
  assert.equal(v.verdict, 'ESCALATE');
  assert.equal(v.shouldContinue, false);
});

test('P0 · RQ-285 具名+带日期+当前生效的正式决策被识别（验收标准代码化）', () => {
  assert.equal(isFormalDecision(formalStop()), true);
  const ledger = auditDecisionLedger({ decisions: [formalStop()] });
  assert.equal(ledger.hasFormalDecision, true);
  assert.equal(ledger.branch, DECISION_BRANCHES.B_STOP);
  assert.equal(ledger.formalCount, 1);
});

test('P0 · RQ-285 两个分支常量稳定（A_OPEN / B_STOP 二选一）', () => {
  assert.deepEqual(Object.values(DECISION_BRANCHES), ['A_OPEN', 'B_STOP']);
  assert.equal(DECISION_REQUIRED_FIELDS.length, 6);
  for (const k of ['branch', 'owner', 'decidedAt', 'effectiveDate', 'statement', 'active']) {
    assert.ok(DECISION_REQUIRED_FIELDS.includes(k), `缺必需字段 ${k}`);
  }
});

test('P1 · RQ-285 决策归一：大小写/空白/别名兼容（差异化：降低拍板录入门槛）', () => {
  const d = normalizeDecision({ branch: ' a ', owner: ' zyan ', decidedAt: '2026-12-16', effectiveDate: '2026-12-16', statement: '开放', active: 'true' });
  assert.equal(d.branch, DECISION_BRANCHES.A_OPEN);
  assert.equal(d.owner, 'zyan');
  assert.equal(d.active, true);
  assert.equal(normalizeDecision({ branch: 'STOP', owner: 'x', active: 1 }).branch, DECISION_BRANCHES.B_STOP);
});

test('P1 · RQ-285 升级分级：7天 escalate / 14天以上 stop-review（差异化：按逾期加权）', () => {
  const ledger = auditDecisionLedger({ decisions: [] });
  assert.equal(escalationOf({ ledger, owner: { state: 'overdue', daysLeft: -3 } }).level, 'remind');
  assert.equal(escalationOf({ ledger, owner: { state: 'overdue', daysLeft: -7 } }).level, 'escalate');
  assert.equal(escalationOf({ ledger, owner: { state: 'overdue', daysLeft: -15 } }).level, 'stop-review');
  assert.equal(ESCALATION_THRESHOLDS.escalate, 7);
  assert.equal(ESCALATION_THRESHOLDS.stopReview, 14);
});

test('P2 · RQ-285 无决策时持续暴露升级信号（留存体验：空转不可被静默）', () => {
  const ledger = auditDecisionLedger({ decisions: [] });
  const v = seriesVerdict({ ledger, owner: OWNER_OVERDUE, publicReady: false });
  assert.equal(v.shouldContinue, false);
  assert.match(v.reason, /停止本评审自动化|停止本自动化/);
});

test('P3 · RQ-285 决策生效日早于决策日 → 不构成正式决策（边界异常：防倒填）', () => {
  const d = { ...formalStop(), decidedAt: '2026-12-16', effectiveDate: '2026-12-01' };
  assert.equal(isFormalDecision(d), false);
  assert.equal(auditDecisionLedger({ decisions: [d] }).state, 'undecided');
});

test('P3 · RQ-285 占位 owner（tbd/待定）与缺字段一律不构成（边界异常）', () => {
  assert.equal(isFormalDecision({ ...formalStop(), owner: 'tbd' }), false);
  assert.equal(isFormalDecision({ ...formalStop(), owner: '待定' }), false);
  assert.equal(isFormalDecision({ ...formalStop(), statement: '' }), false);
  assert.equal(isFormalDecision({ ...formalStop(), active: false }), false);
  assert.equal(isFormalDecision(null), false);
  assert.equal(isFormalDecision({}), false);
});

test('P3 · RQ-285 非法/空日期先判空不凭造今天（边界异常：v10 Number(null) 同族）', () => {
  assert.equal(decisionDateOf(null), null);
  assert.equal(decisionDateOf(''), null);
  assert.equal(decisionDateOf('not-a-date'), null);
  assert.equal(decisionDateOf('2026-12-16'), '2026-12-16');
});

test('P4 · RQ-285 台账审计 20000 次 < 1s（性能并发：可进每次发布验证）', () => {
  const decisions = [formalStop()];
  const t0 = Date.now();
  for (let i = 0; i < 20000; i++) auditDecisionLedger({ decisions });
  assert.ok(Date.now() - t0 < 1000, `审计过慢：${Date.now() - t0}ms`);
});

test('P5 · RQ-285 checkTerminalDecision 无端点时 warn 降级不阻断（兼容回归同 checkActivityRegression）', async () => {
  const failFetch = async () => { throw new Error('offline'); };
  const r = await checkTerminalDecision({ decisions: [], fetchFn: failFetch, baseUrl: 'http://x' });
  assert.equal(r.name, 'terminal-decision');
  assert.equal(r.ok, true); // 恒不阻断
  assert.equal(r.warn, true);
});

test('P5 · RQ-285 A 已拍板 + 公网 ready → 不 warn（兼容回归：拍板后能正常推进）', async () => {
  const openLedger = auditDecisionLedger({ decisions: [formalOpen()] });
  assert.equal(openLedger.state, 'open');
  const fakeFetch = async (url) => ({
    ok: true,
    json: async () => url.includes('status-truth')
      ? { ownerState: 'ok', countdown: { daysLeft: 30, deadline: '2026-12-17' }, owner: 'zyan' }
      : { ready: true, owner: { owner: 'zyan', state: 'ok', daysLeft: 30 } },
  });
  const r = await checkTerminalDecision({ decisions: [formalOpen()], fetchFn: fakeFetch, baseUrl: 'http://x' });
  assert.equal(r.ok, true);
  assert.equal(r.warn, false);
  assert.equal(r.assessment.series.verdict, 'A_PROCEED');
});

/* ==================== RQ-286 若 B 正式停止声明（产品 P0 / gate，人工动作） ==================== */
test('P0 · RQ-286 B 决策生效 → seriesVerdict=B_PAUSE_SERIES 且 shouldContinue=false', () => {
  const ledger = auditDecisionLedger({ decisions: [formalStop()] });
  const v = seriesVerdict({ ledger, owner: OWNER_OVERDUE, publicReady: false });
  assert.equal(v.verdict, 'B_PAUSE_SERIES');
  assert.equal(v.shouldContinue, false);
  assert.equal(v.branch, DECISION_BRANCHES.B_STOP);
  assert.match(v.reason, /暂停本评审自动化/);
});

test('P1 · RQ-286 B 生效后不再触发升级提醒（差异化：拍板即止噪）', () => {
  const ledger = auditDecisionLedger({ decisions: [formalStop()] });
  const esc = escalationOf({ ledger, owner: OWNER_OVERDUE });
  assert.equal(esc.level, 'none');
  assert.equal(esc.shouldEscalate, false);
});

test('P2 · RQ-286 停止声明必须具名带日期才生效（留存体验：留痕可追溯不可空口）', () => {
  const weak = { ...formalStop(), owner: '', decidedAt: null };
  const ledger = auditDecisionLedger({ decisions: [weak] });
  assert.equal(ledger.state, 'undecided');
  assert.equal(seriesVerdict({ ledger, owner: OWNER_OVERDUE }).verdict, 'ESCALATE');
});

test('P3 · RQ-286 A 与 B 同时生效 → ambiguous，不擅自二选一（边界异常）', () => {
  const ledger = auditDecisionLedger({ decisions: [formalStop(), formalOpen()] });
  assert.equal(ledger.state, 'ambiguous');
  const v = seriesVerdict({ ledger, owner: OWNER_OVERDUE, publicReady: true });
  assert.equal(v.verdict, 'AMBIGUOUS');
  assert.equal(v.shouldContinue, false);
});

test('P4 · RQ-286 多条台账（含无效）审计 < 200ms（性能：500 条）', () => {
  const decisions = Array.from({ length: 500 }, (_, i) => (i === 499 ? formalStop() : { branch: 'X', owner: '' }));
  const t0 = Date.now();
  const ledger = auditDecisionLedger({ decisions });
  assert.ok(Date.now() - t0 < 200);
  assert.equal(ledger.state, 'stopped');
});

test('P5 · RQ-286 「生效」严格取 active=true，草案不触发暂停（兼容回归）', () => {
  const draft = { ...formalStop(), active: false };
  const ledger = auditDecisionLedger({ decisions: [draft] });
  assert.equal(ledger.state, 'undecided'); // 草案不等于拍板
  assert.equal(auditDecisionLedger({ decisions: [formalStop()] }).state, 'stopped');
});

/* ==================== RQ-287 若 A 公网开门 + 4G 冒烟（产品 P0 / gate，运维动作） ==================== */
test('P0 · RQ-287 未配置 PUBLIC_BASE_URL → ready=false（当前真实状态）', () => {
  assert.equal(resolvePublicAccess({}).ready, false);
});

test('P1 · RQ-287 A 已拍板但公网未就绪 → A_WAITING_PUBLIC，不空转产评审', () => {
  const ledger = auditDecisionLedger({ decisions: [formalOpen()] });
  const v = seriesVerdict({ ledger, owner: { state: 'ok', daysLeft: 3 }, publicReady: false });
  assert.equal(v.verdict, 'A_WAITING_PUBLIC');
  assert.equal(v.shouldContinue, false);
});

test('P2 · RQ-287 冻结门在公网未就绪时诚实暴露 10 项（留存体验：gate 语义）', () => {
  const g = frozenGate({ publicReady: false });
  assert.equal(g.ok, false);
  assert.equal(g.blocked.length, 10);
  assert.equal(g.allowed.length, 0);
});

test('P3 · RQ-287 无 owner 有 deadline → no-owner 不与 overdue 混同（边界异常）', () => {
  const s = ownerState({ owner: '', deadline: '2026-11-16', now: NOW });
  assert.equal(s.state, 'no-owner');
  assert.equal(s.blocked, true);
});

test('P4 · RQ-287 2000 次公网解析判定 < 1s', () => {
  const t0 = Date.now();
  for (let i = 0; i < 2000; i++) resolvePublicAccess({});
  assert.ok(Date.now() - t0 < 1000);
});

test('P5 · RQ-287 冻结清单恒 10 项不被新玩法冲掉（兼容回归）', () => {
  assert.equal(frozenGate({ publicReady: false }).frozen.length, 10);
  assert.equal(DEADLINE_WARN_DAYS, 3);
});

/* ==================== RQ-288 度量诚实化（产品 P0）· v48/v50 已交付守回归 ==================== */
test('P0 · RQ-288 状态口径与事实一致（status-truth 不因决策缺位而口径失实）', () => {
  const s = statusTruthfulness({ entryReady: false, owner: 'zyan', deadline: '2026-11-16', now: NOW });
  assert.equal(s.contradictions.length, 0);
  assert.equal(s.ok, true);
});

test('P1 · RQ-288 有效完成率排除测试流量口径稳定（差异化：读数可信）', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 6, effective: 2, testExcluded: 3 });
  assert.equal(r.value, 20);
  assert.equal(r.testExcluded, 3);
  assert.equal(r.readable, true);
});

test('P2 · RQ-288 活动信号把「无人训练」显式暴露（留存体验：屋内无人可见）', () => {
  const a = assessActivityRegression({ blindStartCount: 0, nonTestCount: 0, lastEventAgeHours: 235 });
  assert.equal(a.ok, false);
  assert.ok(a.reasons.some((r) => r.code === 'LOW_VOLUME'));
});

test('P3 · RQ-288 活动信号 null/空串先判空不崩溃（边界异常）', () => {
  const a = assessActivityRegression({ blindStartCount: null, nonTestCount: '', lastEventAgeHours: null });
  assert.equal(a.ok, false);
  assert.equal(a.blindStart, 0);
  assert.equal(a.lastEventAgeHours, null);
});

test('P4 · RQ-288 有效完成判定 5000 次 < 500ms（性能）', () => {
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) evaluateEffectiveCompletion({ status: 'FINISHED', durationSec: 30, trades: 2 });
  assert.ok(Date.now() - t0 < 500);
});

test('P5 · RQ-288 活动规则常量稳定（兼容回归）', () => {
  assert.equal(ACTIVITY_RULES.minBlindStart, 3);
  assert.equal(ACTIVITY_RULES.maxStalenessHours, 12);
  assert.equal(ACTIVITY_RULES.requireNonTest, true);
});

/* ==================== RQ-289 引 ≥5 外部真人（产品 P1 · A 分支，运营动作） ==================== */
test('P0 · RQ-289 非自测活动数是引真人的前置信号（识别自测）', () => {
  const a = assessActivityRegression({ blindStartCount: 6, nonTestCount: 0, lastEventAgeHours: 2 });
  assert.equal(a.ok, false);
  assert.ok(a.reasons.some((r) => r.code === 'TEST_DOMINATED'));
});

test('P1 · RQ-289 有效完成率 minSample=5 显式表达证伪门槛（差异化）', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 6, effective: 2, testExcluded: 3 });
  assert.equal(r.minSample, 5);
});

test('P2 · RQ-289 真人进来后活动信号转正（留存体验：可读的北极星前置）', () => {
  const a = assessActivityRegression({ blindStartCount: 5, nonTestCount: 5, lastEventAgeHours: 2 });
  assert.equal(a.ok, true);
});

test('P3 · RQ-289 空会话集合有效完成率不崩溃（边界异常）', () => {
  const r = effectiveCompletionRate({ started: 0, finished: 0, effective: 0, testExcluded: 0 });
  assert.equal(r.readable, false);
});

test('P4 · RQ-289 非自测判定 5000 次 < 300ms', () => {
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) assessActivityRegression({ blindStartCount: 5, nonTestCount: 5, lastEventAgeHours: 2 });
  assert.ok(Date.now() - t0 < 300);
});

test('P5 · RQ-289 有效完成定义含耗时门槛（兼容回归：防刷不放宽）', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 6, effective: 2, testExcluded: 3 });
  assert.match(r.definition, /10 秒/);
});

/* ==================== RQ-290 诚实体切线（产品 P2 · A 分支，已交付守回归） ==================== */
test('P0 · RQ-290 首局引导合规：行为事实定义赢不承诺收益', () => {
  const g = buildFirstWinGuide({ isFirstSession: true, decisions: 1, disciplineRate: 100, finishedAt: '2026-12-16', score: {} });
  const a = auditFirstWinGuide(g); // 真实契约：接收完整 guide（含 show/title/winDefinition 锚点）
  assert.equal(a.ok, true);
  assert.equal(a.show, true);
});

test('P1 · RQ-290 结算免责声明口径统一可核对（差异化：诚实底线）', () => {
  assert.equal(auditDisclaimer(UNIFIED_DISCLAIMER).ok, true);
});

test('P2 · RQ-290 首局文案含完成/决策事实（留存体验）', () => {
  const g = buildFirstWinGuide({ isFirstSession: true, decisions: 3, disciplineRate: 100, finishedAt: '2026-12-16', score: {} });
  assert.ok(g.lines.join('').includes('完成'));
});

test('P3 · RQ-290 免责声明缺锚点被检出（边界异常：不误导）', () => {
  assert.equal(auditDisclaimer('仅供学习').ok, false);
});

test('P4 · RQ-290 免责声明审计 1000 次 < 200ms', () => {
  const t0 = Date.now();
  for (let i = 0; i < 1000; i++) auditDisclaimer(UNIFIED_DISCLAIMER);
  assert.ok(Date.now() - t0 < 200);
});

test('P5 · RQ-290 空输入不误报首局（防 RQ-175 假绿，兼容回归）', () => {
  const g = buildFirstWinGuide({ isFirstSession: false });
  assert.equal(g.show, false);
});

/* ==================== 全局守卫 ==================== */
test('G-1 · F-00 接线守卫：terminalDecisionService 已被 verifyRelease import 并进 runVerify', () => {
  const src = readFileSync(new URL('../../src/scripts/verifyRelease.js', import.meta.url), 'utf8');
  assert.match(src, /from '\.\.\/services\/terminalDecisionService\.js'/);
  assert.match(src, /await checkTerminalDecision\(/);
});

test('G-2 · RQ-285 决策台账纯函数无 DB/网络依赖（取数/判定分离）', () => {
  const src = readFileSync(new URL('../../src/services/terminalDecisionService.js', import.meta.url), 'utf8');
  assert.ok(!/from 'pg'|createPool|node:fs|fetch\(/.test(src));
});

test("G-3 · RQ-286 无新增训练玩法：Won't 清单本版零触碰", () => {
  const src = readFileSync(new URL('../../src/services/terminalDecisionService.js', import.meta.url), 'utf8');
  assert.ok(!/胜率|期望值|段位|AI 教练|付费回放/.test(src));
});

test('G-4 · 六档测试级别齐备（P0~P5 均出现）', () => {
  const src = readFileSync(new URL('./v51Requirements.test.js', import.meta.url), 'utf8');
  for (const lvl of ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']) assert.ok(src.includes(`test('${lvl} ·`), `缺 ${lvl} 级别`);
});

test('G-5 · 六项需求 RQ-285~290 均出现在本文件', () => {
  const src = readFileSync(new URL('./v51Requirements.test.js', import.meta.url), 'utf8');
  for (const rq of ['RQ-285', 'RQ-286', 'RQ-287', 'RQ-288', 'RQ-289', 'RQ-290']) assert.ok(src.includes(rq), `缺 ${rq}`);
});

test('G-6 · 六档映射覆盖：每条需求六档齐全（无死角）', () => {
  const src = readFileSync(new URL('./v51Requirements.test.js', import.meta.url), 'utf8');
  for (const rq of ['RQ-285', 'RQ-286', 'RQ-287', 'RQ-288', 'RQ-289', 'RQ-290']) {
    for (const lvl of ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']) {
      assert.ok(src.includes(`test('${lvl} · ${rq}`), `${rq} 缺 ${lvl} 档`);
    }
  }
});

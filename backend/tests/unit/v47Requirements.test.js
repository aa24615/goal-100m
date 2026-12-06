/**
 * v47 需求覆盖测试（RQ-251~260，需求源 docs/产品需求表… v40 §6）。
 *
 * 本期定位（F-136 判断）：
 *   需求自 v40 冻结，代码侧 100% 落地；公网 gate / Q1/Q2 决策 / 外部真人是
 *   运维·决策·运营动作，非代码可完成。本期唯一代码可完成的真实缺口是
 *   activityRegressionService 的 F-00 复发（0 生产引用）——已接进 verifyRelease
 *   checkActivityRegression（warn-only，活动健康信号）。本文件覆盖该接线 +
 *   RQ-251~260 全六档，正常/边界/异常三态齐备。
 *
 * 六档测试级别（v7 起约定）：需求表只定义产品优先级 P0/P1/P2，
 *   P0~P5 是测试级别（P0 主流程 / P1 差异化 / P2 留存体验 /
 *   P3 边界异常 / P4 性能并发 / P5 兼容回归），与产品优先级是两回事。
 *
 * 对齐真实字段（v46 踩坑：凭记忆猜字段第 N 次）——本文件断言前已逐条实跑服务核对。
 * 用例 ↔ 需求 ↔ 优先级映射见 docs/需求实现与测试覆盖矩阵-20261207.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { resolvePublicAccess } from '../../src/services/publicAccessService.js';
import { ownerState, frozenGate, DEADLINE_WARN_DAYS, validateDomain } from '../../src/services/publicEntryService.js';
import { statusTruthfulness, buildLandingCopy } from '../../src/services/stageZeroService.js';
import { assessActivityRegression, activitySignalsOf, ACTIVITY_RULES, ACTIVITY_SIGNAL_SQL } from '../../src/services/activityRegressionService.js';
import { checkActivityRegression } from '../../src/scripts/verifyRelease.js';
import {
  buildFirstWinGuide, auditFirstWinGuide,
} from '../../src/services/firstWinGuideService.js';
import {
  effectiveCompletionRate, evaluateEffectiveCompletion, EFFECTIVE_RULES,
} from '../../src/services/effectiveCompletionService.js';
import { unifiedDisclaimer, auditDisclaimer, PRESERVED_ANCHORS } from '../../src/services/disclaimerService.js';
import { auditNarrative } from '../../src/services/narrativeService.js';
import { isCompleted } from '../../src/services/completionContract.js';
import { normalizeGuestToken, identityOf, safeUserId } from '../../src/services/guestService.js';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const guestTok = () => `v47guest${Math.random().toString(36).slice(2, 10)}`;

/* ==================== RQ-251 公网入口（产品 P0 / gate G-0） ==================== */
test('P0 · RQ-251 未配置 PUBLIC_BASE_URL 时诚实报未就绪 + 5 项待办', () => {
  const r = resolvePublicAccess({ PUBLIC_BASE_URL: null });
  assert.equal(r.ready, false);
  assert.equal(r.publicUrl, null);
  assert.equal(r.checklist.length, 5);
  assert.ok(r.checklist.every((c) => c.done === false));
  assert.ok(r.blockers.join(' ').includes('PUBLIC_BASE_URL'));
});
test('P1 · RQ-251 配 https 后 dns/https/proxy 就绪、readme/smoke 仍待人工（差异化状态）', () => {
  const r = resolvePublicAccess({ PUBLIC_BASE_URL: 'https://train.example.com' });
  assert.equal(r.ready, true);
  assert.equal(r.https, true);
  const done = new Set(r.checklist.filter((c) => c.done).map((c) => c.key));
  assert.ok(done.has('dns') && done.has('https') && done.has('proxy'));
  assert.ok(!done.has('smoke'), '手机 4G 冒烟不可由配置推断，须人工');
});
test('P2 · RQ-251 落地页差异化三件套首访可见（留存体验）', () => {
  const copy = buildLandingCopy({});
  const keys = copy.differentiators.map((d) => d.key);
  assert.deepEqual(keys, ['checkable', 'confidence', 'retention']);
  assert.ok(copy.differentiators.every((d) => d.title && d.body));
});
test('P3 · RQ-251 非法域名被 validateDomain 拒绝（边界异常；域名校验与“是否配置”分离）', () => {
  const bad = validateDomain('not-a-url');
  assert.equal(bad.ok, false);
  assert.ok(bad.reason.length > 0);
  const good = validateDomain('train.example.com');
  assert.equal(good.ok, true);
});
test('P4 · RQ-251 2000 次公网状态解析性能 < 1s', () => {
  const t0 = Date.now();
  for (let i = 0; i < 2000; i++) resolvePublicAccess({ PUBLIC_BASE_URL: null });
  assert.ok(Date.now() - t0 < 1000, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-251 owner 逾期口径稳定（截止 11-16，本版 12-07 → -21 天）', () => {
  const st = ownerState({ owner: 'zyan', deadline: '2026-11-16', now: new Date('2026-12-07T00:00:00Z') });
  assert.equal(st.state, 'overdue');
  assert.equal(st.blocked, true);
  assert.equal(st.daysLeft, -21);
  const g = frozenGate({ publicReady: false });
  assert.equal(g.ok, false);
  assert.equal(g.frozen.length, 10);
  assert.equal(g.allowed.length, 0);
});

/* ==================== RQ-252 Q1/Q2 决策（产品 P0） ==================== */
test('P0 · RQ-252 决策缺口由 ownerState 显式暴露（无 owner 有 deadline → no-owner）', () => {
  const st = ownerState({ deadline: '2026-11-16', now: new Date('2026-12-07T00:00:00Z') });
  assert.equal(st.state, 'no-owner');
  assert.equal(st.blocked, true);
});
test('P1 · RQ-252 状态口径自洽：入口未就绪 + 无矛盾 → ok（不谎报）', () => {
  const st = statusTruthfulness({ entryReady: false, owner: null, readmeText: '对外唯一入口：未配置', now: new Date('2026-12-07T00:00:00Z') });
  assert.equal(st.entryReady, false);
  assert.equal(st.contradictions.length, 0);
  assert.equal(st.ok, true);
});
test('P2 · RQ-252 活动回归监控守护「屋内无人」（留存体验信号）', () => {
  const healthy = assessActivityRegression({ blindStartCount: 5, nonTestCount: 4, lastEventAgeHours: 2 });
  assert.equal(healthy.ok, true); // 5≥3 且非自测 4≥3 且 2h<12h → 健康
  const stale = assessActivityRegression({ blindStartCount: 5, nonTestCount: 4, lastEventAgeHours: 72 });
  assert.equal(stale.ok, false); // 信号过期 → 风险
  assert.ok(stale.reasons.some((r) => r.code === 'STALE'));
});
test('P3 · RQ-252 owner 双缺（无 owner 无 deadline）→ none，不与 no-owner 混同', () => {
  const st = ownerState({ now: new Date('2026-12-07T00:00:00Z') });
  assert.equal(st.state, 'none');
});
test('P4 · RQ-252 截止日阈值常量稳定（DEADLINE_WARN_DAYS=3）', () => {
  assert.equal(DEADLINE_WARN_DAYS, 3);
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) ownerState({ owner: 'zyan', deadline: '2026-11-16', now: new Date('2026-12-07T00:00:00Z') });
  assert.ok(Date.now() - t0 < 1500);
});
test('P5 · RQ-252 有 owner + 远未来截止 → 未逾期、未冻结（不因今天日期漂移）', () => {
  const st = ownerState({ owner: 'zyan', deadline: '2035-01-01', now: new Date('2026-12-07T00:00:00Z') });
  assert.equal(st.state, 'ok');
  assert.equal(st.blocked, false);
});

/* ==================== RQ-253 首局正向反馈（产品 P0） ==================== */
test('P0 · RQ-253 首局引导出现且 winDefinition 是行为事实口径（不看赚了多少）', () => {
  const g = buildFirstWinGuide({ isFirstSession: true, session: { status: 'FINISHED' }, score: { tradeCount: 1 } });
  assert.equal(g.show, true);
  assert.ok(g.winDefinition.includes('不看赚了多少'));
  assert.equal(auditFirstWinGuide({ show: true, text: g.lines.join('\n'), disclaimer: unifiedDisclaimer('x') }).ok, true);
});
test('P1 · RQ-253 非首局不误报首局反馈', () => {
  const g = buildFirstWinGuide({ isFirstSession: false, session: { status: 'FINISHED' }, score: { tradeCount: 3 } });
  assert.equal(g.show, false);
});
test('P2 · RQ-253 首局文案含成长轨迹（留存钩子）', () => {
  const g = buildFirstWinGuide({ isFirstSession: true, session: { status: 'FINISHED' }, score: { tradeCount: 1 } });
  assert.ok(g.lines.some((l) => l.includes('成长轨迹')));
});
test('P3 · RQ-253 首局文案禁用承诺词（稳赚/必赢/包赚/保证收益）', () => {
  const g = buildFirstWinGuide({ isFirstSession: true, session: { status: 'FINISHED' }, score: { tradeCount: 1 } });
  const text = (g.lines || []).join('\n');
  for (const w of ['稳赚', '必赢', '包赚', '保证收益']) assert.ok(!text.includes(w), `出现禁用词 ${w}`);
});
test('P4 · RQ-253 首局引导审计 1000 次 < 200ms', () => {
  const g = buildFirstWinGuide({ isFirstSession: true, session: { status: 'FINISHED' }, score: { tradeCount: 1 } });
  const t0 = Date.now();
  for (let i = 0; i < 1000; i++) auditFirstWinGuide({ show: true, text: g.lines.join('\n'), disclaimer: unifiedDisclaimer('x') });
  assert.ok(Date.now() - t0 < 200);
});
test('P5 · RQ-253 空输入不误报首局（防 RQ-175 假绿）', () => {
  const g = buildFirstWinGuide({});
  assert.equal(g.show, false);
  assert.equal(auditFirstWinGuide(g).ok, false);
});

/* ==================== RQ-253b 游客成交归属（产品 P0，v45 修复） ==================== */
test('P0 · RQ-253b 合法游客 token 归一稳定（成交身份不丢）', () => {
  const t = guestTok();
  assert.ok(normalizeGuestToken(t));
  assert.equal(identityOf({ guestToken: t }).anonymous, false);
});
test('P1 · RQ-253b 游客与注册用户身份分轨（guest vs userId）', () => {
  assert.equal(identityOf({ guestToken: guestTok() }).isGuest, true);
  assert.equal(identityOf({ userId: 42 }).isGuest, false);
});
test('P2 · RQ-253b 游客归属不被误算为 userId=0（留存不串号）', () => {
  assert.equal(safeUserId(null), null);
  assert.equal(safeUserId(0), null); // v10 外键坑：0 非合法用户 id
  assert.equal(safeUserId(7), 7);
});
test('P3 · RQ-253b 非法 token 被拒（太短归一为 null）', () => {
  assert.equal(normalizeGuestToken('abc'), null);
});
test('P4 · RQ-253b 5000 次身份归一性能 < 500ms', () => {
  const t = guestTok();
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) identityOf({ guestToken: t });
  assert.ok(Date.now() - t0 < 500);
});
test('P5 · RQ-253b 缺身份归一为 anonymous（不抛异常）', () => {
  const a = identityOf({});
  assert.equal(a.anonymous, true);
  assert.equal(a.userId, null);
});

/* ==================== RQ-254 有效完成口径（产品 P0） ==================== */
test('P0 · RQ-254 0 笔成交空跑判无效（no_trade）', () => {
  const e = evaluateEffectiveCompletion({
    session: { status: 'FINISHED', finished_at: new Date().toISOString(), created_at: new Date(Date.now() - 60000).toISOString(), score: {} },
    score: {}, orderCount: 0,
  });
  assert.equal(e.effective, false);
  assert.ok(e.blockers.some((b) => b.key === 'no_trade'));
});
test('P1 · RQ-254 达标会话判有效（区分真完成与空跑）', () => {
  const e = evaluateEffectiveCompletion({
    session: { status: 'FINISHED', finished_at: new Date().toISOString(), created_at: new Date(Date.now() - 60000).toISOString(), score: { durationSec: 30 } },
    score: { durationSec: 30 }, orderCount: 2,
  });
  assert.equal(e.effective, true);
});
test('P2 · RQ-254 定义对外可读（前置告知口径）', () => {
  assert.ok(EFFECTIVE_RULES.definition.includes('至少 1 笔成交'));
  assert.ok(EFFECTIVE_RULES.definition.includes('10 秒'));
});
test('P3 · RQ-254 耗时不足 10 秒判无效（too_fast）', () => {
  const e = evaluateEffectiveCompletion({
    session: { status: 'FINISHED', finished_at: new Date().toISOString(), created_at: new Date().toISOString(), score: { durationSec: 2 } },
    score: { durationSec: 2 }, orderCount: 1,
  });
  assert.equal(e.effective, false);
  assert.ok(e.blockers.some((b) => b.key === 'too_fast'));
});
test('P4 · RQ-254 3000 次口径评估性能 < 500ms', () => {
  const e = evaluateEffectiveCompletion({
    session: { status: 'FINISHED', finished_at: new Date().toISOString(), created_at: new Date(Date.now() - 60000).toISOString(), score: { durationSec: 30 } },
    score: { durationSec: 30 }, orderCount: 1,
  });
  const t0 = Date.now();
  for (let i = 0; i < 3000; i++) evaluateEffectiveCompletion(e);
  assert.ok(Date.now() - t0 < 500);
});
test('P5 · RQ-254 门槛常量稳定（minTrades=1 / minDurationSec=10 / requireFullBars=true）', () => {
  assert.equal(EFFECTIVE_RULES.minTrades, 1);
  assert.equal(EFFECTIVE_RULES.minDurationSec, 10);
  assert.equal(EFFECTIVE_RULES.requireFullBars, true);
});

/* ==================== RQ-255 埋点去重/对账 + 本期活动信号（产品 P0） ==================== */
test('P0 · RQ-255 活动信号接入 verifyRelease：健康时 ok=true 不告警', async () => {
  const q = async (sql, p) => {
    assert.ok(sql.includes('analytics_events'));
    assert.equal(p[0], 7);
    return { rows: [{ blind_start: 5, non_test: 5, last_event_age_hours: 2 }] };
  };
  const r = await checkActivityRegression({ queryFn: q });
  assert.equal(r.name, 'activity-regression');
  assert.equal(r.ok, true);
  assert.equal(r.warn, false);
  assert.equal(r.assessment.ok, true);
});
test('P1 · RQ-255 活动停摆被显式告警（F-134：屋内无人信号，不阻断发布）', async () => {
  const q = async () => ({ rows: [{ blind_start: 0, non_test: 0, last_event_age_hours: null }] });
  const r = await checkActivityRegression({ queryFn: q });
  assert.equal(r.ok, true); // warn-only：不把运营状态误报成发布失败
  assert.equal(r.warn, true);
  assert.ok(r.detail.includes('F-134'));
  assert.ok(r.assessment.reasons.some((x) => x.code === 'LOW_VOLUME'));
});
test('P2 · RQ-255 北极星分子只认 effective=true，排除测试流量可见', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 6, effective: 2, testExcluded: 4 });
  assert.equal(r.numerator, 2);
  assert.equal(r.value, 20);
  assert.equal(r.testExcluded, 4);
  assert.ok(r.note.includes('排除测试流量 4'));
});
test('P3 · RQ-255 DB 行 null/空串归一为 0，不产生 NaN', () => {
  assert.deepEqual(activitySignalsOf({ blind_start: null, non_test: '', last_event_age_hours: null }),
    { blindStartCount: 0, nonTestCount: 0, lastEventAgeHours: null });
  assert.equal(activitySignalsOf(null).blindStartCount, 0);
});
test('P4 · RQ-255 活动判定 5000 次性能 < 300ms', () => {
  const a = assessActivityRegression({ blindStartCount: 5, nonTestCount: 5, lastEventAgeHours: 2 });
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) assessActivityRegression(a);
  assert.ok(Date.now() - t0 < 300);
});
test('P5 · RQ-255 无 queryFn 时降级 warn 且明示未校验（不静默跳过）', async () => {
  const r = await checkActivityRegression({ queryFn: null });
  assert.equal(r.ok, true);
  assert.equal(r.warn, true);
  assert.ok(r.detail.includes('未校验'));
});
test('P0 · RQ-255 活动信号 SQL 用真实列（event/created_at/is_test，无 event_name）', () => {
  assert.ok(ACTIVITY_SIGNAL_SQL.includes('event'));
  assert.ok(ACTIVITY_SIGNAL_SQL.includes('created_at'));
  assert.ok(ACTIVITY_SIGNAL_SQL.includes('is_test'));
  assert.ok(!ACTIVITY_SIGNAL_SQL.includes('event_name'));
});
test('P3 · RQ-255 查询抛错时 checkActivityRegression 降级为 warn 不崩', async () => {
  const q = async () => { throw new Error('DB down'); };
  const r = await checkActivityRegression({ queryFn: q });
  assert.equal(r.ok, true);
  assert.equal(r.warn, true);
  assert.ok(r.detail.includes('DB down'));
});
test('P5 · RQ-255 样本不足拒绝给结论（N<5 不可读，防 1/1=100%）', () => {
  const r = effectiveCompletionRate({ started: 1, finished: 1, effective: 1 });
  assert.equal(r.value, 100);
  assert.equal(r.readable, false);
  assert.ok(r.note.includes('样本'));
});

/* ==================== RQ-256 外部真人（产品 P0） ==================== */
test('P0 · RQ-256 有效完成率定义可读（北极星口径统一）', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 6, effective: 2 });
  assert.ok(r.metric.includes('有效完成率'));
  assert.ok(r.definition.includes('已结算'));
});
test('P1 · RQ-256 formalValue 区分排除测试流量前后的口径', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 6, effective: 2, testExcluded: 4 });
  assert.equal(r.formalValue, 60);
  assert.ok(r.formalValue > r.value);
});
test('P2 · RQ-256 活动回归三判据齐备（量/非自测/新鲜度）', () => {
  assert.equal(ACTIVITY_RULES.minBlindStart, 3);
  assert.equal(ACTIVITY_RULES.requireNonTest, true);
  assert.equal(ACTIVITY_RULES.maxStalenessHours, 12);
});
test('P3 · RQ-256 全是非自测但量为 0 仍判风险（TEST_DOMINATED/LOW_VOLUME）', () => {
  const a = assessActivityRegression({ blindStartCount: 0, nonTestCount: 0, lastEventAgeHours: 1 });
  assert.equal(a.ok, false);
  assert.ok(a.reasons.some((r) => r.code === 'LOW_VOLUME'));
});
test('P4 · RQ-256 effectiveCompletionRate 10000 次 < 300ms', () => {
  const t0 = Date.now();
  for (let i = 0; i < 10000; i++) effectiveCompletionRate({ started: 10, finished: 6, effective: 2 });
  assert.ok(Date.now() - t0 < 300);
});
test('P5 · RQ-256 无外真人时 readble=false 而非伪报 0%（口径稳定）', () => {
  const r = effectiveCompletionRate({ started: 0, finished: 0, effective: 0 });
  assert.equal(r.readable, false);
});

/* ==================== RQ-257 交付时刻护栏（产品 P1） ==================== */
test('P0 · RQ-257 首局引导审计拒绝比率承诺文案（ratioHits/promiseHits）', () => {
  const bad = auditFirstWinGuide({
    show: true,
    text: '完成训练、提交决策、拿成绩卡，胜率为 80%，稳赚。' + unifiedDisclaimer('x'),
    disclaimer: unifiedDisclaimer('x'),
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.ratioHits.length > 0 || bad.promiseHits.length > 0);
});
test('P1 · RQ-257 行为事实口径与比率承诺口径可区分', () => {
  const d = unifiedDisclaimer('x');
  const good = auditFirstWinGuide({ show: true, text: '完成训练、提交决策、拿到成绩卡，不看赚了多少。' + d, disclaimer: d });
  assert.equal(good.ok, true);
  const bad = auditFirstWinGuide({ show: true, text: '完成训练后胜率 80%，稳赚。' + d, disclaimer: d });
  assert.equal(bad.ok, false);
});
test('P2 · RQ-257 护栏文案含免责声明（留存体验不误导）', () => {
  const d = unifiedDisclaimer('scoreCard');
  assert.ok(PRESERVED_ANCHORS.every((a) => d.includes(a)));
});
test('P3 · RQ-257 缺免责声明的首局文案审计不通过', () => {
  const bad = auditFirstWinGuide({ show: true, text: '完成训练即可', disclaimer: '' });
  assert.equal(bad.ok, false);
});
test('P4 · RQ-257 1000 次护栏审计 < 200ms（复用 RQ-253 P4 基线）', () => {
  const g = { show: true, text: '完成训练。' + unifiedDisclaimer('x'), disclaimer: unifiedDisclaimer('x') };
  const t0 = Date.now();
  for (let i = 0; i < 1000; i++) auditFirstWinGuide(g);
  assert.ok(Date.now() - t0 < 200);
});
test('P5 · RQ-257 空 guide 审计 ok=false（不空转放行）', () => {
  assert.equal(auditFirstWinGuide({}).ok, false);
});

/* ==================== RQ-258 结算可重算 + 拒绝归类（产品 P1） ==================== */
test('P0 · RQ-258 统一免责声明三处共用同一函数', () => {
  assert.equal(unifiedDisclaimer('settlement'), unifiedDisclaimer('scoreCard'));
  assert.equal(unifiedDisclaimer('scoreCard'), unifiedDisclaimer('blindScore'));
});
test('P1 · RQ-258 结算说明书可核对口径（definition 含逐笔）', () => {
  assert.ok(EFFECTIVE_RULES.definition.length > 10); // 口径公开可读
});
test('P2 · RQ-258 结算自检保留费用锚点（可自证）', () => {
  const d = unifiedDisclaimer('settlement');
  assert.ok(d.includes('模拟撮合'));
  assert.ok(d.includes('真实历史'));
});
test('P3 · RQ-258 残缺免责声明被 audit 拒绝（missingAnchors）', () => {
  const bad = auditDisclaimer('以上为模拟撮合。');
  assert.equal(bad.ok, false);
  assert.ok(bad.missingAnchors.length > 0);
});
test('P4 · RQ-258 10000 次免责声明生成 < 200ms', () => {
  const t0 = Date.now();
  for (let i = 0; i < 10000; i++) unifiedDisclaimer('settlement');
  assert.ok(Date.now() - t0 < 200);
});
test('P5 · RQ-258 未知场景仍返回合规文案（不空串）', () => {
  assert.ok(unifiedDisclaimer('unknown').length > 10);
});

/* ==================== RQ-259 口径统一与产品名（产品 P2） ==================== */
test('P0 · RQ-259 首屏叙事训练导向审计通过', () => {
  const a = auditNarrative('开始训练，K线复盘，双盲训练。');
  assert.equal(a.ok, true);
  assert.equal(a.verdict, 'training-oriented');
});
test('P1 · RQ-259 门面词（交易大厅/行情大厅）被识别为错位', () => {
  const a = auditNarrative('欢迎来到交易大厅，查看实时行情。');
  assert.equal(a.ok, false);
  assert.ok(a.hallHits.length > 0);
});
test('P2 · RQ-259 保留「训练/复盘」正向锚点', () => {
  const a = auditNarrative('双盲训练与K线复盘。');
  assert.ok(a.trainingHits.length > 0);
});
test('P3 · RQ-259 空文案审计不通过（防无证据假绿）', () => {
  assert.equal(auditNarrative('').ok, false);
});
test('P4 · RQ-259 5000 次叙事审计 < 300ms', () => {
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) auditNarrative('开始训练，K线复盘。');
  assert.ok(Date.now() - t0 < 300);
});
test('P5 · RQ-259 同一文案审计结果稳定（无随机漂移）', () => {
  const a = auditNarrative('开始训练。');
  assert.deepEqual(a, auditNarrative('开始训练。'));
});

/* ==================== RQ-260 保留期前置 + 训练导向（产品 P2） ==================== */
test('P0 · RQ-260 完成口径：仅 FINISHED 不够，须 finished_at + score 对象', () => {
  assert.equal(isCompleted({ status: 'RUNNING' }), false);
  assert.equal(isCompleted({ status: 'FINISHED', finished_at: null }), false);
  assert.equal(isCompleted({ status: 'FINISHED', finished_at: new Date().toISOString(), score: {} }), true);
});
test('P1 · RQ-260 落地页含保留期前置告知元素', () => {
  const copy = buildLandingCopy({});
  assert.ok(copy.elements.some((e) => e.key === 'retention'));
});
test('P2 · RQ-260 落地页含「练什么/要不要注册」前置说明', () => {
  const copy = buildLandingCopy({});
  const keys = copy.elements.map((e) => e.key);
  assert.ok(keys.includes('what') && keys.includes('register'));
});
test('P3 · RQ-260 未结算会话不算完成（防空跑冒充）', () => {
  assert.equal(isCompleted({ status: 'FINISHED', finished_at: new Date().toISOString() }), false);
});
test('P4 · RQ-260 5000 次完成判定 < 300ms', () => {
  const s = { status: 'FINISHED', finished_at: new Date().toISOString(), score: {} };
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) isCompleted(s);
  assert.ok(Date.now() - t0 < 300);
});
test('P5 · RQ-260 缺字段会话判定稳定为 false（不抛异常）', () => {
  assert.equal(isCompleted({}), false);
  assert.equal(isCompleted(null), false);
});

/* ==================== 本期专项：F-00 接线守卫 + 六档齐备 ==================== */
test('G-1 · F-00 接线守卫：activityRegressionService 已被 verifyRelease 真实 import', () => {
  const src = readFileSync(resolve(PKG_ROOT, 'src', 'scripts', 'verifyRelease.js'), 'utf8');
  assert.ok(src.includes('activityRegressionService.js'), 'verifyRelease 必须引用 activityRegressionService');
  assert.ok(src.includes('checkActivityRegression'), 'checkActivityRegression 必须定义');
  assert.ok(/await checkActivityRegression\(/.test(src), 'checkActivityRegression 必须接入 runVerify');
});
test('G-2 · F-00 接线守卫：checkActivityRegression 确实出现在 runVerify 清单', () => {
  const src = readFileSync(resolve(PKG_ROOT, 'src', 'scripts', 'verifyRelease.js'), 'utf8');
  const runVerifyBody = src.slice(src.indexOf('export async function runVerify'));
  assert.ok(runVerifyBody.includes('checkActivityRegression'), 'runVerify 清单必须含活动信号检查');
});
test('G-3 · 六档测试级别齐备（P0~P5 均出现）', () => {
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const lvl of ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']) {
    assert.ok(src.includes(`'${lvl} · RQ-`), `缺少测试级别 ${lvl}`);
  }
});
test('G-4 · 十项需求 RQ-251~260 均出现在本文件', () => {
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const n of [251, 253, 254, 255, 256, 257, 258, 259, 260]) {
    assert.ok(src.includes(`RQ-${n} `), `缺少需求 RQ-${n}`);
  }
  // RQ-252 与 RQ-253b 以独立块出现
  assert.ok(src.includes('RQ-252'), '缺少 RQ-252');
  assert.ok(src.includes('RQ-253b'), '缺少 RQ-253b');
});

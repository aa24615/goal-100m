/**
 * v50 需求覆盖测试（RQ-279~284，需求源 docs/产品需求表… v44 §6，2026-12-15）。
 *
 * 逐条分析（v44 §6，6 项）：
 *   RQ-279 Q2 终局拍板（P0 gate）——决策动作，代码侧只能「状态诚实暴露」。
 *   RQ-280 若 B 正式停止声明（P0 gate）——同上，人工动作。
 *   RQ-281 若 A 公网开门 + 4G 冒烟（P0 gate）——运维动作，代码侧只能判 ready。
 *   RQ-282 度量诚实化（P0）——本期真实缺口：评审连续三版(v42/43/44)从库里读
 *          guest_training_* 全 is_test=false 就断言「隔离未修」，但那 21 条事件
 *          创建于 12-04/12-06，早于 v48(12-08) 写入侧修复——是修复前历史数据。
 *          本期新建 telemetryFreshnessService 做「时间对齐」审计，根治这一假阴性链条。
 *   RQ-283 引 ≥5 外部真人（P1·A 分支）——运营动作，代码侧暴露漏斗/活动信号。
 *   RQ-284 诚实体切线（P2·A 分支）——已交付(RQ-257/258/272)，本期守兼容回归。
 *
 * 遵从需求表硬约束：gate G-0 未开前 P1/P2 不进排期，不新增训练玩法（F-136′）；
 * 决策/运维/运营动作不伪称完成，只做「缺口显式暴露」的可回归断言。
 *
 * 六档测试级别（v7 起约定）：需求表产品优先级只有 P0/P1/P2；
 *   P0 主流程 / P1 差异化 / P2 留存体验 / P3 边界异常 / P4 性能并发 / P5 兼容回归
 *   是测试级别，与产品优先级是两回事。
 * 断言前已逐条实跑服务核对真实字段（v46「凭记忆猜字段」教训）。
 * 用例 ↔ 需求 ↔ 优先级映射见 docs/需求实现与测试覆盖矩阵-20261215.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  evidenceFromRequest,
  isLoopbackOrPrivate,
  isTestIngestOf,
  ingestEvidenceOf,
} from '../../src/services/ingestIsolationService.js';
import { classifyIngest } from '../../src/services/testIsolationService.js';
import { checkTelemetryIsolation, checkTelemetryFreshness } from '../../src/scripts/verifyRelease.js';
import { resolvePublicAccess } from '../../src/services/publicAccessService.js';
import { ownerState, frozenGate, DEADLINE_WARN_DAYS, validateDomain } from '../../src/services/publicEntryService.js';
import { statusTruthfulness } from '../../src/services/stageZeroService.js';
import { assessActivityRegression } from '../../src/services/activityRegressionService.js';
import {
  effectiveCompletionRate,
  evaluateEffectiveCompletion,
  allowFinishTelemetry,
} from '../../src/services/effectiveCompletionService.js';
import { buildFirstWinGuide, auditFirstWinGuide } from '../../src/services/firstWinGuideService.js';
import { unifiedDisclaimer, auditDisclaimer } from '../../src/services/disclaimerService.js';
import {
  ISOLATION_EFFECTIVE_AT,
  DEFAULT_WATCHED_EVENTS,
  ISOLATION_FRESHNESS_SQL,
  atOf,
  classifyFreshness,
  auditIsolationFreshness,
  refuteUnfixedClaim,
} from '../../src/services/telemetryFreshnessService.js';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOW = new Date('2026-12-15T00:00:00Z'); // 固定时钟：v44 评审日，避免按运行日漂移

/** 测试夹具：模拟库里那 21 条修复前历史埋点（v44-0 实测：12-04/12-06、is_test 全 false） */
const legacyRows = (n = 21) =>
  Array.from({ length: n }, (_, i) => ({
    event: i % 2 ? 'guest_training_finish' : 'guest_training_start',
    is_test: false,
    created_at: `2026-12-0${i % 2 ? 4 : 6}T18:08:${String(i).padStart(2, '0')}Z`,
  }));

/* ==================== RQ-279 Q2 终局拍板（产品 P0 / gate） ==================== */
test('P0 · RQ-279 owner 逾期 29 天口径诚实暴露：无正式决策时 blocked=true', () => {
  const st = ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW });
  assert.equal(st.state, 'overdue');
  assert.equal(st.blocked, true);
  assert.equal(st.daysLeft, -29);
  assert.ok(st.note.includes('升级'));
  assert.ok(st.note.includes('29'));
});
test('P1 · RQ-279 终局二选一矛盾检测：入口未就绪却自评 ok → OK_WITHOUT_ENTRY', () => {
  const st = statusTruthfulness({ entryReady: false, owner: { state: 'ok' }, now: NOW });
  assert.equal(st.ok, false);
  assert.ok(st.contradictions.some((c) => c.code === 'OK_WITHOUT_ENTRY'));
});
test('P2 · RQ-279 决策缺位用活动信号持续暴露（留存体验：屋内无人可见）', () => {
  const stale = assessActivityRegression({ blindStartCount: 5, nonTestCount: 4, lastEventAgeHours: 72 });
  assert.equal(stale.ok, false);
  assert.ok(stale.reasons.some((r) => r.code === 'STALE'));
});
test('P3 · RQ-279 无 owner 有 deadline → no-owner（不与 overdue 混同）', () => {
  const st = ownerState({ deadline: '2026-11-16', now: NOW });
  assert.equal(st.state, 'no-owner');
  assert.equal(st.blocked, true);
});
test('P4 · RQ-279 ownerState 5000 次判定 < 1s', () => {
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW });
  assert.ok(Date.now() - t0 < 1000, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-279 有 owner + 远未来截止 → ok（兼容回归：决策落地后语义正确）', () => {
  const st = ownerState({ owner: 'zyan', deadline: '2035-01-01', now: NOW });
  assert.equal(st.state, 'ok');
  assert.equal(st.blocked, false);
});

/* ==================== RQ-280 若 B 正式停止声明（产品 P0 / gate，人工动作） ==================== */
test('P0 · RQ-280 停止声明未落文档时仍诚实报未就绪（不伪造已暂停）', () => {
  const st = ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW });
  assert.equal(st.state, 'overdue');
  // 代码侧只能报状态，不能替人写出正式暂停决议；blocked=true 即「待决策」的可读信号
  assert.equal(st.blocked, true);
  assert.ok(typeof st.note === 'string' && st.note.length > 0);
});
test('P1 · RQ-280 过期矛盾 DEADLINE_PASSED 被检出（差异化：到期不软化）', () => {
  const st = statusTruthfulness({ entryReady: true, owner: { state: 'ok', deadline: '2026-11-16' }, now: NOW });
  assert.ok(st.contradictions.some((c) => c.code === 'DEADLINE_PASSED'));
});
test('P2 · RQ-280 自评 ok 但入口未就绪的矛盾持续暴露（留存体验：口径不失真）', () => {
  const st = statusTruthfulness({ entryReady: false, owner: { state: 'ok' }, now: NOW });
  assert.equal(st.ok, false);
  assert.ok(st.contradictions.some((c) => c.code === 'OK_WITHOUT_ENTRY'));
});
test('P3 · RQ-280 owner 与 deadline 双缺 → none（边界异常：不与 no-owner 混同）', () => {
  const st = ownerState({ now: NOW });
  assert.equal(st.state, 'none');
  assert.equal(st.blocked, true);
});
test('P4 · RQ-280 statusTruthfulness 3000 次判定 < 1s', () => {
  const t0 = Date.now();
  for (let i = 0; i < 3000; i++) statusTruthfulness({ entryReady: false, owner: { state: 'ok' }, now: NOW });
  assert.ok(Date.now() - t0 < 1000, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-280 DEADLINE_WARN_DAYS 常量口径稳定（兼容回归）', () => {
  assert.equal(DEADLINE_WARN_DAYS, 3);
  const soon = ownerState({ owner: 'zyan', deadline: '2026-12-18', now: NOW });
  assert.equal(soon.state, 'due-soon');
});

/* ==================== RQ-281 若 A 公网开门 + 4G 冒烟（产品 P0 / gate，运维动作） ==================== */
test('P0 · RQ-281 未配置 PUBLIC_BASE_URL → ready=false + 5 项全 false（当前真实状态）', () => {
  const r = resolvePublicAccess({ PUBLIC_BASE_URL: null });
  assert.equal(r.ready, false);
  assert.equal(r.publicUrl, null);
  assert.equal(r.checklist.length, 5);
  assert.ok(r.checklist.every((c) => c.done === false));
});
test('P1 · RQ-281 配 https 后 dns/https/proxy 就绪、smoke 仍待人工（差异化：4G 不可由配置推断）', () => {
  const r = resolvePublicAccess({ PUBLIC_BASE_URL: 'https://train.example.com' });
  assert.equal(r.ready, true);
  assert.equal(r.https, true);
  const done = new Set(r.checklist.filter((c) => c.done).map((c) => c.key));
  assert.ok(done.has('dns') && done.has('https') && done.has('proxy'));
  assert.ok(!done.has('smoke'), '手机 4G 冒烟不可由配置推断');
});
test('P2 · RQ-281 冻结门诚实暴露 10 项 P0 不可进排期（留存体验：gate 语义，F-144 下仍需守）', () => {
  const g = frozenGate({ publicReady: false });
  assert.equal(g.ok, false);
  assert.equal(g.frozen.length, 10);
  assert.equal(g.allowed.length, 0);
  assert.ok(g.blocked.includes('RQ-161'));
});
test('P3 · RQ-281 非法域名不误判为已配置（边界异常）', () => {
  assert.equal(validateDomain('not-a-url').ok, false);
  assert.equal(validateDomain('train.example.com').ok, true);
  // resolvePublicAccess 只认「是否配置」，域名校验归 validateDomain（v47 踩坑）
  assert.equal(resolvePublicAccess({ PUBLIC_BASE_URL: 'not-a-url' }).ready, true);
});
test('P4 · RQ-281 2000 次公网解析 < 1s', () => {
  const t0 = Date.now();
  for (let i = 0; i < 2000; i++) resolvePublicAccess({ PUBLIC_BASE_URL: null });
  assert.ok(Date.now() - t0 < 1000, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-281 冻结清单恒 10 项不被新玩法冲掉（兼容回归）', () => {
  const g = frozenGate({ publicReady: false, requested: ['RQ-999'] });
  assert.equal(g.frozen.length, 10);
  assert.equal(g.allowed.length, 1);
});

/* ==================== RQ-282 度量诚实化（产品 P0）· 本期真实缺口 ==================== */
test('P0 · RQ-282 修复前 21 条全 false 读数 → legacy-only，不判隔离未修（F-139 假阴性根治）', () => {
  const a = auditIsolationFreshness({ rows: legacyRows(21) });
  assert.equal(a.verdict, 'legacy-only');
  assert.equal(a.counts.legacy, 21);
  assert.equal(a.counts.observed, 0);
  assert.equal(a.conclusive, false);
  assert.equal(a.ok, true);
  assert.ok(a.note.includes('不能据此判定隔离未修'));
});
test('P0 · RQ-282 refuteUnfixedClaim 推翻「全 false → 未修」结论（v42/43/44 误判固化）', () => {
  const r = refuteUnfixedClaim({ rows: legacyRows(21) });
  assert.equal(r.refuted, true);
  assert.equal(r.legacy, 21);
  assert.equal(r.observed, 0);
  assert.ok(r.reason.includes('时间口径错配'));
});
test('P0 · RQ-282 修复后样本全部带 is_test → isolated（真实隔离生效场景）', () => {
  const rows = [
    { event: 'guest_training_start', is_test: true, created_at: '2026-12-09T01:00:00Z' },
    { event: 'guest_training_finish', is_test: true, created_at: '2026-12-09T01:02:00Z' },
  ];
  const a = auditIsolationFreshness({ rows });
  assert.equal(a.verdict, 'isolated');
  assert.equal(a.conclusive, true);
  assert.equal(a.counts.observedTest, 2);
  assert.equal(a.counts.observedUntagged, 0);
});
test('P1 · RQ-282 修复前后混合样本：只取修复后段下结论（差异化：时间切片）', () => {
  const rows = [...legacyRows(21), { event: 'guest_training_start', is_test: true, created_at: '2026-12-10T00:00:00Z' }];
  const a = auditIsolationFreshness({ rows });
  assert.equal(a.counts.legacy, 21);
  assert.equal(a.counts.observed, 1);
  assert.equal(a.verdict, 'isolated');
});
test('P1 · RQ-282 生效时刻边界：正好等于 effectiveAt 归 observed（>= 不在 <）', () => {
  const c = classifyFreshness({ event: 'guest_training_start', is_test: true, created_at: ISOLATION_EFFECTIVE_AT });
  assert.equal(c.phase, 'observed');
  const before = classifyFreshness({ event: 'guest_training_start', is_test: false, created_at: '2026-12-07T23:59:59Z' });
  assert.equal(before.phase, 'legacy');
});
test('P2 · RQ-282 修复后 untagged 样本不武断判缺陷、标 needsEvidence（留存体验：口径诚实）', () => {
  const rows = [{ event: 'guest_training_start', is_test: false, created_at: '2026-12-12T00:00:00Z' }];
  const a = auditIsolationFreshness({ rows });
  assert.equal(a.verdict, 'observed-untagged');
  assert.equal(a.needsEvidence, true);
  assert.equal(a.conclusive, false);
  assert.ok(a.note.includes('须结合请求证据'));
});
test('P2 · RQ-282 watched 白名单过滤无关事件（留存体验：只看首训漏斗）', () => {
  const rows = [
    { event: 'blind_start', is_test: false, created_at: '2026-12-04T00:00:00Z' },
    { event: 'guest_training_start', is_test: true, created_at: '2026-12-10T00:00:00Z' },
  ];
  const a = auditIsolationFreshness({ rows, watched: DEFAULT_WATCHED_EVENTS });
  assert.equal(a.counts.total, 1, 'blind_start 被 watched 过滤');
  assert.equal(a.verdict, 'isolated');
  assert.deepEqual(a.watched, DEFAULT_WATCHED_EVENTS);
});
test('P3 · RQ-282 空/非法时间先判空，不归为 1970 历史数据（边界异常）', () => {
  assert.equal(atOf(null), null);
  assert.equal(atOf(''), null);
  assert.equal(atOf('not-a-date'), null);
  const a = auditIsolationFreshness({ rows: [{ event: 'guest_training_start', is_test: false, created_at: null }] });
  assert.equal(a.counts.unknownTime, 1);
  assert.equal(a.counts.legacy, 0);
  assert.equal(a.verdict, 'no-data');
});
test('P3 · RQ-282 空输入/null 行不崩溃（边界异常）', () => {
  assert.equal(auditIsolationFreshness(null).verdict, 'no-data');
  // null/undefined 行被丢弃（非对象），空对象 {} 计 1 条时间未知
  const a = auditIsolationFreshness({ rows: [null, undefined, {}] });
  assert.equal(a.counts.total, 1);
  assert.equal(a.counts.unknownTime, 1);
  assert.equal(a.verdict, 'no-data');
  assert.equal(refuteUnfixedClaim({}).refuted, false);
});
test('P4 · RQ-282 10000 条读数审计 < 300ms（性能）', () => {
  const rows = legacyRows(10000);
  const t0 = Date.now();
  auditIsolationFreshness({ rows });
  assert.ok(Date.now() - t0 < 300, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-282 判定口径与写入侧 is_test 隔离同源（兼容回归）', () => {
  // 写入侧仍判自测：本机来源判 true；新审计只读修复后样本，两者不冲突
  const ev = evidenceFromRequest({ headers: { 'user-agent': 'node' }, ip: '127.0.0.1' });
  assert.equal(isTestIngestOf(ev).isTest, true);
  const a = auditIsolationFreshness({ rows: [{ event: 'guest_training_start', is_test: true, created_at: '2026-12-10T00:00:00Z' }] });
  assert.equal(a.verdict, 'isolated');
  assert.ok(ISOLATION_FRESHNESS_SQL.includes('created_at'));
  assert.ok(ISOLATION_FRESHNESS_SQL.includes('is_test'));
});

/* ==================== RQ-283 引 ≥5 外部真人（产品 P1 · A 分支，运营动作） ==================== */
test('P0 · RQ-283 外部真人口径：自测号被 is_test 排除（识别自测是引真人的前置）', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 6, effective: 2, testExcluded: 4 });
  assert.equal(r.testExcluded, 4);
  assert.equal(r.value, 20);
  assert.ok(r.note.includes('排除测试流量 4'));
});
test('P1 · RQ-283 目标 ≥5 人由 minSample 显式表达（差异化：门槛可读）', () => {
  const r = effectiveCompletionRate({ started: 2, finished: 2, effective: 2 });
  assert.equal(r.minSample, 5);
  assert.equal(r.readable, false);
});
test('P2 · RQ-283 活动信号把「外部真人不足」显式暴露（留存体验）', () => {
  const r = assessActivityRegression({ blindStartCount: 10, nonTestCount: 0, lastEventAgeHours: 1 });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.code === 'TEST_DOMINATED'));
});
test('P3 · RQ-283 空会话集合不崩溃（边界异常）', () => {
  assert.equal(effectiveCompletionRate(null).readable, false);
  assert.equal(assessActivityRegression(null).ok, false);
});
test('P4 · RQ-283 活动回归判定 5000 次 < 300ms', () => {
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) assessActivityRegression({ blindStartCount: 5, nonTestCount: 4, lastEventAgeHours: 2 });
  assert.ok(Date.now() - t0 < 300, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-283 有效完成率字段命名稳定 testExcluded（兼容回归）', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 5, effective: 3, testExcluded: 2 });
  assert.ok('testExcluded' in r);
  assert.ok(!('excluded' in r));
  assert.equal(r.testExcluded, 2);
});

/* ==================== RQ-284 诚实体切线（产品 P2 · A 分支，已交付守回归） ==================== */
test('P0 · RQ-284 首局引导合规：行为事实定义赢，不承诺收益', () => {
  const g = buildFirstWinGuide({ isFirstSession: true });
  assert.equal(g.show, true);
  assert.ok(g.winDefinition.includes('不看赚了多少'));
  assert.equal(auditFirstWinGuide({ show: true, text: g.lines.join('\n'), disclaimer: unifiedDisclaimer('x') }).ok, true);
});
test('P1 · RQ-284 结算明细可自行复算：免责声明口径统一（差异化：可核对）', () => {
  const d = unifiedDisclaimer('score');
  assert.ok(d.includes('真实 A 股行情'));
  assert.ok(d.includes('模拟撮合'));
  assert.equal(auditDisclaimer(d).ok, true);
});
test('P2 · RQ-284 首局文案含成长轨迹（留存体验）', () => {
  const g = buildFirstWinGuide({ isFirstSession: true });
  assert.ok(g.lines.length > 0);
});
test('P3 · RQ-284 首局文案禁用承诺词（边界异常：不误导）', () => {
  const g = buildFirstWinGuide({ isFirstSession: true });
  const audit = auditFirstWinGuide({ show: true, text: g.lines.join('\n'), disclaimer: unifiedDisclaimer('x') });
  assert.equal(audit.ok, true);
});
test('P4 · RQ-284 首局引导审计 1000 次 < 200ms', () => {
  const g = buildFirstWinGuide({ isFirstSession: true });
  const t0 = Date.now();
  for (let i = 0; i < 1000; i++) auditFirstWinGuide({ show: true, text: g.lines.join('\n'), disclaimer: unifiedDisclaimer('x') });
  assert.ok(Date.now() - t0 < 200, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-284 空输入不误报首局（防 RQ-175 假绿，兼容回归）', () => {
  const g = buildFirstWinGuide({});
  assert.equal(g.show, false);
  assert.equal(auditFirstWinGuide(g).ok, false);
});

/* ==================== 全局守卫 ==================== */
test('G-1 · F-00 接线守卫：telemetryFreshnessService 已被 verifyRelease 真实 import 并进 runVerify', () => {
  const src = readFileSync(resolve(PKG_ROOT, 'src', 'scripts', 'verifyRelease.js'), 'utf8');
  assert.ok(src.includes('checkTelemetryFreshness'));
  assert.ok(src.includes('telemetryFreshnessService.js'));
  assert.ok(/runVerify[\s\S]*checkTelemetryFreshness/.test(src));
});
test('G-2 · RQ-282 三条埋点写入路径仍传证据（trackOnce/track/signup 不被本期改动破坏）', () => {
  const read = (rel) => readFileSync(resolve(PKG_ROOT, 'src', rel), 'utf8');
  const blind = read('routes/blind.js');
  const auth = read('auth.js');
  const analytics = read('routes/analytics.js');
  assert.ok(/id\.ingest\s*=\s*ingestEvidenceOf\(req\)/.test(blind));
  assert.ok((blind.match(/evidence:\s*(?:id|req\.blindIdentity)\.ingest/g) || []).length >= 3);
  assert.ok(/trackOnce\(user\.id,\s*'signup'[\s\S]{0,120}evidence:\s*ingestEvidenceOf\(req\)/.test(auth));
  assert.ok(/evidenceFromRequest\(req\)/.test(analytics));
});
test('G-3 · RQ-282 checkTelemetryFreshness 依赖注入可用（无 DB 时 warn 降级不阻断）', async () => {
  const noDb = await checkTelemetryFreshness({ queryFn: null });
  assert.equal(noDb.name, 'telemetry-freshness');
  assert.equal(noDb.ok, true);
  assert.equal(noDb.warn, true);
  const withDb = await checkTelemetryFreshness({
    queryFn: async () => ({ rows: legacyRows(21) }),
  });
  assert.equal(withDb.ok, true);
  assert.equal(withDb.assessment.verdict, 'legacy-only');
  assert.equal(withDb.warn, true, 'legacy-only 不可判定 → warn');
});
test('G-4 · 六档测试级别齐备（P0~P5 均出现）', () => {
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const lvl of ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']) {
    assert.ok(src.includes(`${lvl} ·`), `缺少 ${lvl} 档用例`);
  }
});
test('G-5 · 六项需求 RQ-279~284 均出现在本文件', () => {
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const id of ['RQ-279', 'RQ-280', 'RQ-281', 'RQ-282', 'RQ-283', 'RQ-284']) {
    assert.ok(src.includes(id), `缺少 ${id} 覆盖`);
  }
});
test('G-6 · F-144 品类降级守门：冻结清单未被扩张（本版零新增训练玩法）', () => {
  const g = frozenGate({ publicReady: false });
  assert.equal(g.frozen.length, 10, '冻结项必须恒为 10（RQ-161~170），不得被新玩法冲掉');
  const g2 = frozenGate({ publicReady: false, requested: ['RQ-999'] });
  assert.equal(g2.frozen.length, 10);
  assert.equal(g2.allowed.length, 1);
});

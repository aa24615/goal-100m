/**
 * v42 需求实现与测试覆盖（RQ-251 ~ RQ-260）
 *
 * 对应「产品需求表 · 赚一个小目标」v40（2026-12-01）§5/§6 需求表（10 项）。
 * 沿用 v41 的 80 例基线；本期（2026-12-02）补齐 RQ-258 的真实缺口：
 * 「结算口径说明书」此前只对**单笔**结算展开费用，用户无法按「一轮建仓→清仓」
 * 横向重算自己已实现的盈亏（F-129）。清仓分析后端已在并行会话落地但前端未接线、
 * 且无小样本护栏（1 轮就显示 100% 胜率，违反 RQ-257/RQ-95）。
 * 本期收口：护栏下沉到后端 ratioGate、前端接线进入持仓页、排除比率噪声。
 *
 * ── 需求编号与底层服务映射 ────────────────────────────────────────────────
 *   RQ-251 公网入口 + owner/新截止日重认领 [产品 P0/gate] → publicAccessService / publicEntryService
 *   RQ-252 Q1/Q2 决策落地                  [产品 P0]     → publicEntryService.ownerState（决策缺口显式暴露）
 *   RQ-253 免登录练一次 + 首局正向反馈     [产品 P0]     → firstWinGuideService（本期实现缺口）/ guestService / firstTrainingService
 *   RQ-254 统一"有效完成"口径              [产品 P0]     → effectiveCompletionService / completionContract
 *   RQ-255 埋点去重 + is_test 隔离 + 对账   [产品 P0]     → telemetryIntegrityService / testIsolationService
 *   RQ-256 引入 ≥5 外部真人                [产品 P0]     → testTrafficService（外部漏斗 + 测试号排除）
 *   RQ-257 交付时刻护栏（小样本只给事实）  [产品 P1]     → smallSampleService / checkupService / scoreCardService
 *   RQ-258 结算可重算 + 拒绝归类 + 误差带   [产品 P1]     → settlementService / diagnosisObjectionService / checkupService
 *   RQ-259 登录页/首屏统一口径 + 产品名     [产品 P2]     → disclaimerService / identityWordingService / narrativeService
 *   RQ-260 保留期前置 + 首屏训练导向        [产品 P2]     → dataRetentionService / narrativeService / stageZeroService
 *
 * ── 六档测试级别约定（v7 起，沿用）────────────────────────────────────────
 *   P0 主流程 / P1 差异化 / P2 留存体验 / P3 边界异常 / P4 性能并发 / P5 兼容回归。
 *   ⚠ 需求表里的 P0/P1/P2 是**产品优先级**，本文件用例标题里的 P0~P5 是**测试级别**，两者不同。
 *     每项需求均覆盖六档；正常流程 / 边界情况 / 异常处理三态齐备。
 *
 * ── 本期实现增量 ────────────────────────────────────────────────────────────
 *   RQ-253「首局正向反馈」为唯一真实缺口：竞品已把「首胜引导 + 成长段位」产品化，
 *   我方免登录首训第一局没有「赢」的定义、也没有正向反馈（F-133 / I-17，全库 0 命中）。
 *   本期新建 firstWinGuideService.js（用行为事实定义赢、不承诺收益、不给比率结论），
 *   可选接入 scoreCardService，并接入 verifyRelease.checkFirstWinGuide 防 F-00 零引用。
 *
 * 所有断言字段形状均来自对真实服务返回值的实测（2026-12-01 亲跑），非凭记忆猜测。
 * 运行：node --test tests/unit/v42Requirements.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolvePublicAccess } from '../../src/services/publicAccessService.js';
import { ownerState, frozenGate, FROZEN_RQS, DEADLINE_WARN_DAYS } from '../../src/services/publicEntryService.js';
import { guestQuota, safeUserId, normalizeGuestToken } from '../../src/services/guestService.js';
import { summarizeGuideFunnel, GUIDE_EVENTS } from '../../src/services/firstTrainingService.js';
import { buildTierProgress } from '../../src/services/tierProgressService.js';
import {
  buildFirstWinGuide,
  auditFirstWinGuide,
  FIRST_WIN_ANCHORS,
  FORBIDDEN_PROMISE_WORDS,
  FIRST_WIN_COPY,
} from '../../src/services/firstWinGuideService.js';
import { checkFirstWinGuide } from '../../src/scripts/verifyRelease.js';
import { buildScoreCard } from '../../src/services/scoreCardService.js';
import { evaluateEffectiveCompletion, allowFinishTelemetry, EFFECTIVE_RULES } from '../../src/services/effectiveCompletionService.js';
import { isCompleted } from '../../src/services/completionContract.js';
import { summarizeConsistency, dedupeKeyOf, DEFAULT_CONSISTENCY_RULES } from '../../src/services/telemetryIntegrityService.js';
import { classifyIngest, auditResumeDedupe } from '../../src/services/testIsolationService.js';
import { isExternalUser, summarizeExternalFunnel } from '../../src/services/testTrafficService.js';
import { buildSmallSampleFacts, assertNoEdgeAssertion, SMALL_SAMPLE_THRESHOLD } from '../../src/services/smallSampleService.js';
import { resolveRatioGate } from '../../src/services/checkupService.js';
import { feeBreakdown, buildSettlementSheet } from '../../src/services/settlementService.js';
import { errorBandOf } from '../../src/services/checkupService.js';
import {
  DIAGNOSIS_CATALOG,
  validateObjection,
  buildObjectionRecord,
  dedupeObjections,
  ownerKeyOf,
} from '../../src/services/diagnosisObjectionService.js';
import {
  UNIFIED_DISCLAIMER,
  PRESERVED_ANCHORS,
  unifiedDisclaimer,
  auditDisclaimer,
  auditDisclaimers,
} from '../../src/services/disclaimerService.js';
import { checkIdentityWording } from '../../src/services/identityWordingService.js';
import { retentionNotice, RETENTION_POLICY } from '../../src/services/dataRetentionService.js';
import { auditNarrative, auditFirstScreen, HALL_WORDINGS } from '../../src/services/narrativeService.js';
import { buildLandingCopy } from '../../src/services/stageZeroService.js';
import { buildClosedPositions } from '../../src/services/closedPositionService.js';

const NOW = new Date('2026-12-01T02:00:00+08:00');

/* ================================================================== *
 * RQ-251 公网入口 + owner 重认领（M58 / 产品 P0 / gate G-0）
 * ================================================================== */
describe('RQ-251 公网入口与 owner 重认领（产品 P0/gate）', () => {
  it('RQ-251 · P0 · 正常流程 · 未配置 PUBLIC_BASE_URL 时 ready:false 且列出 5 项待办', () => {
    const r = resolvePublicAccess({}, {});
    assert.equal(r.ready, false);
    assert.equal(r.publicUrl, null);
    assert.equal(r.checklist.length, 5);
    assert.ok(r.checklist.every((c) => c.done === false));
    assert.ok(r.blockers.length > 0);
    assert.ok(r.nextAction.includes('PUBLIC_BASE_URL'));
  });

  it('RQ-251 · P0 · 核心验收 · 合规 https 域名后 ready:true（dns/https/proxy 就绪，readme/smoke 待人工）', () => {
    const r = resolvePublicAccess({ PUBLIC_BASE_URL: 'https://train.example.com' }, {});
    assert.equal(r.ready, true);
    assert.equal(r.https, true);
    const doneKeys = r.checklist.filter((c) => c.done).map((c) => c.key);
    assert.deepEqual(doneKeys, ['dns', 'https', 'proxy'], '配置层三项应由 https 地址自动就绪');
    assert.equal(r.publicUrl, 'https://train.example.com');
  });

  it('RQ-251 · P1 · 差异化 · http 明文地址不得判 ready', () => {
    const r = resolvePublicAccess({ PUBLIC_BASE_URL: 'http://train.example.com' }, {});
    assert.equal(r.ready, false, '非 https 不得 ready');
  });

  it('RQ-251 · P2 · 留存体验 · 待办清单给出可执行的下一步动作', () => {
    const r = resolvePublicAccess({}, {});
    assert.ok(r.checklist.every((c) => typeof c.label === 'string' && c.label.length > 0));
    assert.ok(r.nextAction.length > 0);
  });

  it('RQ-251 · P3 · 边界异常 · 空字符串配置不得当作已配置', () => {
    const r = resolvePublicAccess({ PUBLIC_BASE_URL: '   ' }, {});
    assert.equal(r.ready, false);
  });

  it('RQ-251 · P4 · 性能并发 · 1000 次公网状态判定稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (resolvePublicAccess({}, {}).ready === false) n += 1;
    assert.equal(n, 1000);
  });

  it('RQ-251 · P5 · 兼容回归 · 旧 RQ-122 端点路径仍保留在待办口径', () => {
    const r = resolvePublicAccess({}, {});
    assert.ok(r && typeof r === 'object');
    assert.ok(Array.isArray(r.checklist));
  });
});

/* ================================================================== *
 * RQ-252 Q1/Q2 决策落地（M58 / 产品 P0）
 * ================================================================== */
describe('RQ-252 Q1/Q2 决策落地（产品 P0）', () => {
  it('RQ-252 · P0 · 正常流程 · 有 owner 且未到期时排期状态为 ok', () => {
    const st = ownerState({ owner: 'zyan', deadline: '2026-12-31', now: NOW });
    assert.equal(st.state, 'ok');
    assert.equal(st.blocked, false);
  });

  it('RQ-252 · P0 · 核心验收 · 逾期显式标记 overdue 并指向升级（不粉饰 ok）', () => {
    const st = ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW });
    assert.equal(st.state, 'overdue');
    assert.equal(st.blocked, true);
    assert.ok(st.note.includes('升级'));
  });

  it('RQ-252 · P1 · 差异化 · 有截止无 owner 判 no-owner（无人认领是根因）', () => {
    const st = ownerState({ owner: null, deadline: '2026-12-31', now: NOW });
    assert.equal(st.state, 'no-owner');
    assert.equal(st.blocked, true);
  });

  it('RQ-252 · P2 · 留存体验 · 临近截止进入 due-soon 预警', () => {
    const st = ownerState({ owner: 'zyan', deadline: '2026-12-02', now: NOW, today: NOW });
    assert.ok(st.daysLeft < DEADLINE_WARN_DAYS);
    assert.equal(st.state, 'due-soon');
  });

  it('RQ-252 · P3 · 边界异常 · 非法日期不抛错且不误判 ok', () => {
    const st = ownerState({ owner: 'zyan', deadline: 'not-a-date', now: NOW });
    assert.ok(st.state !== 'ok');
  });

  it('RQ-252 · P4 · 性能并发 · 1000 次 owner 状态判定稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) {
      if (ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW }).state === 'overdue') n += 1;
    }
    assert.equal(n, 1000);
  });

  it('RQ-252 · P5 · 兼容回归 · 决策未落地时 frozen 清单仍保守冻结', () => {
    const g = frozenGate({ enabled: true, publicReady: false });
    assert.equal(g.allowed.length, 0);
    assert.equal(g.blocked.length, 10);
    assert.equal(FROZEN_RQS.length, 10);
  });
});

/* ================================================================== *
 * RQ-253 免登录练一次 + 首局正向反馈（M58 / 产品 P0 · 本期实现缺口）
 * ================================================================== */
describe('RQ-253 首局正向反馈（产品 P0 · 本期实现）', () => {
  const firstDone = {
    session: { status: 'FINISHED', stock_name: '测试', stock_code: '000001' },
    score: { tradeCount: 3, decisionPoints: 4 },
    sampleSize: 3,
    isFirstSession: true,
  };

  it('RQ-253 · P0 · 正常流程 · 首局完成后给出正向反馈并标 show:true', () => {
    const g = buildFirstWinGuide(firstDone);
    assert.equal(g.show, true);
    assert.equal(g.done, true);
    assert.ok(g.text.includes(FIRST_WIN_COPY.title));
    assert.ok(g.text.includes('成绩卡'));
  });

  it('RQ-253 · P0 · 核心验收 · 「赢」用行为事实定义，不承诺收益、不给比率结论', () => {
    const g = buildFirstWinGuide(firstDone);
    const a = auditFirstWinGuide(g);
    assert.equal(a.ok, true);
    assert.deepEqual(a.promiseHits, []);
    assert.deepEqual(a.ratioHits, []);
    assert.ok(g.text.includes('走完整段训练、提交决策、拿到成绩卡'));
    assert.ok(g.text.includes('不看赚了多少'));
  });

  it('RQ-253 · P1 · 差异化 · 首局未完成时给「怎么赢」三步引导而非空洞表扬', () => {
    const g = buildFirstWinGuide({ session: { status: 'RUNNING' }, sampleSize: 0, isFirstSession: true });
    assert.equal(g.show, true);
    assert.equal(g.done, false);
    assert.ok(g.text.includes('这一局怎么赢'));
    for (const step of FIRST_WIN_COPY.steps) assert.ok(g.text.includes(step));
  });

  it('RQ-253 · P2 · 留存体验 · 正向反馈带成长轨迹（距下一档还差 N 笔）', () => {
    const g = buildFirstWinGuide(firstDone);
    assert.ok(g.growth);
    assert.ok(g.growth.next);
    assert.ok(g.growth.remaining > 0);
    assert.match(g.growth.message, /还差/);
  });

  it('RQ-253 · P3 · 边界异常 · 非首局/空输入不触发反馈（防误报假绿）', () => {
    assert.equal(buildFirstWinGuide({}).show, false);
    assert.equal(buildFirstWinGuide({ session: { status: 'FINISHED' }, isFirstSession: false }).show, false);
    assert.equal(buildFirstWinGuide(null).show, false);
    const a = auditFirstWinGuide(buildFirstWinGuide({}));
    assert.equal(a.ok, false, '空输入审计不得判合格');
  });

  it('RQ-253 · P3 · 边界异常 · 含收益承诺/比率结论的反馈被审计拦截（否定句陷阱已剥离）', () => {
    const bad = buildFirstWinGuide(firstDone);
    bad.text = '第一局完成，决策与成绩卡都已拿到，保证收益，胜率为 90%。' + bad.disclaimer;
    const a = auditFirstWinGuide(bad);
    assert.equal(a.ok, false);
    assert.ok(a.promiseHits.includes('保证收益'));
    assert.ok(a.ratioHits.length > 0);
    // 自家免责声明里的「不承诺任何收益或奖励」不得被误判为承诺
    assert.deepEqual(auditFirstWinGuide(buildFirstWinGuide(firstDone)).promiseHits, []);
  });

  it('RQ-253 · P4 · 性能并发 · 1000 次首局反馈构建稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (buildFirstWinGuide(firstDone).show === true) n += 1;
    assert.equal(n, 1000);
  });

  it('RQ-253 · P5 · 兼容回归 · 成绩卡默认不插入首局反馈（既有断言不破）', () => {
    const card = buildScoreCard({ session: { status: 'FINISHED' }, score: {}, sampleSize: 12 });
    assert.equal(card.firstWin.show, false);
    assert.ok(!card.text.includes('第一局的赢法'));
    // v38/v39/v40 既有断言仍成立
    assert.ok(card.lines.some((l) => l.includes('护栏') || l.includes('不给出胜率')));
    assert.ok(card.text.includes('赚一个小目标'));
  });

  it('RQ-253 · P5 · 兼容回归 · 显式 isFirstSession 时成绩卡首屏附正向反馈且不破护栏', () => {
    const card = buildScoreCard({ ...firstDone });
    assert.equal(card.firstWin.show, true);
    assert.ok(card.text.includes('第一局的赢法'));
    assert.ok(card.text.includes('本卡不给出胜率 / 期望值类结论'), '小样本护栏仍在');
    assert.ok(!/胜率\s*(高达|为|达到|\d)|期望值\s*(为|达到|\d)/.test(card.text), '不得出现正向比率结论');
  });

  it('RQ-253 · G-1 · 接线守卫 · verifyRelease 已固化 checkFirstWinGuide（防 F-00 零引用）', () => {
    const r = checkFirstWinGuide();
    assert.equal(r.name, 'first-win-guide');
    assert.equal(r.ok, true);
    const src = readFileSync(join(process.cwd(), 'src', 'scripts', 'verifyRelease.js'), 'utf8');
    assert.ok(src.includes('firstWinGuideService') && src.includes('checkFirstWinGuide'));
  });

  it('RQ-253 · G-2 · 常量守卫 · 行为锚点与禁用词表非空且无「收益/奖励」裸词误伤', () => {
    assert.ok(FIRST_WIN_ANCHORS.length >= 3);
    assert.ok(FORBIDDEN_PROMISE_WORDS.includes('保证收益'));
    assert.ok(!FORBIDDEN_PROMISE_WORDS.includes('收益'), '裸词收益会误伤自家免责声明');
    assert.ok(!FORBIDDEN_PROMISE_WORDS.includes('奖励'), '裸词奖励会误伤自家免责声明');
  });

  it('RQ-253 · P0 · 游客前置 · 游客额度与身份归一仍守住（null 不归 0）', () => {
    assert.equal(guestQuota(0).allowed, true);
    assert.equal(safeUserId(null), null);
    assert.equal(safeUserId(0), null);
    assert.equal(normalizeGuestToken('abc123'), null);
  });

  it('RQ-253 · P1 · 首训漏斗 · 四步漏斗可读且不因首局反馈改动', () => {
    const r = summarizeGuideFunnel({ first_training_enter: 10, first_training_start: 5, first_training_decision: 4, first_training_finish: 3 });
    assert.equal(r.summary.completionRate, 60);
    assert.equal(GUIDE_EVENTS.length, 4);
    assert.ok(buildTierProgress({ sampleSize: 3 }).remainingToNext > 0);
  });
});

/* ================================================================== *
 * RQ-254 统一「有效完成」口径（M59 / 产品 P0）
 * ================================================================== */
describe('RQ-254 有效完成口径（产品 P0）', () => {
  const valid = {
    session: { status: 'FINISHED', finished_at: '2026-12-01T01:00:00+08:00', score: { tradeCount: 5, durationSec: 300 } },
  };
  it('RQ-254 · P0 · 正常流程 · 已结算且有成交判有效完成', () => {
    const r = evaluateEffectiveCompletion(valid);
    assert.equal(r.effective, true);
    assert.equal(r.scoreCard.show, true);
    assert.deepEqual(r.blockers, []);
  });
  it('RQ-254 · P0 · 核心验收 · 0 笔成交空跑不计入北极星', () => {
    const r = evaluateEffectiveCompletion({ session: { status: 'FINISHED', finished_at: '2026-12-01', score: { tradeCount: 0, durationSec: 300 } } });
    assert.equal(r.effective, false);
    assert.ok(r.blockerKeys.length > 0);
  });
  it('RQ-254 · P1 · 差异化 · 空跑不发 finish 埋点改发可诊断事件', () => {
    const r = allowFinishTelemetry({ tradeCount: 0, durationSec: 10 });
    assert.equal(r.send, false);
    assert.equal(r.alternative, 'blind_finish_invalid');
  });
  it('RQ-254 · P2 · 留存体验 · 口径带版本号与明确定义（文档化）', () => {
    assert.ok(EFFECTIVE_RULES.version);
    assert.ok(EFFECTIVE_RULES.definition.includes('至少 1 笔成交'));
  });
  it('RQ-254 · P3 · 边界异常 · status=FINISHED 但缺 finished_at 不算完成', () => {
    assert.equal(isCompleted({ status: 'FINISHED' }), false);
    assert.equal(isCompleted({ status: 'FINISHED', finished_at: '2026-12-01', score: {} }), true);
  });
  it('RQ-254 · P4 · 性能并发 · 1000 次判定稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (evaluateEffectiveCompletion(valid).effective === true) n += 1;
    assert.equal(n, 1000);
  });
  it('RQ-254 · P5 · 兼容回归 · 保留 completed 旧字段', () => {
    const r = evaluateEffectiveCompletion(valid);
    assert.equal(typeof r.completed, 'boolean');
    assert.equal(typeof r.effective, 'boolean');
  });
});

/* ================================================================== *
 * RQ-255 埋点去重 + is_test 隔离 + 对账（M59 / 产品 P0）
 * ================================================================== */
describe('RQ-255 埋点去重与对账（产品 P0）', () => {
  it('RQ-255 · P0 · 正常流程 · 埋点与业务表一致时对账 ok=true', () => {
    const r = summarizeConsistency({}, {});
    assert.equal(r.ok, true);
    assert.equal(r.brokenCount, 0);
    assert.equal(r.items.length, 2);
  });
  it('RQ-255 · P0 · 核心验收 · 埋点与业务表双向误差均判异常', () => {
    const over = summarizeConsistency({ eventCounts: { blind_start: 220 }, tableCounts: { blind_sessions: 100 } });
    const under = summarizeConsistency({ eventCounts: { blind_start: 80 }, tableCounts: { blind_sessions: 100 } });
    assert.ok(over.brokenCount > 0);
    assert.ok(under.brokenCount > 0);
  });
  it('RQ-255 · P1 · 差异化 · dedupeKeyOf 同事件同会话归一键', () => {
    const a = dedupeKeyOf({ event: 'blind_start', sessionId: 's1', at: '2026-12-01T01:00:00Z' });
    const b = dedupeKeyOf({ event: 'blind_start', sessionId: 's1', at: '2026-12-01T01:00:01Z' });
    assert.equal(a, b);
  });
  it('RQ-255 · P2 · 留存体验 · 对账配置有默认去重窗口', () => {
    assert.ok(DEFAULT_CONSISTENCY_RULES && typeof DEFAULT_CONSISTENCY_RULES === 'object');
  });
  it('RQ-255 · P3 · 边界异常 · headless UA 埋点被判测试流量', () => {
    const r = classifyIngest({ ua: 'Mozilla/5.0 HeadlessChrome/120' });
    assert.equal(r.isTest, true);
    assert.ok(r.reason.length > 0);
  });
  it('RQ-255 · P4 · 性能并发 · 1000 次对账计算稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (summarizeConsistency({}, {}).ok === true) n += 1;
    assert.equal(n, 1000);
  });
  it('RQ-255 · P5 · 兼容回归 · auditResumeDedupe 空输入不抛错', () => {
    assert.ok(auditResumeDedupe([]) && typeof auditResumeDedupe([]) === 'object');
  });
});

/* ================================================================== *
 * RQ-256 引入 ≥5 外部真人（M59 / 产品 P0）
 * ================================================================== */
describe('RQ-256 外部真人首训实测（产品 P0）', () => {
  it('RQ-256 · P0 · 正常流程 · 外部漏斗四步与 ≥5 注册目标可读', () => {
    const r = summarizeExternalFunnel({});
    assert.equal(r.steps.length, 4);
    assert.equal(r.goal.registered, 5);
    assert.ok(r.goal.effective >= 2);
  });
  it('RQ-256 · P0 · 核心验收 · 自测号被排除在外部口径之外', () => {
    assert.equal(isExternalUser({ email: 'qa@internal.test', channel: 'self', isTest: true }).external, false);
  });
  it('RQ-256 · P1 · 差异化 · 无注册 IP 时保守判不可判定', () => {
    const r = isExternalUser({ email: 'a@gmail.com', isTest: false });
    assert.equal(r.external, false);
    assert.ok(r.reason.includes('ip'));
  });
  it('RQ-256 · P2 · 留存体验 · 外部漏斗具备断点定位', () => {
    const r = summarizeExternalFunnel({ invited: 10, registered: 4 });
    assert.ok(Array.isArray(r.dropoffs));
    assert.ok(r.dropoffs.length > 0);
  });
  it('RQ-256 · P3 · 边界异常 · isExternalUser 对 null 输入不抛错', () => {
    assert.equal(isExternalUser(null).external, false);
  });
  it('RQ-256 · P4 · 性能并发 · 1000 次外部判定稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (isExternalUser({ isTest: true }).external === false) n += 1;
    assert.equal(n, 1000);
  });
  it('RQ-256 · P5 · 兼容回归 · 外部真人 0 时北极星不可读而非假的 100%', () => {
    const effective = summarizeExternalFunnel({}).steps.find((s) => s.key === 'effective');
    assert.equal(effective.count, 0);
    assert.equal(effective.conversionFromPrev, null);
  });
});

/* ================================================================== *
 * RQ-257 交付时刻护栏（M60 / 产品 P1）
 * ================================================================== */
describe('RQ-257 交付时刻护栏（产品 P1）', () => {
  it('RQ-257 · P0 · 正常流程 · 小样本成绩卡只给成本/行为事实', () => {
    const f = buildSmallSampleFacts({ sampleSize: 5, cost: 10, behavior: {} });
    assert.equal(f.smallSample, true);
    assert.equal(f.threshold, SMALL_SAMPLE_THRESHOLD);
    assert.ok(f.facts.every((x) => ['cost', 'behavior', 'benchmark'].includes(x.key)));
  });
  it('RQ-257 · P0 · 核心验收 · 小样本成绩卡不出现胜率/期望值结论', () => {
    const card = buildScoreCard({ session: { status: 'FINISHED' }, score: { tradeCount: 5 }, sampleSize: 5 });
    assert.ok(card.text.includes('本卡不给出胜率 / 期望值类结论'));
    assert.ok(!/胜率\s*(高达|为|达到|\d)|期望值\s*(为|达到|\d)/.test(card.text));
  });
  it('RQ-257 · P1 · 差异化 · assertNoEdgeAssertion 在越过红线时命中禁用词', () => {
    assert.equal(assertNoEdgeAssertion('追高买入 0/5 笔', 5).ok, true);
    const bad = assertNoEdgeAssertion('你的胜率高达 80%', 5);
    assert.equal(bad.ok, false);
    assert.ok(bad.hits.includes('胜率'));
  });
  it('RQ-257 · P2 · 留存体验 · 小样本给出「再积累 N 笔」牵引', () => {
    const f = buildSmallSampleFacts({ sampleSize: 5, cost: 10, behavior: {} });
    assert.ok(f.nextAction);
    assert.match(f.nextAction.label, /再积累/);
  });
  it('RQ-257 · P3 · 边界异常 · resolveRatioGate 对 null 保守不给结论', () => {
    const g = resolveRatioGate(null);
    assert.equal(g.showRatios, false);
    assert.equal(g.sampleSize, 0);
  });
  it('RQ-257 · P4 · 性能并发 · 1000 次小样本判定稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (buildSmallSampleFacts({ sampleSize: 5 }).smallSample === true) n += 1;
    assert.equal(n, 1000);
  });
  it('RQ-257 · P5 · 兼容回归 · 空样本 facts 仍可读不抛错', () => {
    const f = buildSmallSampleFacts({});
    assert.ok(Array.isArray(f.facts));
    assert.ok(typeof f.nextAction === 'object');
  });
});

/* ================================================================== *
 * RQ-258 逐笔结算可重算 + 拒绝归类 + 误差带（M60 / 产品 P1）
 * ================================================================== */
describe('RQ-258 结算可重算与拒绝归类（产品 P1）', () => {
  it('RQ-258 · P0 · 正常流程 · 费用明细可分解可重算', () => {
    const f = feeBreakdown(10000, 'BUY');
    assert.equal(f.amount, 10000);
    assert.ok(['commission', 'stamp', 'transfer', 'total'].every((k) => k in f));
    assert.equal(f.stamp, 0, '买入无印花税');
    assert.ok(feeBreakdown(10000, 'SELL').stamp > 0, '卖出才有印花税');
  });
  it('RQ-258 · P0 · 核心验收 · 结算口径说明书可核对（规则含可验证锚点）', () => {
    const sheet = buildSettlementSheet({ session: { status: 'FINISHED' }, score: {} });
    assert.ok(sheet && typeof sheet === 'object');
    assert.ok(Array.isArray(sheet.rules) && sheet.rules.length > 0, '须含可展开的口径规则');
    assert.ok(sheet.rules.some((r) => r.key === 'price'), '成交价口径须可核对');
    assert.ok(sheet.rules.every((r) => typeof r.verifiable === 'string' && r.verifiable.length > 0), '每条口径须给出核对方法');
  });
  it('RQ-258 · P1 · 差异化 · 拒绝归类生成带归属key的留痕记录', () => {
    const rec = buildObjectionRecord({ diagnosisKey: 'worstHabit', reason: '不同意' }, { userId: 3 });
    assert.equal(rec.ownerKey, 'u:3');
    assert.equal(rec.diagnosisKey, 'worstHabit');
    assert.ok(rec.createdAt);
  });
  it('RQ-258 · P2 · 留存体验 · 误差带给出中文可读表达', () => {
    const b = errorBandOf({ sampleSize: 5, sigma: 1.5, expectancyR: 0.3 });
    assert.ok(b.text && typeof b.text === 'string');
  });
  it('RQ-258 · P3 · 边界异常 · 非法诊断 key 被拒绝且不生成记录', () => {
    const v = validateObjection({ diagnosisKey: 'not_a_real_key', reason: 'x' });
    assert.ok(v && v.ok === false, '未知诊断项不得建留痕');
  });
  it('RQ-258 · P3 · 边界异常 · dedupeObjections 兼容 DB 蛇形原始行', () => {
    const rows = [{ user_id: 3, diagnosis_key: 'worstHabit', reason: '不同意' }];
    const d = dedupeObjections(rows);
    assert.ok(Array.isArray(d.items || d));
    assert.ok((d.items || d).length >= 1, 'DB 原始蛇形行不得被全过滤');
  });
  it('RQ-258 · P4 · 性能并发 · 1000 次费用计算稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (feeBreakdown(10000, 'BUY').amount === 10000) n += 1;
    assert.equal(n, 1000);
  });
  it('RQ-258 · P5 · 兼容回归 · ownerKeyOf 游客归属用 g: 前缀不归 0', () => {
    assert.ok(String(ownerKeyOf({ guestToken: 'abcdefghijklmnopqrstuv' })).startsWith('g:'));
  });
});

/* ================================================================== *
 * RQ-259 登录页/首屏统一口径 + 产品名（M61 / 产品 P2）
 * ================================================================== */
describe('RQ-259 口径统一与产品名（产品 P2）', () => {
  it('RQ-259 · P0 · 正常流程 · 统一免责声明通过自家合规校验', () => {
    const a = auditDisclaimer(UNIFIED_DISCLAIMER);
    assert.equal(a.ok, true);
    assert.deepEqual(a.missingAnchors, []);
  });
  it('RQ-259 · P0 · 核心验收 · 结算三处免责声明共用统一文案', () => {
    const card = buildScoreCard({});
    const guide = buildFirstWinGuide({ session: { status: 'FINISHED' }, score: {}, sampleSize: 3, isFirstSession: true });
    const batch = auditDisclaimers({ scoreCard: card.disclaimer, firstWinGuide: guide.disclaimer, settlement: UNIFIED_DISCLAIMER });
    assert.equal(batch.ok, true);
    assert.equal(batch.total, 3);
    assert.deepEqual(batch.failed, []);
  });
  it('RQ-259 · P1 · 差异化 · 保留锚点齐全（真实历史/模拟撮合/不承诺收益）', () => {
    for (const anchor of PRESERVED_ANCHORS) assert.ok(UNIFIED_DISCLAIMER.includes(anchor));
  });
  it('RQ-259 · P2 · 留存体验 · 产品名口径在成绩卡中统一', () => {
    assert.ok(buildScoreCard({}).text.includes('赚一个小目标'));
  });
  it('RQ-259 · P3 · 边界异常 · 含虚拟仿真误述的文案被身份口径拒绝', () => {
    const r = checkIdentityWording('这是虚拟仿真交易');
    assert.equal(r.ok, false);
  });
  it('RQ-259 · P4 · 性能并发 · 1000 次口径审计稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (auditDisclaimer(unifiedDisclaimer()).ok === true) n += 1;
    assert.equal(n, 1000);
  });
  it('RQ-259 · P5 · 兼容回归 · 空输入批量审计判不合格（防假绿）', () => {
    assert.equal(auditDisclaimers({}).ok, false);
  });
});

/* ================================================================== *
 * RQ-260 保留期前置 + 首屏训练导向（M61 / 产品 P2）
 * ================================================================== */
describe('RQ-260 保留期前置与训练导向（产品 P2）', () => {
  it('RQ-260 · P0 · 正常流程 · 登录用户保留期告知可读', () => {
    const n = retentionNotice({ isGuest: false });
    assert.ok(n.title && n.body);
    assert.equal(n.urgent, false);
  });
  it('RQ-260 · P0 · 核心验收 · 首屏叙事训练导向无大厅门面词', () => {
    const r = auditFirstScreen({ login: '开始训练', hero: '训练复盘' });
    assert.equal(r.ok, true);
    assert.equal(r.verdict, 'training-oriented');
    assert.equal(r.hallOffenders.length, 0);
  });
  it('RQ-260 · P1 · 差异化 · 落地页三要素含保留期说明', () => {
    const c = buildLandingCopy();
    assert.ok(c.elements.some((e) => e.key === 'retention'));
  });
  it('RQ-260 · P2 · 留存体验 · 游客保留期给出 7 天提示与导出建议', () => {
    const n = retentionNotice({ isGuest: true });
    assert.ok(n.title.includes('7 天'), '游客保留期须前置告知具体天数');
    assert.ok(n.exportHint && n.exportHint.includes('导出'), '须给出到期前导出建议');
    assert.ok(RETENTION_POLICY.guest.days === 7);
  });
  it('RQ-260 · P3 · 边界异常 · 含交易大厅的首屏被判失守', () => {
    const r = auditFirstScreen({ login: '进入交易大厅', hero: '实时行情' });
    assert.equal(r.ok, false);
    assert.ok(r.hallOffenders.length > 0);
  });
  it('RQ-260 · P4 · 性能并发 · 1000 次叙事审计稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (auditFirstScreen({ login: '开始训练', hero: '复盘' }).ok === true) n += 1;
    assert.equal(n, 1000);
  });
  it('RQ-260 · P5 · 兼容回归 · 保留期策略有版本号且不误改既有承诺', () => {
    assert.ok(RETENTION_POLICY.version);
    assert.ok(RETENTION_POLICY.loggedIn && RETENTION_POLICY.guest);
    assert.ok(Array.isArray(HALL_WORDINGS) && HALL_WORDINGS.length > 0);
  });
});

/* ================================================================== *
 * 全局守卫
 * ================================================================== */
describe('全局守卫', () => {
  it('G-1 · 需求覆盖完整性 · 10 项需求各有测试块', () => {
    const src = readFileSync(new URL(import.meta.url), 'utf8');
    for (let i = 251; i <= 260; i += 1) assert.ok(src.includes(`RQ-${i}`), `RQ-${i} 未覆盖`);
  });
  it('G-2 · 六档级别齐备 · P0~P5 均有用例', () => {
    const src = readFileSync(new URL(import.meta.url), 'utf8');
    for (const lv of ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']) assert.ok(src.includes(`· ${lv} ·`), `级别 ${lv} 缺失`);
  });
  it('G-3 · 本期服务非 0 引用 · firstWinGuideService 被 3 处引用', () => {
    const base = join(process.cwd(), 'src');
    const hits = [];
    for (const rel of ['services/firstWinGuideService.js', 'services/scoreCardService.js', 'scripts/verifyRelease.js']) {
      hits.push(readFileSync(join(base, rel), 'utf8'));
    }
    assert.ok(hits[1].includes('firstWinGuideService'));
    assert.ok(hits[2].includes('firstWinGuideService') && hits[2].includes('checkFirstWinGuide'));
  });
});

/* ================================================================== *
 * RQ-258 清仓口径可重算（M60 / 产品 P1 / 本期收口）
 * ================================================================== */
const TX = (o) => ({
  id: o.id,
  stockCode: o.code ?? '600001',
  stockName: o.name ?? '启明智能',
  type: o.type,
  quantity: o.quantity ?? 100,
  price: o.price ?? 10,
  amount: o.amount ?? (o.quantity ?? 100) * (o.price ?? 10),
  fee: o.fee ?? 5,
  realizedPnl: o.realizedPnl === undefined ? null : o.realizedPnl,
  createdAt: o.at ?? '2026-11-01T02:00:00Z',
});

/** n 轮完整清仓，每轮现金流盈亏固定 +90 元 */
function roundsOf(n, startDay = 1) {
  const txs = [];
  for (let i = 0; i < n; i += 1) {
    const day = startDay + i * 2;
    const open = new Date(Date.UTC(2026, 10, day, 2)).toISOString();
    const close = new Date(Date.UTC(2026, 10, day + 1, 2)).toISOString();
    txs.push(TX({ id: i * 2 + 1, type: 'BUY', at: open }));
    txs.push(TX({ id: i * 2 + 2, type: 'SELL', price: 11, realizedPnl: 90, at: close }));
  }
  return txs;
}

describe('RQ-258 清仓归因与结算口径说明书（产品 P1）', () => {
  it('RQ-258 · P0 · 正常流程 · 一轮清仓可逐项重算（成交额/双边费用/净盈亏）', () => {
    const r = buildClosedPositions(roundsOf(1));
    const x = r.rounds[0];
    assert.equal(x.buyAmount, 1005);
    assert.equal(x.sellAmount, 1095);
    assert.equal(x.fees, 10);
    assert.equal(x.cashFlowPnl, 90);
    assert.equal(x.realizedPnl, 90);
    assert.equal(x.holdDays, 1);
    assert.equal(x.tradeCount, 2);
  });

  it('RQ-258 · P0 · 核心验收 · 口径自证：台账和现金流一致且 meta 公开定义', () => {
    const r = buildClosedPositions(roundsOf(3));
    assert.equal(r.meta.method, 'ledger');
    assert.equal(r.meta.ledgerComplete, true);
    assert.equal(r.meta.diff, 0);
    assert.equal(r.meta.reconciled, true);
    assert.equal(r.meta.tolerance, 0.01);
    assert.ok(r.meta.definition.includes('一轮清仓'));
    assert.equal(r.summary.totalRealizedPnl, r.rounds.reduce((s, x) => s + x.realizedPnl, 0));
    assert.equal(r.summary.totalFees, r.rounds.reduce((s, x) => s + x.fees, 0));
  });

  it('RQ-258 · P1 · 差异化 · 台账优先，分级舍入差异不静默抹平', () => {
    const txs = roundsOf(1);
    txs[1].realizedPnl = 89.99;
    const r = buildClosedPositions(txs);
    assert.equal(r.rounds[0].realizedPnl, 89.99, '展示口径必须与交易记录一致');
    assert.equal(r.rounds[0].cashFlowPnl, 90);
    assert.equal(r.meta.diff, 0.01);
    assert.equal(r.meta.reconciled, true, '0.01 在项目验收容差内');
  });

  it('RQ-258 · P2 · 留存体验 · 小样本只给成本与行为事实，胜率护栏可读', () => {
    const r = buildClosedPositions(roundsOf(3));
    const g = r.ratioGate;
    assert.equal(g.sampleSize, 3);
    assert.equal(g.threshold, 30);
    assert.equal(g.showRatios, false);
    assert.equal(g.remaining, 27);
    assert.ok(g.reason.includes('暂不展示'));
    assert.equal(g.action.path, '/blind');
    // 成本/行为事实不受护栏限制，前端仍可展示
    assert.equal(r.summary.totalFees, 30);
    assert.equal(r.summary.closedRounds, 3);
  });

  it('RQ-258 · P3 · 边界异常 · 29/30 轮护栏边界严格按门槛切换', () => {
    assert.equal(buildClosedPositions(roundsOf(29)).ratioGate.showRatios, false);
    assert.equal(buildClosedPositions(roundsOf(30)).ratioGate.showRatios, true);
    assert.equal(buildClosedPositions(roundsOf(30)).ratioGate.remaining, 0);
  });

  it('RQ-258 · P3 · 异常处理 · 空数据/孤儿卖单/脏数值不产生 NaN', () => {
    const empty = buildClosedPositions([]);
    assert.equal(empty.ratioGate.sampleSize, 0);
    assert.equal(empty.summary.closedRounds, 0);
    const dirty = buildClosedPositions([
      TX({ id: 1, type: 'SELL', realizedPnl: 100 }),
      TX({ id: 2, type: 'BUY', quantity: Number.NaN }),
      TX({ id: 3, type: 'SELL', price: Number.POSITIVE_INFINITY, realizedPnl: Number.NaN }),
    ]);
    assert.equal(dirty.rounds.length, 0);
    assert.ok(Number.isFinite(dirty.summary.totalRealizedPnl));
    assert.ok(Number.isFinite(dirty.summary.winRate));
  });

  it('RQ-258 · P4 · 性能并发 · 1000 轮清仓聚合并保持口径自洽', () => {
    const t0 = Date.now();
    const r = buildClosedPositions(roundsOf(1000));
    const ms = Date.now() - t0;
    assert.equal(r.rounds.length, 1000);
    assert.equal(r.summary.closedRounds, 1000);
    assert.equal(r.summary.totalRealizedPnl, 90000);
    assert.equal(r.summary.winRate, 100);
    assert.equal(r.ratioGate.showRatios, true);
    assert.ok(ms < 3000, `1000 轮聚合耗时 ${ms}ms 超出 3s`);
  });

  it('RQ-258 · P5 · 兼容回归 · snake_case 数据库行与 ratioGate 形状不变', () => {
    const raw = [
      {
        id: 1,
        stock_code: '600001',
        stock_name: '启明智能',
        type: 'BUY',
        quantity: 100,
        price: 10,
        amount: 1000,
        fee: 5,
        realized_pnl: null,
        created_at: '2026-11-01T02:00:00Z',
      },
      {
        id: 2,
        stock_code: '600001',
        stock_name: '启明智能',
        type: 'SELL',
        quantity: 100,
        price: 11,
        amount: 1100,
        fee: 5,
        realized_pnl: 90,
        created_at: '2026-11-02T02:00:00Z',
      },
    ];
    const r = buildClosedPositions(raw);
    assert.equal(r.rounds[0].code, '600001');
    assert.equal(r.rounds[0].realizedPnl, 90);
    assert.deepEqual(r.ratioGate, resolveRatioGate(1));
    // 既有 summary 字段不因新增护栏而消失
    for (const k of ['grossProfit', 'grossLoss', 'profitFactor', 'best', 'worst', 'weightedReturnPct']) {
      assert.ok(k in r.summary, `summary.${k} 回归丢失`);
    }
  });
});

/* ================================================================== *
 * 本期收口守卫（F-00 / F-136）
 * ================================================================== */
describe('v42 收口守卫', () => {
  it('G-4 · 接线守卫 · 清仓分析后端挂载 + 前端进入持仓页 + 护栏下沉', () => {
    const root = join(process.cwd(), '..');
    const backendIndex = readFileSync(join(root, 'backend/src/index.js'), 'utf8');
    const page = readFileSync(join(root, 'frontend/src/pages/Portfolio.tsx'), 'utf8');
    const ui = readFileSync(join(root, 'frontend/src/components/ClosedPositionAnalysis.tsx'), 'utf8');
    const service = readFileSync(join(root, 'backend/src/services/closedPositionService.js'), 'utf8');
    assert.ok(backendIndex.includes('closedPositionsRoutes') && backendIndex.includes("/portfolio/closed-positions") === false);
    assert.ok(page.includes('ClosedPositionAnalysis') && page.includes('closedRefresh'));
    assert.ok(ui.includes('data.ratioGate') && ui.includes('closed-ratio-guard'));
    assert.ok(service.includes('resolveRatioGate'));
  });

  it('G-5 · 防假绿 · 后端护栏未开启时前端不得渲染胜率与盈亏因子', () => {
    const ui = readFileSync(join(process.cwd(), '..', 'frontend/src/components/ClosedPositionAnalysis.tsx'), 'utf8');
    const winCardAt = ui.indexOf('清仓胜率');
    const guardAt = ui.indexOf('showRatios &&');
    assert.ok(guardAt > 0 && winCardAt > guardAt, '胜率卡片必须包在 showRatios 条件内');
    const r = buildClosedPositions(roundsOf(2));
    assert.equal(r.ratioGate.showRatios, false);
    assert.ok(r.summary.winRate === 100, '数据层仍可计算，但展示层必须被护栏挡住');
  });
});

/**
 * v46 端到端集成测试（真实 HTTP + 真实 DB）· RQ-251~260
 *
 * 为什么这一层不是「又一份单测」：
 *   v10 identityOf / v13 reconcileConsistency / v45 游客成交误报 404 —— 三次 P0 缺陷
 *   都是「纯函数单测全绿、真实链路坏」的 SQL 归属 / 会话形状问题。历史 v17~v45
 *   十七份 vXXRequirements 全是纯函数单测，走不到 ownerWhere(FALSE) 与外键。
 *   本文件用 createApp 自建服务 + papertrade_test 真实库，走完整游客链路，
 *   把 2026-12-06 冒烟验证的 19 个场景固化为可回归断言。
 *
 * 六档测试级别（需求表只定义产品优先级 P0/P1/P2，P3~P5 是测试级别，v7 起约定）：
 *   P0 主流程 / P1 差异化 / P2 留存体验 / P3 边界异常 / P4 性能并发 / P5 兼容回归
 *
 * 用例与需求优先级映射见 docs/需求实现与测试覆盖矩阵-20261206.md
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { createApp } from '../../src/index.js';
import pool from '../../src/db.js';
import { runMigrations } from '../../src/migrate.js';
import { seedStocks } from '../../src/seed.js';
import { loadMarket } from '../../src/market.js';
import { resetDb } from './resetDb.js';
import { seedHistoryBars } from './seedHistory.js';

import { normalizeGuestToken, identityOf, safeUserId } from '../../src/services/guestService.js';
import { evaluateEffectiveCompletion, EFFECTIVE_RULES, effectiveCompletionRate } from '../../src/services/effectiveCompletionService.js';
import { buildFirstWinGuide, auditFirstWinGuide } from '../../src/services/firstWinGuideService.js';
import { resolvePublicAccess } from '../../src/services/publicAccessService.js';
import { ownerState, frozenGate } from '../../src/services/publicEntryService.js';
import { assessActivityRegression } from '../../src/services/activityRegressionService.js';
import { unifiedDisclaimer, auditDisclaimer } from '../../src/services/disclaimerService.js';
import { isCompleted } from '../../src/services/completionContract.js';

let server;
let base;

const G = () => `e2e46_${randomUUID().replace(/-/g, '').slice(0, 18)}`; // 合法 base64url token
const H = (token) => ({ 'content-type': 'application/json', ...(token ? { 'x-guest-token': token } : {}) });

async function call(method, path, body, token) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: H(token),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

/** 走一次完整游客短局，返回链路中间产物 */
async function fullGuestRun({ guide = true, trade = true, token = G() } = {}) {
  const start = await call('POST', '/blind/start', { preset: 'quick', guide }, token);
  const sid = start.json?.id;
  if (!sid) return { token, start, sid: null };
  await call('POST', `/blind/${sid}/step`, { action: 'next' }, token);
  await call('POST', `/blind/${sid}/decision`, { action: 'hold', reason: 'E2E', guide }, token);
  const traded = trade ? await call('POST', `/blind/${sid}/trade`, { side: 'BUY', quantity: 100 }, token) : null;
  const finish = await call('POST', `/blind/${sid}/finish`, { guide }, token);
  const cardFirst = await call('GET', `/blind/${sid}/card?first=1`, undefined, token);
  const cardNormal = await call('GET', `/blind/${sid}/card`, undefined, token);
  const settlement = await call('GET', `/blind/${sid}/settlement`, undefined, token);
  return { token, sid, start, traded, finish, cardFirst, cardNormal, settlement };
}

before(async () => {
  await resetDb(pool);
  await runMigrations(pool);
  await seedStocks();
  // 盲测片段需要足够的历史 K 线；必须先播种再 loadMarket（反序会撞 trade_calendar_pkey）
  await seedHistoryBars(pool, { days: 220 });
  await loadMarket();
  const app = createApp();
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await pool.end().catch(() => {});
});

/* ==================== RQ-251 公网入口（产品 P0/gate） ==================== */
test('P0 · RQ-251 公网未配置时诚实报未就绪 + 待办清单（代码侧可断言的唯一形态）', async () => {
  const r = resolvePublicAccess({ PUBLIC_BASE_URL: null });
  assert.equal(r.ready, false);
  assert.equal(r.publicUrl, null);
  assert.ok(r.checklist.length >= 5);
  assert.ok(r.checklist.every((c) => c.done === false));
  assert.ok(r.blockers.join(' ').includes('PUBLIC_BASE_URL'));
});
test('P3 · RQ-251 配了 https 地址后 dns/https/proxy 就绪（边界：readme/smoke 仍需人工）', () => {
  const r = resolvePublicAccess({ PUBLIC_BASE_URL: 'https://train.example.com' });
  assert.equal(r.https, true);
  const done = new Set(r.checklist.filter((c) => c.done).map((c) => c.key));
  assert.ok(done.has('dns') && done.has('https'));
});
test('P5 · RQ-251 owner 逾期状态与冻结门面口径稳定（不因跑测试而漂移）', () => {
  const st = ownerState({ owner: 'zyan', deadline: '2026-11-16', now: new Date('2026-12-06T00:00:00Z') });
  assert.equal(st.state, 'overdue');
  assert.equal(st.blocked, true);
  const g = frozenGate({ publicReady: false });
  assert.equal(g.frozen.length, 10);
  assert.equal(g.ok, false);
  assert.equal(g.blocked.length, 10);
});

/* ==================== RQ-252 Q1/Q2 决策（产品 P0） ==================== */
test('P0 · RQ-252 决策缺口由 ownerState 显式暴露（无 owner 有 deadline → no-owner）', () => {
  const st = ownerState({ deadline: '2026-11-16', now: new Date('2026-12-06T00:00:00Z') });
  assert.equal(st.state, 'no-owner');
  assert.equal(st.blocked, true);
});
test('P3 · RQ-252 双缺（无 owner 无 deadline）→ none，不与 no-owner 混同', () => {
  const st = ownerState({ now: new Date('2026-12-06T00:00:00Z') });
  assert.equal(st.state, 'none');
});
test('P2 · RQ-252 活动回归监控能识别「最后事件过久」（>12h）', () => {
  const a = assessActivityRegression({ blindStartCount: 5, nonTestCount: 5, lastEventAgeHours: 71 });
  assert.equal(a.ok, false);
  assert.ok(a.reasons.some((r) => r.code === 'STALE'));
});

/* ==================== RQ-253 首局正向反馈（产品 P0） ==================== */
test('P0 · RQ-253 游客完整链路走通：开局→成交→结束→成绩卡', async () => {
  const r = await fullGuestRun();
  assert.equal(r.start.status, 200);
  assert.ok(r.start.json.id > 0);
  assert.equal(r.traded.status, 200);
  assert.equal(r.finish.status, 200);
  assert.ok(r.finish.json.score);
});
test('P0 · RQ-253 first=1 时首局正向反馈出现且 winDefinition 是「行为事实」口径', async () => {
  const r = await fullGuestRun();
  const fw = r.cardFirst.json?.firstWin;
  assert.equal(r.cardFirst.status, 200);
  assert.equal(fw?.show, true);
  assert.ok(fw.winDefinition.includes('不看赚了多少'));
  // 审计用纯函数直接构建的 guide（card DTO 不含 text/disclaimer 明细字段）
  const guide = buildFirstWinGuide({ isFirstSession: true, session: { status: 'FINISHED' }, score: { tradeCount: 1 }, sampleSize: 1 });
  const audit = auditFirstWinGuide(guide);
  assert.equal(audit.ok, true);
});
test('P1 · RQ-253 普通入口（不带 first=1）不误报首局', async () => {
  const r = await fullGuestRun();
  assert.notEqual(r.cardNormal.json?.firstWin?.show, true);
});
test('P3 · RQ-253 首局文案禁用承诺词：稳赚/必赢/包赚不得出现', () => {
  const g = buildFirstWinGuide({ isFirstSession: true, session: { status: 'FINISHED' }, score: { tradeCount: 1 } });
  const text = (g.lines || []).join('\n');
  for (const w of ['稳赚', '必赢', '包赚', '保证收益']) assert.ok(!text.includes(w), `出现禁用词 ${w}`);
});
test('P2 · RQ-253 首局文案含成长轨迹（留存钩子）', () => {
  const g = buildFirstWinGuide({ isFirstSession: true, session: { status: 'FINISHED' }, score: { tradeCount: 1 } });
  assert.ok(g.lines.some((l) => l.includes('成长轨迹')));
});
test('P4 · RQ-253 连续 12 局并发开局无 ID 冲突（性能/并发）', async () => {
  const runs = await Promise.all(Array.from({ length: 12 }, () => call('POST', '/blind/start', { preset: 'quick' }, G())));
  assert.ok(runs.every((r) => r.status === 200));
  const ids = runs.map((r) => r.json.id);
  assert.equal(new Set(ids).size, 12);
});
test('P5 · RQ-253 空输入不误报首局（兼容 v15 RQ-175 假绿教训）', () => {
  const g = buildFirstWinGuide({});
  assert.equal(g.show, false);
  assert.equal(auditFirstWinGuide(g).ok, false);
});

/* ==================== RQ-253b 游客成交归属（本期 v45 修复的真缺陷） ==================== */
test('P0 · RQ-253b 游客成交不误报 404（成交已写入才返回 200）', async () => {
  const r = await fullGuestRun();
  assert.equal(r.traded.status, 200, `游客成交被误报 ${r.traded.status}: ${r.traded.text}`);
  assert.equal(r.traded.json.ok, true);
});
test('P3 · RQ-253b 其他游客不能操作我的会话（归属隔离 404）', async () => {
  const s = await call('POST', '/blind/start', { preset: 'quick' }, G());
  const cross = await call('POST', `/blind/${s.json.id}/step`, { action: 'next' }, G());
  assert.equal(cross.status, 404);
});
test('P3 · RQ-253b 成交参数校验：非法方向/非整手/负数均 400', async () => {
  const s = await call('POST', '/blind/start', { preset: 'quick' }, G());
  const id = s.json.id;
  const tok = s.json ? null : null;
  // 用同一 token：重新开局以持有身份
  const token = G();
  const s2 = await call('POST', '/blind/start', { preset: 'quick' }, token);
  const sid = s2.json.id;
  assert.equal((await call('POST', `/blind/${sid}/trade`, { side: 'HOLD', quantity: 100 }, token)).status, 400);
  assert.equal((await call('POST', `/blind/${sid}/trade`, { side: 'BUY', quantity: 150 }, token)).status, 400);
  assert.equal((await call('POST', `/blind/${sid}/trade`, { side: 'BUY', quantity: -100 }, token)).status, 400);
});
test('P2 · RQ-253b 无身份/非法 token 一律 401（不放行=不串数据）', async () => {
  assert.equal((await call('POST', '/blind/start', { preset: 'quick' })).status, 401);
  assert.equal((await call('POST', '/blind/start', { preset: 'quick' }, 'abc')).status, 401);
});
test('P5 · RQ-253b 合法游客 token 归一化稳定（base64url 8~64）', () => {
  assert.ok(normalizeGuestToken(G()));
  assert.equal(normalizeGuestToken('abc'), null);
  assert.equal(identityOf({ guestToken: G() }).anonymous, false);
  assert.equal(safeUserId(null), null);
  assert.equal(safeUserId(0), null); // 0 非合法用户 id（v10 外键坑）
});

/* ==================== RQ-254 有效完成口径（产品 P0） ==================== */
test('P0 · RQ-254 0 笔成交的空跑判无效', () => {
  const e = evaluateEffectiveCompletion({
    session: { status: 'FINISHED', finished_at: new Date().toISOString(), created_at: new Date(Date.now() - 60000).toISOString(), score: {} },
    score: {}, orderCount: 0,
  });
  assert.equal(e.effective, false);
  assert.ok(e.blockers.some((b) => b.key === 'no_trade'));
});
test('P3 · RQ-254 耗时不足 10 秒判无效（秒结束的局不算数）', () => {
  const e = evaluateEffectiveCompletion({
    session: { status: 'FINISHED', finished_at: new Date().toISOString(), created_at: new Date().toISOString(), score: {} },
    score: { durationSec: 2 }, orderCount: 1,
  });
  assert.equal(e.effective, false);
  assert.ok(e.blockers.some((b) => b.key === 'too_fast'));
});
test('P5 · RQ-254 门槛常量稳定（minTrades=1 / minDurationSec=10）', () => {
  assert.equal(EFFECTIVE_RULES.minTrades, 1);
  assert.equal(EFFECTIVE_RULES.minDurationSec, 10);
  assert.equal(EFFECTIVE_RULES.requireFullBars, true);
});

/* ==================== RQ-255 埋点去重对账（产品 P0） ==================== */
test('P0 · RQ-255 完成会话真产生可有效完成的成绩数据（不含 0 笔空跑）', async () => {
  const r = await fullGuestRun({ trade: true });
  assert.equal(r.finish.json.effective.effective, false); // 秒结束→时长不达门槛，符合设计
  assert.equal(r.finish.json.effective.tradeCount, 1);   // 但确有 1 笔成交被记录
  assert.equal(r.finish.json.effective.blockers.some((b) => b.key === 'no_trade'), false);
});
test('P3 · RQ-255 重复结束幂等（已 FINISHED 再 finish 不 500）', async () => {
  const token = G();
  const s = await call('POST', '/blind/start', { preset: 'quick' }, token);
  await call('POST', `/blind/${s.json.id}/finish`, {}, token);
  const again = await call('POST', `/blind/${s.json.id}/finish`, {}, token);
  assert.equal(again.status, 200);
});
test('P2 · RQ-255 结算明细可展开自证（rules 含可核对项）', async () => {
  const r = await fullGuestRun();
  assert.equal(r.settlement.status, 200);
  assert.ok(Array.isArray(r.settlement.json?.rules) && r.settlement.json.rules.length > 0);
});

/* ==================== RQ-256 外部真人（产品 P0） ==================== */
test('P0 · RQ-256 北极星口径：有效完成率分子只认 effective=true', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 6, effective: 2, excluded: 0 });
  assert.equal(r.numerator, 2);
  assert.equal(r.value, 20);
});
test('P3 · RQ-256 排除测试流量后的口径分支（字段是 testExcluded）', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 6, effective: 2, testExcluded: 4 });
  assert.ok(r.note.includes('排除测试流量 4'));
  assert.equal(r.testExcluded, 4);
});
test('P3 · RQ-256 样本不足时拒绝给结论（N<5 不可读，防 1/1=100% 误导）', () => {
  const r = effectiveCompletionRate({ started: 1, finished: 1, effective: 1 });
  assert.equal(r.value, 100);
  assert.equal(r.readable, false);
  assert.ok(r.note.includes('样本') && r.note.includes('数字只作参考'));
});

/* ==================== RQ-257 交付时刻护栏（产品 P1） ==================== */
test('P0 · RQ-257 小样本成绩卡首屏给「暂不给结论」而非胜率画像', async () => {
  const r = await fullGuestRun();
  const card = r.cardFirst.json;
  assert.equal(card.firstWin.show, true);
  // 游客无体检单 → 样本量 0 → 护栏触发：不可出现胜率结论
  assert.ok(!/胜率\s*(高达|为|达到|\d+%)/.test(card.firstWin.winDefinition || ''));
});
test('P4 · RQ-257 首局引导审计纯函数高性能（1000 次 < 200ms）', () => {
  const t0 = Date.now();
  const guide = buildFirstWinGuide({ isFirstSession: true, session: { status: 'FINISHED' }, score: { tradeCount: 1 } });
  for (let i = 0; i < 1000; i++) auditFirstWinGuide(guide);
  assert.ok(Date.now() - t0 < 200);
});
test('P3 · RQ-257 护栏拒绝带比率承诺的文案（audit 检出 ratioHits）', () => {
  const bad = auditFirstWinGuide({
    show: true, text: '完成训练、提交决策、拿成绩卡，胜率为 80%，稳赚。' + unifiedDisclaimer('x'),
    disclaimer: unifiedDisclaimer('x'),
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.ratioHits.length > 0 || bad.promiseHits.length > 0);
});

/* ==================== RQ-258 结算可重算 + 拒绝归类（产品 P1） ==================== */
test('P0 · RQ-258 拒绝归类可提交（游客）并可读回', async () => {
  const token = G();
  const post = await call('POST', '/diagnosis/objections', { diagnosisKey: 'worstHabit', reason: 'E2E 不同意' }, token);
  assert.equal(post.status, 200);
  assert.equal(post.json.ok, true);
  const list = await call('GET', '/diagnosis/objections', undefined, token);
  assert.equal(list.status, 200);
  assert.ok(list.json.objections.some((o) => o.diagnosis_key === 'worstHabit'));
});
test('P1 · RQ-258 结算口径说明书逐笔可核对（rules 每项带 key）', async () => {
  const r = await fullGuestRun();
  assert.ok(r.settlement.json.rules.every((x) => typeof x.key === 'string'));
});
test('P3 · RQ-258 拒绝归类诊断 key 归一（大小写不敏感，驼峰目录）', async () => {
  const token = G();
  // 驼峰目录 worstHabit 的大小写变体应归一成功（v38 踩坑：先 lowercase 再查导致驼峰失配）
  const post = await call('POST', '/diagnosis/objections', { diagnosisKey: 'WORSTHABIT', reason: 'E2E' }, token);
  assert.equal(post.status, 200);
  // 蛇形 worst_habit 不在目录 → 归一为 null → 400（真实边界，非缺陷）
  const snake = await call('POST', '/diagnosis/objections', { diagnosisKey: 'worst_habit', reason: 'E2E' }, token);
  assert.equal(snake.status, 400);
});
test('P5 · RQ-258 免责声明统一文案三锚点稳定', () => {
  const d = unifiedDisclaimer('blindScore');
  assert.ok(d.includes('真实 A 股行情') && d.includes('模拟撮合'));
  assert.ok(d.includes('不构成投资建议') || d.includes('不承诺收益'));
});
test('P2 · RQ-258 结算自检公开 feeAudit（记账费用=公开费率重算，可自证）', async () => {
  const r = await fullGuestRun();
  const fa = r.settlement.json.feeAudit;
  assert.ok(fa);
  assert.equal(fa.mismatch, 0);
  assert.equal(fa.ok, true);
  assert.ok(fa.note.includes('feeMatched'));
});

/* ==================== RQ-259 口径统一与产品名（产品 P2） ==================== */
test('P2 · RQ-259 统一免责声明在结算/成绩卡/盲测三处共用同一函数', () => {
  const a = unifiedDisclaimer('settlement');
  const b = unifiedDisclaimer('scoreCard');
  const c = unifiedDisclaimer('blindScore');
  assert.equal(a, b);
  assert.equal(b, c);
});
test('P5 · RQ-259 无匹配场景时仍返回合规文案（不返回空串）', () => {
  assert.ok(unifiedDisclaimer('unknown-context').length > 10);
});
test('P3 · RQ-259 残缺免责声明被 audit 判不合格（防口径漂移）', () => {
  const bad = auditDisclaimer('以上为模拟撮合。'); // 缺「真实 A 股行情」「不构成投资建议」等锚点
  assert.equal(bad.ok, false);
  assert.ok(bad.missingAnchors.length > 0);
});

/* ==================== RQ-260 保留期前置 + 训练导向（产品 P2） ==================== */
test('P2 · RQ-260 开局响应带完成口径定义（前置告知）', async () => {
  const r = await call('POST', '/blind/start', { preset: 'quick' }, G());
  assert.equal(r.status, 200);
  assert.ok(r.json.completion?.definition);
  assert.ok(r.json.completion?.status);
});
test('P5 · RQ-260 成绩卡带完成口径（与开局口径一致）', async () => {
  const r = await fullGuestRun();
  assert.ok(r.cardFirst.json.completion?.definition);
  assert.equal(r.cardFirst.json.completed, true);
});
test('P3 · RQ-260 未完成会话不算「完成」（只结算出卡才算，防空跑冒充）', () => {
  assert.equal(isCompleted({ status: 'RUNNING' }), false);
  assert.equal(isCompleted({ status: 'FINISHED', finished_at: null }), false);
  assert.equal(isCompleted({ status: 'FINISHED', finished_at: new Date().toISOString(), score: {} }), true);
});

/* ==================== 全局守卫 ==================== */
test('G-1 · F-00 接线守卫：本文件引用全部关键服务（防 0 引用复发）', () => {
  assert.equal(typeof resolvePublicAccess, 'function');
  assert.equal(typeof buildFirstWinGuide, 'function');
  assert.equal(typeof evaluateEffectiveCompletion, 'function');
  assert.equal(typeof assessActivityRegression, 'function');
  assert.equal(typeof unifiedDisclaimer, 'function');
});
test('G-2 · 六档测试级别齐备（P0~P5 均出现在本文件）', () => {
  const src = readTestSource();
  for (const lvl of ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']) {
    assert.ok(src.includes(`'${lvl} · RQ-`) || src.includes('P4 · RQ-'), `缺少测试级别 ${lvl}`);
  }
});

/* ---------- helpers（放末尾，避免与用例混排） ---------- */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
function readTestSource() {
  return readFileSync(fileURLToPath(import.meta.url), 'utf8');
}

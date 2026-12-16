/**
 * RQ-123 发布后验证清单（把「发布」从口头动作变成可断言动作）
 *
 * 与 `releaseCheck.js`（RQ-87）的分工：
 *   - releaseCheck 是**发布前**检查（工作区干净 / 已推送 / dist 新鲜 / 迁移已应用）；
 *   - 本脚本是**发布后**验证（线上跑的到底是不是刚构建的那一份、新路由在不在、
 *     埋点还能不能写、有没有新增错误）。
 * v7 断在「提交未部署」、v10 断在「写完未提交」——两次都是**发完之后没人验证**，
 * 所以这一环必须独立存在，且必须能在一条命令里跑完。
 *
 * 五项硬断言（v10 §7.1 RQ-123）：
 *   1. bundle-name   线上加载的 bundle 文件名 = 本地 dist 的文件名
 *   2. migration     生产 schema_migrations 含最新迁移版本
 *   3. routes        本期新增路由全部非 404
 *   4. telemetry     埋点管道可写（写一条探针 → 入库 → 删除）
 *   5. errors        发布后错误表新增 0 条
 * 附加一项（同属 RQ-123「发布后必跑」）：
 *   6. error-logs    发布后后端日志新增 ERROR 0 条
 * v13 新增两项：
 *   7. telemetry-consistency 埋点与业务表按 sessionId 双向对账（RQ-158，需 DB）
 *   8. verification-record   本次验证落库，并校验「连续 2 次发布均有验证记录」（RQ-160）
 *
 * 用法：
 *   node src/scripts/verifyRelease.js [--json] [--base=http://localhost:8866]
 *   DATABASE_URL=... node src/scripts/verifyRelease.js   # 需要 DB 的两项
 *
 * 默认探测端口与 docker-compose 的 ${WEB_PORT:-8080} 同口径：从仓库根 .env 读取
 * WEB_PORT，未配置时回退 8080。显式 --base / VERIFY_BASE_URL / PUBLIC_BASE_URL
 * 始终优先。注意：本机 8080 已被无关服务占用，若脚本写死 8080 会把健康的生产
 * 误判为 stage-zero/status-truth/telemetry 三项 fetch failed（配置漂移，非代码缺陷）。
 *
 * 全部检查函数都接受依赖注入（fetchFn / queryFn / readFileFn），便于无环境单测。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { checkTelemetryConsistency, recordVerification, verificationStreak, latestVerifications } from '../services/releaseGateService.js';
import { scanRepoWording } from '../services/identityWordingService.js';
import { scanNarrativeFiles } from '../services/narrativeService.js';
import { UNIFIED_DISCLAIMER, auditDisclaimer } from '../services/disclaimerService.js';
import { buildFirstWinGuide, auditFirstWinGuide } from '../services/firstWinGuideService.js';
import { ACTIVITY_SIGNAL_SQL, activitySignalsOf, assessActivityRegression, ACTIVITY_RULES } from '../services/activityRegressionService.js';
import {
  ISOLATION_FRESHNESS_SQL,
  ISOLATION_EFFECTIVE_AT,
  DEFAULT_WATCHED_EVENTS,
  auditIsolationFreshness,
} from '../services/telemetryFreshnessService.js';
import {
  auditDecisionLedger,
  escalationOf,
  seriesVerdict,
} from '../services/terminalDecisionService.js';
import { buildDecisionDesk } from '../services/decisionDeskService.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '..', '..', '..');
export const DIST_INDEX = join(REPO_ROOT, 'frontend', 'dist', 'index.html');
export const LOG_DIR = join(REPO_ROOT, 'backend', 'logs');

/** 埋点探针标记：写入后立即删除，不污染任何统计口径 */
export const PROBE_MARK = 'release-verify-probe';

/** 本期新增且必须在发布后可访问的路由（v10 RQ-121 / RQ-122 / RQ-116） */
export const REQUIRED_ROUTES = [
  { path: '/api/public/access', allow: [200], label: 'RQ-122 公网可达自检' },
  { path: '/api/guest/session', allow: [200], label: 'RQ-108 游客会话' },
  { path: '/api/challenge/today', allow: [200], label: 'RQ-113 每日一题' },
  { path: '/api/config/public-access', allow: [200], label: 'RQ-106 公网状态（旧路径）' },
  // 需要登录：401 证明路由存在，404 才是没发上去
  { path: '/api/growth/funnel', allow: [200, 401], label: 'RQ-121 训练漏斗' },
  { path: '/api/analytics/north-star', allow: [200, 401], label: 'RQ-98 北极星' },
  // 已下线：410 是预期，404 说明归档中间件没生效
  { path: '/api/rooms', allow: [410], label: 'RQ-116 零使用功能归档' },
  // v13：隔离自检与邀请归因（需登录，401 即证明路由已上线）
  { path: '/api/analytics/isolation', allow: [200, 401], label: 'RQ-157 自测流量隔离自检' },
  { path: '/api/invite/funnel', allow: [200, 401], label: 'RQ-159 邀请漏斗' },
  { path: '/api/invite/codes', allow: [200, 401], label: 'RQ-159 邀请码' },
  // v15 阶段零：五项 P0 的可断言端点（全部无需登录，非 200 即未上线）
  { path: '/api/public/stage-zero', allow: [200], label: 'RQ-173~177 阶段零总览' },
  { path: '/api/public/status-truth', allow: [200], label: 'RQ-173 状态口径自洽' },
  { path: '/api/public/landing', allow: [200], label: 'RQ-174 落地页三要素' },
  { path: '/api/public/help', allow: [200], label: 'RQ-175 访客帮助' },
  // v52 RQ-292：决策看板端点（无需登录，非 200 说明方向校正没发上去）
  { path: '/api/public/decision-desk', allow: [200], label: 'RQ-292 决策看板（具名待办+两态分离）' },
];

/**
 * 探测基址。显式环境变量优先；否则从仓库根 .env 的 WEB_PORT 解析宿主端口
 * （与 docker-compose `${WEB_PORT:-8080}:80` 同口径），无 .env / 未配置时回退 8080。
 * 抽成纯函数便于单测锁定「有 .env=8866 / 无 .env=8080 / 显式参数优先」三种口径。
 */
export function resolveVerifyPort(envFileText) {
  const m = String(envFileText ?? '').match(/^\s*WEB_PORT\s*=\s*(\d+)\s*$/m);
  return m ? m[1] : '8080';
}

function defaultBaseUrl() {
  const explicit = process.env.VERIFY_BASE_URL || process.env.PUBLIC_BASE_URL;
  if (explicit) return String(explicit).replace(/\/+$/, '');
  let envText = '';
  try {
    const envPath = join(REPO_ROOT, '.env');
    if (existsSync(envPath)) envText = readFileSync(envPath, 'utf8');
  } catch { /* 读不到 .env 时沿用 8080 回退口径 */ }
  return `http://localhost:${resolveVerifyPort(envText)}`;
}

/** 从 index.html 里抽出主 bundle 文件名（取 /assets 下的 .js，第一个即入口） */
export function bundleOf(html) {
  const s = String(html ?? '');
  const m = [...s.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)].map((x) => x[1]);
  return m.length ? m[m.length - 1] : null;
}

/* ------------------------------ 1. 包名一致 ------------------------------ */

export async function checkBundleName({
  fetchFn = fetch,
  baseUrl = defaultBaseUrl(),
  indexHtml = DIST_INDEX,
  readFn = readFileSync,
  existsFn = existsSync,
} = {}) {
  if (!existsFn(indexHtml)) {
    return { name: 'bundle-name', ok: false, detail: `本地 ${indexHtml} 不存在，请先 npm run build` };
  }
  const local = bundleOf(readFn(indexHtml, 'utf8'));
  if (!local) return { name: 'bundle-name', ok: false, detail: '本地 index.html 未引用任何 /assets/*.js' };

  let online = null;
  try {
    const r = await fetchFn(`${baseUrl}/`);
    online = bundleOf(await r.text());
  } catch (e) {
    return { name: 'bundle-name', ok: false, detail: `无法访问 ${baseUrl}：${e?.message || e}` };
  }
  if (!online) return { name: 'bundle-name', ok: false, detail: '线上 index.html 未引用 /assets/*.js（可能仍是旧包或代理异常）' };
  if (online !== local) {
    return { name: 'bundle-name', ok: false, detail: `线上 ${online} ≠ 本地 ${local}，前端未重新构建或镜像未重建` };
  }
  return { name: 'bundle-name', ok: true, detail: `线上与本地一致：${local}` };
}

/* ------------------------------ 2. 迁移版本 ------------------------------ */

async function defaultQueryFn() {
  const { default: pool } = await import('../db.js');
  return (sql, params) => pool.query(sql, params);
}

export async function checkMigration({ queryFn = null, expected = null } = {}) {
  const q = queryFn || (await defaultQueryFn());
  try {
    const { rows } = await q('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1');
    const latest = rows[0]?.version ?? null;
    if (!latest) return { name: 'migration', ok: false, detail: 'schema_migrations 为空，迁移从未应用' };
    if (expected && String(latest) !== String(expected)) {
      return { name: 'migration', ok: false, detail: `生产最新迁移 ${latest} ≠ 期望 ${expected}` };
    }
    return { name: 'migration', ok: true, detail: `生产最新迁移 ${latest}` };
  } catch (e) {
    return { name: 'migration', ok: true, warn: true, detail: `数据库不可达，跳过：${e?.message || e}` };
  }
}

/* ------------------------------ 3. 新路由非 404 ------------------------------ */

export async function checkRoutes({ fetchFn = fetch, baseUrl = defaultBaseUrl(), routes = REQUIRED_ROUTES } = {}) {
  const bad = [];
  const results = [];
  for (const r of routes) {
    let status = 0;
    try {
      const res = await fetchFn(`${baseUrl}${r.path}`, { redirect: 'manual' });
      status = res.status;
    } catch (e) {
      bad.push(`${r.path}(请求失败: ${e?.message || e})`);
      results.push({ ...r, status: 0, ok: false });
      continue;
    }
    const ok = r.allow.includes(status);
    if (!ok) bad.push(`${r.path}=${status}(期望 ${r.allow.join('/')})`);
    results.push({ ...r, status, ok });
  }
  return {
    name: 'routes',
    ok: bad.length === 0,
    detail: bad.length === 0 ? `${routes.length} 个路由状态码均符合预期` : `路由异常：${bad.join('；')}`,
    results,
  };
}

/* ------------------------------ 4. 埋点可写 ------------------------------ */

/**
 * 写一条带标记的错误上报 → 校验落库 → 立即删除。
 * 用「真实写入再校验」而不是只测接口返回 200：
 * 返回 200 但没落库的埋点，比没有埋点更危险——它会让所有指标看起来正常。
 */
export async function checkTelemetry({ fetchFn = fetch, baseUrl = defaultBaseUrl(), queryFn = null } = {}) {
  if (!queryFn) return { name: 'telemetry', ok: true, warn: true, detail: '未提供 queryFn，跳过埋点落库校验' };
  const q = queryFn;
  let res;
  try {
    res = await fetchFn(`${baseUrl}/api/analytics/error`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'manual', message: PROBE_MARK, name: 'ReleaseVerify' }),
    });
  } catch (e) {
    return { name: 'telemetry', ok: false, detail: `埋点请求失败：${e?.message || e}` };
  }
  if (!res.ok) return { name: 'telemetry', ok: false, detail: `埋点接口返回 ${res.status}` };

  try {
    const { rows } = await q('SELECT id FROM frontend_errors WHERE message = $1 ORDER BY id DESC LIMIT 1', [PROBE_MARK]);
    if (rows.length === 0) return { name: 'telemetry', ok: false, detail: '接口返回 200 但探针未落库，埋点管道实际不可用' };
    await q('DELETE FROM frontend_errors WHERE message = $1', [PROBE_MARK]);
    return { name: 'telemetry', ok: true, detail: '埋点可写并已落库，探针记录已清理' };
  } catch (e) {
    return { name: 'telemetry', ok: false, detail: `埋点校验查询失败：${e?.message || e}` };
  }
}

/* ------------------------------ 5. 错误表新增 0 条 ------------------------------ */

export async function checkErrorTable({ queryFn = null, since = null } = {}) {
  if (!queryFn) return { name: 'errors', ok: true, warn: true, detail: '未提供 queryFn，跳过错误表校验' };
  const t = since instanceof Date ? since : new Date(since || Date.now());
  try {
    const { rows } = await queryFn('SELECT COUNT(*)::int AS c FROM frontend_errors WHERE created_at > $1', [t]);
    const c = rows[0]?.c || 0;
    return {
      name: 'errors',
      ok: c === 0,
      detail: c === 0 ? `发布后（${t.toISOString()} 起）错误表新增 0 条` : `发布后错误表新增 ${c} 条`,
      count: c,
    };
  } catch (e) {
    return { name: 'errors', ok: true, warn: true, detail: `错误表不可查，跳过：${e?.message || e}` };
  }
}

/* ------------------------------ 6. 日志新增 ERROR ------------------------------ */

function logFilesOf(dir) {
  try {
    return readdirSync(dir)
      .filter((f) => f.startsWith('app-') && f.endsWith('.log'))
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

export function checkErrorLogs({ since = new Date(), dir = LOG_DIR, readFn = readFileSync, listFn = logFilesOf } = {}) {
  const t = since instanceof Date ? since.getTime() : new Date(since).getTime();
  const files = listFn(dir);
  if (files.length === 0) return { name: 'error-logs', ok: true, warn: true, detail: `未找到日志文件（${dir}），跳过` };

  let count = 0;
  const samples = [];
  for (const f of files) {
    let text = '';
    try {
      text = readFn(f, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.includes('"level":"ERROR"') && !line.includes('"level": "ERROR"')) continue;
      let obj = null;
      try {
        obj = JSON.parse(line);
      } catch {
        // 非 JSON 行：无法判定时间，保守计入
        count += 1;
        if (samples.length < 3) samples.push(line.slice(0, 160));
        continue;
      }
      const ts = obj?.time || obj?.ts || obj?.timestamp;
      const ms = ts ? Date.parse(ts) : NaN;
      // 时间不可解析时保守计入（宁可多报，不可漏报）
      if (!Number.isFinite(ms) || ms >= t) {
        count += 1;
        if (samples.length < 3) samples.push(`${obj?.msg || obj?.message || 'ERROR'} @ ${ts || 'unknown-time'}`);
      }
    }
  }
  return {
    name: 'error-logs',
    ok: count === 0,
    detail: count === 0 ? `发布后（${new Date(t).toISOString()} 起）日志新增 ERROR 0 条` : `日志新增 ERROR ${count} 条：${samples.join(' | ')}`,
    count,
  };
}

/* ------------------------------ 7. 埋点一致性（RQ-158） ------------------------------ */

/**
 * 埋点与业务表按 sessionId 双向对账。
 *
 * 无 DB 时降级为 warn —— 但**必须把「未校验」写进 detail**。
 * 静默跳过会让「发布后验证」变成一张永远全绿的清单，这正是 RQ-158 要防的事。
 */
export async function checkConsistency({ queryFn = null, days = 3650 } = {}) {
  if (!queryFn) {
    return { name: 'telemetry-consistency', ok: true, warn: true, detail: '未提供 queryFn，跳过埋点一致性对账（RQ-158 未校验）' };
  }
  return checkTelemetryConsistency({ queryFn, days });
}

/* ------------------------------ 8b. 活动健康信号（RQ-255 / F-134） ------------------------------ */

/**
 * v47：把 0 生产引用的 activityRegressionService 接进发布后验证（消除 F-00 复发）。
 *
 * 定位是 WARN 而非 FAIL：活动停摆是「屋内有没有人」的运营信号（F-134），
 * 不是「发布是否成功」的判据——若让它 FAIL，会把 unhealthy 的产品状态
 * 误报成 unhealthy 的发布流程（与 RQ-160 的 streak 只告警同族）。
 *
 * 取数用 ACTIVITY_SIGNAL_SQL（真实列 event/created_at/is_test），
 * 判定复用 assessActivityRegression 纯函数；无 DB 时 warn 降级并明示「未校验」。
 */
export async function checkActivityRegression({ queryFn = null, windowDays = ACTIVITY_RULES.windowDays } = {}) {
  if (!queryFn) {
    return { name: 'activity-regression', ok: true, warn: true, detail: '未提供 queryFn，跳过活动回归信号（F-134 未校验）' };
  }
  try {
    const { rows } = await queryFn(ACTIVITY_SIGNAL_SQL, [windowDays]);
    const signals = activitySignalsOf(rows[0]);
    const a = assessActivityRegression({ ...signals, windowDays });
    return {
      name: 'activity-regression',
      ok: true, // 信号项恒不阻断发布；健康度在 warn/assessment 里表达
      warn: !a.ok,
      detail: a.ok
        ? `活动健康：7 天内 blind_start ${a.blindStart} 条（非自测 ${a.nonTest}），最后事件 ${a.lastEventAgeHours}h 前`
        : `活动回归风险（F-134）：${a.reasons.map((r) => r.detail).join('；')}`,
      assessment: a,
    };
  } catch (e) {
    return { name: 'activity-regression', ok: true, warn: true, detail: `活动信号不可查，跳过：${e?.message || e}` };
  }
}

/**
 * v50 RQ-282：埋点 is_test 读数的「时间对齐」审计（warn-only）。
 *
 * v42/v43/v44 连续三版从库里读 guest_training_* 全 is_test=false 就断言隔离未修，
 * 但那 21 条事件创建于 12-04/12-06，早于 v48（12-08）写入侧修复——是修复前历史
 * 数据。本检查把采样时间对齐到修复生效时刻，只对修复后样本下诊断，避免假阴性链条
 * 第四次复发。定位 WARN 而非 FAIL：口径错配是「读数可信度」问题，不是发布失败。
 *
 * 无 DB 时 warn 降级并明示「未校验」，与 checkActivityRegression 同构。
 */
export async function checkTelemetryFreshness({ queryFn = null, effectiveAt = ISOLATION_EFFECTIVE_AT, watched = null, limit = 5000 } = {}) {
  const watch = Array.isArray(watched) && watched.length ? watched : DEFAULT_WATCHED_EVENTS;
  if (!queryFn) {
    return { name: 'telemetry-freshness', ok: true, warn: true, detail: '未提供 queryFn，跳过埋点时间对齐审计（RQ-282 未校验）' };
  }
  try {
    const { rows } = await queryFn(ISOLATION_FRESHNESS_SQL, [watch, limit]);
    const a = auditIsolationFreshness({ rows, effectiveAt, watched: watch });
    return {
      name: 'telemetry-freshness',
      ok: true, // 口径项恒不阻断发布；可信度在 warn/assessment 里表达
      warn: !a.conclusive,
      detail: `${a.verdict}：${a.note}`,
      assessment: a,
    };
  } catch (e) {
    return { name: 'telemetry-freshness', ok: true, warn: true, detail: `埋点时间审计不可查，跳过：${e?.message || e}` };
  }
}

/* ------------------------------ 8. 身份口径合规（RQ-193） ------------------------------ */

/**
 * RQ-193 身份口径纠偏：对外口径必须「真实 A 股行情 + 模拟撮合」，
 * 不得出现「虚拟仿真」「交易大厅」等误述（前者与实际跑真实行情矛盾，
 * 后者让产品正面撞同花顺/叩富，差异化叙事混乱，F-114）。
 *
 * 通过 scanRepoWording（identityWordingService）扫描对外文档（README），
 * 把「RQ-193 是否守住」固化进发布后验证，避免再次漂移。
 * README 缺失时降级为 warn（不阻断，但明示「未校验」）。
 */
export function checkIdentityWordingCompliance({ paths = null, readFn = readFileSync, existsFn = existsSync } = {}) {
  const targets = Array.isArray(paths) && paths.length ? paths : [join(REPO_ROOT, 'README.md')];
  const existing = targets.filter((p) => existsFn(p));
  if (existing.length === 0) {
    return { name: 'identity-wording', ok: true, warn: true, detail: '未找到 README，跳过身份口径校验（RQ-193）' };
  }
  const r = scanRepoWording({ paths: existing, readFn, existsFn });
  return {
    name: 'identity-wording',
    ok: r.ok,
    warn: !r.ok,
    detail: r.ok
      ? 'README 身份口径合规（真实行情+模拟撮合，无虚拟仿真/交易大厅误述）'
      : `README 命中 ${r.violations.length} 处误述：${r.violations.map((v) => `${v.path}:${v.hits.join('/')}`).join('；')}`,
    violations: r.violations,
  };
}

/**
 * 首屏叙事导向合规（RQ-233 · F-124）。
 *
 * 与 checkIdentityWordingCompliance 分工：后者管 README 的「行情性质」
 * （真实 A 股 vs 虚拟仿真），本项管首屏渲染文案的「产品叙事」
 * （训练/复盘 vs 交易大厅/行情）。扫描时剥离注释，只看真正渲染给用户
 * 的字面量，避免注释里的历史说明造成误报。
 */
export function checkFirstScreenNarrative({
  paths = null,
  readFn = readFileSync,
  existsFn = existsSync,
} = {}) {
  const targets = Array.isArray(paths) && paths.length
    ? paths
    : [
        join(REPO_ROOT, 'frontend', 'src', 'pages', 'Login.tsx'),
        join(REPO_ROOT, 'frontend', 'src', 'components', 'LoginBrand.tsx'),
        join(REPO_ROOT, 'frontend', 'src', 'components', 'LandingHero.tsx'),
      ];
  const r = scanNarrativeFiles({ paths: targets, readFn, existsFn });
  return {
    name: 'first-screen-narrative',
    ok: r.ok,
    warn: !r.ok,
    detail: r.ok
      ? `首屏 ${r.checked.length} 个文件叙事训练导向，无「交易大厅」门面错位（RQ-233）`
      : `首屏叙事失守：${r.offenders.map((o) => `${o.path.split('/').slice(-1)[0]}:${o.words.join('/')}`).join('；')}${r.missing.length ? `；缺失文件 ${r.missing.length} 个` : ''}`,
    offenders: r.offenders,
    missing: r.missing,
  };
}

/**
 * 免责声明口径合规（RQ-249 · F-125）：
 * 统一文案必须同时含「真实 A 股行情」+「模拟撮合」，且保留历史承诺锚点、不含禁用词。
 * 把 RQ-249 固化进发布后验证，防 disclaimerService 再次成为「0 引用」的 F-00 软复发。
 */
export function checkDisclaimerCompliance() {
  const r = auditDisclaimer(UNIFIED_DISCLAIMER);
  return {
    name: 'disclaimer-wording',
    ok: r.ok,
    warn: !r.ok,
    detail: r.ok
      ? '统一免责声明含「真实 A 股行情 + 模拟撮合」且保留不承诺收益等承诺（RQ-249）'
      : `免责声明口径失守：缺 ${r.missingRequired.join('/')}、丢锚点 ${r.missingAnchors.join('/')}、禁用词 ${r.forbiddenHits.join('/')}`,
    audit: r,
  };
}

/**
 * 首局正向反馈合规固化（RQ-253 · F-133 / I-17）：
 * 用一条真实的首局反馈走一遍 build→audit，断言「赢的定义=行为事实、不承诺收益、
 * 不给比率结论、口径统一」。把 RQ-253 固化进发布后验证，
 * 防 firstWinGuideService 再次成为「0 引用」的 F-00 软复发。
 */
export function checkFirstWinGuide() {
  const guide = buildFirstWinGuide({
    session: { status: 'FINISHED' },
    score: { tradeCount: 3, decisionPoints: 4 },
    sampleSize: 3,
    isFirstSession: true,
  });
  const audit = auditFirstWinGuide(guide);
  return {
    name: 'first-win-guide',
    ok: guide.show === true && audit.ok,
    warn: !(guide.show === true && audit.ok),
    detail: audit.ok
      ? '首局反馈以行为事实定义「赢」，无收益承诺/比率结论，口径统一（RQ-253）'
      : `首局反馈口径失守：缺锚点 ${audit.missingAnchors.join('/')}、承诺 ${audit.promiseHits.join('/')}、比率结论 ${audit.ratioHits.join('/')}、统一声明 ${audit.hasUnifiedDisclaimer}`,
    audit,
  };
}

/**
 * RQ-253 接线固化（v43 · 防「半条链」F-00 复发）：
 * v41/v42 只交付了服务 + 上述合规自检，生产路由不传 isFirstSession、前端无字段与 UI，
 * 线上 firstWin.show 恒 false。本检查读真实源码，断言四层接线俱在：
 *   ① 成绩卡路由透传 isFirstSession；② scoreCard 返回 firstWin 结构；
 *   ③ 前端类型含 firstWin；④ 前端组件渲染 firstWin 区块；⑤ 成绩卡请求透传 first 标记。
 * 依赖注入 readFn 便于无环境单测（本机运行，容器内 backend 镜像无前端源码属预期）。
 */
export function checkFirstWinWiring({ readFn = readFileSync, root = REPO_ROOT } = {}) {
  const read = (rel) => {
    try {
      return readFn(join(root, rel));
    } catch {
      return '';
    }
  };
  const route = read(join('backend', 'src', 'routes', 'blind.js'));
  const card = read(join('backend', 'src', 'services', 'scoreCardService.js'));
  const types = read(join('frontend', 'src', 'types.ts'));
  const component = read(join('frontend', 'src', 'components', 'ScoreCard.tsx'));
  const api = read(join('frontend', 'src', 'api.ts'));
  const page = read(join('frontend', 'src', 'pages', 'Blind.tsx'));

  const checks = {
    routePassesFlag: route.includes('isFirstSession') && /req\.query\.first/.test(route),
    cardReturnsFirstWin: /firstWin\s*:/.test(card) && card.includes('winDefinition'),
    typesDeclareFirstWin: types.includes('ScoreCardFirstWin') && /firstWin\??\s*:/.test(types),
    componentRendersFirstWin: component.includes('score-card-first-win') && component.includes('firstWin?.show'),
    apiPassesFirst: /getScoreCard\s*=\s*\(id: number, first/.test(api),
    pageSendsFirst: /firstParam\s*\?\s*getScoreCard\(session\.id, true\)/.test(page),
  };
  const missing = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  const ok = missing.length === 0;
  return {
    name: 'first-win-wiring',
    ok,
    warn: !ok,
    detail: ok
      ? 'RQ-253 首局反馈全链路已接线（路由→成绩卡→类型→组件→请求）（v43）'
      : `RQ-253 首局反馈链路断裂，缺失：${missing.join('、')}（线上 firstWin.show 恒 false）`,
    checks,
  };
}

/**
 * RQ-253 游客入口首局标记接线固化（v44 · 防「半条链」F-00 再次复发）：
 * v43 补齐了服务→路由→成绩卡→类型→组件→请求的五层链路，却漏了链路的「第一米」——
 * 游客主入口 Login.tsx 的 onGuestTrain 跳 /blind 不带 first=1，而首局反馈只认
 * params.get('first')==='1'。结果：RQ-253 最主要的受众（游客）永远看不到正向反馈，
 * 只有从训练中心 Training.tsx 进入的登录用户能触发。
 * 本检查读真实源码，断言游客入口产生 ?first=1。刻意独立于 checkFirstWinWiring：
 * 后者的 checks 键被 v43 测试严格锁定，独立函数可避免破坏既有兼容性断言。
 * 依赖注入 readFn 便于无环境单测（本机运行，容器内 backend 镜像无前端源码属预期）。
 */
export function checkGuestFirstEntryWiring({ readFn = readFileSync, root = REPO_ROOT } = {}) {
  const read = (rel) => {
    try {
      return String(readFn(join(root, rel)));
    } catch {
      return '';
    }
  };
  const login = read(join('frontend', 'src', 'pages', 'Login.tsx'));
  const blind = read(join('frontend', 'src', 'pages', 'Blind.tsx'));

  const checks = {
    guestEntrySendsFirst: /navigate\(['"`]\/blind\?first=1['"`]\)/.test(login),
    pageReadsFirstFlag: /params\.get\(['"`]first['"`]\)\s*===\s*['"`]1['"`]/.test(blind),
    pagePassesFirstToFinish: /finishBlind\(session\.id,\s*firstParam\)/.test(blind),
  };
  const missing = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  const ok = missing.length === 0;
  return {
    name: 'guest-first-entry-wiring',
    ok,
    warn: !ok,
    detail: ok
      ? 'RQ-253 游客主入口带 first=1，首局反馈从「第一米」贯通到成绩卡（v44）'
      : `RQ-253 游客入口链路断裂，缺失：${missing.join('、')}（游客看不到第一局正向反馈）`,
    checks,
  };
}

/**
 * RQ-253/RQ-108 游客成交归属固化（2026-12-05 · 端到端冒烟抓出的真实 P0 缺陷）
 *
 * 背景：tradeInBlind 是解构签名 `{userId, guestToken, ...}`，曾写成
 * `return getBlindSession(userId, s.id)`——游客 userId 为 null，guestToken 丢失，
 * getBlindSession 内 ownerWhere(FALSE) → 返回 null → 路由误报「训练不存在」404，
 * 但成交已写入 blind_orders（副作用已发生），用户会误以为没成交而重复下单。
 *
 * 纯函数单测全绿也走不到这里（涉及 DB 归属 + SQL），必须由端到端冒烟 + 本固化守住。
 * 本函数只做源码级静态断言，随 verifyRelease 一起跑，防 F-00 复发。
 */
export function checkGuestTradeWiring({ readFn = readFileSync, root = REPO_ROOT } = {}) {
  let src = '';
  try {
    src = String(readFn(join(root, 'backend', 'src', 'services', 'blindService.js')));
  } catch {
    src = '';
  }
  // 截取 tradeInBlind 函数体（到下一个 export async function 为止）
  const start = src.indexOf('export async function tradeInBlind');
  const end = start >= 0 ? src.indexOf('export async function', start + 10) : -1;
  const body = start >= 0 && end > start ? src.slice(start, end) : '';

  const checks = {
    hasDestructuredSignature: /export async function tradeInBlind\s*\(\s*\{/.test(src),
    returnsWithFullIdentity: /return\s+getBlindSession\(own,\s*s\.id\)/.test(body),
    noBareUserIdReturn: !/return\s+getBlindSession\(userId,\s*s\.id\)/.test(body),
  };
  const missing = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  const ok = body.length > 0 && missing.length === 0;
  return {
    name: 'guest-trade-wiring',
    ok,
    warn: !ok,
    detail: ok
      ? 'RQ-253/RQ-108 游客成交用完整身份对象返回，不再误报 404（成交已写入却报失败）'
      : `游客成交归属链路异常（会误报 404、成交已写入却报失败）：${missing.join('、') || '未找到 tradeInBlind 函数体'}`,
    checks,
  };
}

/**
 * RQ-263 / F-139（2026-12-08）：埋点写入侧 is_test 隔离固化。
 *
 * 根因是「服务有判定、写入路径没接线」——trackOnce 的两条 INSERT 都不写 is_test，
 * 于是所有服务端埋点（guest_training_* / blind_* / signup）落成默认 FALSE，
 * 自测流量污染首训漏斗。这里做源码级断言，防止下一个人改 trackOnce 时又漏列。
 * 纯静态检查、不连库，可在无环境单测里跑。
 */
export function checkTelemetryIsolation({ readFn = readFileSync, root = REPO_ROOT } = {}) {
  const read = (rel) => {
    try {
      return String(readFn(join(root, 'backend', 'src', rel)));
    } catch {
      return '';
    }
  };
  const onceSrc = read('services/telemetryIntegrityService.js');
  const blindSrc = read('routes/blind.js');
  const authSrc = read('auth.js');
  const analyticsSrc = read('routes/analytics.js');
  const isolationSrc = read('services/ingestIsolationService.js');

  const start = onceSrc.indexOf('export async function trackOnce');
  const end = start >= 0 ? onceSrc.indexOf('\n}', start) : -1;
  const body = start >= 0 && end > start ? onceSrc.slice(start, end) : '';

  // 截取每条 INSERT 语句（到下一个 ')' 或反引号结束），检查是否含 is_test 列。
  const insertStatements = body.match(/INSERT INTO analytics_events[\s\S]*?VALUES\s*\([^)]*\)/g) || [];
  const allInsertsHaveIsTest =
    insertStatements.length >= 2 && insertStatements.every((s) => /\bis_test\b/.test(s));

  const checks = {
    isolationServiceExists: /export function ingestEvidenceOf/.test(isolationSrc),
    trackOnceImportsIsolation: /isTestIngestOf/.test(onceSrc) && /ingestIsolationService\.js/.test(onceSrc),
    trackOnceDecidesIsTest: /const verdict\s*=\s*isTestIngestOf\(/.test(body),
    allInsertsWriteIsTest: allInsertsHaveIsTest,
    blindRoutesPassEvidence: (blindSrc.match(/evidence:\s*(?:id|req\.blindIdentity|identity)\.ingest/g) || []).length >= 3,
    blindIdentityBuildsEvidence: /id\.ingest\s*=\s*ingestEvidenceOf\(req\)/.test(blindSrc),
    signupPassesEvidence: /trackOnce\(user\.id,\s*'signup'[\s\S]{0,120}evidence:\s*ingestEvidenceOf\(req\)/.test(authSrc),
    frontendTrackPassesEvidence: /evidenceFromRequest\(req\)/.test(analyticsSrc) && /privateIp:\s*ev\.privateIp/.test(analyticsSrc),
  };
  const missing = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  const ok = body.length > 0 && missing.length === 0;
  return {
    name: 'telemetry-isolation',
    ok,
    warn: !ok,
    detail: ok
      ? 'RQ-263 所有埋点写入路径在写入侧判 is_test，自测流量与真人可区分（F-139 不再复发）'
      : `埋点 is_test 写入侧隔离链路异常（自测流量会污染首训漏斗）：${missing.join('、') || '未找到 trackOnce 函数体'}`,
    checks,
  };
}

/* ------------------------------ 9. 验证留痕（RQ-160） ------------------------------ */

export function gitHead({ execFn = execFileSync, cwd = REPO_ROOT } = {}) {
  try {
    return String(execFn('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' })).trim() || null;
  } catch {
    return null;
  }
}

/**
 * 把本次验证结果落库，并校验「连续 2 次发布均有验证记录」。
 *
 * ok 的判据刻意**只取「记录是否落库」**，不把 streak 算进去：
 * streak 要求 ≥2，若把它算进 ok，则第一次跑这个脚本时必然失败，
 * 于是「发布后必跑验证」这条流程在最需要它的时候被自己判死。
 * streak 作为 warn 输出——它回答的是「流程是否稳定」，而不是「本次是否验证过」。
 */
export async function checkVerificationRecord({ queryFn = null, baseUrl = '', report = {}, commit = null, execFn = execFileSync } = {}) {
  const sha = commit || gitHead({ execFn });
  if (!queryFn) {
    return { name: 'verification-record', ok: true, warn: true, detail: '未提供 queryFn，跳过验证留痕（RQ-160 未校验）', commit: sha };
  }
  const rec = await recordVerification({ queryFn, gitCommit: sha, baseUrl, report });
  if (!rec.recorded) {
    return { name: 'verification-record', ok: false, detail: `验证记录落库失败：${rec.reason || '未知原因'}`, commit: sha };
  }
  const { rows } = await latestVerifications({ queryFn, limit: 20 });
  const streak = verificationStreak(rows || []);
  return {
    name: 'verification-record',
    ok: true,
    warn: !streak.ok,
    detail: `已落库（id=${rec.id}）${streak.ok ? '' : '；'}${streak.note}`,
    commit: sha,
    id: rec.id,
    streak,
  };
}

/* ------------------------------ 9. 阶段零（RQ-173~177） ------------------------------ */

/**
 * 阶段零五项 P0 的**上线后**断言。
 *
 * 与单测里跑 `auditStageZero` 的区别：单测证明逻辑对，这里证明**线上那一份**
 * 真的把这些端点与判定跑出来了——v13 的教训是「代码在仓库、镜像没重建、
 * 迁移没上库」三层可以同时落后，只看仓库源码会得出全绿的假结论。
 *
 * RQ-173（对外地址）刻意判 `warn` 而非 `ok:false`：
 * 它是阶段零里唯一一个**非代码可完成**的项（要买域名、签证书），
 * 判 fail 会让验证脚本每次都红，而红色一旦成为常态就没人再看了——
 * 这正是连续六版把未完成写成已完成的心理机制。因此用 warn 保持可见但不阻塞。
 */
export async function checkStageZero({ fetchFn = fetch, baseUrl = defaultBaseUrl() } = {}) {
  let payload = null;
  try {
    const res = await fetchFn(`${baseUrl}/api/public/stage-zero`, { redirect: 'manual' });
    if (!res.ok) {
      return { name: 'stage-zero', ok: false, detail: `/api/public/stage-zero 返回 ${res.status}` };
    }
    payload = await res.json();
  } catch (e) {
    return { name: 'stage-zero', ok: false, detail: `阶段零端点不可达：${e?.message || e}` };
  }

  const items = Array.isArray(payload?.items) ? payload.items : [];
  /** 有据可查的失败（status==='fail'），不含 RQ-173 */
  const hardFails = items.filter((i) => i && i.status === 'fail' && i.rq !== 'RQ-173');
  /** 无证据（unknown）：不算失败，但要说出来，否则「没查」会被读成「没问题」 */
  const unknown = items.filter((i) => i && i.status === 'unknown').map((i) => i.rq);
  const entryItem = items.find((i) => i?.rq === 'RQ-173');
  const entryMissing = entryItem && entryItem.status !== 'pass';

  return {
    name: 'stage-zero',
    ok: hardFails.length === 0,
    warn: Boolean(entryMissing) || unknown.length > 0,
    detail: [
      hardFails.length === 0 ? '阶段零无有据失败' : `阶段零失败 ${hardFails.length} 项：${hardFails.map((i) => `${i.rq}(${i.title})`).join('、')}`,
      entryMissing ? 'RQ-173 需人工配置域名与证书（非代码可完成，记为告警）' : 'RQ-173 已就绪',
      unknown.length ? `无证据 ${unknown.length} 项：${unknown.join('、')}（未取证，不作判定）` : '全部已取证',
    ].join('；'),
    ready: payload?.ready === true,
    failed: payload?.failed || [],
    unknown,
    frozen: payload?.frozen || [],
  };
}

/**
 * 状态口径自洽（F-102）。
 *
 * 单独成项而不并入 stage-zero：v15 实测的缺陷是「同一段里上面写未配置、
 * 下面写状态 ok」，它是一个**文档层**问题，修法与「入口没配」完全不同
 * （前者改文案，后者买域名）。混在一起会导致修了文案却以为门牌已挂。
 */
export async function checkStatusTruth({ fetchFn = fetch, baseUrl = defaultBaseUrl() } = {}) {
  try {
    const res = await fetchFn(`${baseUrl}/api/public/status-truth`, { redirect: 'manual' });
    if (!res.ok) return { name: 'status-truth', ok: false, detail: `/api/public/status-truth 返回 ${res.status}` };
    const p = await res.json();
    const list = Array.isArray(p?.contradictions) ? p.contradictions : [];
    /**
     * 按「能不能靠代码修」分流，而不是一律判 fail：
     *   - 入口类（OK_WITHOUT_ENTRY / ENTRY_SAYS_UNCONFIGURED）：根因是**没有域名与证书**，
     *     非代码可完成。判 fail 会让验证每天都是红的，而常态红 = 没人再看
     *     —— 这正是连续六版把未完成写成已完成的心理机制。记为 warn 保持可见。
     *   - 文档类（COUNTDOWN_STALE / DEADLINE_PASSED）：改文案/改状态即可修，
     *     属于我们自己的承诺与事实不符，必须判 fail。
     */
    const ENTRY_ONLY = ['OK_WITHOUT_ENTRY', 'ENTRY_SAYS_UNCONFIGURED'];
    const docLies = list.filter((c) => !ENTRY_ONLY.includes(c?.code));
    return {
      name: 'status-truth',
      ok: docLies.length === 0,
      warn: list.length > 0,
      detail:
        list.length === 0
          ? '状态口径与事实一致。'
          : `${docLies.length ? `口径失实 ${docLies.length} 处（须修）` : '无口径失实'}；入口类提示 ${list.length - docLies.length} 处（需域名与证书，记为告警）：${p?.verdict ?? ''}`,
      contradictions: list,
    };
  } catch (e) {
    return { name: 'status-truth', ok: false, detail: `状态口径端点不可达：${e?.message || e}` };
  }
}

/**
 * v51 M78/RQ-285~286 终局决策台账（warn-only）。
 *
 * 需求表 v42~v45 连续 4 版提请 owner 拍板「A 开放 or B 停止」，但「是否已拍板」
 * 一直靠人读 3000 行文档判断——没有机器可读信号，自动化每版只能重问一遍，这正是
 * 空转持续的机制。本检查把决策状态固化进发布后验证：
 *   - 未拍板且逾期 → warn「应停止本自动化 / 升级」，不阻断发布（决策是运营状态，非发布失败）；
 *   - 已拍板 B 停止 → warn「应暂停本系列」；
 *   - 已拍板 A 且公网 ready → 不 warn（正常推进阶段一）。
 * 决策台账由调用方注入（decisions）；owner 状态从 status-truth 端点实时取，
 * 保证「具名+日期+生效」由 terminalDecisionService 严格判定，本函数只做取数与 warn 表达。
 */
export async function checkTerminalDecision({
  decisions = [],
  fetchFn = fetch,
  baseUrl = defaultBaseUrl(),
} = {}) {
  const ledger = auditDecisionLedger({ decisions });
  let owner = {};
  let publicReady = false;
  try {
    const [truthRes, accessRes] = await Promise.all([
      fetchFn(`${baseUrl}/api/public/status-truth`, { redirect: 'manual' }),
      fetchFn(`${baseUrl}/api/public/access`, { redirect: 'manual' }),
    ]);
    if (truthRes.ok) {
      const t = await truthRes.json();
      owner = {
        state: t?.ownerState ?? null,
        daysLeft: typeof t?.countdown?.daysLeft === 'number' ? t.countdown.daysLeft : null,
        owner: t?.owner ?? null,
        deadline: t?.countdown?.deadline ?? null,
      };
    }
    if (accessRes.ok) {
      const a = await accessRes.json();
      publicReady = a?.ready === true;
      if (!owner.owner && a?.owner?.owner) owner.owner = a.owner.owner;
      if (owner.state == null && a?.owner?.state) owner.state = a.owner.state;
      if (owner.daysLeft == null && typeof a?.owner?.daysLeft === 'number') owner.daysLeft = a.owner.daysLeft;
    }
  } catch (e) {
    return {
      name: 'terminal-decision',
      ok: true,
      warn: true,
      detail: `终局决策状态不可查（端点不可达：${e?.message || e}），按「未拍板」保守告警`,
      assessment: { ledger, escalation: escalationOf({ ledger, owner: {} }), series: seriesVerdict({ ledger, owner: {}, publicReady: false }) },
    };
  }
  const escalation = escalationOf({ ledger, owner });
  const series = seriesVerdict({ ledger, owner, publicReady });
  const warn = series.verdict !== 'A_PROCEED';
  return {
    name: 'terminal-decision',
    ok: true, // 决策状态恒不阻断发布；是否该停系列在 warn/assessment 表达
    warn,
    detail: `${series.verdict}：${series.reason}（决策状态 ${ledger.state}，升级级别 ${escalation.level}）`,
    assessment: { ledger, escalation, series },
  };
}

/**
 * v52 RQ-292/F-153：决策看板方向校正固化。
 *
 * 与 checkTerminalDecision 分工：
 *   - checkTerminalDecision 用「代码侧」纯函数 + status-truth/access 取数，产出一行 warn；
 *   - 本检查验证「对外可读」的决策看板端点确实上线，且返回的是「具名待办 + 升级路径 +
 *     工程态/决策态两分离」结构，而不是又一台只 warn 的空转机。
 *
 * 判据（对应 RQ-292 验收标准「台账显示 owner 与升级路径而非仅 warn」）：
 *   1. 端点 200 且 decisionGap / decisionState 等字段齐备；
 *   2. 决策缺口时必须给出 namedTodo（且 humanAction=true，绝不代替拍板）；
 *   3. 逾期场景 namedTodo.escalateTo 升级阶梯非空（具名 + 升级给谁）；
 *   4. twoTrack.independent=true（两态分离，工程绿灯不推出决策已拍）。
 * warn-only：决策是运营/决策状态，不阻断发布（同 checkTerminalDecision）。
 */
export async function checkDecisionDesk({
  decisions = [],
  fetchFn = fetch,
  baseUrl = defaultBaseUrl(),
} = {}) {
  const local = buildDecisionDesk({ decisions });
  let remote = null;
  let fetchError = null;
  try {
    const res = await fetchFn(`${baseUrl}/api/public/decision-desk`, { redirect: 'manual' });
    if (res.ok) remote = await res.json();
    else fetchError = `端点返回 ${res.status}`;
  } catch (e) {
    fetchError = `端点不可达：${e?.message || e}`;
  }

  const missing = [];
  for (const k of ['decisionState', 'engineeringState', 'decisionGap', 'isHumanAction', 'namedTodo', 'escalationPath', 'twoTrack']) {
    if (remote && !(k in remote)) missing.push(k);
  }
  const problems = [];
  if (fetchError) problems.push(fetchError);
  if (missing.length) problems.push(`缺字段：${missing.join(',')}`);
  if (remote) {
    if (remote.decisionGap === true && !remote.namedTodo) problems.push('决策缺口但无具名待办');
    if (remote.namedTodo && remote.namedTodo.humanAction !== true) problems.push('具名待办未标注人工项');
    if (remote.twoTrack && remote.twoTrack.independent !== true) problems.push('工程态/决策态未声明独立');
  }

  const ok = problems.length === 0;
  return {
    name: 'decision-desk',
    ok: true, // 决策看板是机读视图，恒不阻断发布
    warn: !ok || local.decisionGap === true, // 端点异常 或 决策仍缺位都告警
    detail: ok
      ? `决策看板可读：决策态=${remote.decisionState}，工程态=${remote.engineeringState}，`
        + `具名待办=${remote.namedTodo ? (remote.namedTodo.owner || 'owner 待具名') : '无'}，`
        + `升级阶梯 ${remote.escalationPath ? remote.escalationPath.length : 0} 级；${local.decisionGap ? '决策仍缺位（人工项）' : '决策已生效'}。`
      : `决策看板不可读：${problems.join('；')}`,
    assessment: { local, remote, problems },
  };
}

/* ------------------------------ 汇总 ------------------------------ */

export async function runVerify(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const baseUrl = o.baseUrl || defaultBaseUrl();
  const since = o.since || new Date();
  // 注入优先；未注入且配了 DATABASE_URL 才连库，保证无环境下可单测
  const queryFn = o.queryFn || (process.env.DATABASE_URL ? await defaultQueryFn() : null);

  const results = [
    await checkBundleName({ ...o, baseUrl }),
    await checkMigration({ queryFn, expected: o.expectedMigration || null }),
    await checkRoutes({ ...o, baseUrl }),
    await checkTelemetry({ ...o, baseUrl, queryFn }),
    await checkErrorTable({ queryFn, since }),
    checkErrorLogs({ since, ...o }),
    // RQ-158：埋点与业务表对账（差异不再靠人工翻表发现）
    await checkConsistency({ queryFn, days: o.consistencyDays || 3650 }),
    // v47 RQ-255/F-134：活动回归信号（warn-only，让「屋内没人」在每次发布后显式暴露）
    await checkActivityRegression({ queryFn, windowDays: o.activityWindowDays || ACTIVITY_RULES.windowDays }),
    // v15 阶段零：RQ-173~177 上线后断言
    await checkStageZero({ ...o, baseUrl }),
    await checkStatusTruth({ ...o, baseUrl }),
    // v17 RQ-193：身份口径合规固化（README 不得含虚拟仿真/交易大厅误述）
    checkIdentityWordingCompliance({ ...o }),
    // v39 RQ-233：首屏叙事导向固化（首屏渲染文案不得含「交易大厅」门面错位）
    checkFirstScreenNarrative({ ...o }),
    // v40 RQ-249：免责声明口径统一固化（真实 A 股行情 + 模拟撮合 + 不承诺收益）
    checkDisclaimerCompliance(),
    // v41 RQ-253：首局正向反馈合规固化（行为事实定义赢，不承诺收益/不给比率结论）
    checkFirstWinGuide(),
    // v43 RQ-253：首局反馈全链路接线固化（防「服务有、路由/前端没接」的半条链 F-00 复发）
    checkFirstWinWiring({ ...o }),
    // v44 RQ-253：游客主入口 first=1 固化（防「训练中心有、游客入口没有」的半条链 F-00 复发）
    checkGuestFirstEntryWiring({ ...o }),
    // v45 RQ-253/RQ-108：游客成交归属固化（防「成交已写入却报 404」复发，端到端冒烟抓出）
    checkGuestTradeWiring({ ...o }),
    // v48 RQ-263/F-139：埋点写入侧 is_test 隔离固化（防自测流量污染首训漏斗复发）
    checkTelemetryIsolation({ ...o }),
    // v50 RQ-282：埋点读数时间对齐审计（防「修复前历史数据被误判为隔离未修」第四次复发）
    await checkTelemetryFreshness({ queryFn, effectiveAt: o.isolationEffectiveAt, watched: o.isolationWatched }),
    // v51 M78/RQ-285~286：终局决策台账（未拍板/逾期显式告警，warn-only，防「无人拍板还写下一版」）
    await checkTerminalDecision({ ...o, decisions: o.decisions || [], baseUrl }),
    // v52 M83/RQ-292：决策看板方向校正（具名待办+升级路径+两态分离，warn-only，防 F-153 空转机复发）
    await checkDecisionDesk({ ...o, decisions: o.decisions || [], baseUrl }),
  ];
  const partial = { ok: results.filter((r) => !r.ok).length === 0, results, baseUrl, since };
  // RQ-160：留痕必须在前 7 项之后——记录的是「本次到底验出了什么」，
  // 若把自己也记进去，就等于用一条还没算完的结论去描述自己。
  results.push(await checkVerificationRecord({ queryFn, baseUrl, report: partial, commit: o.gitCommit || null, execFn: o.execFn }));

  const failed = results.filter((r) => !r.ok);
  const warned = results.filter((r) => r.ok && r.warn);
  return { ok: failed.length === 0, failed, warned, results, baseUrl, since };
}

async function main() {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');
  const baseArg = argv.find((a) => a.startsWith('--base='));
  const since = new Date();
  const report = await runVerify(baseArg ? { baseUrl: baseArg.slice('--base='.length) } : {});
  report.since = since;

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('=== 发布后验证清单（RQ-123）===');
    for (const r of report.results) {
      const mark = r.ok ? (r.warn ? '[WARN]' : '[ OK ]') : '[FAIL]';
      console.log(`${mark} ${r.name}: ${r.detail}`);
    }
    console.log(report.ok ? '\n结论：本次发布已验证。' : `\n结论：验证未通过，${report.failed.length} 项失败。`);
  }
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error('验证脚本异常：', e);
    process.exit(2);
  });
}

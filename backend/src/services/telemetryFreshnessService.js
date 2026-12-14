/**
 * RQ-282 度量诚实化：埋点 is_test 读数的「时间对齐」审计。
 *
 * 背景（v42/v43/v44 连续三版误判，本服务要根治的那类错误）：
 *   评审直接从库里读 `guest_training_*` 的 `is_test` 全为 false，就断言
 *   「RQ-275/269 隔离未修」。但 v48（2026-12-08）已在写入侧把 is_test 接进
 *   trackOnce，而库内那 21 条事件创建于 12-04/12-06 —— 全部早于修复生效时刻。
 *   拿修复前的历史数据去判修复后的代码，必然得出假阴性。
 *
 * 本服务只做一件事：**按修复生效时刻把埋点读数切成「历史/可观测」两段**，
 * 只对可观测段下诊断结论；历史段的 is_test=false 是 schema 默认值，
 * 不构成「隔离未修」的证据。这样下一个评审读到的不是「全 false → 未修」，
 * 而是「修复前 21 条历史 + 修复后 0 条 → 不可判定，非缺陷」。
 *
 * 设计约束：
 *   - 纯函数，取数在调用方（SQL 常量随附），遵守项目「取数/判定分离」约定。
 *   - 不重新判定每条事件的测试属性（那是 ingestIsolationService 的职责）；
 *     本服务只判断「这条读数有没有资格参与诊断」——即采样时间是否落在修复后。
 *   - 空值/非法时间一律先判空（v10 identityOf「Number(null)===0」同族教训）。
 */

/** v48 埋点写入侧 is_test 隔离的生效时刻（UTC）。早于此的事件 is_test 为 schema 默认值，不可用于诊断。 */
export const ISOLATION_EFFECTIVE_AT = '2026-12-08T00:00:00Z';

/** 首训漏斗最容易被误读的两类事件（评审反复踩坑的对象）。 */
export const DEFAULT_WATCHED_EVENTS = ['guest_training_start', 'guest_training_finish'];

/**
 * 安全解析时间戳：null/空串/非法值 → null（不返回 0，避免被当成 1970 历史数据）。
 * @param {*} v
 * @returns {number|null} epoch ms
 */
export function atOf(v) {
  if (v == null || v === '') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/**
 * 单条埋点读数的样本新鲜度分类。
 * @param {object} row {event, is_test, created_at}
 * @param {string} [effectiveAt] 隔离生效时刻
 * @returns {{phase:'legacy'|'observed'|'unknown', isTest:boolean, event:string|null, at:string|null}}
 */
export function classifyFreshness(row = {}, effectiveAt = ISOLATION_EFFECTIVE_AT) {
  const src = row && typeof row === 'object' ? row : {};
  const t = atOf(src.created_at ?? src.createdAt);
  const eff = atOf(effectiveAt) ?? Date.parse(ISOLATION_EFFECTIVE_AT);
  const phase = t == null ? 'unknown' : t < eff ? 'legacy' : 'observed';
  return {
    phase,
    isTest: src.is_test === true || src.is_test === 't' || src.is_test === 'true',
    event: src.event ?? null,
    at: t == null ? null : new Date(t).toISOString(),
  };
}

/**
 * 审计一批埋点读数是否「有资格」支撑隔离诊断（纯函数）。
 *
 * @param {object} o
 * @param {Array<object>} [o.rows]           DB 行：{event, is_test, created_at}
 * @param {string} [o.effectiveAt]           隔离生效时刻
 * @param {string[]} [o.watched]              事件白名单；null = 不过滤（调用方 verifyRelease 默认传首训两类）
 * @returns {{
 *   verdict:'no-data'|'legacy-only'|'observed-untagged'|'isolated',
 *   ok:boolean, conclusive:boolean, needsEvidence:boolean, note:string,
 *   effectiveAt:string, watched:string[],
 *   counts:{total:number,legacy:number,observed:number,observedTest:number,observedUntagged:number,unknownTime:number}
 * }}
 */
export function auditIsolationFreshness(o = {}) {
  // 显式判空：auditIsolationFreshness(null) 不应抛 TypeError（v7「只读展示函数须判 null」教训）
  const src = o && typeof o === 'object' ? o : {};
  const rows = src.rows;
  const effectiveAt = src.effectiveAt == null ? ISOLATION_EFFECTIVE_AT : src.effectiveAt;
  const watched = src.watched == null ? null : src.watched;
  const eff = atOf(effectiveAt) ?? Date.parse(ISOLATION_EFFECTIVE_AT);
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r === 'object') : [];
  const focus = Array.isArray(watched) && watched.length ? new Set(watched.map(String)) : null;
  const scoped = focus ? list.filter((r) => focus.has(String(r.event))) : list;

  const counts = { total: scoped.length, legacy: 0, observed: 0, observedTest: 0, observedUntagged: 0, unknownTime: 0 };
  for (const r of scoped) {
    const c = classifyFreshness(r, effectiveAt);
    if (c.phase === 'unknown') counts.unknownTime++;
    else if (c.phase === 'legacy') counts.legacy++;
    else {
      counts.observed++;
      if (c.isTest) counts.observedTest++;
      else counts.observedUntagged++;
    }
  }

  let verdict;
  let ok;
  let conclusive;
  let needsEvidence;
  let note;
  if (counts.observed === 0) {
    verdict = counts.legacy > 0 ? 'legacy-only' : 'no-data';
    ok = true; // 历史数据/无数据都不构成缺陷证据，不能阻断发布
    conclusive = false;
    needsEvidence = false;
    note = counts.legacy > 0
      ? `库内 ${counts.legacy} 条均为隔离生效(${effectiveAt})前的历史埋点，其后无新事件；is_test=false 属 schema 默认值，不能据此判定隔离未修。`
      : '无埋点数据，隔离状态不可判定（非缺陷）。';
  } else if (counts.observedUntagged === 0) {
    verdict = 'isolated';
    ok = true;
    conclusive = true;
    needsEvidence = false;
    note = `隔离生效后 ${counts.observed} 条埋点全部带 is_test 标记（测试 ${counts.observedTest}），写入侧隔离已生效。`;
  } else {
    verdict = 'observed-untagged';
    ok = true; // 不能仅凭布尔值判缺陷——修复后 untagged 也可能是真人（本就应 false）
    conclusive = false;
    needsEvidence = true;
    note = `隔离生效后 ${counts.observed} 条中有 ${counts.observedUntagged} 条 is_test=false；可能是真人流量，须结合请求证据判定，不得单凭布尔值判缺陷。`;
  }

  return { verdict, ok, conclusive, needsEvidence, note, effectiveAt, watched: focus ? [...focus] : null, counts };
}

/**
 * 方法论守卫：直接回答「全 is_test=false 读数是否支持『隔离未修』结论」。
 * 只要读数里存在修复前样本且无修复后样本，该结论就被推翻（refuted=true）。
 * 这是把 v42/v43/v44 的误判固化成一条可回归断言的核心函数。
 *
 * @returns {{refuted:boolean, reason:string, legacy:number, observed:number}}
 */
export function refuteUnfixedClaim({ rows = [], effectiveAt = ISOLATION_EFFECTIVE_AT, watched = null } = {}) {
  const a = auditIsolationFreshness({ rows, effectiveAt, watched });
  const refuted = a.counts.observed === 0 && a.counts.legacy > 0;
  return {
    refuted,
    reason: refuted
      ? `读数全部落在修复(${effectiveAt})前，共 ${a.counts.legacy} 条历史数据；用它判定修复效果属时间口径错配。`
      : a.counts.observed > 0
        ? `读数含修复后 ${a.counts.observed} 条样本，可进入诊断；是否未修须结合证据判定。`
        : '无有效读数，不能支持也不能推翻任何结论。',
    legacy: a.counts.legacy,
    observed: a.counts.observed,
  };
}

/**
 * 取数 SQL：拉取受 watched 事件的最近读数（含时间戳与 is_test），供审计纯函数消费。
 * 列名以真实 schema 为准：event / is_test / created_at（analytics_events）。
 * $1 = text[] 事件白名单；$2 = 采样上限。
 */
export const ISOLATION_FRESHNESS_SQL = `
  SELECT event, is_test, created_at
  FROM analytics_events
  WHERE event = ANY($1::text[])
  ORDER BY created_at DESC
  LIMIT $2::int`;

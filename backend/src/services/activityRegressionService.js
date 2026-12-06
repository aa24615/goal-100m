/**
 * RQ-208 活动回归守护：防止「连自测开关都停了」。
 *
 * v18 实测：最后埋点距今约 71h，连自测都停了——即便挂上门也没有「屋内有人」信号。
 * 验收标准（逐条对应）：
 *   ① 每周 ≥ 3 条 blind_start 且非自测号；
 *   ② 最后事件距今 < 12h（周均）。
 *
 * 纯函数，便于单测与定时任务（cron / 周报）调用；取数在调用方，本文件只判定。
 */

/** 活动回归判据（验收标准逐条对应） */
export const ACTIVITY_RULES = {
  windowDays: 7,
  minBlindStart: 3, // 每周至少 3 条 blind_start
  requireNonTest: true, // 且须非自测号
  maxStalenessHours: 12, // 最后事件距今上限（小时）
};

/**
 * 评估活动是否回归（纯函数）。
 *
 * @param {object} o
 * @param {number} [o.blindStartCount]   窗口内 blind_start 条数
 * @param {number} [o.nonTestCount]      其中非自测的条数
 * @param {number} [o.lastEventAgeHours] 最后一条事件的年龄（小时）；null = 时间不可解析
 * @param {number} [o.windowDays]
 * @returns {{
 *   ok:boolean, rules:object, windowDays:number, blindStart:number, nonTest:number,
 *   lastEventAgeHours:number|null, reasons:Array<{code:string, detail:string}>, verdict:string
 * }}
 */
export function assessActivityRegression(o = {}) {
  const src = o && typeof o === 'object' ? o : {};
  const rules = ACTIVITY_RULES;
  const windowDays = Math.max(1, Number(src.windowDays) || rules.windowDays);

  // 数值一律先判 null/空串再 Number：v10 identityOf 的 `Number(null)===0` 教训
  const blindStart = Math.max(0, Number(src.blindStartCount) || 0);
  const nonTest = Math.max(0, Number(src.nonTestCount) || 0);
  const age = src.lastEventAgeHours == null ? null : Math.max(0, Number(src.lastEventAgeHours));

  const reasons = [];

  const enoughVolume = blindStart >= rules.minBlindStart;
  if (!enoughVolume) {
    reasons.push({ code: 'LOW_VOLUME', detail: `blind_start ${blindStart} 条 < ${rules.minBlindStart} 条/周` });
  }

  // 非自测兜底：验收要求「非自测号」——全是非自测也不行，得先有量
  const mostlyNonTest = rules.requireNonTest ? nonTest >= rules.minBlindStart : true;
  if (rules.requireNonTest && !mostlyNonTest) {
    reasons.push({ code: 'TEST_DOMINATED', detail: `非自测 blind_start ${nonTest} 条 < ${rules.minBlindStart} 条` });
  }

  let freshEnough = true;
  if (age == null) {
    reasons.push({ code: 'NO_EVENT', detail: '窗口内无任何事件（或时间不可解析）' });
    freshEnough = false;
  } else if (age > rules.maxStalenessHours) {
    freshEnough = false;
    reasons.push({ code: 'STALE', detail: `最后事件距今 ${age}h > ${rules.maxStalenessHours}h` });
  }

  const ok = reasons.length === 0;
  return {
    ok,
    rules,
    windowDays,
    blindStart,
    nonTest,
    lastEventAgeHours: age,
    reasons,
    verdict: ok
      ? '活动正常：每周有非自测训练发生且信号新鲜。'
      : `活动回归风险：${reasons.map((r) => r.detail).join('；')}`,
  };
}

/**
 * 活动回归取数 SQL（RQ-255/F-134）：一条聚合拿到判定所需的三个数。
 *   - blind_start 在窗口内的条数
 *   - 其中非自测的条数（is_test=false 且用户非自测号）
 *   - 窗口内最后一条事件距今的小时数
 * 取数放调用方（verifyRelease），判定放上面的纯函数，遵守「取数/判定分离」约定。
 * 列名以真实 schema 为准：event / created_at / is_test（无 event_name 列）。
 */
export const ACTIVITY_SIGNAL_SQL = `
  SELECT
    COUNT(*) FILTER (WHERE e.event = 'blind_start')::int AS blind_start,
    COUNT(*) FILTER (WHERE e.event = 'blind_start'
      AND e.is_test = FALSE AND COALESCE(u.is_test, FALSE) = FALSE)::int AS non_test,
    EXTRACT(EPOCH FROM (NOW() - MAX(e.created_at))) / 3600.0 AS last_event_age_hours
  FROM analytics_events e
  LEFT JOIN users u ON u.id = e.user_id
  WHERE e.created_at >= NOW() - ($1::int || ' days')::interval`;

/**
 * 把 ACTIVITY_SIGNAL_SQL 的 DB 行归一化为 assessActivityRegression 的入参。
 * NULL / 空串先判空再 Number（v10 identityOf「Number(null)===0」同族教训）。
 */
export function activitySignalsOf(row = {}) {
  const src = row && typeof row === 'object' ? row : {};
  const n = (v) => (v == null || v === '' ? 0 : Math.max(0, Number(v) || 0));
  const rawAge = src.last_event_age_hours;
  return {
    blindStartCount: n(src.blind_start),
    nonTestCount: n(src.non_test),
    lastEventAgeHours: rawAge == null || rawAge === '' ? null : Math.max(0, Number(rawAge) || 0),
  };
}

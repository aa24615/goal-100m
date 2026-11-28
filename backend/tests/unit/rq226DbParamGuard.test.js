// RQ-226 留痕写入边界回归（修复 22003 / 22001 → 500）
// 锁定 buildObjectionRecord 对 int4 / varchar(600) 列的收敛口径：
// 越界回落 null / 超长截断，合法输入零变化。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildObjectionRecord,
  EVIDENCE_TEXT_MAX_LEN,
  REASON_MAX_LEN,
} from '../../src/services/diagnosisObjectionService.js';
import { INT32_MAX } from '../../src/utils/num.js';

const NOW = new Date('2026-11-29T01:00:00.000Z');
const rec = (raw = {}, evidence = { text: 'ok', sampleSize: 5 }) =>
  buildObjectionRecord(
    { diagnosisKey: 'tier', reason: '边界回归', ...raw },
    { userId: 3, now: NOW, evidence }
  );

test('session_id(int4)：越界/Infinity/小数回落 null，合法正整数原样保留', () => {
  assert.equal(rec({ sessionId: 12 }).sessionId, 12);
  assert.equal(rec({ sessionId: INT32_MAX }).sessionId, INT32_MAX);
  assert.equal(rec({ sessionId: '12' }).sessionId, 12, '既有字符串数字口径保留');
  for (const bad of [INT32_MAX + 1, 1e20, 9999999999, 1.5, -1, 'abc', null, '']) {
    assert.equal(rec({ sessionId: bad }).sessionId, null, `sessionId=${bad} 应回落 null`);
  }
});

test('sample_size(int4)：越界回落 null，0/小数的既有口径不变', () => {
  assert.equal(rec({}, { text: 'ok', sampleSize: 12 }).sampleSize, 12);
  assert.equal(rec({}, { text: 'ok', sampleSize: 0 }).sampleSize, 0);
  assert.equal(rec({}, { text: 'ok', sampleSize: 1.9 }).sampleSize, 1, '向下取整口径保留');
  for (const bad of [INT32_MAX + 1, 1e20, 9999999999, -1, 'abc']) {
    assert.equal(rec({}, { text: 'ok', sampleSize: bad }).sampleSize, null, `sampleSize=${bad} 应回落 null`);
  }
});

test('evidence_text(varchar600)：超长截断到 600，合法短文本与空串零变化', () => {
  assert.equal(rec({}, { text: 'ok' }).evidenceText, 'ok');
  assert.equal(rec({}, { text: 'a'.repeat(600) }).evidenceText.length, 600);
  assert.equal(rec({}, { text: 'a'.repeat(601) }).evidenceText.length, EVIDENCE_TEXT_MAX_LEN);
  assert.equal(rec({}, { text: 'a'.repeat(1000) }).evidenceText.length, EVIDENCE_TEXT_MAX_LEN);
  assert.equal(rec({}, { text: '' }).evidenceText, null);
});

test('三项同时越界时留痕仍可建立，且三个字段全部安全', () => {
  const r = rec({ sessionId: 1e20 }, { text: 'x'.repeat(1000), sampleSize: 1e20 });
  assert.ok(r, '合法诊断项 + 合法归属不应被越界的证据字段拖垮');
  assert.equal(r.sessionId, null);
  assert.equal(r.sampleSize, null);
  assert.equal(r.evidenceText.length, EVIDENCE_TEXT_MAX_LEN);
  assert.ok(r.reason.length < REASON_MAX_LEN);
  assert.equal(r.diagnosisKey, 'tier');
});

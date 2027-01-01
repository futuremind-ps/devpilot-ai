import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dict, t, isRtl, statusKey } from './i18n.ts';

test('ar/en dictionaries have identical keys and non-empty values', () => {
  assert.deepEqual(Object.keys(dict.ar).sort(), Object.keys(dict.en).sort());
  for (const lang of ['ar', 'en'] as const)
    for (const v of Object.values(dict[lang])) assert.ok(v.trim().length > 0);
});
test('rtl + status keys', () => {
  assert.equal(isRtl('ar'), true);
  assert.equal(isRtl('en'), false);
  assert.equal(t('ar', 'dashboard'), 'لوحة التحكم');
  assert.equal(statusKey('done'), 'doneStatus');
  assert.equal(statusKey('in_progress'), 'in_progress');
});

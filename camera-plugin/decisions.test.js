'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const decisions = require('../brand/decisions');

test('Additional orders, not redemptions, generate margin. Break-even is not profit.', () => {
  const inputs = {orders:2, margin:12, funded:3, staffing:0};
  const calc = overrides => decisions.sponsorResult({...inputs,...overrides});
  assert.deepEqual(calc({}), {net:12,breakEven:1});
  assert.deepEqual(calc({orders:1}), {net:0,breakEven:1});
  assert.deepEqual(calc({margin:0}), {net:-12,breakEven:null});
  assert.deepEqual(calc({staffing:13}), {net:-1,breakEven:3});
  assert.deepEqual(calc({orders:10,margin:100,funded:10,staffing:1000}), {net:-40,breakEven:11});
  for (const bad of [{orders:''},{orders:11},{margin:-1},{margin:101},{funded:1.2},{funded:11},{staffing:1001},{staffing:NaN}])
    assert.throws(() => calc(bad), RangeError);
});

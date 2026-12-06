'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const engine = require('../engine');
const db = require('../server/db');

test('起收重量边界按 >= 计算', () => {
  assert.equal(engine.checkWeight(0.1, 30, 0.09).ok, false);
  assert.equal(engine.checkWeight(0.1, 30, 0.1).ok, true);
  assert.equal(engine.checkWeight(0.1, 30, 0.1001).ok, true);
  assert.equal(engine.checkWeight(0.1, 30, 30).ok, true);
  assert.equal(engine.checkWeight(0.1, 30, 30.001).ok, false);
});

test('刚好等于起收重量时仍能正常报价', () => {
  const group = {
    sheet: '测试渠道',
    country: '美国',
    zone: '-',
    line: '-',
    mode: 'band',
    div: 6000,
  };
  const rule = {
    type: 'normal',
    minKg: 0.1,
    maxKg: 30,
    weightBlocks: true,
    div: 6000,
    price_normal: 10,
    fee_normal: 5,
  };
  const input = {
    kg: 0.1,
    L: 10,
    W: 10,
    H: 10,
    attr: '普货',
    buy: 0,
    recv: 0,
  };

  const exact = engine.quote(group, [], input, rule, false);
  assert.equal(exact.blocked, false);
  assert.equal(exact.matched, true);
  assert.ok(exact.total > 0);

  const below = engine.quote(group, [], { ...input, kg: 0.09 }, rule, false);
  assert.equal(below.blocked, true);
});

test('三个引擎副本必须完全一致', () => {
  const root = fs.readFileSync(path.join(__dirname, '..', 'engine.js'));
  assert.deepEqual(fs.readFileSync(path.join(__dirname, '..', 'public', 'engine.js')), root);
  assert.deepEqual(fs.readFileSync(path.join(__dirname, '..', '脚本', 'engine.js')), root);
});

test('未知附加费条件必须失败关闭', () => {
  const group = {
    sheet: '附加费测试', country: '美国', zone: '-', line: '-',
    mode: 'band', div: 6000, countryDiv: 6000,
  };
  const tiers = [{
    mode: 'band', lo: 0, hi: 10, price: 10, fee: 1,
  }];
  const input = { kg: 2, L: 10, W: 10, H: 10, attr: '普货' };
  group.sur = [{ name: '错误条件', fee: 100, cond: [{ typo_condition: 1 }] }];
  const unknown = engine.quote(group, tiers, input, null, true);
  assert.equal(unknown.surFee, 0);

  group.sur = [{ name: '正确条件', fee: 100, cond: [{ weight_gt: 1 }] }];
  const known = engine.quote(group, tiers, input, null, true);
  assert.equal(known.surFee, 100);
});

test('整表数据会补齐结构并拒绝重叠档位', () => {
  const data = db.normalizeData({
    tiers: [{
      sheet: '测试', country: '美国', zone: '-', line: '-', attr: '',
      mode: 'band', lo: 0, hi: 2, price: 10, fee: 0,
    }],
  });
  assert.equal(data.groups.length, 1);
  assert.equal(data.groups[0].currency, 'USD');
  assert.equal(data.countries[0].name, '美国');
  assert.equal(data.meta.tiers, 1);

  assert.throws(() => db.normalizeData({
    tiers: [
      { sheet: '测试', country: '美国', mode: 'band', lo: 0, hi: 2, price: 10, fee: 0 },
      { sheet: '测试', country: '美国', mode: 'band', lo: 2, hi: 5, price: 20, fee: 0 },
    ],
  }), /重量段重叠/);
});

test('dim_ge 按降序逐边比对且同名附加费不重复叠加', () => {
  const group = {
    sheet: '三态测试', country: '美国', zone: '-', line: '-',
    mode: 'band', div: 6000, countryDiv: 6000,
    sur: [
      { name: '超尺附加费', fee: 105, stack: false, cond: [{ dim_ge: [55, 45, 35] }] },
      { name: '超尺寸附加费', fee: 440, stack: true, cond: [{ side_gt: 50 }] },
      { name: '超尺寸附加费', fee: 440, stack: true, cond: [{ girth2_gt: 150 }] },
    ],
  };
  const tiers = [{ mode: 'band', lo: 0, hi: 30, price: 10, fee: 0 }];
  // 任意边顺序 35×55×45 均应命中 dim_ge:[55,45,35]，且两条同名「超尺寸附加费」只收一次
  const hit = engine.quote(group, tiers, { kg: 2, L: 35, W: 55, H: 45, attr: '普货' }, null, true);
  assert.equal(hit.surFee, 545);
  // 60×40×20 最短边小于 35，不应命中 dim_ge:[55,45,35]
  const miss = engine.quote(group, tiers, { kg: 2, L: 60, W: 40, H: 20, attr: '普货' }, null, true);
  assert.equal(miss.surFee, 440);
});

test('dedupeBands 微缝隙不造成死区且相邻档位不重复收费', () => {
  const group = {
    sheet: '缝隙测试', country: '美国', zone: '-', line: '-',
    mode: 'band', div: 10000, countryDiv: 10000,
  };
  const tiers = [
    { mode: 'band', lo: 0, hi: 0.499, price: 100, fee: 10 },
    { mode: 'band', lo: 0.5, hi: 2, price: 80, fee: 12 },
    { mode: 'band', lo: 5, hi: 10, price: 60, fee: 15 },
  ];
  // 37×15×9 ÷ 10000 = 0.4995 kg 落在 [0, 0.499] 与 [0.5, 2] 之间，应命中第一档而非不可发
  const inGap = engine.quote(group, tiers, { kg: 0.1, L: 37, W: 15, H: 9, attr: '普货' }, null, true);
  assert.equal(inGap.blocked, false);
  assert.equal(inGap.matched, true);
  assert.equal(inGap.fee, 10);
  // 真正的大空档 (3kg 在 [0.5,2] 与 [5,10] 之间) 仍应判不可发
  const realGap = engine.quote(group, tiers, { kg: 3, L: 10, W: 10, H: 10, attr: '普货' }, null, true);
  assert.equal(realGap.blocked, true);
  // 触碰档位只取单档不叠加
  const touching = [
    { mode: 'band', lo: 0, hi: 2, price: 50, fee: 5 },
    { mode: 'band', lo: 2, hi: 5, price: 40, fee: 6 },
  ];
  const atEdge = engine.quote(group, touching, { kg: 2, L: 10, W: 10, H: 10, attr: '普货' }, null, true);
  assert.equal(atEdge.freight, 100);
  assert.equal(atEdge.fee, 5);
});

test('无旧 rule 时 countryMinKg 生效、feeByBand 超档取最高档、负汇率归零', () => {
  const group = {
    sheet: '日本专线', country: '日本', zone: '-', line: '-',
    mode: 'band', div: 9000, countryDiv: 9000, countryMinKg: 0.5,
  };
  const tiers = [{ mode: 'band', lo: 0, hi: 30, price: 20, fee: 5 }];
  const tooLight = engine.quote(group, tiers, { kg: 0.2, L: 10, W: 10, H: 10, attr: '普货', fx: -7 }, null, true);
  assert.equal(tooLight.blocked, true);
  assert.equal(tooLight.fx, 0);
  const ok = engine.quote(group, tiers, { kg: 0.5, L: 10, W: 10, H: 10, attr: '普货', fx: -7 }, null, true);
  assert.equal(ok.blocked, false);
  assert.equal(ok.fx, 0);
  assert.equal(ok.locals.custom, 0);

  const bands = [
    { label: '0-2', fee: 10 },
    { label: '2-5', fee: 20 },
    { label: '5-10', fee: 35 },
  ];
  assert.equal(engine.feeByBand(bands, 12), 35);
});

test('normalizeData 过滤非数字 countryDiv 防止存储型 XSS', () => {
  const data = db.normalizeData({
    groups: [{
      sheet: '测试', country: '美国', mode: 'band', div: 6000,
      countryDiv: '<img src=x onerror=alert(1)>',
    }],
    tiers: [{
      sheet: '测试', country: '美国', mode: 'band', lo: 0, hi: 10, price: 10, fee: 0,
    }],
  });
  assert.equal(data.groups[0].countryDiv, undefined);
});

test('altMaxDim 命中后仍校验重量/围长，且 preferRates 不重复收超尺寸费', () => {
  const lim = { maxDim: [55, 40, 35], altMaxDim: [68, 43, 43], maxWt: 20 };
  const group = {
    sheet: '云途测试', country: '美国', zone: '-', line: '-',
    mode: 'band', div: 6000, countryDiv: 6000,
    lim,
    sur: [{ name: '超尺寸附加费', fee: 150, stack: false, cond: [{ dim_gt: [55, 40, 35] }] }],
  };
  const tiers = [{ mode: 'band', lo: 0, hi: 30, price: 10, fee: 0 }];
  // 落入 altMaxDim (60×40×35) 但实重 25kg 超过 maxWt=20kg，必须拦截而非提前放行
  const overweight = engine.quote(group, tiers, { kg: 25, L: 60, W: 40, H: 35, attr: '普货' }, null, true);
  assert.equal(overweight.blocked, true);

  // preferRates 下报价表已有超尺寸附加费时，不叠加旧规则 rule.oversizeFee
  const rule = {
    type: 'normal', minKg: 0.1, maxKg: 30, weightBlocks: false, div: 6000,
    oversizeFee: { l: 55, w: 40, h: 35, fee: 150 },
    overLimit: { l: 68, w: 43, h: 43 },
  };
  // 60×40×35 -> volKg = 14kg, freight = 140, surFee = 150 (不是 150+150=300)，且三边顺序无关
  const q = engine.quote(group, tiers, { kg: 2, L: 35, W: 40, H: 60, attr: '普货' }, rule, true);
  assert.equal(q.blocked, false);
  assert.equal(q.freight, 140);
  assert.equal(q.surFee, 150);

  // 超重件在 weightBlocks:false 规则下也必须拦截，不得按极小体积重低价报价
  const heavy = engine.quote(group, tiers, { kg: 50, L: 10, W: 10, H: 10, attr: '普货' }, rule, true);
  assert.equal(heavy.blocked, true);

  // 空条件 {} 与非法 dim_gt:null 必须失败关闭且不抛异常
  const badSur = {
    ...group,
    sur: [
      { name: '空条件', fee: 99, cond: [{}] },
      { name: '坏维度', fee: 88, cond: [{ dim_gt: null }] },
    ],
  };
  const safe = engine.quote(badSur, tiers, { kg: 2, L: 10, W: 10, H: 10, attr: '普货' }, null, true);
  assert.equal(safe.surFee, 0);
});

test('根目录 index.html 与 public/index.html 必须完全一致', () => {
  const rootHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'));
  const pubHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'));
  assert.deepEqual(pubHtml, rootHtml);
});

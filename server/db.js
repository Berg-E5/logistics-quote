/*
 * 报价数据存储 —— 纯 JSON 文件, 零依赖。多用户: 每个用户一份数据。
 *
 * 目录:
 *   data/users.json         用户库 (见 users.js)
 *   data/users/<用户名>/     该用户的数据
 *       rates.json          当前生效的完整数据集
 *       locks.json          锁定档位 (手工改的价, 整表推送时不覆盖)
 *       changelog.jsonl     变更日志 (一行一条 JSON)
 *   data/admin.token        后台管理令牌 (首次启动自动生成)
 *   data/fx.json            汇率 (全站共用, 与用户无关)
 *
 * 写入用「临时文件 + rename」保证原子性, 进程崩溃不会留下半个文件。
 *
 * scope 就是用户名。DEFAULT_SCOPE 是站点主人 (admin) 的账号,
 * 匿名访问 /api/data 时回落到这里, 保证公开页还能用。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.resolve(process.env.QUOTE_DATA_DIR || path.join(__dirname, '..', 'data'));
const USERS_DIR = path.join(DATA_DIR, 'users');
const TOKEN_FILE = path.join(DATA_DIR, 'admin.token');
const DEFAULT_SCOPE = 'admin';
const CHANGELOG_MAX_BYTES = Math.max(
  1024 * 1024,
  Number.parseInt(process.env.QUOTE_CHANGELOG_MAX_BYTES || String(8 * 1024 * 1024), 10)
    || 8 * 1024 * 1024
);
const COUNTRY_CURRENCY = {
  '美国': 'USD', '加拿大': 'CAD', '墨西哥': 'MXN', '澳大利亚': 'AUD',
  '英国': 'GBP', '沙特阿拉伯': 'SAR', '阿联酋': 'AED',
};
const TIER_MODES = new Set(['band', 'firstnext', 'divider']);
const NUM_EPS = 1e-9;

function normalizeData(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    const e = new Error('数据必须是对象'); e.status = 400; throw e;
  }

  const data = Object.assign({}, input);
  if (!Array.isArray(data.tiers)) {
    const e = new Error('缺少 tiers 数组'); e.status = 400; throw e;
  }
  if (data.groups != null && !Array.isArray(data.groups)) {
    const e = new Error('groups 必须是数组'); e.status = 400; throw e;
  }
  if (data.rules != null && !Array.isArray(data.rules)) {
    const e = new Error('rules 必须是数组'); e.status = 400; throw e;
  }
  if (data.divRules != null && (typeof data.divRules !== 'object' || Array.isArray(data.divRules))) {
    const e = new Error('divRules 必须是对象'); e.status = 400; throw e;
  }

  data.groups = Array.isArray(data.groups) ? data.groups : [];
  data.rules = Array.isArray(data.rules) ? data.rules : [];
  data.divRules = data.divRules || {};

  data.tiers = data.tiers.map((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      const e = new Error(`第 ${i + 1} 条费率不是对象`); e.status = 400; throw e;
    }
    const sheet = String(raw.sheet || '').trim();
    const country = String(raw.country || '').trim();
    const mode = String(raw.mode || 'band');
    const lo = Number(raw.lo);
    const hi = Number(raw.hi);
    const price = Number(raw.price);
    const fee = raw.fee == null || raw.fee === '' ? 0 : Number(raw.fee);
    if (!sheet || !country) {
      const e = new Error(`第 ${i + 1} 条费率缺少渠道或国家`); e.status = 400; throw e;
    }
    if (!TIER_MODES.has(mode)) {
      const e = new Error(`第 ${i + 1} 条费率方式不支持: ${mode}`); e.status = 400; throw e;
    }
    if (!isFinite(lo) || !isFinite(hi) || lo < 0 || hi < lo) {
      const e = new Error(`第 ${i + 1} 条费率重量段无效`); e.status = 400; throw e;
    }
    if (!isFinite(price) || price < 0 || !isFinite(fee) || fee < 0) {
      const e = new Error(`第 ${i + 1} 条费率价格或挂号费无效`); e.status = 400; throw e;
    }
    const tier = Object.assign({}, raw, {
      sheet, country, mode,
      zone: String(raw.zone || '-'),
      line: String(raw.line || '-'),
      attr: String(raw.attr || ''),
      lo, hi, price, fee,
      nextkg: raw.nextkg == null || raw.nextkg === '' ? 0 : Number(raw.nextkg),
      first_kg: raw.first_kg == null || raw.first_kg === '' ? 0 : Number(raw.first_kg),
      next_kg: raw.next_kg == null || raw.next_kg === '' ? 0 : Number(raw.next_kg),
    });
    if (mode === 'firstnext') {
      if (!isFinite(tier.first_kg) || tier.first_kg < 0
          || !isFinite(tier.next_kg) || tier.next_kg < 0
          || !isFinite(tier.nextkg) || tier.nextkg < 0) {
        const e = new Error(`第 ${i + 1} 条首重续重参数无效`); e.status = 400; throw e;
      }
    }
    return tier;
  });

  const groups = [];
  const groupKeys = new Set();
  for (const raw of data.groups) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      const e = new Error('渠道组不是对象'); e.status = 400; throw e;
    }
    const mode = String(raw.mode || 'band');
    if (!TIER_MODES.has(mode)) {
      const e = new Error('渠道组计费方式不支持: ' + mode); e.status = 400; throw e;
    }
    const country = String(raw.country || '').trim();
    const sheet = String(raw.sheet || '').trim();
    if (!sheet || !country) {
      const e = new Error('渠道组缺少渠道或国家'); e.status = 400; throw e;
    }
    const currency = String(raw.currency || raw.cur || COUNTRY_CURRENCY[country] || 'EUR');
    const group = Object.assign({}, raw, {
      sheet, country, mode,
      zone: String(raw.zone || '-'),
      line: String(raw.line || '-'),
      attr: String(raw.attr || ''),
      div: isFinite(Number(raw.div)) && Number(raw.div) > 0 ? Number(raw.div) : 6000,
      cur: currency,
      currency,
    });
    if (raw.countryDiv != null && raw.countryDiv !== '') {
      const cdiv = Number(raw.countryDiv);
      if (isFinite(cdiv) && cdiv > 0) {
        group.countryDiv = cdiv;
      } else {
        delete group.countryDiv;
      }
    } else {
      delete group.countryDiv;
    }
    if (group.countryDivSrc != null) {
      group.countryDivSrc = String(group.countryDivSrc).slice(0, 64);
    }
    const key = divKey(group);
    if (!groupKeys.has(key)) {
      groupKeys.add(key);
      groups.push(group);
    }
  }

  for (const t of data.tiers) {
    const key = divKeyOfTier(t);
    if (groupKeys.has(key)) continue;
    const currency = COUNTRY_CURRENCY[t.country] || 'EUR';
    groups.push({
      sheet: t.sheet, country: t.country, zone: t.zone, line: t.line,
      attr: t.attr, mode: t.mode, div: 6000, cur: currency, currency,
      lead: '', limits: '',
    });
    groupKeys.add(key);
  }

  const byMode = new Map();
  for (const t of data.tiers) {
    const key = divKeyOfTier(t);
    if (!byMode.has(key)) byMode.set(key, []);
    byMode.get(key).push(t);
  }
  for (const [key, tiers] of byMode) {
    const sorted = tiers.slice().sort((a, b) => a.lo - b.lo || a.hi - b.hi);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].lo <= sorted[i - 1].hi + NUM_EPS) {
        const e = new Error(`重量段重叠: ${tierLabel(sorted[i])}`);
        e.status = 400;
        throw e;
      }
    }
  }

  const existingCountries = new Map();
  for (const c of (Array.isArray(data.countries) ? data.countries : [])) {
    const name = String((c && c.name) || '').trim();
    if (!name) continue;
    existingCountries.set(name, String((c && c.label) || name));
  }
  const coveredCountries = [...new Set(groups.map(g => g.country))];
  data.countries = coveredCountries.map(name => ({
    name,
    label: existingCountries.get(name) || name,
  }));

  const channels = new Map();
  for (const g of groups) {
    if (!channels.has(g.sheet)) channels.set(g.sheet, []);
    channels.get(g.sheet).push(g);
  }
  const oldMeta = (data.meta && typeof data.meta === 'object') ? data.meta : {};
  data.meta = Object.assign({}, oldMeta, {
    channels: channels.size,
    groups: groups.length,
    tiers: data.tiers.length,
    countries: data.countries.length,
    countriesAll: coveredCountries.length,
    channelList: [...channels.entries()].map(([sheet, list]) => ({
      sheet,
      groups: list.length,
      attr: [...new Set(list.map(g => g.attr || '通用'))].sort(),
    })),
  });
  data.groups = groups;
  return data;
}

function ensureDir(dir) {
  const d = dir || DATA_DIR;
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(d, 0o700); } catch (e) { /* Windows 忽略 */ }
}

/** 用户名 -> 安全的目录名 (禁止 . / .. 等路径穿越) */
function sanitizeScope(scope) {
  const s = String(scope || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9_.\-]{1,31}$/.test(s) && !s.includes('..') ? s : DEFAULT_SCOPE;
}

function scopeDir(scope) {
  const safe = sanitizeScope(scope);
  const resolved = path.resolve(USERS_DIR, safe);
  const rel = path.relative(path.resolve(USERS_DIR), resolved);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new Error('非法的数据目录 scope: ' + scope);
  }
  return resolved;
}
function ratesPath(scope) { return path.join(scopeDir(scope), 'rates.json'); }
function locksPath(scope) { return path.join(scopeDir(scope), 'locks.json'); }
function changelogPath(scope) { return path.join(scopeDir(scope), 'changelog.jsonl'); }
/** 人工改过的体积重除数 (独立存, 整表导入不会冲掉) */
function divsPath(scope) { return path.join(scopeDir(scope), 'divs.json'); }

/** 原子写: 先写唯一临时文件再 rename, 失败时清理 .tmp 避免残留 */
function atomicWrite(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (e) { /* Windows 忽略 */ }
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch (e) { /* Windows 忽略 */ }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    throw e;
  }
}

const metaCache = new Map(); // ratesPath -> { mtimeMs, size, rev, updatedAt, hasData, tiers }

/** 轻量读取版本元数据 (按 mtime/size 缓存, 避免 /api/version 每次同步解析整份 rates.json) */
function loadMeta(scope) {
  const RATES = ratesPath(scope);
  if (!fs.existsSync(RATES)) {
    metaCache.delete(RATES);
    return { rev: 0, updatedAt: null, hasData: false, tiers: 0 };
  }
  const st = fs.statSync(RATES);
  const hit = metaCache.get(RATES);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return { rev: hit.rev, updatedAt: hit.updatedAt, hasData: hit.hasData, tiers: hit.tiers };
  }
  const cur = load(scope);
  const info = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    rev: cur.rev || 0,
    updatedAt: cur.updatedAt || null,
    hasData: !!cur.data,
    tiers: ((cur.data && cur.data.tiers) || []).length,
  };
  metaCache.set(RATES, info);
  return { rev: info.rev, updatedAt: info.updatedAt, hasData: info.hasData, tiers: info.tiers };
}

/**
 * 旧版是全局一份 (data/rates.json 等), 现在按用户分开。
 * 首次启动把旧文件挪到 admin 的目录里。只做一次, 幂等。
 */
function migrateLegacy(targetScope) {
  ensureDir(DATA_DIR);
  ensureDir(USERS_DIR);
  const scope = targetScope || process.env.QUOTE_ADMIN_USERNAME || DEFAULT_SCOPE;
  const pairs = [
    [path.join(DATA_DIR, 'rates.json'), ratesPath(scope)],
    [path.join(DATA_DIR, 'locks.json'), locksPath(scope)],
    [path.join(DATA_DIR, 'divs.json'), divsPath(scope)],
    [path.join(DATA_DIR, 'changelog.jsonl'), changelogPath(scope)],
  ];
  for (const [from, to] of pairs) {
    if (fs.existsSync(from) && !fs.existsSync(to)) {
      ensureDir(path.dirname(to));
      fs.renameSync(from, to);
      console.log('[db] 旧数据已迁移到 ' + to);
    }
  }
}

/** 读取当前数据集; 没有就返回空壳 */
function load(scope) {
  const RATES = ratesPath(scope);
  if (!fs.existsSync(RATES)) {
    return { rev: 0, updatedAt: null, data: null };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(RATES, 'utf8'));
  } catch (e) {
    console.error('[db] rates.json 解析失败:', e.message);
    const err = new Error('价格数据损坏，已停止写入。请从备份恢复 rates.json');
    err.code = 'RATES_STORE_CORRUPT';
    err.cause = e;
    throw err;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || (raw.data != null && (typeof raw.data !== 'object' || Array.isArray(raw.data)))) {
    const err = new Error('价格数据结构错误，已停止写入。请从备份恢复 rates.json');
    err.code = 'RATES_STORE_CORRUPT';
    throw err;
  }
  // 注意: 这里返回的是**原始数据**, 不套用人工改的除数。
  // 因为 load() 的结果会被 atomicWrite 写回 rates.json —— 如果这里就套了覆盖,
  // 人工改的除数会被固化进主数据文件, 以后「恢复自动」就没得恢复了。
  // 读接口请用 loadView(scope)。
  return {
    rev: raw.rev || 0,
    updatedAt: raw.updatedAt || null,
    data: raw.data || null,
  };
}

/** 读视图: 原始数据 + 套用人工改过的除数 (只给读接口用) */
function loadView(scope) {
  const cur = load(scope);
  if (cur.data && cur.data.groups) {
    applyDivOverrides(cur.data.groups, loadDivs(scope));
  }
  return cur;
}

/* ---------------- 锁定 (手工改的价, 整表推送时不覆盖) ---------------- */

function loadLocks(scope) {
  const LOCKS = locksPath(scope);
  if (!fs.existsSync(LOCKS)) return {};
  let o;
  try {
    o = JSON.parse(fs.readFileSync(LOCKS, 'utf8'));
  } catch (e) {
    console.error('[db] locks.json 解析失败:', e.message);
    const err = new Error('锁定价格数据损坏，已停止写入。请从备份恢复 locks.json');
    err.code = 'LOCKS_STORE_CORRUPT';
    err.cause = e;
    throw err;
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) {
    const err = new Error('锁定价格数据结构错误，已停止写入');
    err.code = 'LOCKS_STORE_CORRUPT';
    throw err;
  }
  return o;
}

/* ---------------- 人工改过的体积重除数 ----------------
 * 跟锁定值一样存在独立文件里:
 *   - 整表导入重写 rates.json 时不会把手工改的除数冲掉
 *   - 「恢复自动」能回到原来的来源 (备注区 / 总目录 / 计算器规则), 而不是
 *     把 countryDiv 删掉 —— 删掉会让来源从「备注区」变成「计算器规则」,
 *     数值可能碰巧一样但来源丢了, 后面就没法跟源报价表对账了。
 *
 * 格式: { "<groupKey>": { div: 8000, orig: { div: 8000, src: "other" } } }
 */

function loadDivs(scope) {
  const F = divsPath(scope);
  if (!fs.existsSync(F)) return {};
  let o;
  try {
    o = JSON.parse(fs.readFileSync(F, 'utf8'));
  } catch (e) {
    console.error('[db] divs.json 解析失败:', e.message);
    const err = new Error('人工体积重配置损坏，已停止写入。请从备份恢复 divs.json');
    err.code = 'DIVS_STORE_CORRUPT';
    err.cause = e;
    throw err;
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) {
    const err = new Error('人工体积重配置结构错误，已停止写入');
    err.code = 'DIVS_STORE_CORRUPT';
    throw err;
  }
  return o;
}

function saveDivs(scope, map) {
  const F = divsPath(scope);
  ensureDir(path.dirname(F));
  atomicWrite(F, JSON.stringify(map, null, 1));
}

/** 把人工改的除数套到 groups 上 (在内存里, 不写 rates.json) */
function applyDivOverrides(groups, overrides) {
  if (!overrides || !Object.keys(overrides).length) return groups;
  for (const g of groups || []) {
    const ov = overrides[divKey(g)];
    if (!ov) continue;
    g.countryDiv = ov.div;
    g.countryDivSrc = 'manual';
    g.divOverride = true;
  }
  return groups;
}

function saveLocks(scope, locks) {
  const LOCKS = locksPath(scope);
  ensureDir(path.dirname(LOCKS));
  atomicWrite(LOCKS, JSON.stringify(locks, null, 1));
  try { fs.chmodSync(LOCKS, 0o600); } catch (e) { /* Windows 忽略 */ }
}

/** 锁定 / 解锁某个费率档 */
function setLock(scope, id, locked, by) {
  const cur = load(scope);
  if (!cur.data) throw new Error('还没有数据');
  const tier = (cur.data.tiers || []).find(x => x.id === id);
  if (!tier) throw new Error('找不到这条费率: ' + id);
  const locks = loadLocks(scope);
  if (locked) {
    locks[id] = {
      price: tier.price, fee: tier.fee,
      ...(tier.mode === 'firstnext' ? { nextkg: tier.nextkg } : {}),
      sheet: tier.sheet, country: tier.country, zone: tier.zone,
      line: tier.line, attr: tier.attr || '',
      mode: tier.mode, lo: tier.lo, hi: tier.hi,
      lockedAt: new Date().toISOString(), by: by || 'admin',
    };
  } else {
    delete locks[id];
  }
  saveLocks(scope, locks);
  // 同步写回数据文件并递增 rev, 防止待确认的导入预览基于过期锁定状态提交
  if (locked) tier.locked = true; else delete tier.locked;
  const rev = (cur.rev || 0) + 1;
  const updatedAt = new Date().toISOString();
  try {
    const next = Object.assign({}, cur, {
      rev,
      data: cur.data,
      updatedAt,
    });
    atomicWrite(ratesPath(scope), JSON.stringify(next, null, 1));
    metaCache.delete(ratesPath(scope));
  } catch (e) {
    console.error('[db] 同步 locked 标记失败:', e.message);
  }
  appendChange(scope, {
    at: updatedAt, rev, by: by || 'admin',
    kind: locked ? 'lock' : 'unlock', id,
    label: [tier.sheet, tier.country, tier.zone, tier.line, tier.attr || '通用',
            tier.mode, `${tier.lo}-${tier.hi}kg`].filter(x => x && x !== '-').join(' / '),
    before: null,
    after: locked
      ? Object.assign({ price: tier.price, fee: tier.fee },
          tier.mode === 'firstnext' ? { nextkg: tier.nextkg } : {})
      : null,
  });
  return { locked: !!locked, rev, count: Object.keys(locks).length };
}

/** 整表保存时, 把锁定的档位还原成锁定时的价格 (含 firstnext 续重价) */
function applyLocks(scope, data) {
  const locks = loadLocks(scope);
  const ids = Object.keys(locks);
  if (!ids.length) return { preserved: 0, missing: [] };
  let preserved = 0;
  const missing = [];
  for (const id of ids) {
    const t = (data.tiers || []).find(x => x.id === id);
    if (!t) { missing.push(id); continue; }
    const l = locks[id];
    const nextDiff = t.mode === 'firstnext' && l.nextkg !== undefined && t.nextkg !== l.nextkg;
    if (t.price !== l.price || t.fee !== l.fee || nextDiff) preserved++;
    t.price = l.price;
    t.fee = l.fee;
    if (t.mode === 'firstnext' && l.nextkg !== undefined) t.nextkg = l.nextkg;
    t.locked = true;
  }
  // 没锁的档位清掉标记
  for (const t of data.tiers || []) {
    if (!locks[t.id]) delete t.locked;
  }
  if (missing.length) {
    for (const id of missing) delete locks[id];
    saveLocks(scope, locks);
  }
  return { preserved, missing };
}

/** 预览态套用锁定价格（不修改 locks.json，返回副本供预览 diff 准确展示实际变化）。 */
function previewLocks(scope, data) {
  const locks = loadLocks(scope);
  const tiers = (data && Array.isArray(data.tiers) ? data.tiers : []).map(t => {
    const copy = Object.assign({}, t);
    const l = locks[copy.id];
    if (l) {
      copy.price = l.price;
      copy.fee = l.fee;
      if (copy.mode === 'firstnext' && l.nextkg !== undefined) copy.nextkg = l.nextkg;
      copy.locked = true;
    } else {
      delete copy.locked;
    }
    return copy;
  });
  return Object.assign({}, data, { tiers });
}

/** 保存整份数据集 (导入用) */
function saveAll(scope, data, note, by) {
  data = normalizeData(data);
  const cur = load(scope);
  // 导入来的数据没有 id, 这里统一补上 (后台改价靠 id 定位)
  ensureIds(data);
  const lockRes = applyLocks(scope, data);
  const rev = (cur.rev || 0) + 1;
  const updatedAt = new Date().toISOString();
  // 算出这次导入到底改了哪些数据 (新增 / 删除 / 价格变动)
  const diff = diffTiers((cur.data && cur.data.tiers) || [], data.tiers || []);
  ensureDir(scopeDir(scope));
  atomicWrite(ratesPath(scope), JSON.stringify({ rev, updatedAt, data }));
  appendChange(scope, {
    at: updatedAt, rev, by: by || 'system', kind: 'import',
    note: note || '整表导入',
    changes: changeSummary(diff),
    lockedPreserved: lockRes.preserved,
  });
  return { rev, updatedAt, lockedPreserved: lockRes.preserved, locksMissing: lockRes.missing.length };
}

/** 原子地改一条费率, 返回改后的整份数据 */
function updateRate(scope, id, patch, by) {
  const cur = load(scope);
  if (!cur.data) throw new Error('还没有数据, 先导入');
  const tiers = cur.data.tiers || [];
  const idx = tiers.findIndex(t => t.id === id);
  if (idx < 0) throw new Error('找不到这条费率: ' + id);

  const before = Object.assign({ price: tiers[idx].price, fee: tiers[idx].fee },
    tiers[idx].mode === 'firstnext' ? { nextkg: tiers[idx].nextkg } : {});
  const after = {};
  if (patch.price != null) {
    const p = Number(patch.price);
    if (!isFinite(p) || p < 0) throw new Error('价格必须是 ≥0 的数字');
    if (p > 100000) throw new Error('价格太大了, 检查是否输错');
    tiers[idx].price = Math.round(p * 100) / 100;
    after.price = tiers[idx].price;
  }
  if (patch.fee != null) {
    const f = Number(patch.fee);
    if (!isFinite(f) || f < 0) throw new Error('挂号费必须是 ≥0 的数字');
    tiers[idx].fee = Math.round(f * 100) / 100;
    after.fee = tiers[idx].fee;
  }
  if (patch.nextkg != null && tiers[idx].mode === 'firstnext') {
    const nk = Number(patch.nextkg);
    if (!isFinite(nk) || nk < 0) throw new Error('续重价必须是 ≥0 的数字');
    if (nk > 100000) throw new Error('续重价太大了, 检查是否输错');
    tiers[idx].nextkg = Math.round(nk * 100) / 100;
    after.nextkg = tiers[idx].nextkg;
  }
  if (!Object.keys(after).length) throw new Error('没有要改的字段');

  // 已锁定的档位, 改价时同步更新锁里的值 (否则下次推送会被旧锁定值覆盖)
  const locks = loadLocks(scope);
  if (locks[id]) {
    if (after.price !== undefined) locks[id].price = after.price;
    if (after.fee !== undefined) locks[id].fee = after.fee;
    if (after.nextkg !== undefined) locks[id].nextkg = after.nextkg;
    saveLocks(scope, locks);
  }

  const rev = (cur.rev || 0) + 1;
  const updatedAt = new Date().toISOString();
  ensureDir(scopeDir(scope));
  atomicWrite(ratesPath(scope), JSON.stringify({ rev, updatedAt, data: cur.data }));

  const t = tiers[idx];
  appendChange(scope, {
    at: updatedAt, rev, by: by || 'admin', kind: 'update',
    id,
    label: [t.sheet, t.country, t.zone, t.line, t.attr || '通用',
            t.mode, `${t.lo}-${t.hi}kg`].filter(x => x && x !== '-').join(' / '),
    before, after,
  });
  return { rev, updatedAt, tier: t };
}

/** 原子地批量改多条费率 (一次 rev 递增、一次写盘、一条汇总变更记录) */
function batchUpdateRates(scope, items, by) {
  const cur = load(scope);
  if (!cur.data) throw new Error('还没有数据, 先导入');
  if (!Array.isArray(items) || !items.length) throw new Error('没有要保存的修改');
  if (items.length > 500) throw new Error('单次批量保存最多 500 条');

  const tiers = cur.data.tiers || [];
  const byId = new Map();
  for (let i = 0; i < tiers.length; i++) byId.set(tiers[i].id, tiers[i]);

  // 第一阶段: 全量校验, 有任何非法输入都不落盘
  const planned = [];
  for (const raw of items) {
    if (!raw || !raw.id) throw new Error('缺少费率档 id');
    const t = byId.get(raw.id);
    if (!t) throw new Error('找不到这条费率: ' + raw.id);
    const patch = {};
    if (raw.price != null) {
      const p = Number(raw.price);
      if (!isFinite(p) || p < 0) throw new Error(`${tierLabel(t)} 价格必须是 ≥0 的数字`);
      if (p > 100000) throw new Error(`${tierLabel(t)} 价格太大了, 检查是否输错`);
      const np = Math.round(p * 100) / 100;
      if (Math.abs(np - (t.price || 0)) > 1e-9) patch.price = np;
    }
    if (raw.fee != null) {
      const f = Number(raw.fee);
      if (!isFinite(f) || f < 0) throw new Error(`${tierLabel(t)} 挂号费必须是 ≥0 的数字`);
      if (f > 100000) throw new Error(`${tierLabel(t)} 挂号费太大了`);
      const nf = Math.round(f * 100) / 100;
      if (Math.abs(nf - (t.fee || 0)) > 1e-9) patch.fee = nf;
    }
    if (raw.nextkg != null && t.mode === 'firstnext') {
      const nk = Number(raw.nextkg);
      if (!isFinite(nk) || nk < 0) throw new Error(`${tierLabel(t)} 续重价必须是 ≥0 的数字`);
      if (nk > 100000) throw new Error(`${tierLabel(t)} 续重价太大了`);
      const nnk = Math.round(nk * 100) / 100;
      if (Math.abs(nnk - (t.nextkg || 0)) > 1e-9) patch.nextkg = nnk;
    }
    if (Object.keys(patch).length) planned.push({ t, patch });
  }
  if (!planned.length) throw new Error('没有需要保存的价格变动');

  // 第二阶段: 原子应用并更新锁
  const locks = loadLocks(scope);
  let locksDirty = false;
  const changeItems = [];
  const updated = [];
  for (const { t, patch } of planned) {
    const label = tierLabel(t);
    if (patch.price !== undefined) {
      changeItems.push({ t: 'price', id: t.id, label, field: 'price', fname: '运费', before: t.price || 0, after: patch.price });
      t.price = patch.price;
      if (locks[t.id]) { locks[t.id].price = patch.price; locksDirty = true; }
    }
    if (patch.fee !== undefined) {
      changeItems.push({ t: 'price', id: t.id, label, field: 'fee', fname: '挂号费', before: t.fee || 0, after: patch.fee });
      t.fee = patch.fee;
      if (locks[t.id]) { locks[t.id].fee = patch.fee; locksDirty = true; }
    }
    if (patch.nextkg !== undefined) {
      changeItems.push({ t: 'price', id: t.id, label, field: 'nextkg', fname: '续重价', before: t.nextkg || 0, after: patch.nextkg });
      t.nextkg = patch.nextkg;
      if (locks[t.id]) { locks[t.id].nextkg = patch.nextkg; locksDirty = true; }
    }
    updated.push(t);
  }
  if (locksDirty) saveLocks(scope, locks);

  const rev = (cur.rev || 0) + 1;
  const updatedAt = new Date().toISOString();
  ensureDir(scopeDir(scope));
  atomicWrite(ratesPath(scope), JSON.stringify({ rev, updatedAt, data: cur.data }));
  appendChange(scope, {
    at: updatedAt, rev, by: by || 'admin', kind: 'batch',
    label: `批量编辑 ${updated.length} 条档位`,
    changes: {
      added: 0, removed: 0, changed: updated.length,
      total: changeItems.length,
      items: changeItems.slice(0, 200),
      truncated: changeItems.length > 200,
    },
  });
  return { rev, updatedAt, count: updated.length, updated };
}

/** 按筛选条件批量调价 (支持百分比或固定金额, 支持 dryRun 预览) */
function bulkAdjustRates(scope, opts, by) {
  const cur = load(scope);
  if (!cur.data) throw new Error('还没有数据, 先导入');
  const o = opts || {};
  const field = ['price', 'fee', 'price_and_nextkg'].includes(o.field) ? o.field : 'price';
  const mode = o.mode === 'fixed' ? 'fixed' : 'percent';
  const val = Number(o.value);
  if (!isFinite(val) || val === 0) throw new Error('调价幅度必须是非 0 数字');
  if (mode === 'percent' && (val <= -95 || val > 500)) throw new Error('百分比调价范围需在 -95% ~ +500% 之间');
  if (mode === 'fixed' && Math.abs(val) > 50000) throw new Error('固定金额调价幅度过大');
  const skipLocked = o.skipLocked !== false;
  const dryRun = o.dryRun === true;

  const filter = o.filter || {};
  const s = String(filter.sheet || '').toLowerCase();
  const c = String(filter.country || '').toLowerCase();
  const kw = String(filter.q || '').toLowerCase();
  const at = String(filter.attr || '').toLowerCase();

  const locks = loadLocks(scope);
  const tiers = cur.data.tiers || [];
  const matched = tiers.filter(t => {
    if (s && !String(t.sheet).toLowerCase().includes(s)) return false;
    if (c && !String(t.country).toLowerCase().includes(c)) return false;
    if (at === '__general__') {
      if (String(t.attr || '') !== '') return false;
    } else if (at && String(t.attr || '').toLowerCase() !== at) {
      return false;
    }
    if (kw) {
      const blob = [t.sheet, t.country, t.zone, t.line, t.attr, t.mode].join(' ').toLowerCase();
      if (!blob.includes(kw)) return false;
    }
    return true;
  });

  const calcNew = (oldVal) => {
    const base = Number(oldVal) || 0;
    const raw = mode === 'percent' ? base * (1 + val / 100) : base + val;
    const clamped = Math.max(0, Math.round(raw * 100) / 100);
    if (clamped > 100000) throw new Error('调价后超出上限 ¥100,000，请检查幅度');
    return clamped;
  };

  let skippedLocked = 0;
  const planned = [];
  for (const t of matched) {
    if (skipLocked && locks[t.id]) { skippedLocked++; continue; }
    const patch = {};
    if (field === 'price' || field === 'price_and_nextkg') {
      const np = calcNew(t.price);
      if (Math.abs(np - (t.price || 0)) > 1e-9) patch.price = np;
    }
    if (field === 'price_and_nextkg' && t.mode === 'firstnext' && t.nextkg != null) {
      const nnk = calcNew(t.nextkg);
      if (Math.abs(nnk - (t.nextkg || 0)) > 1e-9) patch.nextkg = nnk;
    }
    if (field === 'fee') {
      const nf = calcNew(t.fee);
      if (Math.abs(nf - (t.fee || 0)) > 1e-9) patch.fee = nf;
    }
    if (Object.keys(patch).length) planned.push({ t, patch });
  }

  if (dryRun) {
    return {
      matched: matched.length,
      affected: planned.length,
      skippedLocked,
      preview: planned.slice(0, 6).map(({ t, patch }) => ({
        id: t.id,
        label: tierLabel(t),
        oldPrice: t.price, newPrice: patch.price !== undefined ? patch.price : t.price,
        oldFee: t.fee, newFee: patch.fee !== undefined ? patch.fee : t.fee,
        oldNextkg: t.nextkg, newNextkg: patch.nextkg !== undefined ? patch.nextkg : t.nextkg,
      })),
    };
  }

  if (!planned.length) throw new Error('当前筛选条件下没有可调整的档位');

  let locksDirty = false;
  const changeItems = [];
  for (const { t, patch } of planned) {
    const label = tierLabel(t);
    if (patch.price !== undefined) {
      changeItems.push({ t: 'price', id: t.id, label, field: 'price', fname: '运费', before: t.price || 0, after: patch.price });
      t.price = patch.price;
      if (locks[t.id]) { locks[t.id].price = patch.price; locksDirty = true; }
    }
    if (patch.fee !== undefined) {
      changeItems.push({ t: 'price', id: t.id, label, field: 'fee', fname: '挂号费', before: t.fee || 0, after: patch.fee });
      t.fee = patch.fee;
      if (locks[t.id]) { locks[t.id].fee = patch.fee; locksDirty = true; }
    }
    if (patch.nextkg !== undefined) {
      changeItems.push({ t: 'price', id: t.id, label, field: 'nextkg', fname: '续重价', before: t.nextkg || 0, after: patch.nextkg });
      t.nextkg = patch.nextkg;
      if (locks[t.id]) { locks[t.id].nextkg = patch.nextkg; locksDirty = true; }
    }
  }
  if (locksDirty) saveLocks(scope, locks);

  const scopeParts = [filter.sheet, filter.country, filter.attr === '__general__' ? '通用' : filter.attr, filter.q].filter(Boolean);
  const fieldCn = field === 'fee' ? '挂号费' : field === 'price_and_nextkg' ? '运费+续重价' : '运费';
  const deltaCn = mode === 'percent' ? `${val > 0 ? '+' : ''}${val}%` : `${val > 0 ? '+' : ''}¥${val}`;
  const rev = (cur.rev || 0) + 1;
  const updatedAt = new Date().toISOString();
  ensureDir(scopeDir(scope));
  atomicWrite(ratesPath(scope), JSON.stringify({ rev, updatedAt, data: cur.data }));
  appendChange(scope, {
    at: updatedAt, rev, by: by || 'admin', kind: 'batch',
    label: `批量调价 · ${fieldCn} ${deltaCn}` + (scopeParts.length ? ` (${scopeParts.join(' / ')})` : ' (全部)') + ` · ${planned.length} 档`,
    changes: {
      added: 0, removed: 0, changed: planned.length,
      total: changeItems.length,
      items: changeItems.slice(0, 200),
      truncated: changeItems.length > 200,
    },
  });
  return { rev, updatedAt, matched: matched.length, affected: planned.length, skippedLocked };
}

/**
 * 新增一条费率档 (手工加渠道 / 补漏档位)。
 * sheet/country 必填, price 必填, 其余有默认值。
 */
function addRate(scope, spec, by) {
  const cur = load(scope);
  if (!cur.data) throw new Error('还没有数据, 先导入');
  const need = ['sheet', 'country', 'price'];
  for (const k of need) {
    if (spec[k] === undefined || spec[k] === null || spec[k] === '') {
      throw new Error('缺少必填字段: ' + k);
    }
  }
  const mode = String(spec.mode || 'band');
  if (!['band', 'firstnext', 'divider'].includes(mode)) {
    throw new Error('不支持的计费方式: ' + mode);
  }

  const price = Number(spec.price);
  if (!isFinite(price) || price < 0) throw new Error('价格必须是 ≥0 的数字');
  const fee = spec.fee === undefined || spec.fee === null || spec.fee === '' ? 0 : Number(spec.fee);
  if (!isFinite(fee) || fee < 0) throw new Error('挂号费必须是 ≥0 的数字');

  const lo = Number(spec.lo || 0);
  const hi = spec.hi === undefined || spec.hi === null || spec.hi === '' ? 999 : Number(spec.hi);
  if (!isFinite(lo) || !isFinite(hi) || lo < 0 || hi < lo) throw new Error('重量段不对');

  let firstKg = null, nextKg = null, nextPrice = null;
  if (mode === 'firstnext') {
    firstKg = Number(spec.first_kg);
    nextKg = Number(spec.next_kg);
    nextPrice = Number(spec.nextkg);
    if (!isFinite(firstKg) || firstKg <= 0) throw new Error('首重必须 >0 kg');
    if (!isFinite(nextKg) || nextKg <= 0) throw new Error('续重单位必须 >0 kg');
    if (!isFinite(nextPrice) || nextPrice < 0) throw new Error('续重价必须是 ≥0 的数字');
  }

  const sheet = String(spec.sheet).trim();
  const country = String(spec.country).trim();
  if (!sheet || !country) throw new Error('渠道和国家不能为空');

  const tier = {
    sheet,
    country,
    zone: spec.zone || '-',
    line: spec.line || '-',
    attr: spec.attr || '',
    mode,
    lo, hi,
    price: Math.round(price * 100) / 100,
    fee: Math.round(fee * 100) / 100,
    nextkg: nextPrice == null ? null : Math.round(nextPrice * 100) / 100,
    first_kg: firstKg,
    next_kg: nextKg,
  };

  const tiers = cur.data.tiers || (cur.data.tiers = []);
  // 同一计费方式下的重量段不允许重叠，否则一个计费重会同时命中多条并重复收费。
  const dup = tiers.find(x => x.sheet === tier.sheet && x.country === tier.country
    && (x.zone || '-') === tier.zone && (x.line || '-') === tier.line
    && (x.attr || '') === tier.attr && x.mode === tier.mode
    && Number(x.lo) <= hi + 1e-9 && Number(x.hi) >= lo - 1e-9);
  if (dup) throw new Error('这个重量段和已有档位重叠了, 直接改已有那一行');

  ensureIds(cur.data);
  const usedIds = new Set(tiers.map(x => x.id).filter(Boolean));
  tier.id = makeId(tier, usedIds);
  tiers.push(tier);

  // 渠道组也要建一个, 否则前端取不到这个渠道
  const groups = cur.data.groups || (cur.data.groups = []);
  const gk = [tier.sheet, tier.country, tier.zone, tier.line, tier.attr, tier.mode].join('|');
  const existingGroup = groups.find(g => [g.sheet, g.country, g.zone || '-', g.line || '-',
    g.attr || '', g.mode || ''].join('|') === gk);
  if (!existingGroup) {
    const currency = COUNTRY_CURRENCY[country] || 'EUR';
    groups.push({
      sheet: tier.sheet, country: tier.country, zone: tier.zone, line: tier.line,
      attr: tier.attr, mode: tier.mode, div: 6000, cur: currency, currency,
      lead: '', limits: '',
    });
  }

  // 同步更新 countries 和 meta，否则新增新国家后前台下拉框看不到该国家
  const countries = Array.isArray(cur.data.countries) ? cur.data.countries : (cur.data.countries = []);
  if (!countries.some(c => c && c.name === country)) {
    countries.push({ name: country, label: country });
  }
  const channels = new Map();
  for (const g of groups) {
    if (!channels.has(g.sheet)) channels.set(g.sheet, []);
    channels.get(g.sheet).push(g);
  }
  const coveredCountries = new Set(groups.map(g => g.country));
  cur.data.meta = Object.assign({}, (cur.data.meta && typeof cur.data.meta === 'object') ? cur.data.meta : {}, {
    channels: channels.size,
    groups: groups.length,
    tiers: tiers.length,
    countries: countries.length,
    countriesAll: coveredCountries.size,
    channelList: [...channels.entries()].map(([sh, list]) => ({
      sheet: sh,
      groups: list.length,
      attr: [...new Set(list.map(g => g.attr || '通用'))].sort(),
    })),
  });

  const rev = (cur.rev || 0) + 1;
  const updatedAt = new Date().toISOString();
  ensureDir(scopeDir(scope));
  atomicWrite(ratesPath(scope), JSON.stringify({ rev, updatedAt, data: cur.data }));
  appendChange(scope, {
    at: updatedAt, rev, by: by || 'admin', kind: 'add',
    id: tier.id,
    label: [tier.sheet, tier.country, tier.zone, tier.line, tier.attr || '通用',
            tier.mode, `${lo}-${hi}kg`].filter(x => x && x !== '-').join(' / '),
    before: null, after: { price: tier.price, fee: tier.fee },
  });
  return { rev, updatedAt, tier };
}

/** 给每条费率生成稳定 id */
/** 按 (渠道|国家|分区|产品线|属性|方式|下限|上限) 生成稳定 id */
function makeId(t, used) {
  const base = [t.sheet, t.country, t.zone, t.line, t.attr || '', t.mode, t.lo, t.hi].join('|');
  let id = crypto.createHash('sha1').update(base).digest('hex').slice(0, 16);
  let n = 1;
  while (used && used.has(id)) {
    id = crypto.createHash('sha1').update(base + '#' + n).digest('hex').slice(0, 16);
    n++;
  }
  if (used) used.add(id);
  return id;
}

function ensureIds(data) {
  const used = new Set();
  for (const t of data.tiers || []) {
    t.id = makeId(t, used);
  }
  return data;
}

/**
 * 比对整表导入前后的费率库, 算出「到底改了哪些数据」。
 *
 * 关键: makeId 的 base 是 [sheet, country, zone, line, attr, mode, lo, hi],
 * **不含 price/fee** -> 价格变了 id 不变, 可以直接按 id 匹配新旧。
 *
 * 返回:
 *   { added: [...], removed: [...], changed: [...], counts: {...} }
 *   每一项都是 { id, label, price, fee } 或 { id, label, fields: [{field, before, after}] }
 */
function tierLabel(t) {
  return [t.sheet, t.country, t.zone, t.line, t.attr || '通用',
          t.mode, `${t.lo}-${t.hi}kg`].filter(x => x && x !== '-').join(' / ');
}

function diffTiers(oldTiers, newTiers) {
  const oldMap = new Map((oldTiers || []).map(t => [t.id, t]));
  const newMap = new Map((newTiers || []).map(t => [t.id, t]));
  const added = [], removed = [], changed = [];

  for (const t of (newTiers || [])) {
    const o = oldMap.get(t.id);
    if (!o) {
      added.push({ id: t.id, label: tierLabel(t), price: t.price, fee: t.fee });
      continue;
    }
    const fields = [];
    if (Number(o.price) !== Number(t.price)) {
      fields.push({ field: 'price', label: '运费', before: o.price, after: t.price });
    }
    if (Number(o.fee) !== Number(t.fee)) {
      fields.push({ field: 'fee', label: '挂号费', before: o.fee, after: t.fee });
    }
    if (t.mode === 'firstnext' && Number(o.nextkg || 0) !== Number(t.nextkg || 0)) {
      fields.push({ field: 'nextkg', label: '续重价', before: o.nextkg || 0, after: t.nextkg || 0 });
    }
    if (fields.length) {
      changed.push({ id: t.id, label: tierLabel(t), fields });
    }
  }
  for (const t of (oldTiers || [])) {
    if (!newMap.has(t.id)) {
      removed.push({ id: t.id, label: tierLabel(t), price: t.price, fee: t.fee });
    }
  }
  return {
    added, removed, changed,
    counts: { added: added.length, removed: removed.length, changed: changed.length },
  };
}

/** 把差异压成能存进 changelog 的形状 (明细有上限, 计数完整) */
function changeSummary(diff, maxItems) {
  const MAX = maxItems || 200;
  const items = [];
  for (const a of diff.added) {
    items.push({ t: 'added', id: a.id, label: a.label, price: a.price, fee: a.fee });
  }
  for (const c of diff.changed) {
    for (const f of c.fields) {
      items.push({ t: 'price', id: c.id, label: c.label, field: f.field,
                   fname: f.label, before: f.before, after: f.after });
    }
  }
  for (const r of diff.removed) {
    items.push({ t: 'removed', id: r.id, label: r.label, price: r.price, fee: r.fee });
  }
  return {
    added: diff.counts.added,
    removed: diff.counts.removed,
    changed: diff.counts.changed,
    total: items.length,
    items: items.slice(0, MAX),
    truncated: items.length > MAX,
  };
}


/**
 * ---- 体积重除数 (体积数) ----
 *
 * 除数属于「渠道组」(sheet × country × zone × line × attr × mode), 不属于单个档位 ——
 * 同一渠道同一国家的所有重量段共用一个除数。所以改一处会影响整组。
 *
 * 生效优先级 (与 engine.js 一致):
 *   countryDiv  -> 报价表备注区/总目录给的逐国除数 (可人工覆盖)
 *   rule.div    -> 原《物流定价计算器》的规则除数
 *   group.div   -> 专线三线 (体积/6000、/10000、/18000) 的固定除数
 *   6000        -> 兜底, 此时标 divUncertain=true
 */

const DIV_FALLBACK = 6000;

function divLabel(g) {
  return [g.sheet, g.country, g.zone, g.line, g.attr || '通用', g.mode]
    .filter(x => x && x !== '-').join(' / ');
}

function divSrcName(src) {
  return src === 'catalog' ? '总目录'
       : src === 'sheet' ? '备注·本国家'
       : src === 'other' ? '备注·其他国家'
       : src === 'manual' ? '人工填写'
       : src ? String(src) : '报价表';
}

function divKey(g) {
  return [g.sheet, g.country, g.zone || '-', g.line || '-',
          g.attr || '', g.mode || ''].join('|');
}

function divKeyOfTier(t) {
  return [t.sheet, t.country, t.zone || '-', t.line || '-',
          t.attr || '', t.mode || ''].join('|');
}

/** 这个 group 当前实际生效的除数 + 来源 */
/**
 * 把 rules 数组建成 Map —— key 必须和 engine.js / 前端 RULE_MAP 一致:
 *   `${channel}|${section}|${country}|${zone}`
 * (踩过: 之前把数组直接当对象用, 导致「原计算器规则」这一档永远命不中)
 */
function buildRuleMap(rules) {
  const m = new Map();
  for (const r of (rules || [])) {
    m.set(`${r.channel}|${r.section}|${r.country}|${r.zone}`, r);
  }
  return m;
}

/**
 * 这个 group 当前实际生效的除数 + 来源。
 * 优先级跟 engine.js 完全一致:
 *   countryDiv -> rule.div(type=normal) -> mode=='divider' 的 group.div
 *   -> group.div (这是 pack_data.py 硬编码的 6000, 不可信) -> 兜底 6000
 */
function divInfo(g, ruleMap) {
  const r = ruleMap && ruleMap.get ? ruleMap.get(g.ruleKey) : null;
  if (g.countryDiv) {
    // countryDivSrc: sheet=备注区里该国家明写 / other=备注区「其他国家」通用
    //                catalog=总目录第 5 列 / manual=后台人工填写
    const src = g.countryDivSrc === 'catalog' ? '总目录'
              : g.countryDivSrc === 'sheet' ? '备注·本国家'
              : g.countryDivSrc === 'other' ? '备注·其他国家'
              : g.countryDivSrc === 'manual' ? '人工填写'
              : g.countryDivSrc ? String(g.countryDivSrc) : '报价表';
    return { div: Number(g.countryDiv), src, kind: 'sheet',
             uncertain: false, overridden: !!g.divOverride };
  }
  if (r && r.type === 'normal' && r.div) {
    return { div: Number(r.div), src: '计算器规则', kind: 'rule',
             uncertain: false, overridden: false };
  }
  if (g.mode === 'divider' && g.div) {
    return { div: Number(g.div), src: '专线固定', kind: 'divider',
             uncertain: false, overridden: false };
  }
  // 到这一步只剩 pack_data.py 硬编码的 6000 —— 没有真实来源, 算「不确定」
  return {
    div: Number(g.div) || DIV_FALLBACK,
    src: '兜底值', kind: 'none',
    uncertain: true,
    overridden: false,
  };
}

/** 列出所有渠道组的除数 (供后台核对页) */
function listDivs(scope) {
  const cur = loadView(scope);
  if (!cur.data) throw new Error('还没有导入数据');
  const groups = cur.data.groups || [];
  const tiers = cur.data.tiers || [];
  // 统计每组有多少档位
  const cnt = new Map();
  for (const t of tiers) {
    const k = divKeyOfTier(t);
    cnt.set(k, (cnt.get(k) || 0) + 1);
  }
  const ruleMap = buildRuleMap(cur.data.rules);
  return groups.map(g => {
    const k = divKey(g);
    const info = divInfo(g, ruleMap);
    return {
      key: k,
      sheet: g.sheet, country: g.country,
      zone: g.zone || '-', line: g.line || '-',
      attr: g.attr || '', mode: g.mode || '',
      div: info.div, src: info.src, kind: info.kind,
      uncertain: info.uncertain, overridden: info.overridden,
      tiers: cnt.get(k) || 0,
      lead: g.lead || '', cur: g.cur || g.currency || '',
    };
  });
}

/**
 * 改某个渠道组的体积数; div=null 表示恢复自动。
 *
 * 人工覆盖写在独立的 divs.json 里 (不直接改 rates.json):
 *   - 整表导入重写 rates.json 时不会被冲掉
 *   - 存了 orig (原值 + 原来源), 「恢复自动」能精确回到原来的来源
 */
function setDiv(scope, key, div, by) {
  const cur = load(scope);
  if (!cur.data) throw new Error('还没有导入数据');
  const groups = cur.data.groups || [];
  const g = groups.find(x => divKey(x) === key);
  if (!g) throw new Error('找不到这个渠道组: ' + key);

  const ruleMap = buildRuleMap(cur.data.rules);
  const overrides = loadDivs(scope);

  // autoInfo = 当前 rates.json 里的自动取值; beforeInfo = 修改前实际生效的取值（含已有人工覆盖）
  const autoInfo = divInfo(g, ruleMap);
  const existingOv = overrides[key];
  const beforeInfo = existingOv
    ? { div: Number(existingOv.div), src: '人工填写' }
    : { div: autoInfo.div, src: autoInfo.src };

  if (div === null || div === undefined || div === '') {
    // 恢复自动: 仅清除 divs.json 里的人工覆盖，不拿旧 orig 覆盖 rates.json（防止冲掉期间整表导入的新除数）
    delete overrides[key];
    saveDivs(scope, overrides);
    delete g.divOverride;
    const rev = (cur.rev || 0) + 1;
    const updatedAt = new Date().toISOString();
    ensureDir(scopeDir(scope));
    atomicWrite(ratesPath(scope), JSON.stringify({ rev, updatedAt, data: cur.data }));
    appendChange(scope, {
      at: updatedAt, rev, by: by || 'admin', kind: 'div',
      id: key, label: divLabel(g),
      before: beforeInfo,
      after: { div: autoInfo.div, src: autoInfo.src },
    });
    return { rev, updatedAt, key, div: autoInfo.div, src: autoInfo.src };
  }

  const v = Number(div);
  if (!isFinite(v) || v <= 0) throw new Error('体积数必须是 >0 的数字');
  if (v > 100000) throw new Error('体积数太大了, 检查是否输错');
  if (v < 100) throw new Error('体积数太小了 (一般 4000~20000), 检查是否输错');

  // 第一次覆盖时记住原值和原来源作为审计参考
  if (!overrides[key]) {
    overrides[key] = {
      div: v,
      orig: g.countryDiv
        ? { div: Number(g.countryDiv), src: g.countryDivSrc || 'other' }
        : { div: 0, src: '' },     // 0 = 原来就没有 countryDiv
    };
  } else {
    overrides[key].div = v;
  }
  saveDivs(scope, overrides);

  const rev = (cur.rev || 0) + 1;
  const updatedAt = new Date().toISOString();
  ensureDir(scopeDir(scope));
  atomicWrite(ratesPath(scope), JSON.stringify({ rev, updatedAt, data: cur.data }));

  appendChange(scope, {
    at: updatedAt, rev, by: by || 'admin', kind: 'div',
    id: key, label: divLabel(g),
    before: beforeInfo,
    after: { div: v, src: '人工填写' },
  });
  return { rev, updatedAt, key, div: v, src: '人工填写' };
}

function appendChange(scope, entry) {
  const CHANGELOG = changelogPath(scope);
  ensureDir(path.dirname(CHANGELOG));
  try {
    if (fs.existsSync(CHANGELOG) && fs.statSync(CHANGELOG).size >= CHANGELOG_MAX_BYTES) {
      const previous = CHANGELOG + '.1';
      fs.rmSync(previous, { force: true });
      fs.renameSync(CHANGELOG, previous);
    }
  } catch (e) {
    console.error('[db] 改动日志轮转失败:', e.message);
  }
  fs.appendFileSync(CHANGELOG, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(CHANGELOG, 0o600); } catch (e) { /* Windows 忽略 */ }
}

function loadChangeEntries(scope) {
  const current = changelogPath(scope);
  ensureDir(path.dirname(current));
  const lines = [];
  for (const file of [current + '.1', current]) {
    if (!fs.existsSync(file)) continue;
    const part = fs.readFileSync(file, 'utf8').trim();
    if (part) lines.push(...part.split('\n').filter(Boolean));
  }
  const all = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    try { all.push(JSON.parse(lines[i])); } catch (e) { /* 跳过坏行 */ }
  }
  return all;
}

function filterChangeEntries(all, filter) {
  let list = all;
  if (filter && filter.kind) list = list.filter(c => c.kind === filter.kind);
  if (filter && filter.q) {
    const q = String(filter.q).toLowerCase();
    list = list.filter(c => JSON.stringify(c).toLowerCase().indexOf(q) >= 0);
  }
  // 时间范围: since = ISO 时间戳, 只看这个时间之后的改动
  if (filter && filter.since) {
    const since = Date.parse(filter.since);
    if (isFinite(since)) list = list.filter(c => Date.parse(c.at || 0) >= since);
  }
  return list;
}

/** 单次读取并过滤改动日志，同时返回当前页和总数，避免一次请求双倍解析 16MB 日志。 */
function queryChanges(scope, limit, offset, filter) {
  const filtered = filterChangeEntries(loadChangeEntries(scope), filter);
  const off = Number(offset) || 0;
  return {
    changes: filtered.slice(off, off + limit),
    total: filtered.length,
  };
}

function readChanges(scope, limit, offset, filter) {
  return queryChanges(scope, limit, offset, filter).changes;
}

function countChanges(scope, filter) {
  return filterChangeEntries(loadChangeEntries(scope), filter).length;
}

let tokenCache = null; // { mtimeMs, size, ino, value }
const TOKEN_RE = /^[A-Za-z0-9_-]{24,128}$/;

/** 管理令牌: 首次启动生成, 之后从文件读 (带 stat 缓存) */
function getToken() {
  ensureDir();
  const envToken = String(process.env.QUOTE_TOKEN || '').trim();
  if (envToken) {
    if (!TOKEN_RE.test(envToken)) {
      const e = new Error('环境变量 QUOTE_TOKEN 格式不合法（仅允许 24-128 位字母数字下划线横线）');
      e.code = 'ADMIN_TOKEN_INVALID';
      throw e;
    }
    let current = '';
    try { current = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); }
    catch (e) { /* 文件不存在 */ }
    if (current !== envToken) {
      atomicWrite(TOKEN_FILE, envToken);
      try { fs.chmodSync(TOKEN_FILE, 0o600); } catch (e) { /* Windows 忽略 */ }
    }
    try {
      const st = fs.statSync(TOKEN_FILE);
      tokenCache = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, value: envToken };
    } catch (e) { tokenCache = null; }
    return envToken;
  }
  if (fs.existsSync(TOKEN_FILE)) {
    const st = fs.statSync(TOKEN_FILE);
    if (tokenCache && tokenCache.mtimeMs === st.mtimeMs
        && tokenCache.size === st.size && tokenCache.ino === st.ino) {
      return tokenCache.value;
    }
    const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (!TOKEN_RE.test(token)) {
      tokenCache = null;
      const e = new Error('管理令牌文件损坏，请从备份恢复 admin.token');
      e.code = 'ADMIN_TOKEN_CORRUPT';
      throw e;
    }
    tokenCache = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, value: token };
    return token;
  }
  const t = crypto.randomBytes(24).toString('hex');
  atomicWrite(TOKEN_FILE, t);
  try { fs.chmodSync(TOKEN_FILE, 0o600); } catch (e) { /* Windows 忽略 */ }
  const st = fs.statSync(TOKEN_FILE);
  tokenCache = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, value: t };
  return t;
}

function checkToken(token) {
  if (!token) return false;
  const want = getToken();
  const a = Buffer.from(String(token));
  const b = Buffer.from(want);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  normalizeData, diffTiers, changeSummary, tierLabel,
  divKey, divKeyOfTier, divInfo, buildRuleMap, listDivs, setDiv,
  divsPath, loadDivs, saveDivs, applyDivOverrides, divLabel, divSrcName, loadView,
  load, loadMeta, saveAll, updateRate, batchUpdateRates, bulkAdjustRates, addRate, ensureIds, appendChange, queryChanges, readChanges, countChanges,
  setLock, loadLocks, saveLocks, applyLocks, previewLocks,
  getToken, checkToken, atomicWrite,
  DATA_DIR, USERS_DIR, TOKEN_FILE, DEFAULT_SCOPE,
  scopeDir, ratesPath, locksPath, changelogPath, sanitizeScope, migrateLegacy,
};

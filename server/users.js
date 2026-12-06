/*
 * 用户与登录 —— 无第三方依赖, 用 Node 自带的 crypto。
 *
 * 用户库:  data/users.json
 *   admin: {username, salt, hash, role:'admin', system, createdAt}
 *   user : {username, salt, hash, role:'user', ownerAdmin, createdAt}
 * 密钥:    data/secret.key   用来签发会话 cookie
 *
 * 密码用 scrypt 加盐哈希, 不可逆。
 * 会话是无状态的: cookie 里放 {用户, 过期时间}, 用 HMAC 签名, 服务重启也有效。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.resolve(process.env.QUOTE_DATA_DIR || path.join(__dirname, '..', 'data'));
const USERS = path.join(DATA_DIR, 'users.json');
const SECRET = path.join(DATA_DIR, 'secret.key');
const AUDIT = path.join(DATA_DIR, 'security-audit.jsonl');
const SESSION_HOURS = 12;
const AUDIT_MAX_BYTES = Math.max(
  256 * 1024,
  Number.parseInt(process.env.QUOTE_AUDIT_MAX_BYTES || String(4 * 1024 * 1024), 10)
    || 4 * 1024 * 1024
);
const DUMMY_SALT = '00112233445566778899aabbccddeeff';
const DUMMY_HASH = '0'.repeat(128);

let secretCache = null;   // { mtimeMs, size, value }
let usersCache = null;    // { mtimeMs, size, list }

function uniqueTmp(file) {
  return `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
}

function cloneUserRecord(u) {
  if (!u || typeof u !== 'object') return u;
  const copy = Object.assign({}, u);
  if (Array.isArray(u.loginHistory)) {
    copy.loginHistory = u.loginHistory.map(item => Object.assign({}, item));
  }
  return copy;
}

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(DATA_DIR, 0o700); } catch (e) { /* Windows 忽略 */ }
}

/** 读取签名密钥, 没有就生成 (按 mtime/size 缓存, 避免每次请求同步读盘) */
function getSecret() {
  ensureDir();
  if (fs.existsSync(SECRET)) {
    const st = fs.statSync(SECRET);
    if (secretCache && secretCache.mtimeMs === st.mtimeMs && secretCache.size === st.size) {
      return secretCache.value;
    }
    const secret = fs.readFileSync(SECRET, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/i.test(secret)) {
      secretCache = null;
      const e = new Error('会话签名密钥损坏，请从备份恢复 secret.key');
      e.code = 'SESSION_SECRET_CORRUPT';
      throw e;
    }
    secretCache = { mtimeMs: st.mtimeMs, size: st.size, value: secret };
    return secret;
  }
  const s = crypto.randomBytes(32).toString('hex');
  const tmp = uniqueTmp(SECRET);
  try {
    fs.writeFileSync(tmp, s, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (e) { /* Windows 忽略 */ }
    fs.renameSync(tmp, SECRET);
    try { fs.chmodSync(SECRET, 0o600); } catch (e) { /* Windows 忽略 */ }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    throw e;
  }
  const st = fs.statSync(SECRET);
  secretCache = { mtimeMs: st.mtimeMs, size: st.size, value: s };
  return s;
}

/** 合法用户名校验：首字符必须是字母或数字，长度 2-32，且禁止 ".." 防止路径穿越。 */
function isValidUsername(name) {
  const s = String(name || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9_.\-]{1,31}$/.test(s) && !s.includes('..');
}

const USERS_LOCK = USERS + '.lock';
const LOCK_SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
let usersLockDepth = 0;

function sleepMsSync(ms) {
  if (LOCK_SLEEP_BUF) {
    try { Atomics.wait(LOCK_SLEEP_BUF, 0, 0, ms); return; } catch (e) { /* fallback */ }
  }
  const end = Date.now() + ms;
  while (Date.now() < end) { /* fallback */ }
}

/** 跨进程排他锁，序列化 users.json 的读-改-写（防止 CLI 与服务端并发覆盖）。 */
function withUsersLock(fn) {
  if (usersLockDepth > 0) return fn();
  ensureDir();
  const deadline = Date.now() + 5000;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(USERS_LOCK, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}:${Date.now()}\n`);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(USERS_LOCK);
        if (Date.now() - st.mtimeMs > 15000) {
          try { fs.unlinkSync(USERS_LOCK); } catch (e2) { /* ignore */ }
          continue;
        }
      } catch (e2) { /* 锁刚被释放，立即重试 */ continue; }
      if (Date.now() >= deadline) {
        const err = new Error('账号库正忙，请稍后重试');
        err.status = 503;
        throw err;
      }
      sleepMsSync(15);
    }
  }
  usersLockDepth++;
  try {
    return fn();
  } finally {
    usersLockDepth--;
    try { fs.closeSync(fd); } catch (e) { /* ignore */ }
    try { fs.unlinkSync(USERS_LOCK); } catch (e) { /* ignore */ }
  }
}

/** 密码哈希: scrypt + 随机盐 */
function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(password), s, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return { salt: s, hash: h };
}

function verifyPassword(password, user) {
  if (!user || !user.salt || !user.hash) return false;
  if (typeof password !== 'string' || password.length > 256) return false;
  const { hash } = hashPassword(password, user.salt);
  return hashesEqual(hash, user.hash);
}

/** 异步校验，避免 scrypt 阻塞整个 Node 事件循环。 */
function verifyPasswordAsync(password, user) {
  if (!user || !user.salt || !user.hash) return Promise.resolve(false);
  if (typeof password !== 'string' || password.length > 256) return Promise.resolve(false);
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), user.salt, 64,
      { N: 16384, r: 8, p: 1 }, (err, derived) => {
        if (err) return reject(err);
        resolve(hashesEqual(derived.toString('hex'), user.hash));
      });
  });
}

/** 用户不存在时做一次同等成本的虚拟 scrypt，避免通过耗时枚举用户名。 */
function verifyDummyPasswordAsync(password) {
  // 与 verifyPasswordAsync 保持完全一致的入参前置校验，避免超长/非字符串密码触发耗时差异
  if (typeof password !== 'string' || password.length > 256) return Promise.resolve(false);
  return new Promise(resolve => {
    crypto.scrypt(password, DUMMY_SALT, 64, { N: 16384, r: 8, p: 1 }, (err, derived) => {
      if (!err && derived) hashesEqual(derived.toString('hex'), DUMMY_HASH);
      resolve(false);
    });
  });
}

function hashesEqual(hash, expected) {
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function loadUsers(bypassCache) {
  ensureDir();
  if (!fs.existsSync(USERS)) {
    usersCache = null;
    return [];
  }
  const st = fs.statSync(USERS);
  if (!bypassCache && usersCache
      && usersCache.mtimeMs === st.mtimeMs
      && usersCache.ctimeMs === st.ctimeMs
      && usersCache.size === st.size
      && usersCache.ino === st.ino) {
    return usersCache.list.map(cloneUserRecord);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(USERS, 'utf8'));
  } catch (e) {
    usersCache = null;
    console.error('[users] users.json 解析失败:', e.message);
    const err = new Error('账号库损坏，服务已停止写入。请从备份恢复 users.json');
    err.code = 'USERS_STORE_CORRUPT';
    err.cause = e;
    throw err;
  }
  if (!Array.isArray(parsed)) {
    usersCache = null;
    console.error('[users] users.json 结构错误: 顶层必须是数组');
    const err = new Error('账号库结构错误，服务已停止写入。请从备份恢复 users.json');
    err.code = 'USERS_STORE_CORRUPT';
    throw err;
  }
  const seen = new Set();
  for (const u of parsed) {
    if (!u || typeof u !== 'object' || Array.isArray(u)
        || typeof u.username !== 'string' || !u.username.trim()
        || (u.role !== 'admin' && u.role !== 'user')
        || typeof u.salt !== 'string' || typeof u.hash !== 'string') {
      usersCache = null;
      const err = new Error('账号库包含无效账号记录，服务已停止写入');
      err.code = 'USERS_STORE_CORRUPT';
      throw err;
    }
    const key = u.username.toLowerCase();
    if (seen.has(key)) {
      usersCache = null;
      const err = new Error('账号库包含重复用户名，服务已停止写入');
      err.code = 'USERS_STORE_CORRUPT';
      throw err;
    }
    seen.add(key);
  }
  const normalized = normalizeUsers(parsed);
  usersCache = {
    mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino,
    list: normalized.map(cloneUserRecord),
  };
  return normalized;
}

/**
 * 兼容旧账号库:
 * - 第一个管理员自动成为总管理员;
 * - 旧普通用户自动挂到总管理员名下。
 */
function normalizeUsers(users) {
  const admins = users.filter(u => u && u.role === 'admin');
  const systemAdmin = admins.find(u => u.system === true) || admins[0] || null;
  for (const u of users) {
    if (!u || typeof u !== 'object') continue;
    if (u.role === 'admin') {
      u.system = !!systemAdmin && u.username === systemAdmin.username;
      if (!Object.prototype.hasOwnProperty.call(u, 'ownerAdmin')) u.ownerAdmin = null;
      u.disabled = u.disabled === true;
      u.mustChangePassword = u.mustChangePassword === true;
      continue;
    }
    if (u.role !== 'user') u.role = 'user';
    const owner = admins.find(a =>
      a.username.toLowerCase() === String(u.ownerAdmin || '').toLowerCase());
    if (!owner && systemAdmin) u.ownerAdmin = systemAdmin.username;
    u.disabled = u.disabled === true;
    u.mustChangePassword = u.mustChangePassword === true;
  }
  return users;
}

function saveUsers(users) {
  ensureDir();
  normalizeUsers(users);
  const tmp = uniqueTmp(USERS);
  try {
    fs.writeFileSync(tmp, JSON.stringify(users, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (e) { /* Windows 忽略 */ }
    fs.renameSync(tmp, USERS);
    try { fs.chmodSync(USERS, 0o600); } catch (e) { /* Windows 忽略 */ }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    throw e;
  }
  const st = fs.statSync(USERS);
  usersCache = {
    mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino,
    list: users.map(cloneUserRecord),
  };
}

function findUser(username) {
  const u = String(username || '').trim().toLowerCase();
  return loadUsers().find(x => x.username.toLowerCase() === u) || null;
}

function findSystemAdmin() {
  return loadUsers().find(x => x.role === 'admin' && x.system) || null;
}

function findAdmins() {
  return loadUsers().filter(x => x.role === 'admin');
}

/**
 * 角色:
 * - admin + system = 总管理员, 可创建管理员, 可查看全部账号;
 * - admin          = 租户管理员, 只管理自己名下的普通用户和价格表;
 * - user           = 普通用户, 只读所属管理员的价格表。
 */
function createUser(username, password, role, options) {
  const name = String(username || '').trim();
  if (!isValidUsername(name)) {
    throw new Error('用户名须以字母或数字开头，仅含字母数字下划线点横线(不能含 ..)，2-32 位');
  }
  if (!password || String(password).length < 8) {
    throw new Error('密码至少 8 位');
  }
  if (String(password).length > 128) throw new Error('密码不能超过 128 位');
  return withUsersLock(() => {
    const users = loadUsers(true);
    if (users.some(x => x.username.toLowerCase() === name.toLowerCase())) {
      throw new Error('用户已存在: ' + name);
    }
    const opts = options || {};
    const wantedRole = role === 'user' ? 'user' : 'admin';
    const admins = users.filter(x => x.role === 'admin');
    let system = false;
    let ownerAdmin = null;
    if (wantedRole === 'admin') {
      const hasSystem = admins.some(x => x.system);
      system = opts.system === true || !hasSystem;
      if (system && hasSystem) throw new Error('系统只能有一个总管理员账号');
    } else {
      const wantedOwner = String(opts.ownerAdmin || '').trim();
      const owner = wantedOwner
        ? admins.find(x => x.username.toLowerCase() === wantedOwner.toLowerCase())
        : admins.find(x => x.system) || admins[0];
      if (!owner) throw new Error('还没有管理员，不能创建普通用户');
      ownerAdmin = owner.username;
    }
    const { salt, hash } = hashPassword(password);
    const u = {
      username: name, salt, hash,
      role: wantedRole,
      system,
      ownerAdmin,
      disabled: opts.disabled === true,
      mustChangePassword: opts.mustChangePassword === true,
      sessionVersion: 0,
      createdAt: new Date().toISOString(),
    };
    users.push(u);
    saveUsers(users);
    return u;
  });
}

/**
 * 公开注册 —— 默认关闭。
 * 开启后必须由运维通过 QUOTE_REGISTRATION_OWNER 明确指定新用户归属的管理员工作区，
 * 绝不默默归属总管理员，防止开放注册意外暴露总管理员商业价格表。
 */
function registerUser(username, password, confirm, ownerAdmin) {
  const name = String(username || '').trim();
  if (!isValidUsername(name)) {
    throw new Error('用户名须以字母或数字开头，仅含字母数字下划线点横线(不能含 ..)，2-32 位');
  }
  if (/^admin$/i.test(name)) throw new Error('这个用户名不能用');
  const pw = String(password || '');
  if (pw.length < 8) throw new Error('密码至少 8 位');
  if (pw.length > 128) throw new Error('密码太长了');
  if (confirm != null && String(confirm) !== pw) throw new Error('两次输入的密码不一样');
  const targetOwner = String(ownerAdmin || '').trim();
  if (!targetOwner) {
    throw new Error('未配置公开注册归属管理员 (QUOTE_REGISTRATION_OWNER)');
  }
  return withUsersLock(() => {
    const existing = loadUsers(true);
    if (existing.some(x => x.username.toLowerCase() === name.toLowerCase())) {
      throw new Error('这个用户名已经被注册了');
    }
    const ownerRec = existing.find(x => x.username.toLowerCase() === targetOwner.toLowerCase());
    if (!ownerRec || ownerRec.role !== 'admin' || ownerRec.disabled) {
      throw new Error('公开注册归属管理员不可用');
    }
    const u = createUser(name, pw, 'user', { ownerAdmin: ownerRec.username });
    return { username: u.username, role: u.role, ownerAdmin: u.ownerAdmin, createdAt: u.createdAt };
  });
}

function setPassword(username, password) {
  if (!password || String(password).length < 8) throw new Error('密码至少 8 位');
  if (String(password).length > 128) throw new Error('密码不能超过 128 位');
  return withUsersLock(() => {
    const users = loadUsers(true);
    const u = users.find(x => x.username.toLowerCase() === String(username).toLowerCase());
    if (!u) throw new Error('用户不存在: ' + username);
    const { salt, hash } = hashPassword(password);
    u.salt = salt; u.hash = hash;
    u.mustChangePassword = false;
    u.sessionVersion = Number(u.sessionVersion || 0) + 1;
    u.changedAt = new Date().toISOString();
    saveUsers(users);
    return u;
  });
}

/** 撤销某个用户的全部无状态会话。 */
function revokeSessions(username) {
  return withUsersLock(() => {
    const users = loadUsers(true);
    const u = users.find(x => x.username.toLowerCase() === String(username).toLowerCase());
    if (!u) return false;
    u.sessionVersion = Number(u.sessionVersion || 0) + 1;
    u.sessionsRevokedAt = new Date().toISOString();
    saveUsers(users);
    return true;
  });
}

function adminResetPassword(username, password) {
  if (!password || String(password).length < 8) throw new Error('密码至少 8 位');
  if (String(password).length > 128) throw new Error('密码不能超过 128 位');
  return withUsersLock(() => {
    const users = loadUsers(true);
    const u = users.find(x => x.username.toLowerCase() === String(username).toLowerCase());
    if (!u) throw new Error('用户不存在: ' + username);
    const { salt, hash } = hashPassword(password);
    u.salt = salt;
    u.hash = hash;
    u.mustChangePassword = true;
    u.sessionVersion = Number(u.sessionVersion || 0) + 1;
    u.changedAt = new Date().toISOString();
    saveUsers(users);
    return u;
  });
}

function setDisabled(username, disabled) {
  return withUsersLock(() => {
    const users = loadUsers(true);
    const u = users.find(x => x.username.toLowerCase() === String(username).toLowerCase());
    if (!u) throw new Error('用户不存在: ' + username);
    u.disabled = !!disabled;
    u.sessionVersion = Number(u.sessionVersion || 0) + 1;
    u.disabledAt = disabled ? new Date().toISOString() : null;
    u.updatedAt = new Date().toISOString();
    saveUsers(users);
    return u;
  });
}

function appendAudit(event) {
  ensureDir();
  const raw = event || {};
  const entry = {
    at: new Date().toISOString(),
    actor: String(raw.actor || 'system').slice(0, 64),
    action: String(raw.action || 'unknown').slice(0, 64),
    target: raw.target == null ? null : String(raw.target).slice(0, 128),
    ip: raw.ip == null ? null : String(raw.ip).slice(0, 64),
    userAgent: raw.userAgent == null ? null : String(raw.userAgent).slice(0, 240),
    details: raw.details && typeof raw.details === 'object' ? raw.details : null,
  };
  try {
    if (fs.existsSync(AUDIT) && fs.statSync(AUDIT).size >= AUDIT_MAX_BYTES) {
      const previous = AUDIT + '.1';
      fs.rmSync(previous, { force: true });
      fs.renameSync(AUDIT, previous);
    }
    fs.appendFileSync(AUDIT, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(AUDIT, 0o600); } catch (e) { /* Windows 忽略 */ }
  } catch (e) {
    console.error('[users] 写入安全审计日志失败:', e.message);
  }
  return entry;
}

function readAudit(limit) {
  ensureDir();
  const max = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const lines = [];
  for (const file of [AUDIT + '.1', AUDIT]) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (raw) lines.push(...raw.split('\n').filter(Boolean));
  }
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    try {
      const item = JSON.parse(lines[i]);
      if (item && typeof item === 'object') out.push(item);
    } catch (e) { /* 单条坏记录不影响其它审计记录 */ }
  }
  return out;
}

function recordLogin(username, meta) {
  const entry = withUsersLock(() => {
    const users = loadUsers(true);
    const u = users.find(x => x.username.toLowerCase() === String(username).toLowerCase());
    if (!u) return null;
    const info = meta || {};
    const at = new Date().toISOString();
    const ip = info.ip ? String(info.ip).slice(0, 64) : null;
    const userAgent = info.userAgent ? String(info.userAgent).slice(0, 240) : null;
    u.lastLoginAt = at;
    u.lastLoginIp = ip;
    u.lastLoginUserAgent = userAgent;
    u.loginHistory = Array.isArray(u.loginHistory) ? u.loginHistory : [];
    u.loginHistory.unshift({ at, ip, userAgent });
    u.loginHistory = u.loginHistory.slice(0, 20);
    saveUsers(users);
    return { at, username: u.username, ip, userAgent };
  });
  if (!entry) return false;
  appendAudit({
    at: entry.at, actor: entry.username, action: 'login',
    target: entry.username, ip: entry.ip, userAgent: entry.userAgent,
  });
  return true;
}

function deleteUser(username) {
  return withUsersLock(() => {
    const users = loadUsers(true);
    const i = users.findIndex(x => x.username.toLowerCase() === String(username).toLowerCase());
    if (i < 0) throw new Error('用户不存在: ' + username);
    if (users.length === 1) throw new Error('至少要留一个用户');
    if (users[i].role === 'admin') throw new Error('管理员账号不能删除');
    const [u] = users.splice(i, 1);
    saveUsers(users);
    return u;
  });
}

function listUsers() {
  return loadUsers().map(u => ({
    username: u.username, role: u.role, system: !!u.system,
    ownerAdmin: u.role === 'user' ? u.ownerAdmin : null,
    disabled: u.disabled === true,
    mustChangePassword: u.mustChangePassword === true,
    lastLoginAt: u.lastLoginAt || null,
    lastLoginIp: u.lastLoginIp || null,
    lastLoginUserAgent: u.lastLoginUserAgent || null,
    createdAt: u.createdAt, changedAt: u.changedAt,
  }));
}

/** 把旧账号库的归属字段持久化到磁盘。 */
function migrateUsers() {
  return withUsersLock(() => {
    const users = loadUsers(true);
    saveUsers(users);
    return users;
  });
}

// ---------------- 会话 (无状态, HMAC 签名 cookie) ----------------

function sign(payload) {
  const secret = getSecret();
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}

/** 生成会话 cookie 值 */
function makeSession(username) {
  const user = findUser(username);
  const sessionVersion = user ? Number(user.sessionVersion || 0) : 0;
  const payload = Buffer.from(JSON.stringify({
    u: username,
    sv: sessionVersion,
    exp: Date.now() + SESSION_HOURS * 3600 * 1000,
  }), 'utf8').toString('base64url');
  return payload + '.' + sign(payload);
}

/** 判断账号是否有效（本人未被停用，且普通用户的所属管理员也未被停用）。 */
function isAccountDisabled(user, allUsers) {
  if (!user) return true;
  if (user.disabled === true) return true;
  if (user.role === 'user' && user.ownerAdmin) {
    const list = allUsers || loadUsers();
    const owner = list.find(x => x.username.toLowerCase() === String(user.ownerAdmin).toLowerCase());
    if (!owner || owner.disabled === true) return true;
  }
  return false;
}

/** 校验 cookie, 返回用户名或 null */
function readSession(cookieValue) {
  if (!cookieValue) return null;
  const s = String(cookieValue);
  const i = s.lastIndexOf('.');
  if (i < 0) return null;
  const payload = s.slice(0, i);
  const sig = s.slice(i + 1);
  const want = sign(payload);
  const a = Buffer.from(sig);
  const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const obj = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!obj.exp || obj.exp < Date.now()) return null;
    const all = loadUsers();
    const uKey = String(obj.u || '').trim().toLowerCase();
    const user = uKey ? all.find(x => x.username.toLowerCase() === uKey) : null;
    if (!user || isAccountDisabled(user, all)
        || Number(obj.sv) !== Number(user.sessionVersion || 0)) {
      return null;
    }
    return user.username;
  } catch (e) {
    return null;
  }
}

/**
 * 生成 Set-Cookie 头。
 * secure: 站点实际是 https 时传 true (nginx 终止 TLS, 这里按 X-Forwarded-Proto 判断);
 *         本地 http 调试时传 false, 否则浏览器不会回传 Secure cookie。
 */
function cookieHeader(value, maxAgeSec, secure) {
  const parts = [
    `quote_session=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure === undefined) secure = process.env.COOKIE_SECURE !== '0';
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

// ---------------- 登录限流 ----------------

const attempts = new Map();        // ip -> {count, until, seenAt}
const accountAttempts = new Map(); // username(lower) -> {count, until, seenAt}
const tokenAttempts = new Map();   // ip -> {count, until, seenAt}
const registrations = new Map();   // ip -> {count, until, startedAt}  注册限流: 1 小时最多 5 个
const RATE_MAP_LIMIT = 10000;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const LOGIN_IDLE_MS = 10 * 60 * 1000;

function trimRateMap(map) {
  if (map.size <= RATE_MAP_LIMIT) return;
  const now = Date.now();
  // 先清掉已过期条目（包括已解锁和长期不活跃未锁定的记录），尽量不误删正在生效的锁定。
  for (const [k, a] of map) {
    if (map.size <= RATE_MAP_LIMIT) break;
    if ((a.until && now > a.until)
        || (!a.until && a.seenAt && now - a.seenAt > LOGIN_IDLE_MS)
        || (!a.until && a.startedAt && now - a.startedAt >= REGISTER_WINDOW_MS)) {
      map.delete(k);
    }
  }
  // 仍超限时优先淘汰未锁定的旧记录，最后再淘汰最早条目。
  for (const [k, a] of map) {
    if (map.size <= RATE_MAP_LIMIT) break;
    if (!a.until) map.delete(k);
  }
  for (const k of map.keys()) {
    if (map.size <= RATE_MAP_LIMIT) break;
    map.delete(k);
  }
}

/** 注册频率限制: 同一 IP 1 小时内最多注册 5 个账号 */
function checkRegRate(ip) {
  const a = registrations.get(ip);
  if (!a) return true;
  if (!a.startedAt || Date.now() - a.startedAt >= REGISTER_WINDOW_MS) {
    registrations.delete(ip);
    return true;
  }
  return a.count < 5;
}

function noteRegistration(ip) {
  let a = registrations.get(ip);
  if (!a || !a.startedAt || Date.now() - a.startedAt >= REGISTER_WINDOW_MS) {
    a = { count: 0, startedAt: Date.now(), until: 0 };
  }
  a.count++;
  a.until = a.count >= 5 ? a.startedAt + REGISTER_WINDOW_MS : 0;
  registrations.set(ip, a);
  trimRateMap(registrations);
}

function checkRate(ip) {
  const a = attempts.get(ip);
  if (!a) return true;
  // 注意: until 为 0 表示「还没锁」, 不能用 Date.now() > until 判断 ——
  // 那样每��次检查都会把计数器清掉, 限流等于没有。
  if (a.until && Date.now() > a.until) { attempts.delete(ip); return true; }
  if (!a.until && a.seenAt && Date.now() - a.seenAt > 10 * 60 * 1000) {
    attempts.delete(ip);
    return true;
  }
  return a.count < 8;
}

function noteFail(ip) {
  const a = attempts.get(ip) || { count: 0, until: 0 };
  const wasLocked = !!a.until;
  a.count++;
  a.seenAt = Date.now();
  if (a.count >= 8) a.until = Date.now() + 5 * 60 * 1000;    // 锁 5 分钟
  attempts.set(ip, a);
  trimRateMap(attempts);
  return !wasLocked && !!a.until;
}

function clearFail(ip) { attempts.delete(ip); }

function checkAccountRate(username) {
  const key = String(username || '').trim().toLowerCase();
  if (!key) return true;
  const a = accountAttempts.get(key);
  if (!a) return true;
  if (a.until && Date.now() > a.until) { accountAttempts.delete(key); return true; }
  if (!a.until && a.seenAt && Date.now() - a.seenAt > LOGIN_IDLE_MS) {
    accountAttempts.delete(key);
    return true;
  }
  return a.count < 12;
}

function noteAccountFail(username) {
  const key = String(username || '').trim().toLowerCase();
  if (!key) return false;
  const a = accountAttempts.get(key) || { count: 0, until: 0 };
  const wasLocked = !!a.until;
  a.count++;
  a.seenAt = Date.now();
  if (a.count >= 12) a.until = Date.now() + 5 * 60 * 1000;
  accountAttempts.set(key, a);
  trimRateMap(accountAttempts);
  return !wasLocked && !!a.until;
}

function clearAccountFail(username) {
  const key = String(username || '').trim().toLowerCase();
  if (key) accountAttempts.delete(key);
}

function checkTokenRate(ip) {
  const a = tokenAttempts.get(ip);
  if (!a) return true;
  if (a.until && Date.now() > a.until) { tokenAttempts.delete(ip); return true; }
  if (!a.until && a.seenAt && Date.now() - a.seenAt > LOGIN_IDLE_MS) {
    tokenAttempts.delete(ip);
    return true;
  }
  return a.count < 10;
}

function noteTokenFail(ip) {
  const a = tokenAttempts.get(ip) || { count: 0, until: 0 };
  const wasLocked = !!a.until;
  a.count++;
  a.seenAt = Date.now();
  if (a.count >= 10) a.until = Date.now() + 5 * 60 * 1000;
  tokenAttempts.set(ip, a);
  trimRateMap(tokenAttempts);
  return !wasLocked && !!a.until;
}

function clearTokenFail(ip) { tokenAttempts.delete(ip); }

/* ---------------- 被锁的 IP / 账号 (只有总管理员能看/解封) ---------------- */

/**
 * 列出当前被锁的 IP 与账号。
 * kind: 'login' = IP登录失败, 'register' = 注册频繁, 'account' = 账号失败锁定, 'token' = 管理令牌失败
 */
function listRateLocks() {
  const now = Date.now();
  const out = [];
  const push = (map, kind) => {
    for (const [ip, a] of map) {
      if (!a.until || a.until <= now) continue;
      out.push({
        ip, kind, count: a.count,
        until: new Date(a.until).toISOString(),
        remainSec: Math.ceil((a.until - now) / 1000),
      });
    }
  };
  push(attempts, 'login');
  push(registrations, 'register');
  push(accountAttempts, 'account');
  push(tokenAttempts, 'token');
  return out.sort((a, b) => a.until < b.until ? -1 : 1);
}

/** 解封一个 IP 或账号 (所有类型都清掉) */
function unlockRate(ip) {
  const key = String(ip || '').trim();
  const hadLogin = attempts.delete(key);
  const hadReg = registrations.delete(key);
  const hadAccount = accountAttempts.delete(key.toLowerCase());
  const hadToken = tokenAttempts.delete(key);
  return { ip: key, cleared: hadLogin || hadReg || hadAccount || hadToken };
}

/** 全部解封 */
function clearAllRates() {
  const n = attempts.size + registrations.size + accountAttempts.size + tokenAttempts.size;
  attempts.clear();
  registrations.clear();
  accountAttempts.clear();
  tokenAttempts.clear();
  return { cleared: n };
}

module.exports = {
  isValidUsername,
  createUser, registerUser, setPassword, adminResetPassword, setDisabled, recordLogin,
  revokeSessions, deleteUser, listUsers, findUser, isAccountDisabled,
  findSystemAdmin, findAdmins, migrateUsers, normalizeUsers,
  verifyPassword, verifyPasswordAsync, verifyDummyPasswordAsync,
  hashPassword, loadUsers, saveUsers,
  appendAudit, readAudit,
  makeSession, readSession, cookieHeader,
  checkRate, noteFail, clearFail,
  checkAccountRate, noteAccountFail, clearAccountFail,
  checkTokenRate, noteTokenFail, clearTokenFail,
  checkRegRate, noteRegistration,
  listRateLocks, unlockRate, clearAllRates,
  getSecret, USERS, DATA_DIR,
};

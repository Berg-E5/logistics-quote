'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const serverEntry = path.join(root, 'server', 'server.js');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const port = listener.address().port;
      listener.close(() => resolve(port));
    });
  });
}

async function waitForServer(url, child, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error(`server exited with ${child.exitCode}`);
    try {
      const res = await fetch(url);
      if (res.status < 500) return res;
    } catch (e) { /* server is still starting */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('server did not start');
}

function waitForExit(child, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode != null) return resolve(child.exitCode);
    const timer = setTimeout(() => reject(new Error('process did not exit')), timeoutMs);
    child.once('exit', code => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test('损坏的账号和价格存储不会被当成空数据覆盖', () => {
  const dataDir = tempDir('quote-corrupt-store-');
  process.env.QUOTE_DATA_DIR = dataDir;
  const users = require('../server/users');
  const db = require('../server/db');

  const usersFile = path.join(dataDir, 'users.json');
  fs.writeFileSync(usersFile, '{broken users', 'utf8');
  assert.throws(() => users.loadUsers(), err => err.code === 'USERS_STORE_CORRUPT');
  assert.equal(fs.readFileSync(usersFile, 'utf8'), '{broken users');

  const secretFile = path.join(dataDir, 'secret.key');
  fs.writeFileSync(secretFile, 'broken-secret', 'utf8');
  assert.throws(() => users.getSecret(), err => err.code === 'SESSION_SECRET_CORRUPT');

  const ratesFile = db.ratesPath('admin');
  fs.mkdirSync(path.dirname(ratesFile), { recursive: true });
  fs.writeFileSync(ratesFile, '{broken rates', 'utf8');
  assert.throws(() => db.load('admin'), err => err.code === 'RATES_STORE_CORRUPT');
  assert.equal(fs.readFileSync(ratesFile, 'utf8'), '{broken rates');

  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('损坏账号库时服务拒绝启动', async t => {
  const dataDir = tempDir('quote-fail-closed-');
  fs.writeFileSync(path.join(dataDir, 'users.json'), '{broken users', 'utf8');
  const port = await freePort();
  const child = spawn(process.execPath, [serverEntry], {
    cwd: root,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      QUOTE_DATA_DIR: dataDir,
      QUOTE_FX_OFF: '1',
      QUOTE_SUPPRESS_ADMIN_PASSWORD_LOG: '1',
      ADMIN_PASSWORD: 'ReviewAdmin123',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += String(d); });
  t.after(() => {
    if (child.exitCode == null) child.kill('SIGKILL');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const code = await waitForExit(child);
  assert.notEqual(code, 0);
  assert.match(stderr, /关键数据初始化失败|USERS_STORE_CORRUPT|账号库损坏/);
});

test('安全响应头和跨站写入拦截生效', async t => {
  const dataDir = tempDir('quote-security-headers-');
  const port = await freePort();
  const child = spawn(process.execPath, [serverEntry], {
    cwd: root,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      QUOTE_DATA_DIR: dataDir,
      QUOTE_FX_OFF: '1',
      QUOTE_SUPPRESS_ADMIN_PASSWORD_LOG: '1',
      ADMIN_PASSWORD: 'ReviewAdmin123',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += String(d); });
  t.after(() => {
    if (child.exitCode == null) child.kill('SIGKILL');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  const version = await waitForServer(base + '/api/version', child);
  assert.equal(version.status, 200);
  assert.match(version.headers.get('content-security-policy') || '', /object-src 'none'/);
  assert.doesNotMatch(version.headers.get('content-security-policy') || '', /unsafe-eval/);
  assert.match(version.headers.get('permissions-policy') || '', /camera=\(\)/);

  // 后台 Vue 页面必须放行 'unsafe-eval'，否则全部后台页面白屏
  const adminPage = await fetch(base + '/admin');
  assert.equal(adminPage.status, 200);
  assert.match(adminPage.headers.get('content-security-policy') || '', /unsafe-eval/);

  // 畸形 URL 编码必须返回 400 而不能把整个 Node 进程打崩
  const badUri = await fetch(base + '/%ZZ');
  assert.equal(badUri.status, 400);
  const alive = await fetch(base + '/api/version');
  assert.equal(alive.status, 200);

  // 即使 public/data_v2.js 意外存在于磁盘，/%2fdata_v2.js 与 //data_v2.js 也绝不能绕过鉴权泄露
  const roguePublicData = path.join(root, 'public', 'data_v2.js');
  const hadRogue = fs.existsSync(roguePublicData);
  if (!hadRogue) fs.writeFileSync(roguePublicData, 'window.DATA = { secret: "LEAK" };\n', 'utf8');
  t.after(() => {
    if (!hadRogue && fs.existsSync(roguePublicData)) fs.rmSync(roguePublicData, { force: true });
  });
  for (const probe of ['/%2fdata_v2.js', '//data_v2.js', '/data_v2.js']) {
    const res = await fetch(base + probe);
    const txt = await res.text();
    assert.equal(txt.includes('LEAK'), false, `${probe} 不应泄露 public/data_v2.js`);
  }

  // 登录后的空数据账号请求 /data_v2.js 必须得到空壳，不能穿透到静态文件
  const loginRes = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'ReviewAdmin123' }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.getSetCookie?.()[0] || loginRes.headers.get('set-cookie')).split(';')[0];
  const emptyTenantDataJs = await fetch(base + '/data_v2.js', { headers: { Cookie: cookie } });
  const emptyTxt = await emptyTenantDataJs.text();
  assert.equal(emptyTenantDataJs.status, 200);
  assert.equal(emptyTxt.trim(), 'window.DATA = null;');

  const blocked = await fetch(base + '/api/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
    },
    body: JSON.stringify({ username: 'admin', password: 'ReviewAdmin123' }),
  });
  assert.equal(blocked.status, 403);
  assert.match(await blocked.text(), /跨站写入/);
  assert.equal(stderr.includes('关键数据初始化失败'), false);
});

test('公开注册未显式指定归属工作区时拒绝注册', async t => {
  const dataDir = tempDir('quote-reg-owner-');
  const port = await freePort();
  const child = spawn(process.execPath, [serverEntry], {
    cwd: root,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      QUOTE_DATA_DIR: dataDir,
      QUOTE_FX_OFF: '1',
      QUOTE_REGISTRATION_OPEN: '1',
      QUOTE_REGISTRATION_OWNER: '',
      QUOTE_SUPPRESS_ADMIN_PASSWORD_LOG: '1',
      ADMIN_PASSWORD: 'ReviewAdmin123',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  t.after(() => {
    if (child.exitCode == null) child.kill('SIGKILL');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  await waitForServer(base + '/api/version', child);
  const res = await fetch(base + '/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'stranger', password: 'Password123', confirm: 'Password123' }),
  });
  assert.equal(res.status, 403);
  assert.match(await res.text(), /QUOTE_REGISTRATION_OWNER/);
});

test('CLI 使用 QUOTE_DATA_DIR 中的管理令牌', async t => {
  const dataDir = tempDir('quote-cli-data-');
  fs.writeFileSync(path.join(dataDir, 'admin.token'), 'review-token', 'utf8');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [path.join(root, 'server', 'user.js'), 'locks'], {
    cwd: root,
    env: {
      ...process.env,
      QUOTE_DATA_DIR: dataDir,
      QUOTE_URL: 'http://127.0.0.1:1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.on('data', d => { output += String(d); });
  child.stderr.on('data', d => { output += String(d); });
  const code = await waitForExit(child);
  assert.notEqual(code, 0);
  assert.doesNotMatch(output, /找不到管理令牌/);
  assert.match(output, /连不上服务/);
});

test('导入预览和后台日志采用安全默认值', () => {
  const server = fs.readFileSync(path.join(root, 'server', 'server.js'), 'utf8');
  const admin = fs.readFileSync(path.join(root, 'server', 'admin.html'), 'utf8');
  assert.match(server, /QUOTE_IMPORT_CONCURRENCY \|\| '1'/);
  assert.match(server, /QUOTE_IMPORT_PREVIEW_MINUTES \|\| '30'/);
  assert.match(server, /expirePreviewIfNeeded/);
  assert.doesNotMatch(admin, /v-html="(?:welLog|impLog)"/);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const desktop = path.join(root, 'desktop');
const helpers = require('../desktop/helpers');
const pkg = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8'));
const main = fs.readFileSync(path.join(desktop, 'main.js'), 'utf8');
const helpersSrc = fs.readFileSync(path.join(desktop, 'helpers.js'), 'utf8');
const setupHtml = fs.readFileSync(path.join(desktop, 'setup.html'), 'utf8');
const setupJs = fs.readFileSync(path.join(desktop, 'setup.js'), 'utf8');
const preload = fs.readFileSync(path.join(desktop, 'preload.js'), 'utf8');

test('Windows 客户端是只包含远程界面的轻量安装包', () => {
  assert.equal(pkg.version, '1.5.3');
  assert.equal(pkg.build.extraResources, undefined);
  assert.doesNotMatch(pkg.scripts.start, /prepare:python/);
  assert.doesNotMatch(pkg.scripts.dist, /prepare:python/);
  assert.equal(pkg.build.win.icon, 'assets/icon.ico');
  assert.ok(fs.existsSync(path.join(desktop, 'assets', 'icon.ico')));
  for (const file of ['main.js', 'helpers.js', 'setup.html', 'setup.js', 'preload.js', 'connection.html', 'connection.js', 'loading.html', 'loading.js']) {
    assert.ok(pkg.build.files.includes(file), `missing packaged file: ${file}`);
  }
  assert.equal(fs.existsSync(path.join(desktop, 'scripts', 'prepare-python.ps1')), false);
});

test('渲染进程保持隔离且没有本地服务启动路径', () => {
  assert.match(main, /nodeIntegration: false/);
  assert.match(main, /contextIsolation: true/);
  assert.match(main, /sandbox: true/);
  assert.doesNotMatch(main, /utilityProcess|QUOTE_DATA_DIR|QUOTE_REGISTRATION_OPEN|startServerWithPort/);
  assert.doesNotMatch(main, /runAdminCli|本地管理员服务|本机模式/);
  assert.match(main, /autoHideMenuBar: false/);
  assert.match(main, /setMenuBarVisibility\(true\)/);
});

test('首次启动和后续设置只允许连接中央服务器', () => {
  assert.match(main, /function ensureCentralConnection/);
  assert.match(main, /此客户端只允许连接中央服务器/);
  assert.match(main, /payload\?\.mode !== 'remote'/);
  assert.match(helpersSrc, /中央服务器必须使用 HTTPS 地址/);
  assert.match(main, /will-redirect/);
  assert.match(main, /setPermissionRequestHandler/);
  assert.match(main, /clearStorageData/);
  assert.match(main, /transitioningWindow/);
  assert.doesNotMatch(main, /pending\.resolve\(\{ mode: 'local'/);
  assert.match(main, /DEFAULT_SERVER = 'https:\/\/quote\.byberg\.store'/);
  assert.match(main, /serverUrl: settings\.saved\.serverUrl \|\| DEFAULT_SERVER/);
  assert.match(main, /verifyRemoteServer/);
  assert.match(main, /connection:retry/);
  assert.match(main, /服务器设置/);
  assert.match(setupHtml, /强制服务器模式/);
  assert.match(setupHtml, /id="serverUrl"/);
  assert.doesNotMatch(setupHtml, /id="username"|本机独立|高级：本机/);
  assert.match(setupJs, /mode: 'remote'/);
  assert.doesNotMatch(setupJs, /mode: 'local'|localReady|username|password/);
  assert.match(preload, /submit\(payload\)/);
  assert.doesNotMatch(preload, /clipboard\.writeText|\{[^}]*\bclipboard\b[^}]*\}\s*=\s*require/);
  assert.match(preload, /window\.location\.protocol === 'file:'/);
  assert.match(main, /connection:copy/);
  assert.match(main, /if \(gotLock\)/);
  assert.match(main, /preload: path\.join\(__dirname, 'preload\.js'\)/);
});

test('客户端不在本地保存管理员凭据', () => {
  assert.doesNotMatch(main, /safeStorage/);
  assert.doesNotMatch(main, /settings\.password/);
  assert.doesNotMatch(main, /adminSetupVersion/);
  assert.match(main, /delete settings\.saved\.encryptedPassword/);
});

test('后台和桌面菜单都提供前台报价入口', () => {
  assert.match(main, /label: '前台报价'/);
  const adminCommon = fs.readFileSync(path.join(root, 'public', 'admin-common.js'), 'utf8');
  assert.match(adminCommon, /href="\/"><span class="sb-sym">↗<\/span><span>打开前台报价/);
  for (const file of ['admin.html', 'changes.html', 'users.html']) {
    const html = fs.readFileSync(path.join(root, 'server', file), 'utf8');
    assert.match(html, /<AppSidebar/);
  }
});

test('客户端安全检查更新且不静默安装未签名包', () => {
  assert.match(main, /RELEASES_API/);
  assert.match(main, /checkForUpdates/);
  assert.match(main, /compareVersions/);
  assert.match(main, /shell\.openExternal/);
  assert.doesNotMatch(main, /electron-updater|autoUpdater\.quitAndInstall/);
  assert.match(main, /检查更新/);
  assert.match(pkg.scripts.dist, /config\.electronDist=node_modules\/electron\/dist/);
  assert.ok(fs.existsSync(path.join(root, '.github', 'workflows', 'desktop.yml')));
});

test('桌面端安全与更新核心逻辑行为校验 (helpers.js)', async () => {
  // normalizeServerUrl: 支持裸域名自动补 HTTPS，拒绝 HTTP / 凭据 / 子路径
  assert.equal(helpers.normalizeServerUrl('quote.byberg.store'), 'https://quote.byberg.store');
  assert.equal(helpers.normalizeServerUrl('https://quote.byberg.store/'), 'https://quote.byberg.store');
  assert.throws(() => helpers.normalizeServerUrl('http://quote.byberg.store'), /HTTPS/);
  assert.throws(() => helpers.normalizeServerUrl('https://user:pass@quote.byberg.store'), /账号密码/);
  assert.throws(() => helpers.normalizeServerUrl('https://quote.byberg.store/sub'), /子目录/);

  // verifyRemoteServer: 拒绝 302 重定向、HTTP 降级、跨源与旧 apiVersion
  await assert.rejects(
    helpers.verifyRemoteServer('https://quote.example.com', async () => ({ status: 302, ok: false })),
    /重定向/
  );
  await assert.rejects(
    helpers.verifyRemoteServer('https://quote.example.com', async () => ({
      status: 200, ok: true, url: 'https://evil.example.com/api/version',
      json: async () => ({ rev: 1, apiVersion: 3 }),
    })),
    /其他站点/
  );
  await assert.rejects(
    helpers.verifyRemoteServer('https://quote.example.com', async () => ({
      status: 200, ok: true, url: 'https://quote.example.com/api/version',
      json: async () => ({ rev: 1, apiVersion: 2 }),
    })),
    /过旧/
  );
  const okBody = await helpers.verifyRemoteServer('https://quote.example.com', async () => ({
    status: 200, ok: true, url: 'https://quote.example.com/api/version',
    json: async () => ({ rev: 5, apiVersion: 3 }),
  }));
  assert.equal(okBody.rev, 5);

  // compareVersions: 正确处理 SemVer 预发布版本
  assert.equal(helpers.compareVersions('1.5.2', '1.5.2-rc.1'), 1);
  assert.equal(helpers.compareVersions('1.5.2-rc.1', '1.5.2'), -1);
  assert.equal(helpers.compareVersions('1.5.2-rc.2', '1.5.2-rc.1'), 1);
  assert.equal(helpers.compareVersions('1.5.2-rc.1', '1.5.1'), 1);
  assert.equal(helpers.isPrereleaseVersion('1.5.2-rc.1'), true);
  assert.equal(helpers.isPrereleaseVersion('1.5.2'), false);

  // safeReleaseUrl: 阻断路径穿越与任意协议
  assert.equal(
    helpers.safeReleaseUrl('https://github.com/Berg-E5/logistics-quote/releases/../../other/repo/releases/download/v1/x.exe'),
    helpers.RELEASES_PAGE_URL
  );
  assert.equal(helpers.safeReleaseUrl('file:///C:/Windows/System32/calc.exe'), helpers.RELEASES_PAGE_URL);
  assert.equal(
    helpers.safeReleaseUrl('https://github.com/Berg-E5/logistics-quote/releases/tag/v1.5.2'),
    'https://github.com/Berg-E5/logistics-quote/releases/tag/v1.5.2'
  );

  // isBundledPage: 阻断带远程 hostname 的 file:// URL
  const expectedSetupUrl = require('node:url').pathToFileURL(path.join(desktop, 'setup.html')).href;
  assert.equal(helpers.isBundledPage(expectedSetupUrl, desktop, 'setup.html'), true);
  assert.equal(helpers.isBundledPage(expectedSetupUrl.replace('file:///', 'file://attacker/'), desktop, 'setup.html'), false);

  // externalUrl: 只允许合法 HTTPS 外链
  assert.equal(helpers.externalUrl('http://evil.example', 'https://quote.byberg.store'), false);
  assert.equal(helpers.externalUrl('https://quote.byberg.store/admin', 'https://quote.byberg.store'), false);
  assert.equal(helpers.externalUrl('https://github.com/Berg-E5/logistics-quote', 'https://quote.byberg.store'), true);

  // sanitizeWindowBounds: 过滤最小化 -32000 坐标与离线副屏坐标
  const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
  const minBounds = helpers.sanitizeWindowBounds({ x: -32000, y: -32000, width: 160, height: 28 }, displays);
  assert.equal(minBounds.x, undefined);
  assert.equal(minBounds.width, 1100);
  const offscreen = helpers.sanitizeWindowBounds({ x: 3000, y: 100, width: 1400, height: 900 }, displays);
  assert.equal(offscreen.x, undefined);
  const onscreen = helpers.sanitizeWindowBounds({ x: 100, y: 80, width: 1400, height: 900 }, displays);
  assert.equal(onscreen.x, 100);
  assert.equal(onscreen.y, 80);
});

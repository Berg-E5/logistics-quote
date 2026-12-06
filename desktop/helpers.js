'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

const RELEASES_ORIGIN = 'https://github.com';
const RELEASES_PATH_PREFIX = '/Berg-E5/logistics-quote/releases/';
const RELEASES_PAGE_URL = 'https://github.com/Berg-E5/logistics-quote/releases';

function normalizeServerUrl(raw) {
  let value = String(raw || '').trim();
  if (!value) throw new Error('请填写中央服务器地址');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'https://' + value;
  let parsed;
  try { parsed = new URL(value); }
  catch (e) { throw new Error('服务器地址格式不正确'); }
  if (parsed.protocol !== 'https:') {
    throw new Error('中央服务器必须使用 HTTPS 地址');
  }
  if (parsed.username || parsed.password) throw new Error('服务器地址不能包含账号密码');
  if (parsed.search || parsed.hash) throw new Error('服务器地址不能包含查询参数或锚点');
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new Error('客户端需要连接网站根地址，不要填写子目录');
  }
  return parsed.origin;
}

/**
 * 校验中央服务器地址。
 * 使用 redirect: 'manual' 禁止重定向，防止 https -> http 降级跳或跨源劫持。
 */
async function verifyRemoteServer(serverUrl, fetchImpl) {
  const fn = fetchImpl || fetch;
  const expectedOrigin = normalizeServerUrl(serverUrl);
  let res;
  try {
    res = await fn(expectedOrigin + '/api/version', {
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
    });
  } catch (e) {
    throw new Error(`无法连接中央服务器: ${e.message}`);
  }
  if (res.status >= 300 && res.status < 400) {
    throw new Error('中央服务器返回了重定向，请直接填写最终 HTTPS 根地址');
  }
  if (!res.ok) throw new Error(`中央服务器返回 HTTP ${res.status}`);
  if (res.url) {
    let finalUrl;
    try { finalUrl = new URL(res.url); }
    catch (e) { throw new Error('中央服务器响应地址无效'); }
    if (finalUrl.protocol !== 'https:') {
      throw new Error('中央服务器重定向到了非 HTTPS 地址，已拒绝连接');
    }
    if (finalUrl.origin !== expectedOrigin) {
      throw new Error('中央服务器重定向到了其他站点，已拒绝连接');
    }
  }
  let body;
  try { body = await res.json(); }
  catch (e) { throw new Error('填写的地址不是物流报价服务器'); }
  if (!body || !Number.isFinite(Number(body.rev))) {
    throw new Error('中央服务器版本信息不正确');
  }
  if (Number(body.apiVersion) < 3) {
    throw new Error('中央服务器版本过旧，请先升级服务器版');
  }
  return body;
}

/**
 * 解析 SemVer 版本号，保留预发布标识 (如 1.5.2-rc.1)。
 * 返回 { major, minor, patch, prerelease: string[] } 或 null。
 */
function versionParts(value) {
  const match = String(value || '').trim().match(
    /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
  );
  if (!match) return null;
  const prerelease = match[4] ? match[4].split('.').filter(Boolean) : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

function isPrereleaseVersion(value) {
  const p = versionParts(value);
  return !!(p && p.prerelease.length > 0);
}

function compareVersions(a, b) {
  const av = versionParts(a);
  const bv = versionParts(b);
  if (!av || !bv) return 0;
  for (const k of ['major', 'minor', 'patch']) {
    if (av[k] !== bv[k]) return av[k] > bv[k] ? 1 : -1;
  }
  const ap = av.prerelease;
  const bp = bv.prerelease;
  if (ap.length === 0 && bp.length === 0) return 0;
  if (ap.length === 0) return 1;  // 正式版 > 预发布版
  if (bp.length === 0) return -1;
  const len = Math.max(ap.length, bp.length);
  for (let i = 0; i < len; i++) {
    if (i >= ap.length) return -1;
    if (i >= bp.length) return 1;
    const ai = ap[i], bi = bp[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) > Number(bi) ? 1 : -1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai > bi ? 1 : -1;
  }
  return 0;
}

/**
 * 严格校验 GitHub Release URL：使用 URL 规范化解析，阻断 /releases/../../other/repo 路径穿越与非 HTTPS 协议。
 */
function isValidReleaseUrl(value) {
  try {
    const raw = String(value || '').trim();
    if (!raw || /[\r\n]/.test(raw)) return false;
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
      return false;
    }
    if (parsed.username || parsed.password) return false;
    const normalizedPath = path.posix.normalize(parsed.pathname);
    if (normalizedPath !== parsed.pathname && parsed.pathname.includes('..')) return false;
    return normalizedPath === '/Berg-E5/logistics-quote/releases'
      || normalizedPath.startsWith(RELEASES_PATH_PREFIX);
  } catch (e) {
    return false;
  }
}

function safeReleaseUrl(value) {
  return isValidReleaseUrl(value) ? new URL(String(value).trim()).href : RELEASES_PAGE_URL;
}

/**
 * 校验 file:// 页面是否是本应用内置页面：必须 hostname 为空且路径精确匹配，
 * 防止 file://attacker/C:/.../setup.html 绕过路径检查。
 */
function isBundledPage(rawUrl, baseDir, filename, platform) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'file:') return false;
    if (parsed.hostname && parsed.hostname !== '') return false;
    const expected = pathToFileURL(path.join(baseDir, filename)).pathname;
    const plat = platform || process.platform;
    if (plat === 'win32') {
      return decodeURIComponent(parsed.pathname).toLowerCase() === decodeURIComponent(expected).toLowerCase();
    }
    return decodeURIComponent(parsed.pathname) === decodeURIComponent(expected);
  } catch (e) {
    return false;
  }
}

function isAppUrl(url, baseUrl) {
  try {
    const parsed = new URL(String(url || ''));
    const base = new URL(String(baseUrl || ''));
    return parsed.protocol === 'https:' && parsed.origin === base.origin;
  } catch (e) {
    return false;
  }
}

function externalUrl(url, baseUrl) {
  try {
    const parsed = new URL(String(url || ''));
    if (parsed.protocol !== 'https:') return false;
    return !isAppUrl(parsed.href, baseUrl);
  } catch (e) {
    return false;
  }
}

/**
 * 校验上次保存的窗口位置，避免最小化保存的 (-32000,-32000) 或已拔掉的副屏坐标导致窗口不可见。
 */
function sanitizeWindowBounds(saved, displays, defaults) {
  const def = Object.assign({ width: 1440, height: 900, minWidth: 1100, minHeight: 700 }, defaults);
  const src = saved && typeof saved === 'object' ? saved : {};
  const width = Number.isFinite(src.width) ? Math.max(def.minWidth, Math.round(src.width)) : def.width;
  const height = Number.isFinite(src.height) ? Math.max(def.minHeight, Math.round(src.height)) : def.height;
  const out = { width, height };
  if (!Number.isFinite(src.x) || !Number.isFinite(src.y)) return out;
  const x = Math.round(src.x);
  const y = Math.round(src.y);
  if (x <= -10000 || y <= -10000) return out;
  const list = Array.isArray(displays) ? displays : [];
  if (!list.length) return out;
  const visible = list.some(d => {
    const wa = d && (d.workArea || d.bounds);
    if (!wa) return false;
    const overlapX = Math.min(x + width, wa.x + wa.width) - Math.max(x, wa.x);
    const overlapY = Math.min(y + height, wa.y + wa.height) - Math.max(y, wa.y);
    return overlapX >= 100 && overlapY >= 60;
  });
  if (visible) {
    out.x = x;
    out.y = y;
  }
  return out;
}

module.exports = {
  RELEASES_ORIGIN,
  RELEASES_PATH_PREFIX,
  RELEASES_PAGE_URL,
  normalizeServerUrl,
  verifyRemoteServer,
  versionParts,
  isPrereleaseVersion,
  compareVersions,
  isValidReleaseUrl,
  safeReleaseUrl,
  isBundledPage,
  isAppUrl,
  externalUrl,
  sanitizeWindowBounds,
};

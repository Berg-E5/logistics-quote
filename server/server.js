/*
 * 物流报价网站 —— 后端服务 (Node 原生 http, 零第三方依赖)
 *
 * 路由:
 *   GET  /                      前端页面 (public/index.html)
 *   GET  /admin                 后台改价界面
 *   GET  /api/data              完整数据集 (前端同步用)
 *   GET  /api/version           只回版本号 (前端轮询用, 很轻)
 *   GET  /api/rates?sheet=&country=&q=   费率明细 (后台列表用, 需令牌)
 *   PUT  /api/rates/:id         改一条费率 (需令牌)
 *   POST /api/import            整表导入 (需令牌)
 *   GET  /api/changes?limit=&offset=&kind=&q=  变更日志 (需令牌)
 *
 * 环境变量:
 *   PORT        监听端口 (默认 8080)
 *   HOST        监听地址 (默认 127.0.0.1, 由 nginx 反代)
 *   QUOTE_TOKEN 管理令牌 (不给就用 data/admin.token)
 *   QUOTE_IMPORT_CONCURRENCY 同时运行的整表导入数 (默认 1)
 *   QUOTE_IMPORT_PREVIEW_MINUTES 待确认导入预览保留分钟数 (默认 30)
 */
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const db = require('./db');
const users = require('./users');

// ---- 整表导入 (异步任务) ----
// 服务器上脚本目录叫 scripts, 本地开发目录叫「脚本」—— 两个都认。
// (之前硬编码 scripts/, 本地跑导入直接 spawn ENOENT)
const SCRIPTS = (() => {
  for (const d of ['scripts', '脚本']) {
    const p = path.join(__dirname, '..', d);
    if (fs.existsSync(path.join(p, 'run_pipeline.py'))) return p;
  }
  return path.join(__dirname, '..', 'scripts');
})();
const UPLOAD_DIR = path.join(os.tmpdir(), 'quote-import');   // 用 os.tmpdir() 而不是硬编码 /tmp (Windows 下 /tmp 不是有效路径)
const MAX_CONCURRENT_IMPORTS = Math.max(
  1,
  Number.parseInt(process.env.QUOTE_IMPORT_CONCURRENCY || '1', 10) || 1
);
const MAX_IMPORT_BYTES = Math.max(
  1,
  Number.parseInt(process.env.QUOTE_IMPORT_MAX_MB || '40', 10) || 40
) * 1024 * 1024;
const MAX_IMPORT_UNCOMPRESSED_BYTES = Math.max(
  1,
  Number.parseInt(process.env.QUOTE_IMPORT_MAX_UNCOMPRESSED_MB || '256', 10) || 256
) * 1024 * 1024;
const MAX_IMPORT_ZIP_ENTRIES = Math.max(
  100,
  Number.parseInt(process.env.QUOTE_IMPORT_MAX_ZIP_ENTRIES || '5000', 10) || 5000
);
const IMPORT_TIMEOUT_MS = Math.max(
  30000,
  Number.parseInt(process.env.QUOTE_IMPORT_TIMEOUT_MS || '600000', 10) || 600000
);
const MAX_IMPORT_TIERS = Math.max(
  1000,
  Number.parseInt(process.env.QUOTE_IMPORT_MAX_TIERS || '200000', 10) || 200000
);
const API_VERSION = 3;
const IMPORT_STALE_MS = Math.max(
  60 * 60 * 1000,
  Number.parseInt(process.env.QUOTE_IMPORT_STALE_HOURS || '24', 10) * 60 * 60 * 1000
    || 24 * 60 * 60 * 1000
);
const IMPORT_PREVIEW_TTL_MS = Math.max(
  5 * 60 * 1000,
  Number.parseInt(process.env.QUOTE_IMPORT_PREVIEW_MINUTES || '30', 10)
    * 60 * 1000
    || 30 * 60 * 1000
);
let activeImportCount = 0;
// 每个用户一个导入任务, 互不干扰
const importJobs = new Map();
function getJob(scope) {
  if (!importJobs.has(scope)) {
    importJobs.set(scope, {
      state: 'idle', log: [], startedAt: null, result: null, error: null,
      preview: false, pendingData: null, pendingAt: null, baseRev: null,
    });
  }
  return importJobs.get(scope);
}

/** 预览包含整份价格数据，必须按 TTL 释放，避免长期占内存。 */
function expirePreviewIfNeeded(job, force) {
  if (!job || job.state !== 'preview' || !job.pendingAt) return false;
  if (!force && Date.now() - job.pendingAt < IMPORT_PREVIEW_TTL_MS) return false;
  job.state = 'expired';
  job.preview = false;
  job.pendingData = null;
  job.pendingAt = null;
  job.baseRev = null;
  job.result = null;
  job.error = `导入预览已过期（保留 ${Math.round(IMPORT_PREVIEW_TTL_MS / 60000)} 分钟），请重新上传`;
  job.log = [job.error];
  return true;
}

function sweepImportJobs() {
  let expired = 0;
  for (const job of importJobs.values()) {
    if (expirePreviewIfNeeded(job, false)) expired++;
  }
  return expired;
}

/**
 * XLSX 是 ZIP。上传后、交给 openpyxl 前检查中央目录，
 * 防止压缩炸弹把 1.9GB 内存的小服务器打崩。
 */
function inspectXlsxZip(buffer) {
  const fail = (message, status) => {
    const e = new Error(message);
    e.status = status || 400;
    throw e;
  };
  const eocdMin = Math.max(0, buffer.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= eocdMin; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) fail('文件不是完整有效的 .xlsx');
  const disk = buffer.readUInt16LE(eocd + 4);
  const cdDisk = buffer.readUInt16LE(eocd + 6);
  const entries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || entries === 0xffff
      || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    fail('不支持分卷或 ZIP64 格式的 .xlsx');
  }
  if (entries < 1 || entries > MAX_IMPORT_ZIP_ENTRIES) {
    fail(`xlsx 内部文件数异常（${entries}）`, 413);
  }
  if (cdOffset + cdSize > buffer.length) fail('xlsx 中央目录损坏');

  let offset = cdOffset;
  let totalUncompressed = 0;
  for (let i = 0; i < entries; i++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      fail('xlsx 中央目录损坏');
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const uncompressed = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const next = offset + 46 + nameLen + extraLen + commentLen;
    if (next > buffer.length) fail('xlsx 中央目录越界');
    if (flags & 0x1) fail('不支持加密的 .xlsx');
    if (method !== 0 && method !== 8) fail('xlsx 使用了不支持的压缩算法');
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) {
      fail('不支持 ZIP64 格式的 .xlsx');
    }
    const name = buffer.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    if (!name || name.includes('\0') || name.startsWith('/')
        || name.split(/[\\/]/).includes('..')) {
      fail('xlsx 包含不安全路径');
    }
    totalUncompressed += uncompressed;
    if (totalUncompressed > MAX_IMPORT_UNCOMPRESSED_BYTES) {
      fail(`xlsx 解压后超过 ${Math.round(MAX_IMPORT_UNCOMPRESSED_BYTES / 1024 / 1024)} MB`, 413);
    }
    offset = next;
  }
  return { entries, totalUncompressed };
}

// ---- 汇率: 服务端自动抓取 ----
const FX_FILE = path.join(db.DATA_DIR, 'fx.json');
// 脚本目录: 服务器上叫 scripts, 本地项目里叫 脚本 —— 两个都认
function findScript(name) {
  const cands = [
    path.join(__dirname, '..', 'scripts', name),
    path.join(__dirname, '..', '脚本', name),
  ];
  for (const c of cands) if (fs.existsSync(c)) return c;
  return cands[0];
}
const FX_SCRIPT = findScript('fetch_fx.py');
const FX_INTERVAL_MS = 60 * 1000;            // 每 60 秒抓一次中行牌价 (牌价几分钟就变一次)
const FX_MIN_AGE_MS = 5 * 60 * 1000;         // 超过 5 分钟就算过期 (启动时立刻刷新)
const FX_TIMEOUT_MS = 45 * 1000;             // 防止抓取进程网络挂死导致锁永不释放
let fxRefreshInProgress = false;

function readFx() {
  try {
    if (!fs.existsSync(FX_FILE)) return null;
    return JSON.parse(fs.readFileSync(FX_FILE, 'utf8'));
  } catch (e) { return null; }
}

function fxAgeMs() {
  const j = readFx();
  if (!j || !j.updatedAt) return Infinity;
  const t = Date.parse(j.updatedAt);
  return isNaN(t) ? Infinity : Date.now() - t;
}

/** 抓一次汇率 (后台跑, 不阻塞请求, 带超时保护) */
function refreshFx(reason) {
  if (fxRefreshInProgress) {
    console.log('[fx] 上一次刷新尚未结束，跳过本次任务');
    return;
  }
  fxRefreshInProgress = true;
  const py = (process.env.QUOTE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'));
  console.log(`[fx] 开始刷新汇率 (${reason})`);
  const child = spawn(py, [FX_SCRIPT], {
    cwd: path.dirname(FX_SCRIPT),
    env: Object.assign({}, process.env, { QUOTE_DATA_DIR: db.DATA_DIR }),
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  let out = '';
  let timedOut = false;
  const killTimer = setTimeout(() => {
    timedOut = true;
    console.error(`[fx] 刷新超过 ${Math.round(FX_TIMEOUT_MS / 1000)} 秒，终止子进程`);
    killImportTree(child);
  }, FX_TIMEOUT_MS);
  child.stdout.on('data', d => { out += d; if (out.length > 4096) out = out.slice(-2048); });
  child.stderr.on('data', d => { out += d; if (out.length > 4096) out = out.slice(-2048); });
  child.on('error', e => {
    clearTimeout(killTimer);
    console.error('[fx] 刷新失败 (启动进程出错):', e.message);
    fxRefreshInProgress = false;
  });
  child.on('close', code => {
    clearTimeout(killTimer);
    fxRefreshInProgress = false;
    if (code === 0 && !timedOut) {
      const j = readFx();
      console.log(`[fx] 汇率已更新: 取数日 ${j && j.date} · ${j && j.source}`
        + (j && j.publishedAt ? ` · 牌价发布 ${j.publishedAt}` : '')
        + (j && j.rates ? ` · USD ${j.rates['美国']}` : ''));
    } else if (!timedOut) {
      console.error('[fx] 刷新失败, 保留旧汇率:', out.slice(-300));
    }
  });
}

function startFxWatcher() {
  // QUOTE_FX_OFF=1 = **完全不自动抓**。
  // 之前只挡了「启动检查」, 定时任务照跑 —— 本地测试时等于每分钟去打扰一次中行,
  // 还把本地 data/fx.json 改掉。名字叫 OFF 就该真的关干净。
  if (process.env.QUOTE_FX_OFF === '1') {
    console.log('[fx] 自动刷新已关闭 (QUOTE_FX_OFF=1)');
    return;
  }
  const stale = fxAgeMs() > FX_MIN_AGE_MS;
  setInterval(() => refreshFx('定时任务'), FX_INTERVAL_MS);
  refreshFx(stale ? '启动时数据过期' : '启动检查');
}

function cleanupImportWorkspace(workDir) {
  if (!workDir) return;
  const rel = path.relative(UPLOAD_DIR, workDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
  try { fs.rmSync(workDir, { recursive: true, force: true }); }
  catch (e) { console.error('[import] 清理临时目录失败:', e.message); }
}

function cleanupStaleImportWorkspaces() {
  if (!fs.existsSync(UPLOAD_DIR)) return 0;
  let removed = 0;
  const now = Date.now();
  for (const entry of fs.readdirSync(UPLOAD_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('job-')) continue;
    const dir = path.join(UPLOAD_DIR, entry.name);
    try {
      if (now - fs.statSync(dir).mtimeMs < IMPORT_STALE_MS) continue;
      cleanupImportWorkspace(dir);
      removed++;
    } catch (e) {
      console.error('[import] 清理旧临时目录失败:', e.message);
    }
  }
  return removed;
}

/**
 * 同步根目录的离线快照 (仅供本地双击 index.html 使用)。
 * 严禁把任何商业价格写入 public/ 静态目录，避免静态路由穿透或绕过导致商业数据泄露；
 * 且必须从 db.loadView(scope) 生成，确保锁定价与人工体积除数一致生效。
 */
function writeOfflineSnapshotForScope(scope) {
  if (process.env.QUOTE_DESKTOP === '1') return false;
  try {
    const systemAdmin = users.findSystemAdmin();
    const globalScope = systemAdmin ? systemAdmin.username : db.DEFAULT_SCOPE;
    if (scope !== globalScope) return false;
    const cur = db.loadView(scope);
    if (!cur.data) return false;
    const dst = path.join(ROOT, 'data_v2.js');
    fs.writeFileSync(dst, 'window.DATA = ' + JSON.stringify(cur.data) + ';\n', 'utf8');
    return true;
  } catch (e) {
    return false;
  }
}

function killImportTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true,
      });
      killer.on('error', () => { try { child.kill('SIGKILL'); } catch (e2) { /* ignore */ } });
    } catch (e) {
      try { child.kill('SIGKILL'); } catch (e2) { /* ignore */ }
    }
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch (e) { try { child.kill('SIGKILL'); } catch (e2) { /* already exited */ } }
}

function trimJobLog(job, maxLen) {
  if (job.log.length > maxLen) {
    job.log.splice(0, job.log.length - maxLen);
  }
}

function startImport(scope, filename, fileBuffer, options) {
  const importJob = getJob(scope);
  const actor = (options && options.actor) || scope;
  const preReserved = !!(options && options.slotReserved);
  if (importJob.state === 'running') {
    if (preReserved) activeImportCount = Math.max(0, activeImportCount - 1);
    const e = new Error('已经有一个导入任务在跑了, 等它结束');
    e.status = 409;
    throw e;
  }
  if (!preReserved && activeImportCount >= MAX_CONCURRENT_IMPORTS) {
    const e = new Error(`当前已有 ${MAX_CONCURRENT_IMPORTS} 个导入任务在跑, 请稍后再试`);
    e.status = 429;
    throw e;
  }

  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(
    UPLOAD_DIR,
    `job-${db.sanitizeScope(scope)}-`
  ));
  const jobScripts = path.join(workDir, 'scripts');
  const inputPath = path.join(workDir, filename);
  let slotHeld = preReserved;
  let cleaned = false;
  const releaseSlot = () => {
    if (!slotHeld) return;
    slotHeld = false;
    activeImportCount = Math.max(0, activeImportCount - 1);
  };
  const cleanup = () => {
    releaseSlot();
    if (cleaned) return;
    cleaned = true;
    cleanupImportWorkspace(workDir);
  };

  try {
    // 管道里有多个写死的中间文件。每个任务复制一份脚本目录,
    // 让不同用户同时导入时也不会互相覆盖配置、中间产物或结果。
    fs.cpSync(SCRIPTS, jobScripts, { recursive: true });
    fs.writeFileSync(inputPath, fileBuffer);
  } catch (e) {
    cleanup();
    e.status = e.status || 500;
    throw e;
  }

  if (!slotHeld) {
    activeImportCount++;
    slotHeld = true;
  }
  const startRev = db.loadMeta(scope).rev || 0;
  importJob.state = 'running';
  importJob.log = [];
  importJob.result = null;
  importJob.error = null;
  importJob.preview = !!(options && options.previewOnly);
  importJob.pendingData = null;
  importJob.pendingAt = null;
  importJob.baseRev = null;
  importJob.startedAt = new Date().toISOString();
  importJob.file = filename;
  // ---- 进度条 ----
  importJob.step = 0;          // 当前第几步 (1 起)
  importJob.stepTotal = 0;     // 总步数, 第一次收到 STEP 标记才知道
  importJob.stepName = '';     // 当前步骤中文名
  importJob.stepDone = 0;      // 已完成的步骤数
  importJob.stepStartedAt = Date.now();
  importJob.progress = 0;      // 0~100, 含时间平滑
  importJob.stepWeights = [];  // 每步的权重 (pipeline 报上来)
  importJob.doneMs = 0;        // 已完成步骤实测耗时之和
  importJob.stepMs = 0;        // 当前步骤已用时
  const py = (process.env.QUOTE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'));
  const outJson = path.join(workDir, 'result.json');
  const child = spawn(py, [path.join(jobScripts, 'run_pipeline.py'), inputPath, outJson],
                      { cwd: jobScripts, env: Object.assign({}, process.env, {
                        PYTHONHASHSEED: '0' }),
                        detached: process.platform !== 'win32',
                        windowsHide: true });
  const t0 = Date.now();
  let timedOut = false;
  let spawnFailed = false;
  let stdoutBuf = '';
  let stderrBuf = '';

  const handleStdoutLine = (rawLine) => {
    const l = rawLine.replace(/\r$/, '');
    if (!l) return;
    // 进度标记: [pipeline] STEP 3/7 抽取尺寸限制与附加费 w=10
    const m = l.match(/^\[pipeline\]\s+(STEP|DONE)\s+(\d+)\/(\d+)\s*(.*?)(?:\s+w=(\d+))?\s*$/);
    if (m) {
      const kind = m[1], idx = Number(m[2]), tot = Number(m[3]);
      const nm = (m[4] || '').trim();
      const w = Number(m[5]) || 0;
      importJob.stepTotal = tot;
      importJob.stepWeights[idx - 1] = w;
      const cum = n => {
        let sum = 0;
        for (let k = 0; k < n; k++) sum += (importJob.stepWeights[k] || 0);
        return sum;
      };
      if (kind === 'STEP') {
        importJob.step = idx;
        importJob.stepName = nm;
        importJob.stepStartedAt = Date.now();
        importJob.stepMs = 0;
        importJob.progress = Math.min(99, cum(idx - 1));
      } else {
        importJob.stepDone = idx;
        importJob.step = idx;
        importJob.stepMs = Date.now() - importJob.stepStartedAt;
        importJob.doneMs = (importJob.doneMs || 0) + importJob.stepMs;
        importJob.progress = Math.min(99, cum(idx));
      }
      return;
    }
    importJob.log.push(l.replace(/^\[pipeline\]\s*/, ''));
    trimJobLog(importJob, 60);
  };

  const handleStderrLine = (rawLine) => {
    const l = rawLine.replace(/\r$/, '');
    if (!l) return;
    importJob.log.push('! ' + l);
    trimJobLog(importJob, 60);
  };

  const killTimer = setTimeout(() => {
    timedOut = true;
    importJob.error = `导入超过 ${Math.round(IMPORT_TIMEOUT_MS / 1000)} 秒，已终止`;
    importJob.log.push('! ' + importJob.error);
    trimJobLog(importJob, 60);
    killImportTree(child);
  }, IMPORT_TIMEOUT_MS);
  const timer = setInterval(() => {
    importJob.elapsed = Math.round((Date.now() - t0) / 1000);
    importJob.log.push(`处理中 ${importJob.elapsed} 秒…`);
    trimJobLog(importJob, 40);
    // 时间平滑: 真实进度只在步骤边界跳变, 这里按「这一步预计多久」把进度条
    // 慢慢往前推, 封顶在本步结束时的位置 —— 免得进度条卡住不动像死了。
    if (importJob.stepTotal > 0 && importJob.step > 0) {
      const inStep = Date.now() - importJob.stepStartedAt;
      importJob.stepMs = inStep;
      let doneW = 0;
      for (let k = 0; k < importJob.step - 1; k++) doneW += (importJob.stepWeights[k] || 0);
      const curW = importJob.stepWeights[importJob.step - 1] || 0;
      const unitMs = doneW > 0 ? (importJob.doneMs || 0) / doneW : 1000;
      const expect = Math.max(1500, curW * unitMs);
      const frac = Math.min(0.9, (inStep / expect) * 0.9);
      importJob.progress = Math.min(99, doneW + frac * curW);
    }
  }, 1000);

  child.on('error', e => {
    clearInterval(timer);
    clearTimeout(killTimer);
    spawnFailed = true;
    importJob.state = 'failed';
    importJob.error = `无法启动抽取进程: ${e.message}`;
    importJob.log.push('! 启动失败: ' + e.message);
    trimJobLog(importJob, 60);
    console.error('[import] 启动抽取进程失败:', e.message);
    cleanup();
  });
  child.stdout.on('data', d => {
    stdoutBuf += String(d);
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop();
    lines.forEach(handleStdoutLine);
  });
  child.stderr.on('data', d => {
    stderrBuf += String(d);
    const lines = stderrBuf.split('\n');
    stderrBuf = lines.pop();
    lines.forEach(handleStderrLine);
  });
  child.on('close', code => {
    clearInterval(timer);
    clearTimeout(killTimer);
    if (stdoutBuf) { handleStdoutLine(stdoutBuf); stdoutBuf = ''; }
    if (stderrBuf) { handleStderrLine(stderrBuf); stderrBuf = ''; }
    if (code !== 0) {
      importJob.state = 'failed';
      importJob.error = timedOut || spawnFailed
        ? importJob.error
        : `抽取失败 (退出码 ${code}), 详见日志`;
      cleanup();
      return;
    }
    try {
      const raw = fs.readFileSync(outJson, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.tiers) && parsed.tiers.length > MAX_IMPORT_TIERS) {
        throw new Error(`费率档过多 (${parsed.tiers.length} 条)，最多允许 ${MAX_IMPORT_TIERS} 条`);
      }
      const data = db.ensureIds(db.normalizeData(parsed));
      const curBefore = db.load(scope);
      // 差异对比套用当前锁定表，避免把「已锁定不会被覆盖」的档位误报成已变价
      const effectiveNew = db.previewLocks(scope, data);
      const report = diffData(curBefore.data, effectiveNew);
      if (importJob.preview) {
        importJob.pendingData = data;
        importJob.pendingAt = Date.now();
        importJob.baseRev = curBefore.rev || 0;
        importJob.state = 'preview';
        importJob.progress = 100;
        importJob.stepDone = importJob.stepTotal || importJob.stepDone;
        importJob.result = {
          preview: true,
          report,
          tiers: data.tiers.length,
          groups: data.groups.length,
          countries: data.countries.length,
        };
        importJob.log.push(`预览完成 · ${data.tiers.length} 条费率，确认后才会发布`);
        trimJobLog(importJob, 60);
        return;
      }
      if ((curBefore.rev || 0) !== startRev) {
        throw new Error(`价格表在导入期间已更新至 v${curBefore.rev}，已中止写入以防覆盖并发改动，请重新导入`);
      }
      const r = db.saveAll(scope, data, '网页整表导入', actor);
      importJob.state = 'done';
      importJob.progress = 100;
      importJob.stepDone = importJob.stepTotal || importJob.stepDone;
      importJob.result = {
        rev: r.rev, updatedAt: r.updatedAt,
        lockedPreserved: r.lockedPreserved || 0,
        locksMissing: r.locksMissing || 0,
        report,
      };
      importJob.log.push(`完成 · 数据版本 v${r.rev} · 锁定保留 ${r.lockedPreserved || 0} 档`);
      if (writeOfflineSnapshotForScope(scope)) {
        importJob.log.push('离线快照已同步到站点根目录');
      }
      trimJobLog(importJob, 60);
    } catch (e) {
      importJob.state = 'failed';
      importJob.error = '应用数据失败: ' + e.message;
    } finally {
      cleanup();
    }
  });
}

/** 对比新旧数据集, 生成变化报告 */
function diffData(oldData, newData) {
  const key = t => [t.sheet, t.country, t.zone, t.line, t.attr || '', t.mode,
                     t.lo, t.hi].join('|');
  const oldM = new Map();
  for (const t of (oldData && oldData.tiers) || []) oldM.set(key(t), t);
  const newM = new Map();
  for (const t of (newData && newData.tiers) || []) newM.set(key(t), t);

  const changed = [], added = [], removed = [];
  for (const [k, t] of newM) {
    if (!oldM.has(k)) { added.push(t); continue; }
    const o = oldM.get(k);
    const nextChanged = t.mode === 'firstnext'
      && Number(o.nextkg || 0) !== Number(t.nextkg || 0);
    if (Number(o.price) !== Number(t.price) || Number(o.fee) !== Number(t.fee) || nextChanged) {
      changed.push({
        tier: t, oldPrice: o.price, newPrice: t.price,
        oldFee: o.fee, newFee: t.fee,
        oldNextkg: t.mode === 'firstnext' ? (o.nextkg || 0) : null,
        newNextkg: t.mode === 'firstnext' ? (t.nextkg || 0) : null,
      });
    }
  }
  for (const [k, t] of oldM) if (!newM.has(k)) removed.push(t);

  // 按渠道汇总 (使用无原型对象，防止 sheet 名为 "__proto__"/"constructor" 导致原型污染)
  const bySheet = Object.create(null);
  for (const c of changed) {
    const s = String(c.tier.sheet || '');
    if (!bySheet[s]) bySheet[s] = { changed: 0, added: 0, removed: 0 };
    bySheet[s].changed++;
  }
  for (const a of added) {
    const s = String(a.sheet || '');
    if (!bySheet[s]) bySheet[s] = { changed: 0, added: 0, removed: 0 };
    bySheet[s].added++;
  }
  for (const r of removed) {
    const s = String(r.sheet || '');
    if (!bySheet[s]) bySheet[s] = { changed: 0, added: 0, removed: 0 };
    bySheet[s].removed++;
  }

  const fmt = t => [t.sheet, t.country, t.zone === '-' ? '' : t.zone,
                    t.line === '-' ? '' : t.line, t.attr || '通用', t.mode,
                    `${t.lo}-${t.hi}kg`].filter(x => x && x !== '-').join(' / ');
  return {
    counts: { changed: changed.length, added: added.length, removed: removed.length },
    bySheet,
    changed: changed.slice(0, 300).map(c => ({
      label: fmt(c.tier), oldPrice: c.oldPrice, newPrice: c.newPrice,
      oldFee: c.oldFee, newFee: c.newFee,
      oldNextkg: c.oldNextkg, newNextkg: c.newNextkg })),
    added: added.slice(0, 300).map(t => ({ label: fmt(t), price: t.price, fee: t.fee })),
    removed: removed.slice(0, 300).map(t => ({ label: fmt(t), price: t.price, fee: t.fee })),
    truncated: changed.length > 300 || added.length > 300 || removed.length > 300,
  };
}

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendErr(res, code, msg) {
  sendJson(res, code, { error: String(msg) });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    const fail = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(err);
    };
    req.on('data', c => {
      if (settled) return;
      size += c.length;
      if (size > (limit || 20 * 1024 * 1024)) {
        req.pause();
        const e = new Error('请求体太大');
        e.status = 413;
        fail(e);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('close', () => {
      if (!settled && !req.complete) {
        const e = new Error('客户端提前断开连接');
        e.status = 400;
        fail(e);
      }
    });
    req.on('error', fail);
  });
}

async function readJsonBody(req, limit) {
  const raw = await readBody(req, limit);
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    const err = new Error('请求格式不对');
    err.status = 400;
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('请求体必须是 JSON 对象');
    err.status = 400;
    throw err;
  }
  return parsed;
}

function tokenFrom(req) {
  const h = req.headers['x-admin-token'];
  if (h) return String(h);
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  return '';
}

function isLoopbackAddr(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function isTrustedProxy(req) {
  if (process.env.QUOTE_TRUST_PROXY === '1') return true;
  if (process.env.QUOTE_TRUST_PROXY === '0') return false;
  return isLoopbackAddr(req.socket && req.socket.remoteAddress);
}

function clientIp(req) {
  // 只有来自受信任反代 (默认本机 loopback, 或显式 QUOTE_TRUST_PROXY=1) 时才信 X-Forwarded-For,
  // 避免容器/直连部署下被客户端伪造头绕过登录限流。
  // nginx 用 $proxy_add_x_forwarded_for: 真实 IP 拼在最后, 取最后一段。
  if (isTrustedProxy(req)) {
    const xf = req.headers['x-forwarded-for'];
    if (xf) {
      const parts = String(xf).split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function cookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch (e) { /* 忽略格式错误的单个 cookie */ }
  }
  return out;
}

function userAgent(req) {
  return String(req.headers['user-agent'] || '').slice(0, 240);
}

function requestIsHttps(req) {
  if (isTrustedProxy(req)) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (proto) return proto === 'https';
  }
  return req.socket && req.socket.encrypted === true;
}

function applySecurityHeaders(req, res, pathname) {
  const isAdminPage = pathname === '/admin' || String(pathname || '').startsWith('/admin/');
  // 后台 7 个页面使用 Vue 3 global build 运行时编译字符串 template (Function()),
  // 仅对 /admin* 页面放行 'unsafe-eval', 前台 / 与 /api/* 保持严格 CSP。
  const scriptSrc = isAdminPage
    ? "'self' 'unsafe-inline' 'unsafe-eval'"
    : "'self' 'unsafe-inline'";
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Content-Security-Policy',
    `default-src 'self'; script-src ${scriptSrc}; `
    + "style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
    + "font-src 'self' data:; connect-src 'self'; object-src 'none'; "
    + "base-uri 'self'; form-action 'self'; frame-ancestors 'self'");
  if (requestIsHttps(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

function isCrossOriginMutation(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(String(req.method || 'GET').toUpperCase())) {
    return false;
  }
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return false;
  try {
    const parsedOrigin = new URL(origin);
    if (parsedOrigin.host !== String(req.headers.host || '')) return true;
    const expectedProto = requestIsHttps(req) ? 'https:' : 'http:';
    return parsedOrigin.protocol !== expectedProto;
  } catch (e) {
    return true;
  }
}

function cookieSecureFlag(req) {
  if (process.env.COOKIE_SECURE === '1') return true;
  if (process.env.COOKIE_SECURE === '0') return false;
  return requestIsHttps(req);
}

function setSessionCookie(req, res, username) {
  const sess = users.makeSession(username);
  res.setHeader('Set-Cookie', users.cookieHeader(sess, 12 * 3600, cookieSecureFlag(req)));
}

// 并发 scrypt 保护：防止大量并发登录/改密打满 libuv 线程池或绕过限流窗口
let inflightScrypt = 0;
const inflightScryptByIp = new Map();
const MAX_INFLIGHT_SCRYPT = 8;
const MAX_INFLIGHT_SCRYPT_PER_IP = 2;

function acquireScryptSlot(ip) {
  const curIp = inflightScryptByIp.get(ip) || 0;
  if (inflightScrypt >= MAX_INFLIGHT_SCRYPT || curIp >= MAX_INFLIGHT_SCRYPT_PER_IP) {
    return null;
  }
  inflightScrypt++;
  inflightScryptByIp.set(ip, curIp + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inflightScrypt = Math.max(0, inflightScrypt - 1);
    const left = (inflightScryptByIp.get(ip) || 1) - 1;
    if (left <= 0) inflightScryptByIp.delete(ip);
    else inflightScryptByIp.set(ip, left);
  };
}

/** 当前身份 (会话 cookie 或管理令牌) */
function currentIdentity(req) {
  const byCookie = users.readSession(cookies(req).quote_session);
  if (byCookie && users.findUser(byCookie)) {
    return { user: byCookie, via: 'session' };
  }
  const tok = tokenFrom(req);
  if (tok) {
    const ip = clientIp(req);
    if (!users.checkTokenRate(ip)) return null;
    if (db.checkToken(tok)) {
      const admin = users.findSystemAdmin();
      if (admin && users.isAccountDisabled(admin)) return null;
      users.clearTokenFail(ip);
      return { user: admin ? admin.username : db.DEFAULT_SCOPE, via: 'token' };
    }
    const lockedNow = users.noteTokenFail(ip);
    users.appendAudit({
      actor: 'token',
      action: lockedNow ? 'token.locked' : 'token.invalid',
      target: 'admin.token',
      ip, userAgent: userAgent(req),
    });
  }
  return null;
}

/** 当前登录用户 */
function currentUser(req) {
  const ident = currentIdentity(req);
  return ident ? ident.user : null;
}

/** 是不是管理员 (角色 admin) */
function isAdmin(req) {
  const u = currentUser(req);
  if (!u) return false;
  const rec = users.findUser(u);
  return !!(rec && rec.role === 'admin');
}

function isSystemAdmin(req) {
  const u = currentUser(req);
  if (!u) return false;
  const rec = users.findUser(u);
  return !!(rec && rec.role === 'admin' && rec.system);
}

function dataScopeFor(record) {
  if (!record) return null;
  if (record.role === 'admin') return record.username;
  if (record.role === 'user' && record.ownerAdmin) return record.ownerAdmin;
  return null;
}

function canManageAccount(viewer, target) {
  if (!viewer || !target) return false;
  if (viewer.username === target.username) return false;
  if (viewer.system) return true;
  return target.role === 'user' && target.ownerAdmin === viewer.username;
}

function serveStatic(res, filePath) {
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    // 静态资源要带 ETag + no-cache: 浏览器每次来问一次「变没变」, 变了才传新内容。
    // 之前用 max-age=300, 结果改完 UI 刷新页面看到的还是旧的, 排查半天。
    const etag = '"' + crypto.createHash('md5').update(buf).digest('hex').slice(0, 16) + '"';
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': buf.length,
      'ETag': etag,
      'Cache-Control': ext === '.json' ? 'no-store' : 'no-cache',
    };
    if (res.req && res.req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': headers['Cache-Control'] });
      return res.end();
    }
    res.writeHead(200, headers);
    res.end(buf);
  });
}

function minNum(list, fallback) {
  let m = Infinity;
  for (let i = 0; i < list.length; i++) {
    const v = list[i];
    if (v < m) m = v;
  }
  return m === Infinity ? (fallback || 0) : m;
}

function maxNum(list, fallback) {
  let m = -Infinity;
  for (let i = 0; i < list.length; i++) {
    const v = list[i];
    if (v > m) m = v;
  }
  return m === -Infinity ? (fallback || 0) : m;
}

const server = http.createServer(async (req, res) => {
  applySecurityHeaders(req, res, '');
  let pathname = '';
  try {
    let parsed;
    try {
      // 防止 //foo 被 WHATWG URL 解析成协议相对地址 (hostname=foo, pathname=/)
      const safeReqUrl = String(req.url || '/').replace(/^\/+/, '/');
      parsed = new URL(safeReqUrl, 'http://localhost');
      pathname = decodeURIComponent(parsed.pathname);
    } catch (urlErr) {
      const err = new Error('请求路径格式不正确');
      err.status = 400;
      throw err;
    }
    const normalizedPath = path.posix.normalize(pathname.replace(/\\/g, '/'));
    applySecurityHeaders(req, res, normalizedPath);
    const q = Object.fromEntries(parsed.searchParams.entries());
    if (isCrossOriginMutation(req)) {
      return sendErr(res, 403, '拒绝跨站写入请求');
    }
    // ---------- 公开 ----------
    // 管理员看自己的租户数据；普通用户看所属管理员的数据。
    const identity = currentIdentity(req);
    const viewer = identity ? identity.user : null;
    const viewerRecord = viewer ? users.findUser(viewer) : null;
    const viewerIsAdmin = !!(viewerRecord && viewerRecord.role === 'admin');
    const systemAdmin = users.findSystemAdmin();
    const publicScope = systemAdmin ? systemAdmin.username : db.DEFAULT_SCOPE;
    const scope = dataScopeFor(viewerRecord) || publicScope;
    const actor = viewer || scope;
    const passwordChangeAllowed = new Set([
      '/api/login', '/api/logout', '/api/me', '/api/password',
      '/api/register', '/api/version', '/api/fx',
    ]);
    if (identity && identity.via !== 'token' && viewerRecord && viewerRecord.mustChangePassword
        && normalizedPath.startsWith('/api/') && !passwordChangeAllowed.has(normalizedPath)) {
      return sendJson(res, 403, {
        error: '首次登录或管理员重置密码后，请先修改密码',
        code: 'PASSWORD_CHANGE_REQUIRED',
        mustChangePassword: true,
      });
    }

    if (pathname === '/api/data' && req.method === 'GET') {
      // 未登录不给数据 —— 前台必须登录才能看报价
      if (!viewer) return sendErr(res, 401, '请先登录后查看报价');
      const cur = db.loadView(scope);
      if (!cur.data) return sendErr(res, 503, '还没有导入数据');
      return sendJson(res, 200, {
        rev: cur.rev, updatedAt: cur.updatedAt, data: cur.data,
        scope, mine: viewerIsAdmin,
      });
    }

    if (pathname === '/api/version' && req.method === 'GET') {
      // 未登录只给版本号, 不暴露是谁的数据; 走轻量元数据缓存, 避免每次同步解析整份 rates.json
      if (!viewer) {
        const c0 = db.loadMeta(publicScope);
        return sendJson(res, 200, {
          rev: c0.rev, updatedAt: c0.updatedAt, apiVersion: API_VERSION,
        });
      }
      const cur = db.loadMeta(scope);
      return sendJson(res, 200, {
        rev: cur.rev, updatedAt: cur.updatedAt, hasData: cur.hasData,
        scope, mine: viewerIsAdmin, apiVersion: API_VERSION,
      });
    }

    // ---------- 登录 ----------
    // 汇率 (公开, 前端要用)
    if (pathname === '/api/fx' && req.method === 'GET') {
      // 汇率也是报价的一部分, 未登录不给
      if (!viewer) return sendErr(res, 401, '请先登录');
      const j = readFx();
      if (!j) return sendJson(res, 200, { ok: false, rates: {}, date: '' });
      return sendJson(res, 200, j);
    }

    if (pathname === '/api/login' && req.method === 'POST') {
      const ip = clientIp(req);
      if (!users.checkRate(ip)) {
        return sendErr(res, 429, '登录失败次数过多, 请 5 分钟后再试, 或联系管理员在后台解封');
      }
      const body = await readJsonBody(req, 8192);
      const rawUser = String(body.username || '').trim();
      if (!users.checkAccountRate(rawUser)) {
        return sendErr(res, 429, '该账号登录失败次数过多, 请 5 分钟后再试');
      }
      const releaseScrypt = acquireScryptSlot(ip);
      if (!releaseScrypt) {
        return sendErr(res, 429, '登录请求过于频繁，请稍后再试');
      }
      let ok = false;
      const u = users.findUser(rawUser);
      const beforeHash = u ? u.hash : null;
      const beforeSv = u ? Number(u.sessionVersion || 0) : null;
      const rawPassword = typeof body.password === 'string' ? body.password : null;
      try {
        // 无论用户名是否存在都走完全对称的路径：格式不合法统一直接拒绝，合法则跑同等成本 scrypt。
        if (rawPassword === null || rawPassword.length > 256) {
          ok = false;
        } else {
          ok = u
            ? await users.verifyPasswordAsync(rawPassword, u)
            : await users.verifyDummyPasswordAsync(rawPassword);
        }
      } finally {
        releaseScrypt();
      }
      if (!ok) {
        const lockedNow = users.noteFail(ip);
        users.noteAccountFail(rawUser);
        if (lockedNow) {
          users.appendAudit({
            actor: rawUser.slice(0, 64) || 'unknown',
            action: 'login.locked',
            target: rawUser.slice(0, 128),
            ip, userAgent: userAgent(req),
            details: { reason: 'too_many_failures' },
          });
        }
        return sendErr(res, 401, '用户名或密码不对');
      }
      // await 结束后重新读取最新账号记录，防止密码校验窗口内账号被停用/重置/删除 (TOCTOU)。
      const fresh = users.findUser(u.username);
      if (!fresh || fresh.hash !== beforeHash || Number(fresh.sessionVersion || 0) !== beforeSv) {
        return sendErr(res, 401, '账号状态已变更，请重新登录');
      }
      if (users.isAccountDisabled(fresh)) {
        users.appendAudit({
          actor: fresh.username, action: 'login.denied', target: fresh.username,
          ip, userAgent: userAgent(req),
          details: { reason: fresh.disabled ? 'disabled' : 'owner_disabled' },
        });
        return sendErr(res, 403, fresh.disabled ? '账号已停用，请联系所属管理员' : '所属工作区已停用，请联系管理员');
      }
      users.clearFail(ip);
      users.clearAccountFail(fresh.username);
      users.recordLogin(fresh.username, { ip, userAgent: userAgent(req) });
      setSessionCookie(req, res, fresh.username);
      return sendJson(res, 200, {
        ok: true, user: fresh.username, role: fresh.role, system: !!fresh.system,
        ownerAdmin: fresh.role === 'user' ? fresh.ownerAdmin : null,
        mustChangePassword: fresh.mustChangePassword === true,
      });
    }

    if (pathname === '/api/logout' && req.method === 'POST') {
      // 无状态 Cookie 只能通过版本号撤销；这里采用“退出即注销该账号所有会话”的安全口径。
      if (identity && identity.via === 'session') users.revokeSessions(identity.user);
      res.setHeader('Set-Cookie', users.cookieHeader('', 0, cookieSecureFlag(req)));
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/me' && req.method === 'GET') {
      const u = currentUser(req, q);
      const rec = u ? users.findUser(u) : null;
      return sendJson(res, 200, {
        user: u || null,
        role: rec ? rec.role : null,
        system: !!(rec && rec.system),
        ownerAdmin: rec && rec.role === 'user' ? rec.ownerAdmin : null,
        dataScope: dataScopeFor(rec),
        disabled: !!(rec && rec.disabled),
        mustChangePassword: !!(rec && rec.mustChangePassword),
        serverMode: process.env.QUOTE_DESKTOP === '1' ? 'local' : 'central',
        createdAt: rec ? rec.createdAt : null,
      });
    }

    if (pathname === '/api/password' && req.method === 'POST') {
      const ident = currentIdentity(req);
      if (!ident) return sendErr(res, 401, '请先登录');
      if (ident.via === 'token') return sendErr(res, 400, '令牌不能改密码, 请用用户名登录');
      const u = ident.user;
      const ip = clientIp(req);
      if (!users.checkAccountRate(u)) {
        return sendErr(res, 429, '密码验证失败次数过多, 请 5 分钟后再试');
      }
      const body = await readJsonBody(req, 8192);
      const releaseScrypt = acquireScryptSlot(ip);
      if (!releaseScrypt) {
        return sendErr(res, 429, '请求过于频繁，请稍后再试');
      }
      const me = users.findUser(u);
      const beforeHash = me ? me.hash : null;
      const beforeSv = me ? Number(me.sessionVersion || 0) : null;
      let ok = false;
      try {
        ok = typeof body.oldPassword === 'string' && body.oldPassword.length <= 256
          && await users.verifyPasswordAsync(body.oldPassword, me);
      } finally {
        releaseScrypt();
      }
      if (!ok) {
        users.noteAccountFail(u);
        users.appendAudit({
          actor: u, action: 'account.password.change.failed', target: u,
          ip, userAgent: userAgent(req),
        });
        return sendErr(res, 401, '原密码不对');
      }
      // 重新读取最新账号记录，防止改密校验窗口内账号被停用或被管理员重置 (TOCTOU)
      const fresh = users.findUser(u);
      if (!fresh || users.isAccountDisabled(fresh)
          || fresh.hash !== beforeHash || Number(fresh.sessionVersion || 0) !== beforeSv) {
        return sendErr(res, 401, '账号状态已变更，请重新登录');
      }
      try {
        users.setPassword(u, body.newPassword || '');
      } catch (e) { return sendErr(res, 400, e.message); }
      users.clearAccountFail(u);
      users.appendAudit({
        actor: u, action: 'account.password.change', target: u,
        ip, userAgent: userAgent(req),
      });
      // 其他设备上的旧会话已因 sessionVersion 变化失效；当前设备换发新会话。
      setSessionCookie(req, res, u);
      return sendJson(res, 200, { ok: true });
    }

    // ---------- 注册 (默认关闭；开启时必须显式指定 QUOTE_REGISTRATION_OWNER) ----------
    if (pathname === '/api/register' && req.method === 'POST') {
      if (process.env.QUOTE_REGISTRATION_OPEN !== '1') {
        return sendErr(res, 403, '公开注册已关闭，请联系管理员创建账号');
      }
      const regOwner = String(process.env.QUOTE_REGISTRATION_OWNER || '').trim();
      if (!regOwner) {
        return sendErr(res, 403, '公开注册未配置归属工作区 (QUOTE_REGISTRATION_OWNER)，已拒绝');
      }
      const ip = clientIp(req);
      if (!users.checkRegRate(ip)) {
        return sendErr(res, 429, '这个 IP 注册太频繁了, 一小时后再试');
      }
      const body = await readJsonBody(req, 8192);
      try {
        const u = users.registerUser(body.username, body.password, body.confirm, regOwner);
        users.noteRegistration(ip);
        users.appendAudit({
          actor: u.username, action: 'account.register', target: u.username,
          ip, userAgent: userAgent(req), details: { ownerAdmin: u.ownerAdmin },
        });
        console.log(`[register] 新用户 ${u.username} -> ${u.ownerAdmin} (${ip})`);
        // 注册完直接给会话, 免得再输一次
        setSessionCookie(req, res, u.username);
        return sendJson(res, 200, { ok: true, user: u.username, ownerAdmin: u.ownerAdmin });
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
    }

    // ---------- 管理接口 ----------
    const publicApi = new Set([
      '/api/data', '/api/version', '/api/login', '/api/logout',
      '/api/me', '/api/password', '/api/register', '/api/fx',
    ]);
    if (pathname.startsWith('/api/') && !publicApi.has(pathname)) {
      if (!viewer) return sendErr(res, 401, '请先登录');
      if (!viewerIsAdmin) return sendErr(res, 403, '只有管理员能访问该功能');
    }


    if (pathname === '/api/rates' && req.method === 'GET') {
      const cur = db.loadView(scope);
      if (!cur.data) return sendErr(res, 503, '还没有导入数据');
      const tiers = cur.data.tiers || [];
      const s = (q.sheet || '').toLowerCase();
      const c = (q.country || '').toLowerCase();
      const kw = (q.q || '').toLowerCase();
      const at = (q.attr || '').toLowerCase();
      const out = tiers.filter(t => {
        if (s && !String(t.sheet).toLowerCase().includes(s)) return false;
        if (c && !String(t.country).toLowerCase().includes(c)) return false;
        if (at === '__general__') {
          if (String(t.attr || '') !== '') return false;
        } else if (at && String(t.attr || '').toLowerCase() !== at) {
          return false;
        }
        if (kw) {
          const blob = [t.sheet, t.country, t.zone, t.line, t.attr, t.mode]
            .join(' ').toLowerCase();
          if (!blob.includes(kw)) return false;
        }
        return true;
      });
      // 分页: 默认前 500 条, 避免一次传太大
      const limit = Math.min(Math.max(Number(q.limit || 500) || 500, 1), 5000);
      const offset = Math.max(Number(q.offset || 0) || 0, 0);
      // 锁定状态存在 locks.json 里 (整表导入会重写 rates.json, 所以这里实时 join,
      // 否则管理员刷新页面就看不出哪些档被锁了)
      const lockMap = db.loadLocks(scope);
      // 把所属渠道组的体积重除数一起带上 (后台表格要看, 且前端要知道改一处影响几档)
      const ruleMap = db.buildRuleMap(cur.data.rules);
      const divByKey = new Map();
      const tierCnt = new Map();
      for (const g of (cur.data.groups || [])) {
        const k = db.divKey(g);
        const info = db.divInfo(g, ruleMap);
        divByKey.set(k, { div: info.div, src: info.src, uncertain: info.uncertain });
      }
      for (const tt of tiers) {
        const k = db.divKeyOfTier(tt);
        tierCnt.set(k, (tierCnt.get(k) || 0) + 1);
      }
      const enrich = (t) => {
        const k = db.divKeyOfTier(t);
        const di = divByKey.get(k) || { div: null, src: '', uncertain: true };
        return {
          ...t,
          locked: !!lockMap[t.id],
          divKey: k,
          div: di.div,
          divSrc: di.src,
          divUncertain: di.uncertain,
          divTiers: tierCnt.get(k) || 0,
        };
      };

      // 分组模式: 按渠道分组, 分页按「组」算。
      // 1170 条档位摊平了要翻 100 多页; 按渠道分组后一屏能看到所有渠道。
      if (q.group === '1') {
        const gmap = new Map();
        for (const t of out) {
          if (!gmap.has(t.sheet)) gmap.set(t.sheet, []);
          gmap.get(t.sheet).push(enrich(t));
        }
        const sheets = [...gmap.keys()].sort();
        const gpage = sheets.slice(offset, offset + limit);
        const groups = gpage.map(name => {
          const rows = gmap.get(name);
          const prices = rows.map(r => Number(r.price) || 0).filter(x => x > 0);
          return {
            sheet: name,
            count: rows.length,
            locked: rows.filter(r => r.locked).length,
            countries: [...new Set(rows.map(r => r.country))].length,
            minPrice: prices.length ? minNum(prices, 0) : 0,
            rows,
          };
        });
        // 全量渠道聚合 (不分页) —— 前端顶部要画「渠道分布条」,
        // 一眼看出 23 个渠道哪个大哪个小, 点一下能筛那个渠道。
        // **用未过滤的 tiers 算**, 不是 out —— 分布条是全局概览,
        // 不能因为当前筛了某个渠道就只剩一根柱子。
        const sumMap = new Map();
        for (const t of tiers) {
          if (!sumMap.has(t.sheet)) sumMap.set(t.sheet, []);
          sumMap.get(t.sheet).push(t);
        }
        const summary = [...sumMap.keys()].sort().map(name => {
          const rows = sumMap.get(name);
          const prices = rows.map(r => Number(r.price) || 0).filter(x => x > 0);
          return {
            sheet: name,
            count: rows.length,
            locked: rows.filter(r => !!lockMap[r.id]).length,
            countries: [...new Set(rows.map(r => r.country))].length,
            minPrice: prices.length ? minNum(prices, 0) : 0,
            maxPrice: prices.length ? maxNum(prices, 0) : 0,
            avgPrice: prices.length
              ? Math.round(prices.reduce((a, b) => a + b, 0) / prices.length * 100) / 100 : 0,
          };
        });
        return sendJson(res, 200, {
          rev: cur.rev, total: out.length, totalGroups: sheets.length,
          groups, summary, offset, limit,
        });
      }

      const page = out.slice(offset, offset + limit).map(enrich);
      return sendJson(res, 200, {
        rev: cur.rev, total: out.length,
        rows: page,
        offset, limit,
      });
    }

    // ---------- 体积重除数 (体积数) ----------
    if (pathname === '/api/divs' && req.method === 'GET') {
      try {
        const rows = db.listDivs(scope);
        return sendJson(res, 200, { rows, total: rows.length });
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
    }

    if (pathname === '/api/divs' && req.method === 'PUT') {
      const body = await readJsonBody(req, 65536);
      try {
        // div=null / '' 表示恢复自动取值
        const r = db.setDiv(scope, body.key, body.div, actor);
        return sendJson(res, 200, { ok: true, ...r });
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
    }

    if (pathname.startsWith('/api/rates/') && req.method === 'PUT'
        && !pathname.endsWith('/lock')) {
      const id = pathname.slice('/api/rates/'.length);
      const body = await readJsonBody(req, 65536);
      try {
        const r = db.updateRate(scope, id, body, actor);
        return sendJson(res, 200, { ok: true, ...r });
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
    }

    if (pathname === '/api/import' && req.method === 'POST') {
      const payload = await readJsonBody(req, 60 * 1024 * 1024);
      const data = (payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data))
        ? payload.data : payload;
      if (!data || !Array.isArray(data.tiers)) return sendErr(res, 400, '缺少 tiers');
      if (data.tiers.length > MAX_IMPORT_TIERS) {
        return sendErr(res, 413, `费率档过多，最多 ${MAX_IMPORT_TIERS} 条`);
      }
      let r;
      try {
        r = db.saveAll(scope, data, payload.note || '整表导入', actor);
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
      writeOfflineSnapshotForScope(scope);
      console.log(`[import] rev=${r.rev} tiers=${data.tiers.length}` +
                  ` lockedPreserved=${r.lockedPreserved || 0}` +
                  ` locksMissing=${r.locksMissing || 0}`);
      return sendJson(res, 200, { ok: true, ...r });
    }

    // ---- 整表导入: 上传报价表 (先抢占并发槽再读 60MB 请求体，避免多并发 OOM) ----
    if (pathname === '/api/import-file' && req.method === 'POST') {
      const existingJob = getJob(scope);
      if (existingJob.state === 'running') {
        return sendErr(res, 409, '已经有一个导入任务在跑了, 等它结束');
      }
      if (activeImportCount >= MAX_CONCURRENT_IMPORTS) {
        return sendErr(res, 429, `当前已有 ${MAX_CONCURRENT_IMPORTS} 个导入任务在跑, 请稍后再试`);
      }
      activeImportCount++;
      let slotHeld = true;
      const releasePreSlot = () => {
        if (!slotHeld) return;
        slotHeld = false;
        activeImportCount = Math.max(0, activeImportCount - 1);
      };
      try {
        const importBodyLimit = Math.max(
          60 * 1024 * 1024,
          Math.ceil(MAX_IMPORT_BYTES * 4 / 3) + 2 * 1024 * 1024
        );
        const body = await readJsonBody(req, importBodyLimit);
        if (!body.data || typeof body.data !== 'string') return sendErr(res, 400, '没收到文件内容');
        const name = String(body.filename || 'quote.xlsx').replace(/[^\w.\-一-龥]/g, '_');
        if (!/\.xlsx$/i.test(name)) return sendErr(res, 400, '只支持 .xlsx 文件');
        const fileBuffer = Buffer.from(body.data, 'base64');
        // xlsx 本质是 zip, 先检查魔数, 避免任意二进制进入解析管道。
        if (fileBuffer.length < 4 || fileBuffer[0] !== 0x50 || fileBuffer[1] !== 0x4b) {
          return sendErr(res, 400, '文件不是有效的 .xlsx');
        }
        if (fileBuffer.length > MAX_IMPORT_BYTES) {
          return sendErr(res, 413, `文件太大，最大 ${Math.round(MAX_IMPORT_BYTES / 1024 / 1024)} MB`);
        }
        inspectXlsxZip(fileBuffer);
        slotHeld = false;
        startImport(scope, name, fileBuffer, {
          previewOnly: body.preview === true, actor, slotReserved: true,
        });
        return sendJson(res, 200, { ok: true, started: true, preview: body.preview === true });
      } catch (e) {
        releasePreSlot();
        if (e.status === 413) throw e;
        return sendErr(res, e.status || 500, e.message);
      } finally {
        releasePreSlot();
      }
    }

    if (pathname === '/api/import-status' && req.method === 'GET') {
      const job = getJob(scope);
      expirePreviewIfNeeded(job, false);
      return sendJson(res, 200, {
        state: job.state,
        startedAt: job.startedAt,
        file: job.file,
        log: job.log.slice(-25),
        error: job.error,
        result: job.result,
        // ---- 进度条 ----
        progress: Math.round(job.progress || 0),
        step: job.step || 0,
        stepTotal: job.stepTotal || 0,
        stepName: job.stepName || '',
        stepDone: job.stepDone || 0,
        elapsed: job.elapsed || 0,
        stepMs: job.stepMs || 0,
        preview: !!job.preview,
        previewExpiresAt: job.state === 'preview'
          ? new Date(job.pendingAt + IMPORT_PREVIEW_TTL_MS).toISOString()
          : null,
      });
    }

    if (pathname === '/api/import-commit' && req.method === 'POST') {
      const job = getJob(scope);
      expirePreviewIfNeeded(job, false);
      if (job.state !== 'preview' || !job.pendingData) {
        return sendErr(res, 409, '没有等待确认的导入预览');
      }
      const curMeta = db.loadMeta(scope);
      if (job.baseRev != null && curMeta.rev !== job.baseRev) {
        return sendErr(res, 409, `价格表在预览期间已更新至 v${curMeta.rev}，请取消后重新上传预览`);
      }
      try {
        const data = job.pendingData;
        const r = db.saveAll(scope, data, '导入预览确认', actor);
        job.state = 'done';
        job.result = {
          rev: r.rev,
          updatedAt: r.updatedAt,
          lockedPreserved: r.lockedPreserved || 0,
          locksMissing: r.locksMissing || 0,
          report: job.result && job.result.report ? job.result.report : {},
          confirmed: true,
        };
        writeOfflineSnapshotForScope(scope);
        job.pendingData = null;
        job.pendingAt = null;
        job.baseRev = null;
        job.log.push(`已发布 · 数据版本 v${r.rev}`);
        trimJobLog(job, 60);
        return sendJson(res, 200, { ok: true, ...job.result });
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
    }

    if (pathname === '/api/import-cancel' && req.method === 'POST') {
      const job = getJob(scope);
      if (job.state === 'running') return sendErr(res, 409, '导入仍在处理中');
      job.state = 'idle';
      job.preview = false;
      job.pendingData = null;
      job.pendingAt = null;
      job.baseRev = null;
      job.result = null;
      job.error = null;
      job.log = [];
      return sendJson(res, 200, { ok: true });
    }

    // 锁定 / 解锁某个费率档 (整表推送时不覆盖)
    if (pathname.startsWith('/api/rates/') && pathname.endsWith('/lock') && req.method === 'PUT') {
      const id = pathname.slice('/api/rates/'.length, -'/lock'.length);
      const body = await readJsonBody(req, 65536);
      try {
        const r = db.setLock(scope, id, body.locked !== false, actor);
        return sendJson(res, 200, { ok: true, ...r });
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
    }

    if (pathname === '/api/locks' && req.method === 'GET') {
      const locks = db.loadLocks(scope);
      return sendJson(res, 200, { count: Object.keys(locks).length, locks });
    }

    // 新增一条费率档 (手工加渠道 / 补漏的档位)
    if (pathname === '/api/rates' && req.method === 'POST') {
      const body = await readJsonBody(req, 65536);
      try {
        const r = db.addRate(scope, body, actor);
        return sendJson(res, 200, { ok: true, ...r });
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
    }

    // 批量保存行内编辑的费率档
    if (pathname === '/api/rates/batch' && req.method === 'POST') {
      const body = await readJsonBody(req, 512 * 1024);
      try {
        const r = db.batchUpdateRates(scope, body.items, actor);
        return sendJson(res, 200, { ok: true, ...r });
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
    }

    // 按当前筛选条件批量调价 (支持 dryRun 预览)
    if (pathname === '/api/rates/bulk-adjust' && req.method === 'POST') {
      const body = await readJsonBody(req, 65536);
      try {
        const r = db.bulkAdjustRates(scope, body, actor);
        return sendJson(res, 200, { ok: true, ...r });
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
    }

    if (pathname === '/api/changes' && req.method === 'GET') {
      const limit = Math.min(Math.max(Number(q.limit || 100) || 100, 1), 1000);
      const offset = Math.max(Number(q.offset || 0) || 0, 0);
      const filter = { kind: q.kind || '', q: q.q || '', since: q.since || '' };
      const { changes, total } = db.queryChanges(scope, limit, offset, filter);
      return sendJson(res, 200, { changes, total, offset, limit });
    }

    // ---------- 用户管理 (租户隔离) ----------
    if (pathname === '/api/users' && req.method === 'GET') {
      if (!isAdmin(req)) return sendErr(res, 403, '只有管理员能看用户列表');
      const visible = users.listUsers().filter(u => {
        if (viewerRecord.system) return true;
        return u.username === viewerRecord.username ||
          (u.role === 'user' && u.ownerAdmin === viewerRecord.username);
      });
      const list = visible.map(u => {
        // 普通用户读取所属管理员的价格表；总管理员可以查看全部租户规模。
        const dataOwner = u.role === 'admin'
          ? u.username
          : (u.ownerAdmin || publicScope);
        const meta = db.loadMeta(dataOwner);
        return {
          ...u, tiers: meta.tiers, rev: meta.rev, hasData: meta.hasData,
          shared: u.role !== 'admin',
          dataOwner,
          managedByMe: u.role === 'user' && u.ownerAdmin === viewerRecord.username,
        };
      });
      return sendJson(res, 200, {
        users: list,
        system: !!viewerRecord.system,
        scope: viewerRecord.username,
      });
    }

    if (pathname === '/api/users' && req.method === 'POST') {
      if (!isAdmin(req)) return sendErr(res, 403, '只有管理员能新增用户');
      const body = await readJsonBody(req, 8192);
      const role = body.role === 'admin' ? 'admin' : 'user';
      if (role === 'admin' && !viewerRecord.system) {
        return sendErr(res, 403, '只有总管理员能新增管理员');
      }
      try {
        const u = role === 'admin'
          ? users.createUser(body.username, body.password, 'admin', {
              system: false,
              mustChangePassword: body.forcePasswordChange === true,
            })
          : users.createUser(body.username, body.password, 'user', {
              ownerAdmin: viewerRecord.username,
              mustChangePassword: body.forcePasswordChange === true,
            });
        users.appendAudit({
          actor: viewerRecord.username,
          action: role === 'admin' ? 'account.admin.create' : 'account.user.create',
          target: u.username,
          ip: clientIp(req), userAgent: userAgent(req),
          details: { ownerAdmin: u.ownerAdmin || null },
        });
        console.log(`[users] ${viewerRecord.username} 新增 ${role} ${u.username}` +
          (u.ownerAdmin ? ` owner=${u.ownerAdmin}` : ''));
        return sendJson(res, 200, {
          ok: true, user: u.username, role: u.role,
          system: !!u.system, ownerAdmin: u.ownerAdmin,
          mustChangePassword: u.mustChangePassword === true,
        });
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
    }

    if (/^\/api\/users\/[^/]+$/.test(pathname) && req.method === 'DELETE') {
      if (!isAdmin(req)) return sendErr(res, 403, '只有管理员能删除用户');
      const name = pathname.slice('/api/users/'.length);
      if (!name) return sendErr(res, 400, '缺少用户名');
      const me = currentUser(req, q);
      if (name === me) return sendErr(res, 400, '不能删除当前登录的账号');
      const target = users.findUser(name);
      if (!target) return sendErr(res, 400, '用户不存在: ' + name);
      if (target.role === 'admin') return sendErr(res, 400, '管理员账号不能删除，请先停用');
      if (!canManageAccount(viewerRecord, target)) {
        return sendErr(res, 403, '只能删除权限范围内的普通用户');
      }
      try {
        const u = users.deleteUser(name);
        // 连同这个人的数据一起清掉 (二次校验用户名合法，严防路径穿越误删 DATA_DIR)
        if (users.isValidUsername(u.username)) {
          const dir = db.scopeDir(u.username);
          try { fs.rmSync(dir, { recursive: true, force: true }); }
          catch (e) { console.error('[users] 删数据目录失败:', e.message); }
        }
        users.appendAudit({
          actor: viewerRecord.username, action: 'account.delete',
          target: u.username, ip: clientIp(req), userAgent: userAgent(req),
          details: { ownerAdmin: u.ownerAdmin || null },
        });
        console.log(`[users] 管理员删除用户 ${u.username}`);
        return sendJson(res, 200, { ok: true, user: u.username });
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
    }

    const managedUserAction = pathname.match(
      /^\/api\/users\/([^/]+)\/(reset-password|status|sessions)$/);
    if (managedUserAction) {
      if (!isAdmin(req)) return sendErr(res, 403, '只有管理员能管理账号');
      const targetName = managedUserAction[1];
      const action = managedUserAction[2];
      const target = users.findUser(targetName);
      if (!target) return sendErr(res, 400, '用户不存在: ' + targetName);
      if (!canManageAccount(viewerRecord, target)) {
        return sendErr(res, 403, '只能管理权限范围内的账号');
      }
      try {
        if (action === 'reset-password' && req.method === 'POST') {
          const body = await readJsonBody(req, 65536);
          const u = users.adminResetPassword(target.username, body.password);
          users.appendAudit({
            actor: viewerRecord.username, action: 'account.password.reset',
            target: u.username, ip: clientIp(req), userAgent: userAgent(req),
          });
          return sendJson(res, 200, {
            ok: true,
            user: u.username,
            mustChangePassword: true,
            sessionsRevoked: true,
          });
        }
        if (action === 'status' && req.method === 'PATCH') {
          const body = await readJsonBody(req, 65536);
          if (typeof body.disabled !== 'boolean') {
            return sendErr(res, 400, '缺少 disabled 状态');
          }
          const u = users.setDisabled(target.username, body.disabled);
          users.appendAudit({
            actor: viewerRecord.username,
            action: body.disabled ? 'account.disable' : 'account.enable',
            target: u.username, ip: clientIp(req), userAgent: userAgent(req),
          });
          return sendJson(res, 200, {
            ok: true,
            user: u.username,
            disabled: u.disabled,
            sessionsRevoked: true,
          });
        }
        if (action === 'sessions' && req.method === 'DELETE') {
          users.revokeSessions(target.username);
          users.appendAudit({
            actor: viewerRecord.username, action: 'account.sessions.revoke',
            target: target.username, ip: clientIp(req), userAgent: userAgent(req),
          });
          return sendJson(res, 200, { ok: true, user: target.username });
        }
        return sendErr(res, 405, '不支持的操作');
      } catch (e) {
        return sendErr(res, 400, e.message);
      }
    }

    // ---------- 登录/注册限流: 被锁的 IP (仅总管理员) ----------
    if (pathname === '/api/rate-locks' && req.method === 'GET') {
      if (!isSystemAdmin(req)) return sendErr(res, 403, '只有总管理员能看锁定列表');
      return sendJson(res, 200, { locks: users.listRateLocks() });
    }

    if (pathname === '/api/rate-locks' && req.method === 'DELETE') {
      if (!isSystemAdmin(req)) return sendErr(res, 403, '只有总管理员能解封');
      const r = users.clearAllRates();
      users.appendAudit({
        actor: viewerRecord.username, action: 'rate-locks.clear-all',
        ip: clientIp(req), userAgent: userAgent(req),
        details: { cleared: r.cleared },
      });
      console.log(`[rate] 管理员解封全部 IP (${r.cleared} 条)`);
      return sendJson(res, 200, { ok: true, ...r });
    }

    if (pathname.startsWith('/api/rate-locks/') && req.method === 'DELETE') {
      if (!isSystemAdmin(req)) return sendErr(res, 403, '只有总管理员能解封');
      const ip = pathname.slice('/api/rate-locks/'.length);
      if (!ip) return sendErr(res, 400, '缺少 IP');
      const r = users.unlockRate(ip);
      users.appendAudit({
        actor: viewerRecord.username, action: 'rate-locks.clear',
        target: ip, ip: clientIp(req), userAgent: userAgent(req),
      });
      console.log(`[rate] 管理员解封 IP ${ip}`);
      return sendJson(res, 200, { ok: true, ...r });
    }

    if (pathname === '/api/security-audit' && req.method === 'GET') {
      if (!isSystemAdmin(req)) return sendErr(res, 403, '只有总管理员能查看安全审计');
      return sendJson(res, 200, {
        events: users.readAudit(q.limit || 100),
      });
    }

    if (pathname === '/api/token-check' && req.method === 'GET') {
      if (!isSystemAdmin(req)) return sendErr(res, 403, '只有总管理员能校验管理令牌');
      const tok = tokenFrom(req);
      const ip = clientIp(req);
      if (tok && !users.checkTokenRate(ip)) {
        return sendErr(res, 429, '令牌验证失败次数过多，请稍后再试');
      }
      const ok = !!(tok && db.checkToken(tok));
      if (tok && !ok) users.noteTokenFail(ip);
      return sendJson(res, 200, { ok });
    }

    if (normalizedPath.startsWith('/api/')) {
      return sendErr(res, 404, '接口不存在或请求方法不支持');
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
      res.end('405 Method Not Allowed');
      return;
    }

    // ---------- 静态 ----------
    if (pathname === '/admin/overview' || pathname === '/admin/overview/') {
      return serveStatic(res, path.join(__dirname, 'overview.html'));
    }
    if (pathname === '/admin/workspaces' || pathname === '/admin/workspaces/') {
      return serveStatic(res, path.join(__dirname, 'workspaces.html'));
    }
    if (pathname === '/admin/import' || pathname === '/admin/import/') {
      return serveStatic(res, path.join(__dirname, 'imports.html'));
    }
    if (pathname === '/admin/security' || pathname === '/admin/security/') {
      return serveStatic(res, path.join(__dirname, 'security.html'));
    }
    if (pathname === '/admin' || pathname === '/admin/') {
      return serveStatic(res, path.join(__dirname, 'admin.html'));
    }
    if (pathname === '/admin/changes' || pathname === '/admin/changes/') {
      return serveStatic(res, path.join(__dirname, 'changes.html'));
    }
    if (pathname === '/admin/users' || pathname === '/admin/users/') {
      return serveStatic(res, path.join(__dirname, 'users.html'));
    }
    // 仪表条 / 渠道分布条的样式, 后台三个页面共用一份
    if (pathname === '/dash.css') { return serveStatic(res, path.join(__dirname, 'dash.css')); }
    // data_v2.js 里是全量价格。按规范化路径拦截 (防止 //data_v2.js 或 /%2fdata_v2.js 绕过):
    // 附带 Cross-Origin-Resource-Policy: same-origin + Sec-Fetch-Site 校验，防御同站子域 XSSI；
    // 登录且无强制改密要求时返回该租户的 loadView 数据，未登录或本租户尚无数据时一律返回空壳。
    if (normalizedPath === '/data_v2.js' || normalizedPath === '/data_v2.js/') {
      const stub = 'window.DATA = null;\n';
      const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
      const crossOriginScript = fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none';
      const commonHeaders = {
        'Content-Type': MIME['.js'],
        'Cache-Control': 'no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Vary': 'Cookie, Sec-Fetch-Site',
      };
      if (!viewer || crossOriginScript || (viewerRecord && viewerRecord.mustChangePassword)) {
        res.writeHead(200, Object.assign({ 'Content-Length': Buffer.byteLength(stub) }, commonHeaders));
        return res.end(stub);
      }
      const cur = db.loadView(scope);
      const body = cur.data ? ('window.DATA = ' + JSON.stringify(cur.data) + ';\n') : stub;
      res.writeHead(200, Object.assign({ 'Content-Length': Buffer.byteLength(body) }, commonHeaders));
      return res.end(body);
    }
    let p = normalizedPath === '/' ? '/index.html' : normalizedPath;
    const filePath = path.join(PUBLIC, path.normalize(p).replace(/^([/\\])+/, ''));
    const relativeFile = path.relative(PUBLIC, filePath);
    if (relativeFile.startsWith('..') || path.isAbsolute(relativeFile)) {
      res.writeHead(403); res.end('403'); return;
    }
    // 纵深防御: 任何指向 data_v2.js、隐藏文件或下划线调试文件的静态访问一律拒绝。
    if (path.basename(filePath).toLowerCase() === 'data_v2.js'
        || relativeFile.split(path.sep).some(part => part.startsWith('.') || part.startsWith('_'))) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    return serveStatic(res, filePath);
  } catch (e) {
    const status = Number(e.status) || 500;
    if (status >= 500) console.error('[error]', req.method, pathname, e);
    if (status === 413 && !res.headersSent) res.setHeader('Connection', 'close');
    sendErr(res, status, status >= 500 && !e.status ? '服务器内部错误' : e.message);
  }
});

function initializeStorage() {
  try {
    const removed = cleanupStaleImportWorkspaces();
    if (removed) console.log(`[import] 已清理 ${removed} 个过期临时导入目录`);
  } catch (e) {
    console.error('[startup] 清理临时导入目录失败:', e.message);
  }

  // 管理令牌必须在启动时可用, 否则新装站点的 CLI / 自动化第一次调用会找不到文件。
  db.getToken();

  // 旧版是全局一份数据, 现在按用户分开 —— 把旧的挪到 admin 名下
  db.migrateLegacy();

  // 首次启动自动建总管理员；旧账号库在这里补上 system / ownerAdmin 字段。
  users.migrateUsers();
  users.getSecret();
  if (users.listUsers().length === 0) {
    const adminName = process.env.QUOTE_ADMIN_USERNAME || 'admin';
    const pw = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
    users.createUser(adminName, pw, 'admin', { system: true });
    console.log('=============================================');
    console.log(' 已创建总管理员账号:');
    console.log('   用户名: ' + adminName);
    console.log('   密码  : ' + (process.env.QUOTE_SUPPRESS_ADMIN_PASSWORD_LOG === '1'
      ? '(由桌面客户端安全保存)'
      : pw));
    console.log(`   (改密码: node server/user.js passwd ${adminName})`);
    console.log('=============================================');
  }

  // 启动时补齐费率 id (保证后台能按 id 改价) —— 逐个管理员扫一遍
  for (const u of users.findAdmins()) {
    const cur0 = db.load(u.username);
    if (cur0.data && (cur0.data.tiers || []).some(t => !t.id)) {
      db.ensureIds(cur0.data);
      db.saveAll(u.username, cur0.data, '补齐费率 id', 'system');
      console.log(`[startup] 已补齐 ${u.username} 的费率 id`);
    }
  }
}

function logStartupStatus() {
  // 汇率自动刷新
  try { startFxWatcher(); }
  catch (e) { console.error('[fx] 启动汇率刷新失败:', e.message); }

  const startupAdmin = users.findSystemAdmin();
  const startupScope = startupAdmin ? startupAdmin.username : db.DEFAULT_SCOPE;
  const cur = db.load(startupScope);
  console.log(`物流报价服务 已启动  http://${HOST}:${PORT}`);
  console.log(`  总管理员数据: ${cur.data ? (cur.data.tiers || []).length + ' 条费率' : '未导入'}` +
              `  rev=${cur.rev}`);
  const ul = users.listUsers();
  console.log(`  用户数: ${ul.length}  (管理: node server/user.js list)`);
  console.log(`  公开注册: ${process.env.QUOTE_REGISTRATION_OPEN === '1'
    ? '开启'
    : '关闭 (普通账号由管理员创建)'}`);
  console.log(`  后台: http://${HOST}:${PORT}/admin`);
}

let storageReady = false;
try {
  initializeStorage();
  storageReady = true;
} catch (e) {
  console.error('[startup] 关键数据初始化失败，拒绝启动:', e.message);
  process.exitCode = 1;
}

if (storageReady) {
  const maintenanceTimer = setInterval(() => {
    const expired = sweepImportJobs();
    if (expired) console.log(`[import] 已释放 ${expired} 个过期预览`);
    try { cleanupStaleImportWorkspaces(); }
    catch (e) { console.error('[import] 定时清理临时目录失败:', e.message); }
  }, 5 * 60 * 1000);
  maintenanceTimer.unref();

  server.on('error', e => {
    console.error('[startup] HTTP 服务启动失败:', e.message);
    process.exitCode = 1;
  });

  server.listen(PORT, HOST, () => {
    logStartupStatus();
  });
}

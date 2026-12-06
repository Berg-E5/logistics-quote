/*
 * 用户管理命令行
 *
 *   node server/user.js list
 *   node server/user.js add <用户名> [密码]
 *   node server/user.js add-user <管理员> <用户名> [密码]
 *   node server/user.js passwd <用户名> [密码]
 *   node server/user.js del <用户名>
 *   node server/user.js locks      看被限流的 IP
 *   node server/user.js unlock     解封全部 IP (管理员连密码都忘了时的兜底)
 *
 * 不给密码时, 密码随机生成并打印出来 (只显示一次)。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const users = require('./users');
const db = require('./db');

function rand() { return crypto.randomBytes(9).toString('base64url'); }

function defaultPort() {
  if (process.env.PORT) return process.env.PORT;
  try {
    const p = fs.readFileSync(path.join(users.DATA_DIR, 'port'), 'utf8').trim();
    if (/^\d+$/.test(p)) return p;
  } catch (e) { /* ignore */ }
  return 8080;
}

function main() {
  const [cmd, arg1, arg2] = process.argv.slice(2);
  switch (cmd) {
    case 'list': {
      const list = users.listUsers();
      if (!list.length) { console.log('还没有用户'); break; }
      console.log('用户名'.padEnd(20) + '角色'.padEnd(12) + '归属'.padEnd(20) + '创建时间');
      for (const u of list) {
        const role = u.role === 'admin' ? (u.system ? '总管理员' : '管理员') : '普通用户';
        console.log(u.username.padEnd(20) + role.padEnd(12) +
          String(u.ownerAdmin || '—').padEnd(20) +
          (u.createdAt || '').slice(0, 19).replace('T', ' '));
      }
      break;
    }
    case 'add': {
      if (!arg1) { console.log('用法: node server/user.js add <管理员用户名> [密码]'); process.exit(1); }
      const pw = arg2 || rand();
      const u = users.createUser(arg1, pw, 'admin');
      users.appendAudit({ actor: 'cli', action: 'account.admin.create', target: u.username, details: { via: 'cli' } });
      console.log('已创建管理员:', u.username);
      console.log('密码:', pw);
      console.log('(密码只显示这一次, 请记好)');
      break;
    }
    case 'add-user': {
      const [owner, username, password] = process.argv.slice(3);
      if (!owner || !username) {
        console.log('用法: node server/user.js add-user <管理员> <用户名> [密码]');
        process.exit(1);
      }
      const pw = password || rand();
      const u = users.createUser(username, pw, 'user', { ownerAdmin: owner });
      users.appendAudit({ actor: 'cli', action: 'account.user.create', target: u.username, details: { ownerAdmin: u.ownerAdmin, via: 'cli' } });
      console.log('已创建普通用户:', u.username);
      console.log('归属管理员:', u.ownerAdmin);
      console.log('密码:', pw);
      console.log('(密码只显示这一次, 请记好)');
      break;
    }
    case 'passwd': {
      if (!arg1) { console.log('用法: node server/user.js passwd <用户名> [密码]'); process.exit(1); }
      const pw = arg2 || rand();
      users.setPassword(arg1, pw);
      users.appendAudit({ actor: 'cli', action: 'account.password.reset', target: arg1, details: { via: 'cli' } });
      console.log('已改密码:', arg1);
      console.log('新密码:', pw);
      console.log('(密码只显示这一次, 请记好)');
      break;
    }
    case 'del': {
      if (!arg1) { console.log('用法: node server/user.js del <用户名>'); process.exit(1); }
      const u = users.deleteUser(arg1);
      if (users.isValidUsername(u.username)) {
        try { fs.rmSync(db.scopeDir(u.username), { recursive: true, force: true }); }
        catch (e) { /* ignore */ }
      }
      users.appendAudit({ actor: 'cli', action: 'account.delete', target: u.username, details: { ownerAdmin: u.ownerAdmin || null, via: 'cli' } });
      console.log('已删除用户:', u.username);
      break;
    }
    case 'locks':
    case 'unlock': {
      // 锁定状态在【运行中的服务进程】内存里, 所以必须通过 HTTP/HTTPS 问它,
      // 不能直接改本地 Map (那是另一个进程的副本)。
      const rawUrl = String(process.env.QUOTE_URL || ('http://127.0.0.1:' + defaultPort())).trim();
      let endpoint;
      try {
        const suffix = cmd === 'unlock' && arg1
          ? '/api/rate-locks/' + encodeURIComponent(arg1)
          : '/api/rate-locks';
        endpoint = new URL(suffix, rawUrl);
      } catch (e) {
        console.log('QUOTE_URL 格式不对:', rawUrl);
        process.exit(1);
      }
      if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
        console.log('QUOTE_URL 只支持 http:// 或 https://:', rawUrl);
        process.exit(1);
      }
      let token = String(process.env.QUOTE_TOKEN || '').trim();
      if (!token) {
        const tokenFile = path.join(users.DATA_DIR, 'admin.token');
        if (!fs.existsSync(tokenFile)) {
          console.log('找不到管理令牌:', tokenFile);
          process.exit(1);
        }
        token = fs.readFileSync(tokenFile, 'utf8').trim();
      }
      const client = endpoint.protocol === 'https:' ? https : http;
      const req = client.request(endpoint, {
        method: cmd === 'unlock' ? 'DELETE' : 'GET',
        headers: { 'x-admin-token': token },
      }, (res) => {
        let body = '';
        res.on('data', d => body += d);
        res.on('end', () => {
          let j = null;
          try { j = JSON.parse(body); } catch (e) { j = null; }
          if (res.statusCode !== 200) {
            console.log('服务没答应 (' + res.statusCode + '): ' + body.slice(0, 200));
            console.log('服务在跑吗? systemctl status quote-server');
            process.exit(1);
          }
          if (cmd === 'unlock') {
            if (arg1) {
              console.log((j && j.cleared) ? ('已解封: ' + arg1) : ('未找到锁定项: ' + arg1));
            } else {
              console.log('已解封', (j && j.cleared) || 0, '条锁定记录');
            }
          } else {
            const locks = (j && j.locks) || [];
            if (!locks.length) { console.log('没有被锁的 IP 或账号'); return; }
            const kindLabel = {
              login: 'IP登录失败',
              register: '注册频繁',
              account: '账号失败锁定',
              token: '令牌失败',
            };
            console.log('目标(IP/账号)'.padEnd(40) + '原因'.padEnd(14) + '次数'.padEnd(8) + '剩余');
            for (const l of locks) {
              console.log(String(l.ip).padEnd(40) +
                (kindLabel[l.kind] || l.kind).padEnd(14) +
                String(l.count).padEnd(8) + l.remainSec + ' 秒');
            }
          }
        });
      });
      req.on('error', (e) => {
        console.log('连不上服务:', e.message);
        console.log('服务在跑吗? systemctl status quote-server');
        process.exit(1);
      });
      req.end();
      break;
    }
    default:
      console.log('用户管理');
      console.log('  node server/user.js list');
      console.log('  node server/user.js add <管理员用户名> [密码]');
      console.log('  node server/user.js add-user <管理员> <用户名> [密码]');
      console.log('  node server/user.js passwd <用户名> [密码]');
      console.log('  node server/user.js del <用户名>');
      console.log('  node server/user.js locks      看被限流的 IP');
      console.log('  node server/user.js unlock     解封全部 IP');
  }
}

main();

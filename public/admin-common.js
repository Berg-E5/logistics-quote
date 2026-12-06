/* ============================================================================
 * 后台三页共用的 Vue 层 (报价后台 / 改动记录 / 用户管理)
 *
 * 用的是 Vue 3 的 global build (IIFE), 没有构建步骤:
 *   - <script src="/vue.global.prod.js"></script>  -> 全局 Vue
 *   - 改完刷新就生效, 不用 npm / vite
 *
 * 为什么不用 ESM / 构建:
 *   前台 index.html 必须支持 file:// 双击离线打开, 而 file:// 下
 *   <script type="module"> 会被浏览器 CORS 拦掉, 只有 IIFE 的 global build 能用。
 * ========================================================================== */
(function (global) {
  'use strict';

  const {
    createApp, ref, reactive, computed, watch, onMounted, onUnmounted, nextTick,
  } = global.Vue;

  /* ---------------------------------------------------------------- API */
  async function api(path, opts) {
    opts = opts || {};
    const init = {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: Object.assign({}, opts.body ? { 'Content-Type': 'application/json' } : {}, opts.headers || {}),
    };
    if (opts.body) init.body = JSON.stringify(opts.body);
    const r = await fetch(path, init);
    const txt = await r.text();
    let j = null;
    try { j = txt ? JSON.parse(txt) : null; } catch (e) { j = null; }
    if (!r.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
    return j;
  }

  /* ------------------------------------------------------------- 主题
   * 放在模块级, 不在组件里 —— 后台的 AppHeader 只有登录后才渲染,
   * 组件级监听器未登录时根本不注册, 系统切主题时 data-theme-effective
   * 就不会更新 (实测踩过)。CSS 那半边是媒体查询自动的, 这里只补 JS 侧状态。 */
  const THEME_KEY = 'quote.theme';
  const THEME_LABEL = { auto: '跟随系统', light: '浅色', dark: '深色' };
  const THEME_SYM = { auto: '◐', light: '○', dark: '●' };
  function themeSystemDark() {
    try { return !!(global.matchMedia && global.matchMedia('(prefers-color-scheme: dark)').matches); }
    catch (e) { return true; }
  }
  function themeRead() {
    try { const v = localStorage.getItem(THEME_KEY);
          return ['auto','light','dark'].indexOf(v) >= 0 ? v : 'auto'; } catch (e) { return 'auto'; }
  }
  function themeApply(m) {
    const el = document.documentElement;
    if (!el) return;
    /* auto 也要写属性, 否则 CSS 的 html[data-theme="auto"] 匹配不上 */
    el.setAttribute('data-theme', m);
    el.setAttribute('data-theme-effective', m === 'auto' ? (themeSystemDark() ? 'dark' : 'light') : m);
  }
  function themeSet(m) {
    try { localStorage.setItem(THEME_KEY, m); } catch (e) {}
    themeApply(m);
  }
  /* 系统主题变化时更新 data-theme-effective (给 JS 侧读当前实际生效的是哪个) */
  (function themeWatchSystem() {
    if (!global.matchMedia) return;
    try {
      const mq = global.matchMedia('(prefers-color-scheme: dark)');
      /* 用事件对象上的 matches, 不要重新查 matchMedia ——
         change 事件触发时浏览器还没把 matchMedia 的状态更新过来,
         重新查会拿到**旧值**, 导致 data-theme-effective 慢一拍。 */
      const on = (e) => {
        if (themeRead() !== 'auto') return;
        const dark = (e && typeof e.matches === 'boolean')
          ? e.matches
          : themeSystemDark();
        const el = document.documentElement;
        if (el) el.setAttribute('data-theme-effective', dark ? 'dark' : 'light');
      };
      if (mq.addEventListener) mq.addEventListener('change', on);
      else if (mq.addListener) mq.addListener(on);
    } catch (e) {}
  })();

  /* ------------------------------------------------------------- 小工具 */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return isNaN(d.getTime()) ? String(iso) : d.toLocaleString('zh-CN');
  }
  function fmtMoney(n) {
    if (n === null || n === undefined || isNaN(n)) return '–';
    return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function fmtTimeAgo(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const s = Math.floor((Date.now() - d.getTime()) / 1000);
    if (s < 60) return '刚刚';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    if (s < 86400 * 30) return Math.floor(s / 86400) + ' 天前';
    return d.toLocaleDateString('zh-CN');
  }

  /* ------------------------------------------------------- 分页状态 mixin */
  /** 统一的分页逻辑: 每页条数 / 页码 / 总数, 越界自动回退 */
  function usePaging(opts) {
    opts = opts || {};
    const PAGE = ref(1);
    const PAGE_SIZE = ref(opts.pageSize || 10);
    const TOTAL = ref(0);
    const PAGES = computed(() => Math.max(1, Math.ceil(TOTAL.value / PAGE_SIZE.value)));
    const OFFSET = computed(() => (PAGE.value - 1) * PAGE_SIZE.value);
    function setTotal(n) {
      TOTAL.value = n || 0;
      if (PAGE.value > PAGES.value) PAGE.value = PAGES.value;
      if (PAGE.value < 1) PAGE.value = 1;
    }
    function reset() { PAGE.value = 1; }
    watch(PAGE_SIZE, () => { PAGE.value = 1; });
    return { PAGE, PAGE_SIZE, TOTAL, PAGES, OFFSET, setTotal, reset };
  }

  /**
   * 登录态 —— 三态: checking / in / out
   *
   * 为什么需要 checking:
   *   以前只用 logged (布尔), 初始 false。Vue 第一次渲染就会把登录框画出来,
   *   等 /api/me 返回才隐藏 —— 每次刷新/跳页都会「闪一下登录框」。
   *   (2026-11-10 Berg 反馈)
   *
   * 用法:
   *   const { logged, checking, me, afterLogin } = A.useAuth(async () => {
   *     page.value = 1;
   *     await load();
   *   });
   *
   * 模板:
   *   <template v-if="checking">      <div class="gate"><p>正在检查登录状态…</p></div> </template>
   *   <template v-else-if="!logged">  <LoginGate ... @login="afterLogin" /> </template>
   *   <template v-else>               ...页面内容... </template>
   */
  function useAuth(onLoggedIn) {
    const logged = ref(false);
    const checking = ref(true);
    const mustChange = ref(false);
    const me = ref({ user: '', role: '' });

    async function afterLogin() {
      try {
        const j = await api('/api/me');
        // 注意: checking 要等 /api/me 返回之后再置 false。
        // 提前置 false 会让登录框在 /api/me 还没回来时就渲染出来 —— 闪一下。
        checking.value = false;
        if (!j || !j.user) { logged.value = false; return; }   // 匿名: user 是 null
        me.value = {
          user: j.user || j.username || '',
          role: j.role || '',
          system: !!j.system,
          ownerAdmin: j.ownerAdmin || null,
          dataScope: j.dataScope || j.user || '',
          serverMode: j.serverMode || 'central',
        };
        mustChange.value = !!j.mustChangePassword;
        logged.value = true;
        if (mustChange.value) return;
        if (onLoggedIn) await onLoggedIn();
      } catch (e) {
        checking.value = false;
        logged.value = false;
      }
    }

    function reset() {
      logged.value = false;
      checking.value = false;      // 退出后别停在「检查中」
      mustChange.value = false;
      me.value = { user: '', role: '' };
    }

    return { logged, checking, me, mustChange, afterLogin, reset };
  }

  /* ----------------------------------------------------- 全局提示 / 确认 */
  const toastItems = ref([]);
  const confirmState = ref(null);
  let toastSeq = 0;
  function notify(message, type) {
    const id = ++toastSeq;
    toastItems.value.push({ id, message: String(message), type: type || 'info' });
    setTimeout(() => {
      toastItems.value = toastItems.value.filter(t => t.id !== id);
    }, 3200);
  }
  function confirmAction(options) {
    const opts = typeof options === 'string' ? { message: options } : (options || {});
    if (confirmState.value) {
      confirmState.value.resolve(false);
    }
    return new Promise(resolve => {
      confirmState.value = {
        title: opts.title || '请确认',
        message: opts.message || '',
        confirmText: opts.confirmText || '确认',
        cancelText: opts.cancelText || '取消',
        danger: opts.danger === true,
        resolve,
      };
    });
  }
  function settleConfirm(value) {
    const current = confirmState.value;
    confirmState.value = null;
    if (current) current.resolve(value);
  }
  function hasConfirmOpen() {
    return !!confirmState.value;
  }
  const DialogHost = {
    setup() {
      function onKey(e) {
        if (e.key === 'Escape' && confirmState.value) {
          e.preventDefault();
          e.stopPropagation();
          settleConfirm(false);
        }
      }
      onMounted(() => document.addEventListener('keydown', onKey, true));
      onUnmounted(() => document.removeEventListener('keydown', onKey, true));
      return { toastItems, confirmState, settleConfirm };
    },
    template: `
      <div>
        <div class="toaststack" aria-live="polite">
          <div v-for="t in toastItems" :key="t.id" class="toastitem" :class="t.type">
            <span class="toastdot"></span><span>{{ t.message }}</span>
          </div>
        </div>
        <div class="modal" v-if="confirmState" @click.self="settleConfirm(false)">
          <div class="mbox askbox" role="dialog" aria-modal="true">
            <h3>{{ confirmState.title }}</h3>
            <p class="muted">{{ confirmState.message }}</p>
            <div class="row">
              <button @click="settleConfirm(false)">{{ confirmState.cancelText }}</button>
              <button class="primary" :class="{danger: confirmState.danger}"
                      @click="settleConfirm(true)">{{ confirmState.confirmText }}</button>
            </div>
          </div>
        </div>
      </div>
    `,
  };

  /* ------------------------------------------------------------ 组件们 */
  const drawerOpen = ref(false);
  function toggleDrawer() { drawerOpen.value = !drawerOpen.value; }
  function closeDrawer() { drawerOpen.value = false; }

  /** 服务端工作台左侧导航。只在登录后渲染，登录页保持简洁。 */
  const AppSidebar = {
    props: {
      user: { type: String, default: '' },
      role: { type: String, default: 'admin' },
      system: { type: Boolean, default: false },
      workspace: { type: String, default: '' },
    },
    setup(props) {
      const visible = computed(() => !!(props.user && props.role === 'admin'));
      const links = computed(() => {
        const list = [
          { href: '/admin/overview', text: '工作区总览', sym: '◇' },
          { href: '/admin', text: '价格表管理', sym: '▤' },
          { href: '/admin/import', text: '导入中心', sym: '⇧' },
          { href: '/admin/users', text: '成员管理', sym: '◎' },
          { href: '/admin/changes', text: '改动记录', sym: '≋' },
        ];
        if (props.system) {
          list.splice(1, 0, { href: '/admin/workspaces', text: '管理员与工作区', sym: '▦' });
          list.push({ href: '/admin/security', text: '登录与安全', sym: '⊘' });
        }
        return list;
      });
      const here = ref('');
      function syncShell() {
        document.body.classList.toggle('admin-shell', visible.value);
        if (!visible.value) drawerOpen.value = false;
      }
      function onKey(e) {
        if (e.key === 'Escape' && drawerOpen.value) drawerOpen.value = false;
      }
      watch(visible, syncShell);
      onMounted(() => {
        syncShell();
        here.value = location.pathname.replace(/\/$/, '');
        document.addEventListener('keydown', onKey);
      });
      onUnmounted(() => {
        document.body.classList.remove('admin-shell');
        document.removeEventListener('keydown', onKey);
        drawerOpen.value = false;
      });
      return { visible, links, here, drawerOpen, closeDrawer };
    },
    template: `
      <template v-if="visible">
        <div class="sb-backdrop" :class="{open: drawerOpen}" @click="closeDrawer" aria-hidden="true"></div>
        <aside class="appsidebar" :class="{'drawer-open': drawerOpen}">
          <div style="display:flex;align-items:center;gap:6px">
            <a class="sb-brand" href="/admin/overview" aria-label="物流报价工作台" style="flex:1;min-width:0">
              <span class="sb-logo"><i></i><i></i><i></i><i></i></span>
              <span><b>物流报价</b><small>MANAGEMENT CONSOLE</small></span>
            </a>
            <button type="button" class="sb-close" @click="closeDrawer" aria-label="关闭导航菜单">✕</button>
          </div>
          <div class="sb-workspace">
            <span>当前工作区</span>
            <b>{{ workspace || user }}</b>
            <small>{{ system ? '总管理员' : '管理员' }}</small>
          </div>
          <nav class="sb-nav" aria-label="后台管理">
            <a v-for="l in links" :key="l.href" :href="l.href"
               :class="{on: here === l.href.replace(/\\/$/, '')}"
               @click="closeDrawer">
              <span class="sb-sym" aria-hidden="true">{{ l.sym }}</span>
              <span>{{ l.text }}</span>
            </a>
          </nav>
          <div class="sb-bottom">
            <a href="/"><span class="sb-sym">↗</span><span>打开前台报价</span></a>
            <div class="sb-user">
              <span class="avatar">{{ user.charAt(0) }}</span>
              <span><b>{{ user }}</b><small>{{ system ? '总管理员' : '管理员' }}</small></span>
            </div>
          </div>
        </aside>
      </template>
    `,
  };

  /** 页头: 标题 + 版本 + 右侧操作 + 用户菜单 */
  const AppHeader = {
    props: {
      title: { type: String, default: '' },
      version: { type: String, default: '' },
      user: { type: String, default: '' },
      role: { type: String, default: '' },
      system: { type: Boolean, default: false },
      workspace: { type: String, default: '' },
      workspaceMeta: { type: String, default: '' },
      badge: { type: Number, default: 0 },
      links: { type: Array, default: () => [] },   // [{href, text}]
      refresh: { type: Boolean, default: false },
    },
    emits: ['logout', 'password', 'refresh'],
    setup(props, { emit }) {
      const open = ref(false);
      const themeOpen = ref(false);
      function toggle(e) { e.stopPropagation(); open.value = !open.value; }
      function toggleTheme(e) { e.stopPropagation(); themeOpen.value = !themeOpen.value; }
      function onDocClick() { open.value = false; themeOpen.value = false; }
      function onDocKey(e) { if (e.key === 'Escape') { open.value = false; themeOpen.value = false; } }
      onMounted(() => {
        document.addEventListener('click', onDocClick);
        document.addEventListener('keydown', onDocKey);
      });
      onUnmounted(() => {
        document.removeEventListener('click', onDocClick);
        document.removeEventListener('keydown', onDocKey);
      });
      const roleCn = computed(() =>
        props.role === 'admin' ? (props.system ? '总管理员' : '管理员') : '普通用户');
      /* 主题: 用模块级的工具函数 (那里有系统监听) */
      const themeMode = ref(themeRead());
      function themeSetAndSync(m) {
        themeSet(m);
        themeMode.value = m;
      }
      // 导航项: 当前页高亮。
      // 排除两类: 带「←」的是「返回」按钮; 「用户管理」是账号级功能,
      // 放在右上角用户名菜单里, 不占主导航位 (用户明确要求)。
      const nav = computed(() => {
        const here = location.pathname.replace(/\/$/, '');
        return props.links
          .filter(l => !/^←/.test(l.text) && l.text !== '用户管理')
          .filter(l => props.role === 'admin' || !String(l.href || '').startsWith('/admin'))
          .map(l => ({ ...l, on: here === l.href.replace(/\/$/, '') }));
      });
      const back = computed(() => props.links.find(l => /^←/.test(l.text)) || null);
      return { open, toggle, roleCn, emit, nav, back, drawerOpen, toggleDrawer,
               themeMode, themeSet: themeSetAndSync, themeOpen, toggleTheme, THEME_LABEL, THEME_SYM };
    },
    template: `
      <header>
        <button v-if="user && role === 'admin'" type="button" class="nav-toggle"
                @click="toggleDrawer" :aria-expanded="String(drawerOpen)" aria-label="打开导航菜单">☰</button>
        <span class="hmark"><i></i><i></i><i></i><i></i></span>
        <h1>{{ title }}</h1>
        <span class="workspacechip" v-if="workspace" :title="workspaceMeta || ('当前工作区：' + workspace)">
          <span class="ws-label">工作区</span>
          <b>{{ workspace }}</b>
        </span>
        <nav class="hnav" v-if="nav.length">
          <a v-for="l in nav" :key="l.href" class="hn" :class="{on: l.on}" :href="l.href">{{ l.text }}</a>
        </nav>
        <span class="spacer"></span>
        <a v-if="back" class="tb back" :href="back.href">{{ back.text }}</a>
        <span class="tag" v-if="version">{{ version }}</span>
        <span class="badge" :class="{show: badge > 0}">{{ badge > 99 ? '99+' : badge }}</span>
        <button v-if="refresh" @click="emit('refresh')">刷新</button>
        <span class="thememenu">
          <button class="themechip" @click="toggleTheme" aria-haspopup="true" :aria-expanded="String(themeOpen)">
            <span class="th-sym">{{ THEME_SYM[themeMode] }}</span>
            <span class="th-cur">{{ THEME_LABEL[themeMode] }}</span>
            <span class="caret">▾</span>
          </button>
          <div class="dropdown themedd" :class="{open: themeOpen}" @click.stop>
            <div class="dd-item theme-pick">
              <span class="th-sym">{{ THEME_SYM[themeMode] }}</span>
              <span class="th-lbl">主题</span>
              <span class="th-opts">
                <button v-for="m in ['auto','light','dark']" :key="m"
                        class="th-opt" :class="{on: themeMode === m}"
                        @click.stop="themeSet(m)"><span class="th-sym">{{ THEME_SYM[m] }}</span>{{ THEME_LABEL[m] }}</button>
              </span>
            </div>
          </div>
        </span>
        <span class="usermenu" v-if="user">
          <button class="userchip" @click="toggle">
            <span class="avatar">{{ user.charAt(0) }}</span>
            <span>{{ user }}</span>
            <span class="caret">▾</span>
          </button>
          <div class="dropdown" :class="{open: open}" @click.stop>
            <div class="dd-head">
              <div class="dd-user">{{ user }}</div>
              <div class="dd-role">{{ roleCn }}</div>
            </div>
            <a class="dd-item" href="/"><span>前台报价</span></a>
            <a class="dd-item" href="/admin/overview" v-if="role === 'admin'"><span>工作区总览</span></a>
            <a class="dd-item" href="/admin" v-if="role === 'admin'"><span>价格表管理</span></a>
            <a class="dd-item" href="/admin/import" v-if="role === 'admin'"><span>导入中心</span></a>
            <a class="dd-item" href="/admin/users" v-if="role === 'admin'"><span>成员管理</span></a>
            <a class="dd-item" href="/admin/changes" v-if="role === 'admin'"><span>改动记录</span></a>
            <a class="dd-item" href="/admin/workspaces" v-if="role === 'admin' && system"><span>管理员与工作区</span></a>
            <a class="dd-item" href="/admin/security" v-if="role === 'admin' && system"><span>登录与安全</span></a>
            <div class="dd-sep"></div>
            <button class="dd-item" @click="open = false; emit('password')"><span>修改密码</span></button>
            <button class="dd-item danger" @click="open = false; emit('logout')"><span>退出登录</span></button>
          </div>
        </span>
      </header>
    `,
  };

  /** 登录门: 用户名密码 + 错误提示 */
  const LoginGate = {
    props: { msg: { type: String, default: '' } },
    emits: ['login'],
    setup(props, { emit }) {
      const username = ref('');
      const password = ref('');
      const err = ref('');
      const busy = ref(false);
      async function submit() {
        if (!username.value.trim() || !password.value) {
          err.value = '用户名和密码都要填';
          return;
        }
        err.value = '';
        busy.value = true;
        try {
          await api('/api/login', { method: 'POST', body: { username: username.value.trim(), password: password.value } });
          emit('login');
        } catch (e) {
          err.value = e.message;
        } finally {
          busy.value = false;
        }
      }
      return { username, password, err, busy, submit };
    },
    template: `
      <div class="gate">
        <h2>请先登录</h2>
        <p>{{ msg || '登录后可以查看和管理报价数据。' }}</p>
        <label>用户名<input v-model="username" autocomplete="username" @keyup.enter="submit"></label>
        <label>密码<input v-model="password" type="password" autocomplete="current-password" @keyup.enter="submit"></label>
        <div class="err">{{ err }}</div>
        <div class="row">
          <button class="primary" style="flex:1" :disabled="busy" @click="submit">
            {{ busy ? '登录中…' : '登录' }}
          </button>
        </div>
      </div>
    `,
  };

  /** 翻页条: 每页条数 + 首页/上一页/页码/下一页/末页 */
  const Pager = {
    props: {
      page: { type: Number, required: true },
      pages: { type: Number, required: true },
      total: { type: Number, default: 0 },
      size: { type: Number, required: true },
      sizes: { type: Array, default: () => [10, 20, 30, 50, 100, 200, 500] },
      info: { type: String, default: '' },
      unit: { type: String, default: '条' },     // 每页 N 个什么
    },
    emits: ['update:page', 'update:size'],
    setup(props, { emit }) {
      const canPrev = computed(() => props.page > 1);
      const canNext = computed(() => props.page < props.pages);
      function go(p) { if (p >= 1 && p <= props.pages && p !== props.page) emit('update:page', p); }
      function setSize(e) { emit('update:size', Number(e.target.value)); }
      return { canPrev, canNext, go, setSize };
    },
    template: `
      <div class="pager">
        <span class="pgsize">
          每页
          <select :value="size" @change="setSize">
            <option v-for="n in sizes" :key="n" :value="n">{{ n }}</option>
          </select>
          {{ unit }}
        </span>
        <span class="pgsep"></span>
        <button :disabled="!canPrev" @click="go(1)">« 首页</button>
        <button :disabled="!canPrev" @click="go(page - 1)">‹ 上一页</button>
        <span class="pginfo">{{ info || ('第 ' + page + ' / ' + pages + ' 页') }}</span>
        <button :disabled="!canNext" @click="go(page + 1)">下一页 ›</button>
        <button :disabled="!canNext" @click="go(pages)">末页 »</button>
      </div>
    `,
  };

  /** 改密码弹窗 */
  const PasswordModal = {
    props: {
      show: { type: Boolean, default: false },
      required: { type: Boolean, default: false },
    },
    emits: ['close', 'done'],
    setup(props, { emit }) {
      const oldPw = ref('');
      const newPw = ref('');
      const newPw2 = ref('');
      const err = ref('');
      const ok = ref('');
      const busy = ref(false);
      async function submit() {
        err.value = ''; ok.value = '';
        if (newPw.value !== newPw2.value) { err.value = '两次输入的新密码不一样'; return; }
        if (!newPw.value || newPw.value.length < 8) { err.value = '新密码至少 8 位'; return; }
        busy.value = true;
        try {
          await api('/api/password', { method: 'POST', body: { oldPassword: oldPw.value, newPassword: newPw.value } });
          ok.value = '密码已改好';
          oldPw.value = ''; newPw.value = ''; newPw2.value = '';
          emit('done');
          if (props.required) location.reload();
        } catch (e) { err.value = e.message; }
        finally { busy.value = false; }
      }
      function close() {
        if (props.required) return;
        err.value = ''; ok.value = ''; emit('close');
      }
      async function forceLogout() {
        try { await api('/api/logout', { method: 'POST' }); } catch (e) { /* ignore */ }
        location.href = '/';
      }
      return { oldPw, newPw, newPw2, err, ok, busy, submit, close, forceLogout };
    },
    template: `
      <div class="modal" v-if="show" @click.self="close">
        <div class="mbox">
          <h3>修改密码</h3>
          <p v-if="required" class="muted" style="font-size:12.5px;line-height:1.6">
            首次登录或管理员重置密码后，必须设置新密码才能查看价格和进入后台。
          </p>
          <label>当前密码<input v-model="oldPw" type="password" autocomplete="current-password"></label>
          <label>新密码<input v-model="newPw" type="password" autocomplete="new-password"></label>
          <label>确认新密码<input v-model="newPw2" type="password" autocomplete="new-password"></label>
          <div class="err">{{ err }}</div>
          <div style="color:var(--good);font-size:12.5px;min-height:18px">{{ ok }}</div>
          <div class="row">
            <button v-if="!required" @click="close">取消</button>
            <button v-if="required" @click="forceLogout">退出登录</button>
            <button class="primary" :disabled="busy" @click="submit">保存</button>
          </div>
        </div>
      </div>
    `,
  };

  /* --------------------------------------------------------------- 导出 */
  global.QuoteAdmin = {
    hasConfirmOpen,
    api, esc, fmtTime, fmtMoney, fmtTimeAgo, usePaging, useAuth, notify, confirmAction,
    DialogHost,
    AppSidebar, AppHeader, LoginGate, Pager, PasswordModal,
    createApp,
  };
})(window);

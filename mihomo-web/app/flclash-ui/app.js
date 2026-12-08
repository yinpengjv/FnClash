/* Web panel for mihomo — mirrors a classic dashboard
   cards and functions. All API calls go through the fnOS gateway prefix. */

(function () {
  'use strict';

  var BASE = (function () {
    var p = window.location.pathname;
    var i = p.indexOf('/app/');
    if (i >= 0) {
      var rest = p.slice(i + '/app/'.length);
      return '/app/' + rest.split('/')[0];
    }
    return '';
  })();
  function apiPath(p) { return BASE + p; }
  function wsUrl(p) { return (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + apiPath(p); }

  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };
  var state = { page: 'dashboard', proxies: {}, groups: [], currentGroup: null, downHist: [], upHist: [], logWs: null, startTime: Date.now(), proxyOn: false, powerBusy: false, lastMode: 'rule', ipInfo: null, ipInfoAt: 0, ipProbing: false, coreStartAt: null, svcProbeAt: 0, tunSince: null, delays: {}, delayLast: {}, delayState: {}, testing: false, autoTested: false, autoTestKey: '', ruleCount: null, currentProfile: null, svcDrawerOpen: false, proxySort: 'none', proxyLayout: 'standard', hideTimeout: false, proxyQuery: '' };

  /* 调试/诊断日志：默认只留最近 200 条，方便定位「测速为什么是失败/超时」。
     用 window.__fnclashDebug() 在控制台查看，不影响正常用户。 */
  var DEBUG_LOG = [];
  function diag(tag, data) {
    try {
      DEBUG_LOG.push({ t: Date.now(), tag: tag, data: data });
      if (DEBUG_LOG.length > 200) DEBUG_LOG.shift();
      if (window.FNCLASH_DEBUG) console.log('[fnclash:' + tag + ']', data);
    } catch (e) {}
  }
  window.__fnclashDebug = function () { return DEBUG_LOG.slice(); };

  /* ---------- helpers ---------- */
  function fmtBytes(b) {
    if (b === null || b === undefined || isNaN(b)) return '0 B';
    b = Number(b);
    if (b < 1024) return Math.round(b) + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
    return (b / 1073741824).toFixed(2) + ' GB';
  }
  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function toast(msg) {
    var t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.remove('show'); }, 2200);
  }
  var errorTimer = null;
  function showError(msg) {
    var b = $('#errorBanner');
    if (!b) return;
    b.textContent = msg;
    b.classList.remove('hidden');
    // Auto-dismiss: a transient probe failure should not sit on screen
    // forever, and it must never be mistaken for "the core is down".
    if (errorTimer) clearTimeout(errorTimer);
    errorTimer = setTimeout(clearError, 8000);
  }
  function clearError() {
    var b = $('#errorBanner');
    if (b) b.classList.add('hidden');
    if (errorTimer) { clearTimeout(errorTimer); errorTimer = null; }
  }

  async function api(path, opts) {
    opts = opts || {};
    var url = apiPath(path);
    var init = { method: opts.method || 'GET', headers: {} };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    // Every request gets a hard timeout. Without it a stalled core (e.g. while
    // rebuilding the TUN device) leaves the UI waiting forever and any button
    // that disables itself while awaiting never re-enables.
    var ms = opts.timeout || 12000;
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = null;
    if (ctrl) {
      init.signal = ctrl.signal;
      timer = setTimeout(function () { ctrl.abort(); }, ms);
    }
    try {
      var res = await fetch(url, init);
      if (!res.ok) {
        // Surface the server's own explanation (e.g. "内核拒绝该配置，已还原")
        var detail = '';
        try {
          var raw = await res.text();
          var j = JSON.parse(raw);
          if (j && j.error) detail = j.error;
          else if (j && j.message) detail = j.message;
        } catch (e2) {}
        var httpErr = new Error(detail || ('HTTP ' + res.status));
        // 保留状态码：内核的延迟接口用 504 表示「超时」、503 表示「失败」，
        // 两者必须分开显示，否则一次超时会被当成节点坏了。
        httpErr.status = res.status;
        throw httpErr;
      }
      if (res.status === 204) return null;
      var txt = await res.text();
      return txt ? JSON.parse(txt) : null;
    } catch (e) {
      var isAbort = e && e.name === 'AbortError';
      var msg = isAbort ? '超时 ' + ms + 'ms' : (e && e.message ? e.message : '失败');
      // Probe-style calls (delay tests, IP lookup, memory) pass silent:true:
      // their failure is shown in-place on the card, not as a red banner.
      if (!opts.silent) showError('API 失败: ' + url + ' (' + msg + ')');
      var err = new Error(msg);
      err.status = (e && e.status) || 0;
      err.timeout = isAbort;
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /* ---------- navigation ---------- */
  var titles = {
    dashboard: ['仪表盘', 'FnClash · Clash Meta'],
    proxies: ['代理', '节点与策略组'],
    profiles: ['配置', '订阅配置'],
    connections: ['连接', '实时活动连接'],
    logs: ['日志', '内核实时日志'],
    config: ['设置', '内核与应用设置']
  };
  function navigate(page) {
    state.page = page;
    $$('.nav-item').forEach(function (b) { b.classList.toggle('active', b.dataset.page === page); });
    $$('.page').forEach(function (p) {
      var on = p.id === 'page-' + page;
      p.classList.toggle('active', on);
      // 进场动画只在切页时播一次；页内重绘（比如测速后重渲染）不再重播，
      // 否则 60 张卡片每次测速都重来一遍，看着很晃。
      if (on) {
        p.classList.remove('entered');
        setTimeout(function () { p.classList.add('entered'); }, 900);
      }
    });
    var t = titles[page] || ['', ''];
    $('#pageTitle').textContent = t[0];
    $('#pageSubtitle').textContent = t[1];
    if (page === 'proxies') loadProxies();
    if (page === 'profiles') loadProfiles();
    if (page === 'connections') loadConnections();
    if (page === 'config') loadConfig();
    if (page === 'logs') openLogStream();
    if (page !== 'logs' && state.logWs) { state.logWs.close(); state.logWs = null; }
  }
  $$('.nav-item').forEach(function (b) { b.addEventListener('click', function () { navigate(b.dataset.page); }); });
  $$('[data-goto]').forEach(function (b) { b.addEventListener('click', function () { navigate(b.dataset.goto); }); });

  /* ---------- dashboard: traffic ---------- */
  function drawSpark(svgId, data) {
    var svg = $(svgId);
    if (!svg || data.length < 2) return;
    var max = 1; data.forEach(function (v) { if (v > max) max = v; });
    var pts = data.map(function (v, i) {
      return (i / (data.length - 1) * 200).toFixed(1) + ',' + (44 - (v / max) * 40).toFixed(1);
    });
    var line = 'M' + pts.join(' L');
    svg.children[1].setAttribute('d', line);
    svg.children[0].setAttribute('d', line + ' L200,44 L0,44 Z');
  }
  function setTrafficIdle(idle) {
    ['#sparkUp', '#sparkDown'].forEach(function (sel) {
      var svg = $(sel);
      if (!svg) return;
      var card = svg.closest ? svg.closest('.speed-card') : null;
      if (card) card.classList.toggle('idle', !!idle);
    });
    // 关闭时清掉历史，重新开启从零开始画，不带上一轮的残留曲线
    if (idle) { state.upHist.length = 0; state.downHist.length = 0; }
  }

  function updateTraffic(d) {
    // TUN 没开时，内核统计到的「流量」只是面板自己的 API 轮询和若干后台请求，
    // 不是用户的代理流量。把它画成 5 KB/s、293 KB/s 的曲线会让人误以为
    // NAS 正在走代理，所以未启动一律归零且不画。
    if (!state.proxyOn) {
      $('#statUp').innerHTML = '0 <small>KB/s</small>';
      $('#statDown').innerHTML = '0 <small>KB/s</small>';
      $('#upTotal').textContent = '累计 0 B';
      $('#downTotal').textContent = '累计 0 B';
      $('#peakUp').textContent = '0 KB/s';
      $('#peakDown').textContent = '0 KB/s';
      return;
    }
    $('#statUp').innerHTML = (d.up ? fmtBytes(d.up) : '0 KB') + ' <small>/s</small>';
    $('#statDown').innerHTML = (d.down ? fmtBytes(d.down) : '0 KB') + ' <small>/s</small>';
    $('#upTotal').textContent = '累计 ' + fmtBytes(d.upTotal);
    $('#downTotal').textContent = '累计 ' + fmtBytes(d.downTotal);
    state.upHist.push(d.up); state.downHist.push(d.down);
    if (state.upHist.length > 60) state.upHist.shift();
    if (state.downHist.length > 60) state.downHist.shift();
    var peakU = state.upHist.length ? Math.max.apply(null, state.upHist) : 0;
    var peakD = state.downHist.length ? Math.max.apply(null, state.downHist) : 0;
    $('#peakUp').textContent = (peakU ? fmtBytes(peakU) : '0 KB') + '/s';
    $('#peakDown').textContent = (peakD ? fmtBytes(peakD) : '0 KB') + '/s';
    drawSpark('#sparkUp', state.upHist);
    drawSpark('#sparkDown', state.downHist);
    // 状态点归 applyPowerUI 管，这里不要再抢（否则没启动也会被推成绿的）
  }
  function openTrafficStream() {
    try {
      var ws = new WebSocket(wsUrl('/traffic'));
      ws.onmessage = function (e) { try { updateTraffic(JSON.parse(e.data)); } catch (err) {} };
      ws.onclose = function () { setTimeout(openTrafficStream, 3000); };
    } catch (e) {}
  }

  /* ---------- dashboard: info ---------- */
  /* 运行时长 = 本次「启动代理」持续了多久。
     未启动时必须是「—」：内核进程由飞牛托管，它一直在跑，
     拿内核 uptime 当运行时长会在没启动代理时就显示数字，明显不对。 */
  var TUN_SINCE_KEY = 'fnclash.tunSince';
  function readTunSince() {
    try {
      var v = parseInt(window.localStorage.getItem(TUN_SINCE_KEY) || '0', 10);
      return v > 0 ? v : null;
    } catch (e) { return null; }
  }
  function writeTunSince(ts) {
    try {
      if (ts) window.localStorage.setItem(TUN_SINCE_KEY, String(ts));
      else window.localStorage.removeItem(TUN_SINCE_KEY);
    } catch (e) {}
  }

  function tickRuntime() {
    var el = $('#runTime');
    if (!el) return;
    if (!state.proxyOn || !state.tunSince) { el.textContent = '—'; return; }
    // 内核重启过的话，本次开启时刻不可能早于内核启动时间，用它兜底纠正
    var since = state.tunSince;
    if (state.coreStartAt && since < state.coreStartAt) since = state.coreStartAt;
    var s = Math.floor((Date.now() - since) / 1000);
    if (s < 0) s = 0;
    var d = Math.floor(s / 86400);
    var h = Math.floor((s % 86400) / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    el.textContent = (d ? d + '天 ' : '') +
      (d || h ? String(h).padStart(2, '0') + ':' : '') +
      String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
  }
  // 沿着 now 一路钻到真实节点：PROXY -> 自动选择 -> 香港01。
  // 遇到没有 all 的项就是叶子（真实节点 / DIRECT / REJECT）。
  function drillNode(name, depth) {
    var p = name ? state.proxies[name] : null;
    if (!p || !p.all || depth > 4 || !p.now) return name || '—';
    return name + ' › ' + drillNode(p.now, depth + 1);
  }

  /* ---------- dashboard: 配置卡（对齐原版 ProfilesCard） ----------
     原版这块的规则：
       · 有订阅流量信息 → 显示「已用 / 总量」+ 波浪进度条
       · 没有流量信息   → 改显示「代理组 / 节点 / 规则」三项统计
       · 右上角有到期时间显示「剩余 N 天」（7 天内转橙），否则显示来源
     之前这个函数只有调用没有定义，异常被 try/catch 吞掉，整块一直是「—」。 */
  function countProxyStats() {
    var groups = 0, proxies = 0;
    Object.keys(state.proxies || {}).forEach(function (n) {
      var p = state.proxies[n];
      if (!p) return;
      // GLOBAL 是内核的全局选择器，不是用户策略组（代理页的标签也不列它）
      if (n === 'GLOBAL') return;
      if (p.all) { groups++; return; }
      var t = String(p.type || '');
      if (t === 'Direct' || t === 'Reject' || t === 'RejectDrop' || t === 'Compatible') return;
      proxies++;
    });
    return { groups: groups, proxies: proxies };
  }

  function renderProfileCard(name, detail) {
    var nameEl = $('#profileName');
    var updEl = $('#profileUpdated');
    var orgEl = $('#profileOrigin');
    var useEl = $('#profileUsage');
    var barWrap = $('#profileBarWrap');
    var bar = $('#profileBar');
    var knob = $('#profileKnob');
    var statsEl = $('#profileStats');

    var info = (detail && detail.subscriptionInfo) || null;
    var total = (info && (info.Total || info.total)) || 0;

    if (!name) {
      if (nameEl) nameEl.textContent = '未添加订阅';
      if (updEl) updEl.textContent = '点右上角按钮添加';
      if (orgEl) { orgEl.textContent = ''; orgEl.style.color = ''; }
      if (useEl) useEl.textContent = '—';
      if (barWrap) barWrap.hidden = true;
      if (statsEl) statsEl.hidden = true;
      return;
    }

    if (nameEl) nameEl.textContent = name;

    var updated = detail && detail.updatedAt;
    if (updEl) updEl.textContent = updated ? '更新于 ' + timeAgo(updated) : '尚未更新';

    var expire = (info && (info.Expire || info.expire)) || 0;
    if (orgEl) {
      if (expire > 0) {
        var days = Math.max(0, Math.ceil((expire * 1000 - Date.now()) / 86400000));
        orgEl.textContent = '剩余 ' + days + ' 天';
        orgEl.style.color = days <= 7 ? '#d97706' : '';
      } else {
        orgEl.textContent = '远程';
        orgEl.style.color = '';
      }
    }

    if (total > 0) {
      var used = (info.Upload || info.upload || 0) + (info.Download || info.download || 0);
      var share = Math.max(0, Math.min(1, used / total));
      var pct = (share * 100).toFixed(1);
      // 与原版一致：左边「36% 已用」，右边「已用 / 总量」
      if (useEl) {
        useEl.innerHTML =
          '<span class="cfg-pct">' + Math.round(share * 100) + '%</span>' +
          '<span class="cfg-used">已用</span>' +
          '<span class="cfg-total">' + esc(fmtBytes(used)) + ' / ' + esc(fmtBytes(total)) + '</span>';
      }
      if (bar) bar.style.width = pct + '%';
      if (knob) knob.style.left = pct + '%';
      if (barWrap) barWrap.hidden = false;
      if (statsEl) statsEl.hidden = true;
    } else {
      var cnt = detail && detail.proxies ? detail.proxies.length : 0;
      if (useEl) {
        // 没有流量数据时这一行显示节点数，排版与上面保持一致（大号数字 + 小字说明）
        useEl.innerHTML = cnt
          ? '<span class="cfg-pct">' + cnt + '</span><span class="cfg-used">个节点</span>'
          : '<span class="cfg-used">暂无节点，点「更新」重试</span>';
      }
      if (barWrap) barWrap.hidden = true;
      if (statsEl) statsEl.hidden = false;
      var s = countProxyStats();
      var gEl = $('#statGroups'), pEl = $('#statProxies'), rEl = $('#statRules');
      if (gEl) gEl.textContent = s.groups;
      if (pEl) pEl.textContent = s.proxies;
      if (rEl) rEl.textContent = state.ruleCount == null ? '—' : state.ruleCount;
    }
  }

  /* ---------- 订阅详情抽屉（对齐原版 profile detail sheet） ----------
     原版点配置卡箭头会在右侧滑出一个 sheet：四项统计 + 订阅信息 + 配置项。
     数据全部来自内核，没有的就显示「—」，不编。 */
  var drawerOpen = false;

  function fmtCompact(b) {
    return fmtBytes(b).replace(/\s+/g, '');
  }

  function closeProfileDrawer() {
    var dr = $('#profileDrawer');
    var mk = $('#profileDrawerMask');
    if (dr) {
      dr.classList.remove('open');
      dr.setAttribute('aria-hidden', 'true');
    }
    if (mk) {
      mk.classList.remove('show');
      mk.classList.add('hidden');
    }
    drawerOpen = false;
  }

  async function openProfileDrawer() {
    var dr = $('#profileDrawer');
    var mk = $('#profileDrawerMask');
    if (!dr || !mk) return;

    drawerOpen = true;
    mk.classList.remove('hidden');
    // 先取消 hidden 再加 show/open，过渡动画才会跑
    requestAnimationFrame(function () {
      mk.classList.add('show');
      dr.classList.add('open');
    });
    dr.setAttribute('aria-hidden', 'false');

    var set = function (sel, v) { var el = $(sel); if (el) el.textContent = v; };
    var title = $('#drawerTitle');
    if (title) title.textContent = state.currentProfile || '未添加订阅';

    var s = countProxyStats();
    set('#dGroups', s.groups);
    set('#dProxies', s.proxies);
    set('#dRules', state.ruleCount == null ? '—' : state.ruleCount);

    // 外部资源 = rule-providers 数量（我们默认不带，所以通常是 0）
    try {
      var rp = await api('/providers/rules', { silent: true, timeout: 8000 });
      var provs = (rp && rp.providers) || {};
      set('#dProviders', Array.isArray(provs) ? provs.length : Object.keys(provs).length);
    } catch (e) { set('#dProviders', 0); }

    var bar = $('#dBar');
    if (!state.currentProfile) {
      set('#dTraffic', '—');
      set('#dExpire', '—');
      set('#dUpdated', '—');
      if (bar) bar.style.width = '0%';
      return;
    }

    try {
      var d = await api('/providers/proxies/' + encodeURIComponent(state.currentProfile), {
        silent: true, timeout: 8000,
      });
      var info = (d && d.subscriptionInfo) || {};
      var total = info.Total || info.total || 0;
      var used = (info.Upload || info.upload || 0) + (info.Download || info.download || 0);

      if (total > 0) {
        set('#dTraffic', fmtCompact(used) + ' / ' + fmtCompact(total));
        if (bar) bar.style.width = Math.min(100, (used / total) * 100).toFixed(1) + '%';
      } else {
        var cnt = d && d.proxies ? d.proxies.length : 0;
        set('#dTraffic', cnt ? cnt + ' 个节点' : '暂无节点');
        if (bar) bar.style.width = '0%';
      }

      var expire = info.Expire || info.expire || 0;
      if (expire > 0) {
        var days = Math.max(0, Math.ceil((expire * 1000 - Date.now()) / 86400000));
        set('#dExpire', '剩余 ' + days + ' 天');
      } else {
        set('#dExpire', '长期有效');
      }

      set('#dUpdated', d && d.updatedAt ? timeAgo(d.updatedAt) : '—');
    } catch (e) {}
  }

  async function loadDashboardInfo() {    // NAS host address
    var host = location.hostname || '—';
    $('#intranetIp').textContent = host;

    try {
      var v = await api('/version', { silent: true });
      // 页头不再显示版本号（用户要求），但配置页的「内核版本」还要用
      $('#profileVersion').textContent = v.version || '—';
      dismissSplash();   // 内核已应答，不用等满 1.2 秒
    } catch (e) {
      // Core unreachable: keep the power button honest, but never fabricate
      // a "running" label here — applyPowerUI owns statusText.
    }

    try {
      var c = await api('/configs', { silent: true });
      $('#cfgMode').textContent = c.mode || '—';
      $('#cfgMixedPort').textContent = c['mixed-port'] || '—';
      $('#cfgPort').textContent = c.port || '—';
      $('#cfgSocks').textContent = c['socks-port'] || '—';
      $('#cfgLan').textContent = c['allow-lan'] ? '是' : '否';
      $('#cfgLogLevel').textContent = c['log-level'] || '—';
      $('#profileMode').textContent = c.mode || '—';
      $('#lanPill').textContent = c['allow-lan'] ? '开启' : '关闭';
      $('#lanToggle').classList.toggle('on', !!c['allow-lan']);
      setModeUI(c.mode);
      // busy 期间不要用轮询结果覆盖正在切换的按钮
      var wasOn = state.proxyOn;
      if (!state.powerBusy) applyPowerUI(!!(c.tun && c.tun.enable));
      // 页面刚打开时 TUN 已是开启状态，这里补一次探测
      if (state.proxyOn && !wasOn) probeServiceDelays(true);
      $('#hintHttpPort').textContent = 'http://' + host + ':' + (c.port || 7890);
      $('#hintSocksPort').textContent = 'socks5://' + host + ':' + (c['socks-port'] || 7891);
      // 工具页下方「程序里填代理」那处是另一个节点（原来和上面用了同一个 id，
      // 只会有第一个被赋值，第二个永远显示 —）
      var inline = $('#hintHttpPortInline');
      if (inline) inline.textContent = 'http://' + host + ':' + (c.port || 7890);
    } catch (e) {}

    try {
      var cons = await api('/connections', { silent: true });
      var list = cons.connections || [];
      $('#connPill').textContent = list.length + ' 个实时连接';
      $('#reqPill').textContent = '— 最近请求';
      $('#dnsPill').textContent = '— DNS 查询';
      renderDashConnections(list);
    } catch (e) {}

    try {
      var pd = await api('/proxies', { silent: true });
      state.proxies = pd.proxies || {};
    } catch (e) {}

    try {
      var g = await api('/group', { silent: true });
      var box = $('#dashGroups');
      box.innerHTML = '';
      var groups = g.proxies || [];
      var gc = $('#groupCount');
      if (gc) gc.textContent = groups.length ? String(groups.length) : '';
      groups.forEach(function (p) {
        var el = document.createElement('div');
        el.className = 'dash-group';
        // 组的 now 常常是另一个组名（PROXY -> 自动选择 -> 具体节点）。
        // 只显示组名的话，用户看不出流量到底从哪个节点出去，这里钻到底。
        var chain = p.now ? drillNode(p.now, 0) : '—';
        el.innerHTML =
          '<span class="g-ico">' + esc(String(p.name || '?').slice(0, 1).toUpperCase()) + '</span>' +
          '<span class="g-text">' +
            '<span class="g-name">' + esc(p.name) + '</span>' +
            '<span class="g-now" title="' + esc(chain) + '">' + esc(chain) + '</span>' +
          '</span>';
        el.onclick = function () { navigate('proxies'); };
        box.appendChild(el);
      });
      if (!groups.length) box.innerHTML = '<span class="muted">暂无策略组</span>';
    } catch (e) {}

    // 规则条数：订阅没有流量信息时，配置卡要显示「代理组 / 节点 / 规则」
    try {
      var rl = await api('/rules', { silent: true });
      state.ruleCount = (rl.rules || []).length;
    } catch (e) {}

    // The status card needs data the browser cannot obtain itself:
    // public egress IP (probed by the NAS) and core RSS (read from /proc).
    probeEgressIP(false);
    loadMemory();

    try {
      var pr = await api('/providers/proxies', { silent: true });
      var providers = pr.providers || {};
      // 同样只认 config.yaml 里的订阅，别把内核的 default / 策略组当成订阅
      var cfgNames = [];
      try {
        var cl = await api('/_panel/providers', { timeout: 8000, silent: true });
        cfgNames = (cl && cl.names) || [];
      } catch (e) {}
      var target = null;
      for (var ci = 0; ci < cfgNames.length; ci++) {
        if (providers[cfgNames[ci]]) { target = cfgNames[ci]; break; }
      }
      if (!target && cfgNames.length) target = cfgNames[0];
      state.currentProfile = target;

      var detail = null;
      if (target) {
        try {
          detail = await api('/providers/proxies/' + encodeURIComponent(target), { timeout: 8000, silent: true });
        } catch (e) {}
      }
      renderProfileCard(target, detail || (target ? providers[target] : null));
      // 「当前配置 - 配置文件」这一行是配置文件本身，不是订阅名
      var pfn = $('#profileFileName');
      if (pfn) pfn.textContent = 'config.yaml';
    } catch (e) {}

  }

  // Light refresh used after toggling TUN: no need to redraw everything.
  async function refreshDashInfo() {
    try {
      var c = await api('/configs', { timeout: 8000, silent: true });
      // busy 期间不要用轮询结果覆盖正在切换的按钮
      if (!state.powerBusy) applyPowerUI(!!(c.tun && c.tun.enable));
      setModeUI(c.mode);
      $('#lanPill').textContent = c['allow-lan'] ? '开启' : '关闭';
      $('#lanToggle').classList.toggle('on', !!c['allow-lan']);
    } catch (e) {}
    probeEgressIP(true);
    loadMemory();
  }

  /* Public egress IP, probed by the NAS process itself so that when TUN is on
     it reports the proxy exit rather than the NAS's own address. */
  async function probeEgressIP(force) {
    var now = Date.now();
    if (!force && state.ipInfo && now - state.ipInfoAt < 20000) {
      renderEgress(state.ipInfo);
      return;
    }
    // 启动/切换节点会连着触发几次，避免并发重复请求
    if (state.ipProbing) return;
    state.ipProbing = true;
    try {
      var info = await api('/_panel/ip', { timeout: 16000, silent: true });
      if (info && info.ok && info.ip) {
        state.ipInfo = info;
        state.ipInfoAt = Date.now();
        state.svcIp = info.ip;      // 服务状态抽屉里每行都显示当前出口 IP
        state.svcCountry = info.countryCode || '';
        renderEgress(info);
        if (state.svcDrawerOpen) renderSvcDrawer();
      } else {
        renderEgress(null, (info && info.error) || '探测失败');
      }
    } catch (e) {
      renderEgress(null, e.message);
    } finally {
      state.ipProbing = false;
    }
  }
  function renderEgress(info, err) {
    var ipEl = $('#statusIp');
    var ccEl = $('#countryBadge');
    var typeEl = $('#ipType');
    var orgEl = $('#orgName');
    if (!info) {
      // Clear every field: showing a stale org next to "探测失败" is confusing
      if (ipEl) { ipEl.textContent = '—'; ipEl.title = err || ''; }
      if (ccEl) ccEl.textContent = '--';
      if (typeEl) typeEl.textContent = err ? '探测失败' : '出口 IP';
      if (orgEl) orgEl.textContent = '—';
      return;
    }
    if (ipEl) { ipEl.textContent = info.ip; ipEl.title = ''; }
    if (ccEl) ccEl.textContent = info.countryCode || '--';
    if (typeEl) typeEl.textContent = info.ipType || info.city || '出口 IP';
    if (orgEl) orgEl.textContent = info.org || info.isp || '—';
  }

  /* Real RSS of the core. Read from /proc by the gateway proxy because
     mihomo's own /memory endpoint is not available in every build. */
  async function loadMemory() {
    var el = $('#memoryInfo');
    if (!el) return;
    try {
      var m = await api('/_panel/memory', { timeout: 8000, silent: true });
      if (m && m.ok && typeof m.inuse === 'number') {
        el.textContent = fmtBytes(m.inuse);
        // uptime of the core process -> anchor for the run-time display
        state.coreStartAt = typeof m.uptime === 'number'
          ? Date.now() - m.uptime * 1000
          : null;
        return;
      }
      state.coreStartAt = null;
    } catch (e) {
      state.coreStartAt = null;
    }
    try {
      var m2 = await api('/memory', { timeout: 8000, silent: true });
      if (m2 && typeof m2.inuse === 'number') {
        el.textContent = fmtBytes(m2.inuse);
        return;
      }
    } catch (e) {}
    el.textContent = '不可用';
  }

  /* GitHub / Google reachability through the active node — this is what the
     the classic desktop clients show in their service-status card. */
  /* Measure reachability of a URL through a proxy group.
     The group endpoint is tried first because it only needs the group name:
     node names here are like "中转|香港6|倍率2.6x|协议2", and any name that
     contains a slash would be split into extra path segments and 404. */
  /* ---------- 服务状态：多个国外知名网站的实测延迟 ----------
     仪表盘卡片按窗口宽度显示 2/4/6 条（最少 2 条），点击展开右侧抽屉，
     抽屉里可拖动排序、单独/全部测速、勾选要检测哪些服务。 */
  var SVC_LIST = [
    { key: 'google', name: 'Google', host: 'www.google.com', icon: 'G' },
    { key: 'github', name: 'GitHub', host: 'github.com', icon: 'GH' },
    { key: 'youtube', name: 'YouTube', host: 'www.youtube.com', icon: '▶' },
    { key: 'chatgpt', name: 'ChatGPT', host: 'chatgpt.com', icon: 'AI' },
    { key: 'claude', name: 'Claude', host: 'claude.ai', icon: '✳' },
    { key: 'gemini', name: 'Gemini', host: 'gemini.google.com', icon: '✦' },
    { key: 'netflix', name: 'Netflix', host: 'www.netflix.com', icon: 'N' },
    { key: 'disney', name: 'Disney+', host: 'www.disneyplus.com', icon: 'D+' },
    { key: 'prime', name: 'Prime Video', host: 'www.primevideo.com', icon: 'PV' },
    { key: 'spotify', name: 'Spotify', host: 'open.spotify.com', icon: 'S' },
    { key: 'tiktok', name: 'TikTok', host: 'www.tiktok.com', icon: 'TT' },
    { key: 'discord', name: 'Discord', host: 'discord.com', icon: 'DC' }
  ];
  var SVC = {};   // key -> 配置项
  SVC_LIST.forEach(function (s) { SVC[s.key] = s; });

  var SVC_STORE = 'fnclash.svc';
  // 顺序与勾选状态存本机，刷新后保持
  function svcPrefs() {
    var p = { order: [], enabled: [] };
    try {
      var raw = localStorage.getItem(SVC_STORE);
      if (raw) p = JSON.parse(raw) || p;
    } catch (e) {}
    var all = SVC_LIST.map(function (s) { return s.key; });
    p.order = (p.order || []).filter(function (k) { return all.indexOf(k) >= 0; });
    all.forEach(function (k) { if (p.order.indexOf(k) < 0) p.order.push(k); });
    p.enabled = (p.enabled || []).filter(function (k) { return all.indexOf(k) >= 0; });
    if (!p.enabled.length) p.enabled = all.slice();
    return p;
  }
  function saveSvcPrefs(p) {
    try { localStorage.setItem(SVC_STORE, JSON.stringify(p)); } catch (e) {}
  }
  var svcPrefs = svcPrefs();
  state.svcResults = state.svcResults || {};      // key -> {ms, status}
  state.svcIp = state.svcIp || '';

  // 仪表盘卡片按窗口宽度决定显示几条：最少 2 条
  function svcVisibleCount() {
    var w = window.innerWidth || 1280;
    if (w < 1000) return 2;
    if (w < 1500) return 4;
    return 6;
  }

  function svcOrdered() {
    return svcPrefs.order.map(function (k) { return SVC[k]; }).filter(Boolean);
  }
  function svcEnabledList() {
    var en = svcPrefs.enabled;
    return svcOrdered().filter(function (s) { return en.indexOf(s.key) >= 0; });
  }

  // status: off | testing | ok | bad
  function setSvc(key, status, label) {
    var r = state.svcResults[key] || (state.svcResults[key] = {});
    r.status = status;
    if (label !== undefined) r.label = label;
    var rows = document.querySelectorAll('[data-svc="' + key + '"]');
    for (var i = 0; i < rows.length; i++) {
      var el = rows[i].querySelector('.svc-value');
      if (el) {
        el.textContent = r.label || '—';
        el.className = 'svc-value ' + (status === 'ok' ? 'delay-good'
          : status === 'bad' ? 'delay-bad'
          : status === 'off' ? 'delay-idle' : '');
      }
      var dot = rows[i].querySelector('.svc-dot');
      if (dot) dot.className = 'svc-dot ' + status;
    }
  }

  function idleSvc(reason) {
    svcEnabledList().forEach(function (s) { setSvc(s.key, 'off', reason || '未启动'); });
    var qt = $('#qualityTag');
    if (qt) { qt.textContent = '质量 未测'; qt.className = 'badge-quality'; }
  }

  // 渲染仪表盘卡片里的若干条（数量随窗口宽度变化）
  function renderSvcCard() {
    var box = $('#svcList');
    if (!box) return;
    var list = svcEnabledList().slice(0, svcVisibleCount());
    box.innerHTML = '';
    if (!list.length) {
      box.innerHTML = '<span class="muted">未选择要检测的服务</span>';
      return;
    }
    list.forEach(function (s) {
      var r = state.svcResults[s.key] || {};
      var row = document.createElement('div');
      row.className = 'delay-row svc-row';
      row.dataset.svc = s.key;
      row.innerHTML =
        '<span class="svc-ico"><i>' + esc(s.icon) + '</i><i class="svc-dot ' +
        (r.status || 'off') + '"></i></span>' +
        '<b class="svc-value ' + (r.status === 'ok' ? 'delay-good'
          : r.status === 'bad' ? 'delay-bad'
          : r.status === 'off' ? 'delay-idle' : '') + '">' +
        esc(r.label || '待检测') + '</b>';
      box.appendChild(row);
    });
  }

  // 渲染抽屉里的完整列表（可拖动排序）
  function renderSvcDrawer() {
    var box = $('#svcDrawerList');
    if (!box) return;
    var list = svcEnabledList();
    box.innerHTML = '';
    if (!list.length) {
      box.innerHTML = '<span class="muted">没有勾选任何服务</span>';
      return;
    }
    list.forEach(function (s) {
      var r = state.svcResults[s.key] || {};
      var row = document.createElement('div');
      row.className = 'svc-item';
      row.draggable = true;
      row.dataset.svc = s.key;
      var ipHtml = state.svcIp
        ? '<span class="svc-ip">' + esc(state.svcCountry || '') +
          (state.svcCountry ? ' · ' : '') + esc(state.svcIp) + '</span>'
        : '<span class="svc-ip muted">—</span>';
      row.innerHTML =
        '<span class="svc-ico lg"><i>' + esc(s.icon) + '</i><i class="svc-dot ' +
        (r.status || 'off') + '"></i></span>' +
        '<span class="svc-meta"><b>' + esc(s.name) + '</b>' + ipHtml + '</span>' +
        '<b class="svc-value ' + (r.status === 'ok' ? 'delay-good'
          : r.status === 'bad' ? 'delay-bad'
          : r.status === 'off' ? 'delay-idle' : '') + '">' +
        esc(r.label || '待检测') + '</b>';
      box.appendChild(row);
    });
    bindSvcDrag(box);
  }

  // 拖动排序：原生 draggable + dragover 重排，顺序写回本地
  function bindSvcDrag(box) {
    var dragging = null;
    Array.prototype.forEach.call(box.querySelectorAll('.svc-item'), function (el) {
      el.addEventListener('dragstart', function (e) {
        dragging = el;
        el.classList.add('dragging');
        try { e.dataTransfer.setData('text/plain', el.dataset.svc); } catch (e2) {}
        e.dataTransfer.effectAllowed = 'move';
      });
      el.addEventListener('dragend', function () {
        el.classList.remove('dragging');
        dragging = null;
      });
      el.addEventListener('dragover', function (e) {
        e.preventDefault();
        if (!dragging || dragging === el) return;
        var rect = el.getBoundingClientRect();
        var after = (e.clientY - rect.top) > rect.height / 2;
        box.insertBefore(dragging, after ? el.nextSibling : el);
      });
      el.addEventListener('drop', function (e) {
        e.preventDefault();
        persistSvcOrder(box);
      });
    });
    box.addEventListener('dragend', function () { persistSvcOrder(box); });
  }
  function persistSvcOrder(box) {
    var order = Array.prototype.map.call(box.querySelectorAll('.svc-item'), function (el) {
      return el.dataset.svc;
    });
    var all = SVC_LIST.map(function (s) { return s.key; });
    // 没勾选的服务保持在后面，别被拖动弄丢
    all.forEach(function (k) { if (order.indexOf(k) < 0) order.push(k); });
    svcPrefs.order = order;
    saveSvcPrefs(svcPrefs);
    renderSvcCard();
  }

  // 逐个探测服务的往返延迟（走网关的 /_panel/ping）
  async function probeOne(key) {
    var s = SVC[key];
    if (!s) return null;
    setSvc(key, 'testing', '测试中');
    var ms = null;
    try {
      var r = await api('/_panel/ping?host=' + encodeURIComponent(s.host),
        { timeout: 12000, silent: true });
      if (r && r.ok && typeof r.ms === 'number' && r.ms > 0) ms = r.ms;
    } catch (e) {}
    if (ms) setSvc(key, 'ok', ms + ' ms');
    else setSvc(key, 'bad', '超时');
    return ms;
  }

  async function probeServiceDelays(force) {
    // 只在代理真正启动后探测。未启动时网络本来就没走代理，
    // 这时测出来的"超时"是假象，会让人误判节点有问题。
    if (state.powerBusy) return;
    if (!state.proxyOn) { idleSvc(); return; }
    if (!force && Date.now() - state.svcProbeAt < 20000) return;
    state.svcProbeAt = Date.now();

    var keys = svcEnabledList().slice(0, svcVisibleCount()).map(function (s) { return s.key; });
    var worst = null, anyOk = false;
    for (var i = 0; i < keys.length; i++) {
      var ms = await probeOne(keys[i]);
      if (ms) {
        anyOk = true;
        if (!worst || ms > worst) worst = ms;
      }
      // 探测过程中用户可能把代理关了，立刻收手，别把"未启动"又刷成超时
      if (!state.proxyOn) { idleSvc(); return; }
    }
    renderSvcCard();
    renderSvcDrawer();

    var qt = $('#qualityTag');
    if (qt) {
      if (anyOk) {
        var grade = worst < 300 ? '优' : worst < 800 ? '良' : '差';
        qt.textContent = '质量 ' + grade;
        qt.className = 'badge-quality' + (worst < 300 ? '' : worst < 800 ? ' mid' : ' bad');
      } else {
        qt.textContent = '质量 未知';
        qt.className = 'badge-quality bad';
      }
    }
  }

  // 抽屉里的一次性全部测速（4 路并发）
  async function probeAllServices() {
    if (!state.proxyOn) { toast('代理未开启，无法检测'); return; }
    var list = svcEnabledList();
    var btn = $('#svcTestAll');
    if (btn) btn.classList.add('busy');
    var idx = 0;
    async function worker() {
      while (idx < list.length) {
        var s = list[idx++];
        await probeOne(s.key);
        renderSvcDrawer();
        renderSvcCard();
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (btn) btn.classList.remove('busy');
    toast('检测完成');
  }

  /* ---------- 服务状态抽屉 ---------- */
  var svcDrawer = $('#svcDrawer');
  var svcMask = $('#svcDrawerMask');
  var svcPicker = $('#svcPicker');
  function openSvcDrawer() {
    if (!svcDrawer) return;
    state.svcDrawerOpen = true;
    renderSvcDrawer();
    svcDrawer.classList.add('open');
    svcDrawer.setAttribute('aria-hidden', 'false');
    if (svcMask) svcMask.classList.remove('hidden');
    // 打开即把当前显示的服务都测一遍（没测过的显示「待检测」）
    probeAllServices();
  }
  function closeSvcDrawer() {
    if (!svcDrawer) return;
    state.svcDrawerOpen = false;
    svcDrawer.classList.remove('open');
    svcDrawer.setAttribute('aria-hidden', 'true');
    if (svcMask) svcMask.classList.add('hidden');
    if (svcPicker) svcPicker.classList.add('hidden');
  }
  if ($('#svcCard')) {
    $('#svcCard').addEventListener('click', openSvcDrawer);
  }
  if ($('#svcDrawerClose')) $('#svcDrawerClose').addEventListener('click', closeSvcDrawer);
  if (svcMask) svcMask.addEventListener('click', closeSvcDrawer);
  if ($('#svcTestAll')) $('#svcTestAll').addEventListener('click', probeAllServices);
  if ($('#svcSettingsBtn')) {
    $('#svcSettingsBtn').addEventListener('click', function () {
      if (!svcPicker) return;
      // 用 class 控制显隐（picker 初始带 .hidden），别用 hidden 属性判断
      if (!svcPicker.classList.contains('hidden')) {
        svcPicker.classList.add('hidden');
        return;
      }
      svcPicker.innerHTML = '';
      SVC_LIST.forEach(function (s) {
        var on = svcPrefs.enabled.indexOf(s.key) >= 0;
        var lab = document.createElement('label');
        lab.className = 'svc-pick';
        lab.innerHTML = '<input type="checkbox"' + (on ? ' checked' : '') +
          ' data-key="' + s.key + '"><span>' + esc(s.name) + '</span>';
        lab.querySelector('input').addEventListener('change', function (e) {
          var k = e.target.getAttribute('data-key');
          var en = svcPrefs.enabled.slice();
          var i = en.indexOf(k);
          if (e.target.checked && i < 0) en.push(k);
          if (!e.target.checked && i >= 0) en.splice(i, 1);
          svcPrefs.enabled = en;
          saveSvcPrefs(svcPrefs);
          renderSvcCard();
          renderSvcDrawer();
        });
        svcPicker.appendChild(lab);
      });
      svcPicker.classList.remove('hidden');
    });
  }
  // 窗口尺寸变化时，仪表盘上的服务条数要跟着变（最少 2 条）
  var svcResizeTimer = null;
  window.addEventListener('resize', function () {
    if (svcResizeTimer) clearTimeout(svcResizeTimer);
    svcResizeTimer = setTimeout(function () {
      renderSvcCard();
      if (state.svcDrawerOpen) renderSvcDrawer();
    }, 200);
  });

  function renderDashConnections(list) {
    var body = $('#dashConnBody');
    body.innerHTML = '';
    list.slice(0, 6).forEach(function (c) {
      var m = c.metadata || {};
      var tr = document.createElement('tr');
      tr.innerHTML = '<td>' + esc(m.sourceIP || '—') + ':' + esc(m.sourcePort || '') + '</td>' +
        '<td>' + esc(m.host || m.destinationIP || '—') + '</td>' +
        '<td><span class="tag primary">' + esc((c.chains || [])[0] || '—') + '</span></td>' +
        '<td>' + fmtBytes(c.download) + '</td><td>' + fmtBytes(c.upload) + '</td>';
      body.appendChild(tr);
    });
    if (!list.length) body.innerHTML = '<tr><td colspan="5" class="muted">暂无活动连接</td></tr>';
  }
  function setModeUI(mode) {
    $$('#modeSwitch button').forEach(function (b) { b.classList.toggle('active', b.dataset.mode === mode); });
  }

  /* ---------- dashboard: controls ---------- */
  $$('#modeSwitch button').forEach(function (b) {
    b.addEventListener('click', async function () {
      try {
        await api('/configs', { method: 'PATCH', body: { mode: b.dataset.mode } });
        setModeUI(b.dataset.mode);
        toast('已切换到 ' + b.textContent.trim() + ' 模式');
      } catch (e) { toast('切换失败'); }
    });
  });
  $('#lanToggle').addEventListener('click', async function () {
    var on = !$('#lanToggle').classList.contains('on');
    try {
      await api('/configs', { method: 'PATCH', body: { 'allow-lan': on } });
      $('#lanToggle').classList.toggle('on', on);
      $('#lanPill').textContent = on ? '开启' : '关闭';
      toast('允许局域网已' + (on ? '开启' : '关闭'));
    } catch (e) {}
  });
  $('#tunToggle').addEventListener('click', function () {
    // 与电源按钮同一件事：TUN 就是「NAS 本机自动走代理」的开关
    $('#powerBtn').click();
  });

  /* 电源按钮：TUN 全局代理开关 —— 开启后 NAS 本机流量自动进 mihomo 分流 */
  function applyPowerUI(on, busy, opts) {
    state.proxyOn = !!on;
    state.powerBusy = !!busy;
    var btn = $('#powerBtn');
    // .on 决定图标（播放三角 / 停止方块）
    btn.classList.toggle('on', !!on);
    btn.classList.toggle('off', !on);
    btn.classList.toggle('busy', !!busy);
    btn.setAttribute('aria-busy', busy ? 'true' : 'false');
    btn.title = busy ? (on ? '正在停止…' : '正在启动…')
      : on ? '点击停止，NAS 恢复直连'
           : '点击启动，NAS 全局走代理';
    $('#statusText').textContent = busy
      ? (on ? '关闭中…' : '启动中…')
      : (on ? '运行中' : '未运行');
    // 直连是正常状态，用中性灰点；只有切换中/运行中才着色
    // （侧栏底部的状态点已按用户要求移除，这里要判空）
    var sd = $('#statusDot');
    if (sd) sd.className = 'status-dot ' + (busy ? 'wait' : (on ? 'on' : ''));
    var tg = $('#tunToggle');
    tg.classList.toggle('on', !!on);
    tg.disabled = !!busy;

    // 未开启代理时连折线图一起收起：那是内核自身请求产生的流量，
    // 画出来只会让人以为 NAS 正在走代理。
    setTrafficIdle(!on);
    // 页头那个「运行中」也跟代理开关走，否则会和卡片里的「未运行」自相矛盾
    var rb = $('#runningBadge');
    if (rb) rb.style.display = on ? '' : 'none';

    // 记住本次开启时刻，供「运行时长」使用。boot 时的首次渲染只是占位，
    // 不能写存储，否则会覆盖掉刷新前记下的开启时刻。
    if (opts && opts.noPersist) return;
    if (on) {
      if (!state.tunSince) {
        state.tunSince = readTunSince() || Date.now();
        writeTunSince(state.tunSince);
      }
    } else {
      state.tunSince = null;
      writeTunSince(null);
    }
  }

  /* 读内核真实 tun 状态，直到它落成目标值或超时。
     建/删 tun 设备是异步的，PATCH 返回 200 不代表已经生效。 */
  async function waitTunState(want, tries, gap) {
    var last = null;
    for (var i = 0; i < tries; i++) {
      if (i) await new Promise(function (r) { setTimeout(r, gap); });
      try {
        var c = await api('/configs', { timeout: 6000, silent: true });
        last = !!(c.tun && c.tun.enable);
        if (last === want) return last;
      } catch (e) {}
    }
    return last;
  }

  $('#powerBtn').addEventListener('click', async function () {
    if (state.powerBusy) return;
    var wantOn = !state.proxyOn;
    var wasOn = state.proxyOn;

    // 开之前先确认这台机器真的能建 TUN，避免"点了没反应"
    if (wantOn) {
      var env = null;
      try { env = await api('/_panel/env', { silent: true }); } catch (e) {}
      if (env && !env.tunCapable) {
        var why = [];
        if (!env.isRoot) why.push('应用不是以 root 运行');
        if (!env.tunDevice) why.push('缺少 /dev/net/tun');
        toast('无法开启 TUN：' + (why.join('、') || '环境不满足'));
        return;
      }
    }

    // 先进"切换中"：按钮转圈、标题变「切换中…」、状态点变橙。
    // 不乐观改状态，等内核确认后再落定，避免按钮跳来跳去。
    applyPowerUI(wasOn, true);
    var ok = false;
    var tunInfo = null;
    try {
      // ① 开之前先把分流接线修好。订阅只负责把节点拉进节点池，如果
      //    proxy-groups 还是空的、rules 还是 MATCH,DIRECT，TUN 起来也只会
      //    直连——这正是「代理开了还是打不开谷歌」的原因。这一步幂等。
      var wire = null;
      try {
        wire = await api('/_panel/wiring', { method: 'POST', timeout: 30000, silent: true });
      } catch (e) {
        toast('分流规则修正失败：' + (e && e.message ? e.message : '未知错误'));
        applyPowerUI(wasOn, false);
        return;
      }
      if (wantOn && wire && (!wire.providers || !wire.providers.length)) {
        applyPowerUI(wasOn, false);
        toast('还没有订阅：请先在「配置」页添加机场订阅，否则没有节点可用');
        return;
      }

      // ② 交给服务端开 TUN：它会检查 NAS 的系统 DNS 是否会被路由排除项
      //    挡在 TUN 之外（内网 DNS 会导致解析被污染，谷歌照样打不开）。
      tunInfo = await api('/_panel/tun', { method: 'POST', body: { on: wantOn }, timeout: 25000 });

      var real = await waitTunState(wantOn, 8, 700);
      ok = (real === wantOn);
      applyPowerUI(real === null ? wantOn : real, false);
    } catch (e) {
      var real2 = await waitTunState(wantOn, 2, 600);
      applyPowerUI(real2 === null ? wasOn : real2, false);
      toast('切换失败：' + (e && e.message ? e.message : '内核拒绝了该操作'));
    }

    if (ok) {
      var dnsTip = (wantOn && tunInfo && tunInfo.dnsHijacked) ? '，已接管 DNS' : '';
      toast(wantOn ? '全局代理已开启，NAS 本机流量已走代理' + dnsTip : '全局代理已关闭，NAS 恢复直连');
      if (wantOn) {
        // 启动之后才开始探测，此时探测才有意义
        setTimeout(function () { probeServiceDelays(true); }, 1500);
        // 出口 IP 变了：立刻探一次，并在 TUN 路由完全生效后再补一次，
        // 否则第一次可能还拿到宽带 IP
        setTimeout(function () { probeEgressIP(true); }, 1500);
        setTimeout(function () { probeEgressIP(true); }, 7000);
      } else {
        idleSvc();
        state.svcProbeAt = 0;
        // 关掉代理后出口恢复成 NAS 自己的宽带 IP
        setTimeout(function () { probeEgressIP(true); }, 1500);
      }
      setTimeout(refreshDashInfo, 1500);
    } else if (state.proxyOn !== wantOn) {
      toast(wantOn ? 'TUN 未能开启，请检查内核日志' : 'TUN 未能关闭');
    }
  });

  /* ---------- proxies ----------
     对齐主流代理客户端的通行做法：
       · 标签只列真实策略组，GLOBAL 不算（内核的全局选择器，原版也不列）
       · 卡片两行：名称（最多两行）+ 第二行左侧「类型(当前节点)」、右侧延迟
       · 未测过延迟的卡片右侧显示 ⚡，点它只测这一个节点
       · 顶栏 ⚡ = 测速当前组；⋮ = 排序 / 布局 / 隐藏超时节点
       · 延迟配色与原版一致：<600ms 绿，>=600ms 橙，失败/超时 红 */
  // 测速目标与参数。与 FlClash 原版对齐：
  //   profile  = 跟随订阅/策略组自己的 test-url（原版默认行为，优先）
  //   gstatic-https = 原版内置默认 https://www.gstatic.com/generate_204
  //   gstatic-http  = 明文 HTTP，没有 TLS 握手，NAS/中转节点上更容易出数
  // 关键：内核的 /proxies/{name}/delay 需要 expected= 参数声明哪些状态码算成功。
  // 不传时 mihomo 要求 2xx；订阅若把测速目标指向返回 204/200 之外的端点，
  // 就会一律 503「失败」。expected=* 表示任意响应都算通，这正是原版的行为。
  var TEST_PRESETS = [
    { key: 'gstatic-http', label: 'URL 测试 · HTTP（推荐，无 TLS 握手）', url: 'http://www.gstatic.com/generate_204' },
    { key: 'profile', label: '跟随订阅/策略组（原版行为）', url: '' },
    { key: 'gstatic-https', label: 'URL 测试 · HTTPS（原版默认）', url: 'https://www.gstatic.com/generate_204' },
    { key: 'cloudflare', label: 'URL 测试 · Cloudflare', url: 'http://cp.cloudflare.com/generate_204' },
    { key: 'tcp', label: 'TCP 连接测试（当前出口）', url: 'tcp://1.1.1.1:443' },
    { key: 'custom', label: '自定义 URL', url: '' }
  ];
  var TEST_STORE = 'fnclash.test';
  // 一次性迁移：1.0.12 把默认 preset 写成 profile 并存进 localStorage，
  // 覆盖安装 1.0.13 后旧值仍在，会继续用超时的 HTTPS 目标。这里检测
  // 「profile 且没带自定义地址」的历史残留，自动纠正为 HTTP，并记标记，
  // 避免以后用户主动选 profile 也被改掉。
  var TEST_MIGRATED = 'fnclash.test.migrated';
  function testPrefs() {
    var p = { preset: 'gstatic-http', url: '', timeout: 8000, concurrent: 32 };
    try {
      var raw = localStorage.getItem(TEST_STORE);
      if (raw) p = Object.assign(p, JSON.parse(raw) || {});
    } catch (e) {}
    try {
      if (!localStorage.getItem(TEST_MIGRATED)) {
        if (p.preset === 'profile' && !(p.url || '').trim()) p.preset = 'gstatic-http';
        localStorage.setItem(TEST_MIGRATED, '1');
        localStorage.setItem(TEST_STORE, JSON.stringify(p));
      }
    } catch (e) {}
    if (!p.preset) p.preset = 'gstatic-http';
    if (!p.timeout) p.timeout = 8000;
    if (!p.concurrent) p.concurrent = 32;
    return p;
  }
  function saveTestPrefs(p) {
    try { localStorage.setItem(TEST_STORE, JSON.stringify(p)); } catch (e) {}
  }
  var testPrefs = testPrefs();

  /* 订阅/策略组自带的测速目标：mihomo 的 URLTest/Fallback 在 /proxies 里
     会暴露 testUrl 与 expectedStatus（见内核 urltest.go 的 MarshalJSON）。
     FlClash 原版就是逐组取它，缺了才退到内置的 gstatic。 */
  var profileTestUrl = '';
  var profileExpected = '';
  function captureProfileTestUrl() {
    var picked = '';
    var expected = '';
    var names = Object.keys(state.proxies || {});
    for (var i = 0; i < names.length; i++) {
      var g = state.proxies[names[i]];
      if (!g || !g.all) continue;                       // 只看策略组
      if (names[i] === 'GLOBAL') continue;              // 内核内置选择器不算
      if (!g.testUrl || typeof g.testUrl !== 'string') continue;
      if (!/^https?:\/\/[^\s]+$/i.test(g.testUrl)) continue;
      picked = g.testUrl;
      expected = g.expectedStatus || '';
      break;
    }
    var changed = picked !== profileTestUrl || expected !== profileExpected;
    // 首次从空值填上不算变化：刷新页面后 localStorage 已有缓存，不能因为
    // 刚启动还没读过 /proxies 就把缓存误清掉（否则每次刷新都重测一遍）。
    var meaningful = changed && !!profileTestUrl;
    profileTestUrl = picked;
    profileExpected = expected;
    if (changed) diag('testUrl:profile', { url: picked, expected: expected, cacheClear: meaningful });
    return meaningful;
  }
  function testUrlForGroup(name) {
    var g = state.proxies[name] || {};
    return (g.testUrl && /^https?:\/\/[^\s]+$/i.test(g.testUrl)) ? g.testUrl : '';
  }
  function expectedForGroup(name) {
    var g = state.proxies[name] || {};
    return g.expectedStatus || '';
  }
  function expectedQuery(expected) {
    // 原版 anyDelayTestStatus 是 nil（接受任意状态码）。内核里空 expected
    // 也是「任意」，但显式传 * 更稳，避免个别版本按 2xx 处理。
    var e = String(expected || '').trim();
    return e ? '&expected=' + encodeURIComponent(e) : '&expected=*';
  }

  /* 测速结果落盘：刷新/关掉面板再打开时不必满屏 ⚡。
     有效性有两个条件：10 分钟内、测速目标没变（换了目标数值不可比）。 */
  var DELAY_STORE = 'fnclash.delay';
  var DELAY_TTL = 10 * 60 * 1000;
  var delayCacheAt = 0;

  function delayCacheValid(c) {
    return !!(c && c.t && c.results && c.url === testUrl() && Date.now() - c.t <= DELAY_TTL);
  }
  function loadDelayCache() {
    delayCacheAt = 0;
    try {
      var c = JSON.parse(localStorage.getItem(DELAY_STORE) || 'null');
      if (!delayCacheValid(c)) return false;
      state.delays = c.results;
      state.delayLast = c.last || {};
      delayCacheAt = c.t;
      return true;
    } catch (e) { return false; }
  }
  function saveDelayCache() {
    try {
      localStorage.setItem(DELAY_STORE, JSON.stringify({
        t: Date.now(), url: testUrl(), results: state.delays, last: state.delayLast
      }));
      delayCacheAt = Date.now();
    } catch (e) {}
    renderDelayCacheInfo();
  }
  function clearDelayCache() {
    try { localStorage.removeItem(DELAY_STORE); } catch (e) {}
    delayCacheAt = 0;
    renderDelayCacheInfo();
  }
  // 自动测速：缓存覆盖了当前组的大部分节点就不重复跑，避免每次进代理页都转一圈
  function hasDelayCacheFor(names) {
    if (!delayCacheAt || Date.now() - delayCacheAt > DELAY_TTL) return false;
    if (!names || !names.length) return false;
    var hit = 0;
    names.forEach(function (n) { if (state.delays[n]) hit++; });
    return hit / names.length >= 0.8;
  }
  function renderDelayCacheInfo() {
    var el = $('#delayCacheInfo');
    if (!el) return;
    if (!delayCacheAt || Date.now() - delayCacheAt > DELAY_TTL) {
      el.textContent = '尚未测速';
      el.className = '';
      return;
    }
    var min = Math.floor((Date.now() - delayCacheAt) / 60000);
    el.textContent = (min < 1 ? '刚刚' : min + ' 分钟前') +
      ' · ' + Object.keys(state.delays).length + ' 个节点';
    el.className = 'delay-cache-fresh';
  }

  function testUrl() {
    if (testPrefs.preset === 'custom') return (testPrefs.url || '').trim();
    if (testPrefs.preset === 'profile') {
      // 订阅没带 test-url 时退回明文 HTTP：HTTPS 在 NAS 上 TLS 握手超时是老问题
      return profileTestUrl || TEST_PRESETS[0].url;
    }
    var pre = TEST_PRESETS.filter(function (x) { return x.key === testPrefs.preset; })[0];
    return pre ? pre.url : TEST_PRESETS[0].url;
  }
  // 诊断：当前实际用哪个目标，设置页与日志都显示它，避免「我明明选了 HTTP」
  // 却又因为订阅覆盖了 testUrl 而困惑。
  function testTargetLabel() {
    var t = testUrl();
    if (testPrefs.preset === 'profile' && profileTestUrl) return t + '（来自订阅）';
    return t;
  }
  function testUrlValid(u) {
    u = u || '';
    return /^https?:\/\/[^\s]+$/i.test(u) || tcpTarget(u) !== null;
  }
  // TCP 模式：网关只做 TCP 握手（不做 TLS / HTTP），测的是当前出口的连通性。
  // 内核的 /proxies/{name}/delay 只支持 HTTP HEAD，无法逐节点 TCP 探测。
  function isTcpMode() { return String(testUrl()).toLowerCase().indexOf('tcp://') === 0; }
  function tcpTarget(u) {
    var s = String(u || '');
    if (s.toLowerCase().indexOf('tcp://') !== 0) return null;
    var rest = s.slice(6);
    var at = rest.lastIndexOf(':');
    if (at <= 0) return null;
    var host = rest.slice(0, at), port = rest.slice(at + 1);
    if (!/^[A-Za-z0-9.-]+$/.test(host) || !/^[0-9]{1,5}$/.test(port)) return null;
    var n = parseInt(port, 10);
    return n > 0 && n <= 65535 ? { host: host, port: n } : null;
  }

  // 原版 delayColor：<600 success，>=600 warning，<0 error
  function delayClass(d) {
    if (!d) return '';
    return d < 600 ? 'delay-good' : 'delay-mid';
  }

  /* 延迟有两个来源：
     1. 本次测试的结果（state.delays，点 ⚡ 或首次进页面自动测）
     2. 内核给的 history —— 只有 url-test / fallback 组做健康检查才会写，
        普通节点永远没有。之前只读它，所以代理页清一色「—」。
     组没有自己的 history 时，退而用它当前节点的延迟。 */
  function delayOf(name, depth) {
    depth = depth || 0;
    var cached = state.delays[name];
    if (cached) return cached;
    var info = state.proxies[name] || {};
    var h = info.history || [];
    if (!h.length) {
      if (info.all && info.now && info.now !== name && depth < 3) return delayOf(info.now, depth + 1);
      return null;
    }
    var last = h[h.length - 1];
    if (last.delay) return { ms: last.delay };
    // 内核 history 里失败记录 delay=0。显示「—」而不是红字「失败/超时」：
    // 与原版一致（原版失败时不写数字），也避免一次抖动把上次成功值抹掉。
    return { err: '超时', fromHistory: true };
  }

  // 延迟格子：没测过 → ⚡（可点，测这一个）；测试中 → 转圈；出结果 → 数字/失败/超时
  function delayCellHTML(name) {
    var attr = ' data-delay="' + esc(name) + '"';
    if (state.delayState[name] === 'running') {
      return '<div class="node-delay delay-run"' + attr + '><span class="spin"></span></div>';
    }
    var d = delayOf(name);
    if (!d) {
      return '<div class="node-delay delay-bolt"' + attr + ' title="点击测速">' +
        '<svg viewBox="0 0 24 24" width="13" height="13"><path fill="currentColor" ' +
        'd="M11 21h-1l1-7H7.5c-.58 0-.57-.32-.38-.66.19-.34.05-.08.07-.12C8.48 10.94 10.42 7.54 13 3h1l-1 7h3.5c.49 0 .56.33.47.51l-.07.15C12.96 17.55 11 21 11 21z"/></svg></div>';
    }
    if (d.err || !d.ms) {
      // 保留上次成功数值（灰显）而不是写「失败」：与原版一致，用户仍能
      // 一眼看出这个节点「以前是通的」，也不把一次抖动当成节点坏了。
      var prev = state.delayLast[name];
      var tip = d.err + (d.detail ? '（' + d.detail + '）' : '') +
        (prev ? ' · 上次 ' + prev + ' ms' : '');
      if (prev) {
        return '<div class="node-delay delay-stale"' + attr + ' title="' + esc(tip) + '">' +
          prev + ' ms</div>';
      }
      return '<div class="node-delay delay-idle"' + attr + ' title="' + esc(tip) + '">—</div>';
    }
    var tip = isTcpMode() ? '当前出口 TCP 握手（内核不支持逐节点 TCP 探测）' : '';
    return '<div class="node-delay ' + delayClass(d.ms) + '"' + attr +
      (tip ? ' title="' + tip + '"' : '') + '>' + d.ms + ' ms</div>';
  }

  // 单卡片就地刷新：测速是一个个出结果的，等全部完成再重绘会让人以为卡住。
  // 节点名里可能带 | 空格等字符，不拼选择器，直接按属性遍历比对。
  function refreshDelayCell(name) {
    var cells = document.querySelectorAll('[data-delay]');
    for (var i = 0; i < cells.length; i++) {
      if (cells[i].getAttribute('data-delay') === name) {
        var wrap = document.createElement('div');
        wrap.innerHTML = delayCellHTML(name);
        cells[i].className = wrap.firstChild.className;
        cells[i].innerHTML = wrap.firstChild.innerHTML;
        break;
      }
    }
  }

  // 并发池：60 个节点串行测要一分多钟，8 路并发既不拖太久也不至于打爆内核
  async function runPool(items, limit, worker) {
    var idx = 0;
    async function run() {
      while (idx < items.length) {
        var item = items[idx++];
        await worker(item);
      }
    }
    var ws = [];
    var n = Math.min(limit, items.length);
    for (var i = 0; i < n; i++) ws.push(run());
    await Promise.all(ws);
  }

  // 某个 all 成员是否「不该测」：只在快照明确知道它是组或 Direct/Reject 时排除。
  // 关键：快照里没有该节点（核心 reload 后详情还没到）不能当排除理由——
  // 组的 all 已经把它列出来了，内核 /proxies/{name}/delay 只认名字就能测。
  // 早先 `if (!p || p.all) return false` 把未加载的节点全跳过，于是出现
  // 「测速完成 1/3」但屏幕上几十个卡片全是 ⚡ / — 的问题。
  function isNonProbeMember(n) {
    var p = state.proxies[n];
    if (!p) return false;              // 快照未加载：保留，交给内核判定
    if (p.all) return true;            // 明确是策略组
    var t = String(p.type || '');
    return t === 'Direct' || t === 'Reject' || t === 'RejectDrop';
  }

  // 当前标签页里正在显示的节点（组 all 里除掉已知的组/Direct）。
  function visibleNodes() {
    var cur = state.proxies[state.currentGroup];
    if (!cur || !cur.all) return [];
    var q = state.proxyQuery.toLowerCase();
    var real = cur.all.filter(function (n) {
      if (isNonProbeMember(n)) return false;
      // 原版测速跟着搜索词走：搜到的才测
      if (q && n.toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    if (real.length) return real;
    // GLOBAL / PROXY 这类「容器组」的 all 里只有子组名（或 DIRECT），没有真实节点。
    // 这时退回到全局所有成员，而不是什么都不测。
    var onlyGroups = cur.all.length && cur.all.every(isNonProbeMember);
    if (!onlyGroups) return [];
    return Object.keys(state.proxies).filter(function (n) {
      if (isNonProbeMember(n)) return false;
      if (q && n.toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }

  // 测单个节点的延迟：原版点卡片右侧的延迟值/⚡ 就是这个动作
  async function testOneDelay(name) {
    if (state.delayState[name] === 'running') return;
    var url = testUrl();
    var expected = expectedQuery('');
    // 跟随订阅模式：每个策略组用自己的 testUrl/expectedStatus，与原版逐组测速一致。
    // 卡片若是策略组，解开 now 链测真实节点；结果仍写回组名，卡片显示的就是组的延迟。
    var target = name;
    if (!isTcpMode()) {
      var owner = state.proxies[name] || {};
      var groupName = owner.all ? name : findOwnerGroup(name);
      var gu = groupName ? testUrlForGroup(groupName) : '';
      if (testPrefs.preset === 'profile' && gu) {
        url = gu;
        expected = expectedQuery(expectedForGroup(groupName));
      } else if (testPrefs.preset === 'profile' && profileTestUrl) {
        url = profileTestUrl;
        expected = expectedQuery(profileExpected);
      }
      target = realNodeName(name);
    }
    if (!testUrlValid(url)) {
      state.delays[name] = { err: '测速地址无效' };
      refreshDelayCell(name);
      return;
    }
    state.delayState[name] = 'running';
    refreshDelayCell(name);
    var res = null, err = null;
    var tmo = parseInt(testPrefs.timeout, 10) || 8000;
    var tgt = tcpTarget(url);
    try {
      if (tgt) {
        // TCP 模式走网关的纯 TCP 握手端点，测当前出口（内核无逐节点 TCP ping）
        res = await api('/_panel/tcping?host=' + encodeURIComponent(tgt.host) +
          '&port=' + tgt.port, { timeout: tmo + 3000, silent: true });
        if (res && res.ok) res = { delay: res.ms };
        else { err = new Error(res && res.error ? res.error : 'TCP 连接失败'); res = null; }
      } else {
        // 注意是 /proxies/{name}/delay —— 对节点用 /group/{name}/delay 永远失败
        res = await api('/proxies/' + encodeURIComponent(target) + '/delay?url=' +
          encodeURIComponent(url) + '&timeout=' + tmo + expected,
          { timeout: tmo + 3000, silent: true });
      }
    } catch (e) { err = e; }
    delete state.delayState[name];
    if (res && typeof res.delay === 'number' && res.delay > 0) {
      state.delays[name] = { ms: res.delay };
      state.delayLast[name] = res.delay;
    } else {
      // 内核的语义：504=请求超时（context deadline exceeded），503=其它失败。
      // 诊断日志记下节点名/目标/expected/状态码，便于定位为什么是失败。
      var status = err && err.status ? err.status : 0;
      var isTimeout = !!(err && err.timeout) || status === 504;
      state.delays[name] = {
        err: isTimeout ? '超时' : '失败',
        detail: err && err.message ? err.message : ''
      };
      diag('delay:fail', {
        card: name, target: target, url: url, expected: expected,
        status: status, timeout: !!(err && err.timeout), msg: err && err.message
      });
    }
    refreshDelayCell(name);
    saveDelayCache();
  }

  // 找出某个真实节点所在的首个策略组（用于取该组的 testUrl）
  function findOwnerGroup(node) {
    var names = Object.keys(state.proxies || {});
    for (var i = 0; i < names.length; i++) {
      var g = state.proxies[names[i]];
      if (!g || !g.all || names[i] === 'GLOBAL') continue;
      if (g.all.indexOf(node) >= 0) return names[i];
    }
    return '';
  }

  // 测速：范围 = 当前组的节点（搜索词也会过滤），并发与超时可配。
  // all=true 时测所有组里的全部节点（顶栏 ⚡ 默认只测当前组）。
  async function testAllDelays(all) {
    if (state.testing) return;
    var nodes = all ? allRealNodes() : visibleNodes();
    if (!nodes.length) {
      toast('当前策略组没有可测试的节点（节点可能还没加载完，稍后再试）');
      return;
    }
    var url = testUrl();
    if (!testUrlValid(url)) {
      toast('测速地址无效，请在「设置 → 测速设置」里换一个');
      return;
    }
    if (tcpTarget(url)) toast('TCP 模式：测当前出口的 TCP 握手，内核不支持逐节点 TCP 探测');
    diag('testAll:start', {
      preset: testPrefs.preset, url: testUrl(), effective: testTargetLabel(),
      expected: expectedQuery(''), nodes: nodes.length, concurrent: testPrefs.concurrent,
      timeout: testPrefs.timeout
    });

    state.testing = true;
    var btn = $('#testAllBtn');
    if (btn) btn.classList.add('busy');
    var alive = 0, timeout = 0;
    var conc = parseInt(testPrefs.concurrent, 10) || 8;
    await runPool(nodes, conc, async function (n) {
      await testOneDelay(n);
      var d = state.delays[n];
      if (d && d.ms) alive++;
      else if (d && d.err === '超时') timeout++;
    });

    state.testing = false;
    if (btn) btn.classList.remove('busy');
    // 重新渲染一次：测速期间可能又切换过标签，确保每张卡片都带上结果
    loadProxies();
    saveDelayCache();
    diag('testAll:done', { alive: alive, timeout: timeout, total: nodes.length });
    if (!alive && testPrefs.preset === 'profile') {
      // 订阅自带的 test-url 在 NAS 网络上不通是常见情况（尤其 HTTPS/TLS）。
      // 不让用户干等：自动用已验证可用的明文 HTTP 重测一轮，结果更可信。
      var origin = testPrefs.preset;
      testPrefs.preset = 'gstatic-http';
      clearDelayCache();
      state.delays = {}; state.delayLast = {};
      diag('testAll:fallback', { from: origin, to: testPrefs.preset });
      toast('订阅测速目标全部超时，已自动改用 HTTP 目标重测');
      return await testAllDelays(all);
    }
    if (!alive) {
      toast('全部未通：' + timeout + ' 个超时、' + (nodes.length - alive - timeout) +
        ' 个失败。目标 ' + testTargetLabel() + '，可在「设置 → 测速设置」换目标或加长超时');
    } else {
      toast('测速完成：' + alive + '/' + nodes.length + ' 个节点有响应' +
        (timeout ? '（' + timeout + ' 个超时）' : ''));
    }
  }

  // 所有组里的全部真实节点（去重）
  function allRealNodes() {
    var seen = {}, out = [];
    Object.keys(state.proxies).forEach(function (groupName) {
      var g = state.proxies[groupName];
      if (!g || !g.all) return;
      g.all.forEach(function (n) {
        if (isNonProbeMember(n)) return;
        if (seen[n]) return;
        seen[n] = 1;
        out.push(n);
      });
    });
    return out;
  }

  // 组卡片上显示「类型(当前节点)」，跟原版 URLTest(节点名) 一个意思。
  // 沿 now 一路钻到真实节点（PROXY → 自动选择 → 香港01）。
  function realNodeName(name, depth) {
    depth = depth || 0;
    var p = state.proxies[name];
    if (!p || !p.all || depth > 4 || !p.now) return name;
    return realNodeName(p.now, depth + 1);
  }

  async function loadProxies() {
    try {
      var data = await api('/proxies', { silent: true });
      state.proxies = data.proxies || {};
      // 订阅/策略组自带的 testUrl/expectedStatus 每次 reload 都可能变，重新抓
      var urlChanged = captureProfileTestUrl();
      if (urlChanged && testPrefs.preset === 'profile') clearDelayCache();
      var groups = [];
      Object.keys(state.proxies).forEach(function (name) {
        var p = state.proxies[name];
        if (!p || !p.all || p.now === undefined) return;
        // GLOBAL 是内核的全局选择器，不是用户的策略组，原版也不会列成标签
        if (name === 'GLOBAL') return;
        groups.push(p);
      });
      state.groups = groups;

      var tabsBox = $('#proxyTabs');
      var grid = $('#proxyGroups');
      if (!groups.length) {
        if (tabsBox) tabsBox.innerHTML = '';
        grid.innerHTML = '<span class="muted">暂无策略组，请先在「配置」页导入订阅</span>';
        return;
      }

      // Keep the active tab unless it disappeared after a reload.
      if (!state.currentGroup || !groups.some(function (g) { return g.name === state.currentGroup; })) {
        state.currentGroup = groups[0].name;
      }

      if (tabsBox) {
        tabsBox.innerHTML = '';
        groups.forEach(function (g) {
          var b = document.createElement('button');
          b.className = 'proxy-tab' + (g.name === state.currentGroup ? ' active' : '');
          b.textContent = g.name;
          b.onclick = function () { state.currentGroup = g.name; loadProxies(); };
          tabsBox.appendChild(b);
        });
      }

      var cur = groups.filter(function (g) { return g.name === state.currentGroup; })[0];
      grid.innerHTML = '';
      grid.className = 'node-grid layout-' + state.proxyLayout;

      // 当前组的全部成员（组 + 节点），按搜索词过滤，再按设定排序
      var q = state.proxyQuery.toLowerCase();
      var items = (cur.all || []).filter(function (n) {
        if (q && n.toLowerCase().indexOf(q) < 0) return false;
        if (state.hideTimeout) {
          var d = delayOf(n);
          if (d && d.err) return false;      // 隐藏超时/失败的节点
        }
        return true;
      });
      if (state.proxySort === 'name') {
        items.sort(function (a, b) { return a.localeCompare(b, 'zh-Hans-CN'); });
      } else if (state.proxySort === 'delay') {
        items.sort(function (a, b) {
          var da = delayOf(a), db = delayOf(b);
          var va = da && da.ms ? da.ms : (da && da.err ? 999999 : 999998);
          var vb = db && db.ms ? db.ms : (db && db.err ? 999999 : 999998);
          return va - vb;
        });
      }

      items.forEach(function (n) {
        var info = state.proxies[n] || {};
        var isGroup = !!info.all;
        var sub = info.type || '';
        if (isGroup) {
          var real = realNodeName(n);
          if (real && real !== n) sub = sub + '(' + real + ')';
        }
        var card = document.createElement('div');
        card.className = 'node-card' + (n === cur.now ? ' selected' : '');
        card.dataset.group = cur.name;
        card.dataset.node = n;
        card.innerHTML =
          '<div class="node-name">' + esc(n) + '</div>' +
          '<div class="node-row"><span class="node-sub">' + esc(sub) + '</span>' +
          delayCellHTML(n) + '</div>' +
          (n === cur.now ? '<span class="node-check">✓</span>' : '');
        card.onclick = function (ev) {
          // 点延迟格子 = 只测这一个（原版：点延迟值或 ⚡）
          if (ev.target && ev.target.closest && ev.target.closest('[data-delay]')) {
            testOneDelay(n);
            return;
          }
          selectNode(cur.name, n);
        };
        grid.appendChild(card);
      });
      if (!items.length) {
        grid.innerHTML = '<span class="muted">' +
          (q ? '没有匹配的节点' : '该策略组没有节点') + '</span>';
      }

      // 首次进代理页自动测一轮，否则满屏 ⚡，看着像功能坏了。
      // nodeKey 必须包含「全局节点池数量」：订阅节点是核心 reload 后陆续
      // 加载的，只看当前组 all 的长度（容器组永远是 2）会导致节点从 3 个
      // 涨到 46 个也不重测，于是截图里「1/3」而屏幕上几十个节点全是 ⚡。
      var poolSize = Object.keys(state.proxies).filter(function (n) {
        return !isNonProbeMember(n);
      }).length;
      state.backgroundPoolSize = poolSize;
      // 目标变了必须重测：订阅换 test-url 或用户在设置页改预设后，
      // 旧缓存里的 ms 数和当前目标不可比。
      var nodeKey = cur.name + ':' + ((cur.all || []).length) + ':' + poolSize +
        ':' + testPrefs.preset + ':' + testUrl();
      if (!state.testing && state.autoTestKey !== nodeKey) {
        state.autoTestKey = nodeKey;
        // 缓存要覆盖「真正会测的那些节点」，不是 cur.all（容器组里只有子组名）
        if (!hasDelayCacheFor(visibleNodes())) {
          state.autoTested = true;
          setTimeout(function () { testAllDelays(); }, 400);
        }
      }
    } catch (e) {}
  }
  async function selectNode(group, node) {
    try {
      await api('/proxies/' + encodeURIComponent(group), { method: 'PUT', body: { name: node } });
      toast('已切换到 ' + node);
      loadProxies();
      // 换了节点出口 IP 就变了，稍等一下让新连接生效再探
      setTimeout(function () { probeEgressIP(true); }, 900);
    } catch (e) { toast('切换失败'); }
  }
  $('#testAllBtn').addEventListener('click', function () {
    testAllDelays(false);
  });
  if ($('#testCurrentGroupBtn')) {
    $('#testCurrentGroupBtn').addEventListener('click', function () {
      closeProxyMenu();
      testAllDelays(false);
    });
  }
  if ($('#testAllNodesBtn')) {
    $('#testAllNodesBtn').addEventListener('click', function () {
      closeProxyMenu();
      testAllDelays(true);
    });
  }

  /* 顶栏三个按钮（对齐原版 proxies.dart 的 primaryAction / searchActions /
     menuItems）：搜索、测速当前组、显示设置 */
  var searchBar = $('#proxySearchBar');
  var searchInput = $('#proxySearchInput');
  var menuBox = $('#proxyMenu');
  function closeProxyMenu() { if (menuBox) menuBox.hidden = true; }
  $('#proxySearchBtn').addEventListener('click', function () {
    if (!searchBar) return;
    searchBar.hidden = !searchBar.hidden;
    if (!searchBar.hidden && searchInput) {
      searchInput.focus();
      searchInput.select();
    } else {
      state.proxyQuery = '';
      if (searchInput) searchInput.value = '';
      loadProxies();
    }
  });
  $('#proxySearchClear').addEventListener('click', function () {
    state.proxyQuery = '';
    if (searchInput) searchInput.value = '';
    loadProxies();
    if (searchInput) searchInput.focus();
  });
  if (searchInput) {
    searchInput.addEventListener('input', function () {
      state.proxyQuery = (searchInput.value || '').trim();
      loadProxies();
    });
  }
  // 诊断日志入口：把最近 200 条测速事件导到控制台，定位「为什么是失败」
  if (menuBox && !menuBox.querySelector('[data-diag]')) {
    var diagBtn = document.createElement('button');
    diagBtn.className = 'menu-opt';
    diagBtn.setAttribute('data-diag', '1');
    diagBtn.textContent = '诊断日志（控制台）';
    diagBtn.addEventListener('click', function () {
      closeProxyMenu();
      console.log('[fnclash] 最近测速事件：');
      console.table(__fnclashDebug());
      toast('已输出到浏览器控制台（F12）');
    });
    menuBox.appendChild(diagBtn);
  }
  $('#proxyMenuBtn').addEventListener('click', function (e) {
    e.stopPropagation();
    if (menuBox) menuBox.hidden = !menuBox.hidden;
  });
  document.addEventListener('click', function (e) {
    if (menuBox && !menuBox.hidden && !menuBox.contains(e.target) &&
        e.target !== $('#proxyMenuBtn')) closeProxyMenu();
  });
  $$('#proxyMenu .menu-opt').forEach(function (b) {
    b.addEventListener('click', function () {
      var sort = b.getAttribute('data-sort');
      var layout = b.getAttribute('data-layout');
      if (sort) {
        state.proxySort = sort;
        $$('#proxyMenu .menu-opt[data-sort]').forEach(function (x) {
          x.classList.toggle('active', x === b);
        });
      }
      if (layout) {
        state.proxyLayout = layout;
        $$('#proxyMenu .menu-opt[data-layout]').forEach(function (x) {
          x.classList.toggle('active', x === b);
        });
      }
      loadProxies();
    });
  });
  var hideBox = $('#hideTimeoutProxies');
  if (hideBox) {
    hideBox.checked = state.hideTimeout;
    hideBox.addEventListener('change', function () {
      state.hideTimeout = !!hideBox.checked;
      loadProxies();
    });
  }

  /* ---------- 测速设置 ---------- */
  var presetSel = $('#testPreset');
  var urlInput = $('#testUrlInput');
  var timeoutSel = $('#testTimeout');
  var concSel = $('#testConcurrent');
  var urlRow = $('#testUrlRow');
  var effectiveUrl = $('#testEffectiveUrl');
  function renderTestSettings() {
    if (presetSel) {
      presetSel.innerHTML = '';
      TEST_PRESETS.forEach(function (p) {
        var o = document.createElement('option');
        o.value = p.key;
        o.textContent = p.label;
        if (p.key === testPrefs.preset) o.selected = true;
        presetSel.appendChild(o);
      });
    }
    if (urlRow) urlRow.style.display = testPrefs.preset === 'custom' ? '' : 'none';
    if (urlInput) urlInput.value = testPrefs.preset === 'custom' ? (testPrefs.url || '') : testUrl();
    if (effectiveUrl) effectiveUrl.textContent = testTargetLabel();
    if (timeoutSel) timeoutSel.value = String(testPrefs.timeout);
    if (concSel) concSel.value = String(testPrefs.concurrent);
  }
  if (presetSel) {
    presetSel.addEventListener('change', function () {
      testPrefs.preset = presetSel.value;
      saveTestPrefs(testPrefs);
      clearDelayCache();   // 目标变了，旧延迟不再可比
      renderTestSettings();
    });
  }
  if (urlInput) {
    urlInput.addEventListener('change', function () {
      testPrefs.url = urlInput.value.trim();
      saveTestPrefs(testPrefs);
      clearDelayCache();   // 目标变了，旧延迟不再可比
      if (!testUrlValid(testPrefs.url)) toast('测速地址要以 http:// 或 https:// 开头');
    });
  }
  if (timeoutSel) {
    timeoutSel.addEventListener('change', function () {
      testPrefs.timeout = parseInt(timeoutSel.value, 10) || 8000;
      saveTestPrefs(testPrefs);
    });
  }
  if (concSel) {
    concSel.addEventListener('change', function () {
      testPrefs.concurrent = parseInt(concSel.value, 10) || 32;
      saveTestPrefs(testPrefs);
    });
  }
  renderTestSettings();

  /* ---------- 启动与自启设置 ----------
     设置存在服务端（网关的 launch-settings.json），因为网关启动时要读它
     来决定是否自动开 TUN；浏览器 localStorage 在那个时刻还不存在。 */
  var launchPrefs = { autoProxy: false, kernelAutostart: true };
  async function loadLaunchSettings() {
    try {
      var r = await api('/_panel/settings', { silent: true });
      if (r) {
        launchPrefs.autoProxy = !!r.autoProxy;
        launchPrefs.kernelAutostart = r.kernelAutostart !== false;
        applyLaunchUI();
      }
    } catch (e) {}
  }
  function applyLaunchUI() {
    var a = $('#autoProxyToggle'), k = $('#kernelAutostartToggle');
    if (a) a.classList.toggle('on', launchPrefs.autoProxy);
    if (k) k.classList.toggle('on', launchPrefs.kernelAutostart);
  }
  async function saveLaunchSettings(patch) {
    try {
      var r = await api('/_panel/settings', { method: 'POST', body: patch, silent: true });
      if (r) {
        launchPrefs.autoProxy = !!r.autoProxy;
        launchPrefs.kernelAutostart = r.kernelAutostart !== false;
        applyLaunchUI();
        return true;
      }
    } catch (e) { toast('保存启动设置失败：' + (e && e.message ? e.message : '未知错误')); }
    applyLaunchUI();
    return false;
  }
  if ($('#autoProxyToggle')) {
    $('#autoProxyToggle').addEventListener('click', function () {
      saveLaunchSettings({ autoProxy: !launchPrefs.autoProxy }).then(function (ok) {
        if (ok) toast(launchPrefs.autoProxy ? '已开启：下次启动内核后自动开代理' : '已关闭代理自动开启');
      });
    });
  }
  if ($('#kernelAutostartToggle')) {
    $('#kernelAutostartToggle').addEventListener('click', function () {
      saveLaunchSettings({ kernelAutostart: !launchPrefs.kernelAutostart }).then(function (ok) {
        if (ok) toast(launchPrefs.kernelAutostart ? '已开启内核开机自启' : '已关闭内核开机自启（手动启动不受影响）');
      });
    });
  }
  loadLaunchSettings();

  /* 仪表盘「配置」卡右上角：
     箭头 = 打开右侧订阅详情抽屉（对齐原版点箭头的行为）
     刷新 = 重新拉取订阅 */
  var cfgOpenBtn = $('#cfgOpen');
  if (cfgOpenBtn) cfgOpenBtn.addEventListener('click', openProfileDrawer);

  var cfgRefreshBtn = $('#cfgRefresh');
  if (cfgRefreshBtn) {
    cfgRefreshBtn.addEventListener('click', async function () {
      if (!state.currentProfile) { toast('还没有订阅，先到「配置」页添加'); return; }
      cfgRefreshBtn.disabled = true;
      try {
        await api('/providers/proxies/' + encodeURIComponent(state.currentProfile), {
          method: 'PUT', timeout: 20000,
        });
        toast('订阅已更新');
        loadDashboardInfo();
      } catch (e) {
        toast('更新失败：' + (e && e.message ? e.message : '未知错误'));
      } finally {
        cfgRefreshBtn.disabled = false;
      }
    });
  }

  /* 订阅详情抽屉的关闭与刷新 */
  var pdClose = $('#profileDrawerClose');
  if (pdClose) pdClose.addEventListener('click', closeProfileDrawer);

  var pdMask = $('#profileDrawerMask');
  if (pdMask) pdMask.addEventListener('click', closeProfileDrawer);

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && drawerOpen) closeProfileDrawer();
  });

  var pdRefresh = $('#drawerRefresh');
  if (pdRefresh) {
    pdRefresh.addEventListener('click', async function () {
      if (!state.currentProfile) { toast('还没有订阅，先到「配置」页添加'); return; }
      pdRefresh.disabled = true;
      try {
        await api('/providers/proxies/' + encodeURIComponent(state.currentProfile), {
          method: 'PUT', timeout: 20000,
        });
        toast('订阅已更新');
        openProfileDrawer();   // 重新拉一遍抽屉里的数据
        loadDashboardInfo();   // 顺带刷新仪表盘卡片
      } catch (e) {
        toast('更新失败：' + (e && e.message ? e.message : '未知错误'));
      } finally {
        pdRefresh.disabled = false;
      }
    });
  }

  /* ---------- profiles ---------- */
  function timeAgo(iso) {
    if (!iso) return '';
    var t = Date.parse(iso);
    if (isNaN(t)) return '';
    var s = Math.floor((Date.now() - t) / 1000);
    if (s < 0) return '';
    if (s < 60) return '刚刚';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    return Math.floor(s / 86400) + ' 天前';
  }

  /* 分流是否真的接管了。只看「有没有订阅」不够：订阅只把节点放进了
     节点池，如果 proxy-groups 空着、rules 还是 MATCH,DIRECT，TUN 开着
     也只有直连。把这个状态摆到界面上，用户不必靠猜。 */
  async function setWiringState() {
    var el = $('#wiringState');
    if (!el) return;
    try {
      var w = await api('/_panel/wiring', { timeout: 8000, silent: true });
      if (w && w.wired) {
        el.textContent = '已接管（' + (w.totalNodes || 0) + ' 节点）';
        el.style.color = 'var(--green)';
      } else if (w && w.providers && w.providers.length) {
        el.textContent = '未接管，开代理时自动修复';
        el.style.color = '#f59e0b';
      } else {
        el.textContent = '无订阅节点';
        el.style.color = 'var(--muted)';
      }
    } catch (e) {
      el.textContent = '—';
    }
  }

  async function loadProfiles() {
    var box = $('#providerList');
    if (!box) return;
    setWiringState();
    try {
      var data = await api('/providers/proxies', { silent: true });
      var providers = data.providers || {};

      // /providers/proxies 会把内核自己造出来的项也列出来：
      //   default —— 把所有 proxies 兜在一起的兼容 provider
      //   PROXY 等 —— 策略组被当成 provider 实体返回
      // 它们不是订阅，config.yaml 里没有条目，删不掉也不该出现在「订阅」里。
      // 所以列表一律以 config.yaml 里真实存在的 proxy-providers 为准。
      var editable = [];
      var cfgOk = false;
      try {
        var cfgList = await api('/_panel/providers', { timeout: 8000, silent: true });
        editable = (cfgList && cfgList.names) || [];
        cfgOk = true;
      } catch (e) {}
      // 接口失败时退回旧行为，宁可多显示也不要让用户看不到自己的订阅
      var names = cfgOk ? editable.slice() : Object.keys(providers);
      function canDelete(n) { return editable.indexOf(n) >= 0; }
      if (!names.length) {
        box.innerHTML = '<span class="muted">还没有订阅。点上方「添加订阅」填入机场链接，添加后会自动接好分流规则。</span>';
        return;
      }
      box.innerHTML = '';

      // 策略组里实际挂着哪些节点 = 现在真的从哪条订阅出流量。
      // 只显示「已接管」不够：用户会盯着 PROXY / default 这些内核内部项犯嘀咕，
      // 得让他一眼看到「我这条订阅正在用」。
      var groupAll = null;
      try {
        var px = await api('/proxies', { timeout: 8000, silent: true });
        var grp = (px.proxies && px.proxies['PROXY']) || (px.proxies && px.proxies.GLOBAL) || null;
        if (grp && Array.isArray(grp.all)) groupAll = grp.all;
      } catch (e) {}

      for (var i = 0; i < names.length; i++) {
        var name = names[i];
        var brief = providers[name] || {};
        var detail = null;
        // subscriptionInfo / updatedAt only come from the per-provider endpoint
        try {
          detail = await api('/providers/proxies/' + encodeURIComponent(name), { timeout: 8000, silent: true });
        } catch (e) {}

        var info = (detail && detail.subscriptionInfo) || brief.subscriptionInfo || null;
        var usage;
        if (info && (info.Total || info.total)) {
          var up = info.Upload || info.upload || 0;
          var down = info.Download || info.download || 0;
          var total = info.Total || info.total || 0;
          usage = fmtBytes(up + down) + ' / ' + fmtBytes(total);
        } else {
          var cnt = detail && detail.proxies ? detail.proxies.length
            : (brief.proxies ? brief.proxies.length : 0);
          // 订阅写进配置但节点没拉下来时，这里如实说，别显示一个误导的 0
          usage = cnt ? cnt + ' 个节点' : '暂无节点，点「更新」重试';
        }
        var updated = (detail && detail.updatedAt) || brief.updatedAt || '';

        // 这条订阅的节点有没有真的出现在策略组里
        var inUse = false;
        if (groupAll) {
          var pool = (detail && detail.proxies) || brief.proxies || [];
          for (var k = 0; k < pool.length; k++) {
            if (pool[k] && groupAll.indexOf(pool[k].name) >= 0) { inUse = true; break; }
          }
        }

        var card = document.createElement('div');
        card.className = 'profile-card' + (inUse ? ' active' : '');
        // 两行结构：第一行 名称 + 更新时间，第二行 流量 + 操作按钮。
        // 之前所有元素平铺在同一行 flex 里，窄屏下长流量文本会把标签挤断、
        // 按钮挤到下一行跟流量重叠（手机截图里「108.70 GB26 分钟前」）。
        card.innerHTML =
          '<div class="profile-main">' +
            '<div class="profile-top">' +
              '<div class="profile-name">' + esc(brief.name || name) + '</div>' +
              '<div class="profile-time">' + esc(timeAgo(updated)) + '</div>' +
            '</div>' +
            '<div class="profile-bottom">' +
              '<div class="profile-usage" title="' + esc(usage) + '">' + esc(usage) + '</div>' +
              '<div class="profile-actions">' +
                (inUse ? '<span class="profile-inuse" title="策略组正在使用这条订阅的节点">使用中</span>' : '') +
                (canDelete(name)
                  ? '<button class="btn-ghost profile-edit" data-edit="' + esc(name) + '">编辑</button>' : '') +
                '<button class="btn-ghost profile-update" data-update="' + esc(name) + '">更新</button>' +
                (canDelete(name)
                  ? '<button class="btn-ghost profile-del" data-del="' + esc(name) + '">删除</button>'
                  : '<span class="profile-inner" title="内核内置项，不是 config.yaml 里的订阅，无法删除">内置</span>') +
              '</div>' +
            '</div>' +
          '</div>';
        box.appendChild(card);
      }

      $$('[data-update]').forEach(function (b) {
        b.onclick = async function (ev) {
          if (ev) ev.stopPropagation();
          b.disabled = true;
          try {
            await api('/providers/proxies/' + encodeURIComponent(b.dataset.update), {
              method: 'PUT', timeout: 20000
            });
            toast('订阅已更新');
            loadProfiles();
          } catch (e) {
            toast('更新失败：' + (e.message || '未知错误'));
          } finally {
            b.disabled = false;
          }
        };
      });

      $$('[data-del]').forEach(function (b) {
        b.onclick = async function (ev) {
          if (ev) ev.stopPropagation();
          var nm = b.dataset.del;
          var go = window.confirm(
            '删除订阅「' + nm + '」？\n\n' +
            '会先备份 config.yaml 再修改。若内核拒绝（例如该订阅仍被策略组 use 引用），会自动还原成原样。'
          );
          if (!go) return;
          b.disabled = true;
          b.textContent = '删除中…';
          try {
            await api('/_panel/providers/remove', {
              method: 'POST', body: { name: nm }, timeout: 35000, silent: true
            });
            toast('已删除订阅 ' + nm);
            loadProfiles();
          } catch (e) {
            toast('删除失败：' + (e.message || '未知错误'));
            b.disabled = false;
            b.textContent = '删除';
          }
        };
      });
    } catch (e) {
      box.innerHTML = '<span class="muted">读取订阅失败</span>';
    }
  }
  /* ---------- add-subscription dialog ---------- */
  var pvModal = $('#providerModal');
  function pvShow(name, url) {
    if (!pvModal) return;
    var editing = !!name;
    var title = $('#pvTitle'), ok = $('#pvOk'), nameRow = $('#pvNameRow');
    if (title) title.textContent = editing ? '编辑订阅' : '添加订阅';
    if (ok) ok.textContent = editing ? '保存并生效' : '添加并生效';
    if (nameRow) nameRow.style.display = editing ? 'none' : '';
    $('#pvOldName').value = editing ? name : '';
    $('#pvName').value = editing ? name : '';
    $('#pvUrl').value = editing ? (url || '') : '';
    $('#pvErr').textContent = '';
    pvModal.classList.remove('hidden');
    setTimeout(function () { $('#pvUrl').focus(); }, 30);
  }
  function pvHide() { if (pvModal) pvModal.classList.add('hidden'); }

  // 现有订阅的 URL 不在 /providers/proxies 摘要里，从 config.yaml 的
  // /_panel/providers 拿不到链接；照原版做法由用户粘贴新链接，名称只读。
  // 订阅卡片是异步渲染的，这里用事件委托（绑在容器上），否则绑定时
  // 按钮还没创建，点了没反应。
  var providerList = $('#providerList');
  if (providerList) {
    providerList.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('[data-edit]') : null;
      if (!b) return;
      ev.stopPropagation();
      pvShow(b.dataset.edit, '');
    });
  }

  if ($('#addProviderBtn')) $('#addProviderBtn').addEventListener('click', function () { pvShow(); });
  if ($('#pvCancel')) $('#pvCancel').addEventListener('click', pvHide);
  if (pvModal) {
    pvModal.addEventListener('click', function (e) { if (e.target === pvModal) pvHide(); });
  }
  if ($('#pvOk')) {
    $('#pvOk').addEventListener('click', async function () {
      var editing = !!($('#pvOldName').value || '');
      var name = ($('#pvName').value || '').trim();
      var url = ($('#pvUrl').value || '').trim();
      var errEl = $('#pvErr');
      errEl.textContent = '';
      // 与后端同一套规则：允许中文，汉字写进 YAML 的 plain scalar 不需要引号。
      // 编辑模式名称只读（改名字要连策略组的 use 一起改，风险大），跳过校验。
      if (!editing && !/^[A-Za-z0-9_\-\u3400-\u4dbf\u4e00-\u9fff]{1,40}$/.test(name)) {
        errEl.textContent = '名称只能用中文、字母、数字、下划线、短横线（1-40 字符，不含空格）';
        return;
      }
      if (!/^https?:\/\//i.test(url)) {
        errEl.textContent = '订阅链接要以 http:// 或 https:// 开头';
        return;
      }
      var btn = $('#pvOk');
      btn.disabled = true;
      btn.textContent = editing ? '保存中…' : '添加中…';
      try {
        await api('/_panel/providers/' + (editing ? 'update' : 'add'), {
          method: 'POST', body: { name: name, url: url }, timeout: 35000, silent: true
        });
        pvHide();
        toast(editing ? '订阅已更新并生效' : '订阅已添加并生效');
        loadProfiles();
      } catch (e) {
        errEl.textContent = e.message || (editing ? '保存失败' : '添加失败');
      } finally {
        btn.disabled = false;
        btn.textContent = editing ? '保存并生效' : '添加并生效';
      }
    });
  }

  $('#refreshProvidersBtn').addEventListener('click', async function () {
    try {
      var d = await api('/providers/proxies');
      var names = Object.keys(d.providers || {});
      for (var i = 0; i < names.length; i++) {
        await api('/providers/proxies/' + encodeURIComponent(names[i]), { method: 'PUT' });
      }
      toast('全部订阅已更新'); loadProfiles();
    } catch (e) {}
  });

  /* ---------- connections ---------- */
  async function loadConnections() {
    try {
      var data = await api('/connections', { silent: true });
      var list = data.connections || [];
      var body = $('#connBody'); body.innerHTML = '';
      list.forEach(function (c) {
        var m = c.metadata || {};
        var tr = document.createElement('tr');
        tr.innerHTML = '<td>' + esc(m.host || m.destinationIP || '—') + '</td>' +
          '<td>' + esc((m.network || '').toUpperCase()) + '</td>' +
          '<td>' + esc(c.rule || '—') + '</td>' +
          '<td>' + fmtBytes(c.upload) + '</td><td>' + fmtBytes(c.download) + '</td>' +
          '<td>' + esc((c.chains || []).slice().reverse().join(' → ')) + '</td>' +
          '<td><button class="close-btn" data-id="' + esc(c.id) + '">×</button></td>';
        body.appendChild(tr);
      });
      if (!list.length) body.innerHTML = '<tr><td colspan="7" class="muted">当前没有活动连接</td></tr>';
      $$('.close-btn').forEach(function (b) {
        b.onclick = async function () {
          try { await api('/connections/' + encodeURIComponent(b.dataset.id), { method: 'DELETE' }); loadConnections(); } catch (e) {}
        };
      });
    } catch (e) {}
  }
  $('#closeAllBtn').addEventListener('click', async function () {
    try { await api('/connections', { method: 'DELETE' }); toast('已关闭全部连接'); loadConnections(); } catch (e) {}
  });
  $('#refreshConnBtn').addEventListener('click', loadConnections);

  /* ---------- logs ---------- */
  function openLogStream() {
    if (state.logWs) return;
    var level = $('#logLevel').value;
    try {
      var ws = new WebSocket(wsUrl('/logs?level=' + encodeURIComponent(level)));
      state.logWs = ws;
      ws.onmessage = function (e) {
        var box = $('#logBox');
        if (box.querySelector('.muted')) box.innerHTML = '';
        try {
          var d = JSON.parse(e.data);
          var line = document.createElement('div'); line.className = 'log-line';
          line.innerHTML = '<span class="log-time">' + esc(d.time || '') + '</span>' +
            '<span class="log-' + esc(d.type || 'info') + '">' + esc(d.payload || d.message || '') + '</span>';
          box.appendChild(line); box.scrollTop = box.scrollHeight;
          while (box.children.length > 500) box.removeChild(box.firstChild);
        } catch (err) {}
      };
      ws.onclose = function () { state.logWs = null; if (state.page === 'logs') setTimeout(openLogStream, 2000); };
    } catch (e) { toast('日志连接失败'); }
  }
  $('#logLevel').addEventListener('change', function () {
    if (state.logWs) { state.logWs.close(); state.logWs = null; }
    openLogStream();
  });
  $('#clearLogsBtn').addEventListener('click', function () { $('#logBox').innerHTML = ''; });

  /* ---------- config ---------- */
  /* 工具页「版本信息」：应用版本来自包内 manifest（网关读），
     内核版本来自内核自己的 /version。两者都拿不到就显示「—」。 */
  /* 版本号做成外链：应用指向本项目仓库，内核指向 mihomo 仓库。
     iframe 里必须 target=_blank，否则会把面板本身导航走。 */
  var APP_REPO = 'https://github.com/yinpengjv/FnClash';
  var CORE_REPO = 'https://github.com/MetaCubeX/mihomo';
  function verLink(href, text) {
    return '<a class="ver-link" href="' + href + '" target="_blank" rel="noopener noreferrer" title="' +
      href + '">' + esc(text) + '</a>';
  }

  async function loadAbout() {
    try {
      var a = await api('/_panel/about', { silent: true });
      var app = (a && a.app) || {};
      var name = app.name || 'FnClash';
      $('#aboutApp').innerHTML = verLink(APP_REPO, name + (app.version ? ' v' + app.version : ''));
      $('#aboutPrefix').textContent = app.prefix || BASE || '—';
      $('#aboutChangelog').textContent = app.changelog || '—';
    } catch (e) {
      $('#aboutApp').innerHTML = verLink(APP_REPO, 'FnClash');
    }
    try {
      var v = await api('/version', { silent: true });
      if (v && v.version) {
        $('#aboutCore').innerHTML = verLink(CORE_REPO, (v.meta === false ? '' : 'mihomo ') + v.version);
      } else {
        $('#aboutCore').textContent = '—';
      }
    } catch (e) {
      $('#aboutCore').textContent = '—';
    }
  }

  async function loadConfig() {
    loadAbout();
    try {
      var c = await api('/configs', { silent: true });
      $('#cfgMode').textContent = c.mode || '—';
      $('#cfgMixedPort').textContent = c['mixed-port'] || '—';
      $('#cfgPort').textContent = c.port || '—';
      $('#cfgSocks').textContent = c['socks-port'] || '—';
      $('#cfgLan').textContent = c['allow-lan'] ? '是' : '否';
      $('#cfgLogLevel').textContent = c['log-level'] || '—';
      setModeUI(c.mode);
    } catch (e) {}
  }
  $('#reloadConfigBtn').addEventListener('click', async function () {
    try { await api('/configs?force=true', { method: 'PUT' }); toast('配置已重载'); } catch (e) { toast('重载失败'); }
  });
  $('#flushDnsBtn').addEventListener('click', async function () {
    try { await api('/cache/dns/flush', { method: 'POST' }); toast('DNS 缓存已清除'); } catch (e) {}
  });
  $('#flushFakeipBtn').addEventListener('click', async function () {
    try { await api('/cache/fakeip/flush', { method: 'POST' }); toast('FakeIP 缓存已清除'); } catch (e) {}
  });

  /* ---------- 免责声明 ---------- */
  var DISC_KEY = 'fnclash.disclaimer.accepted';
  var discMask = $('#disclaimerMask');
  var discSheet = $('#disclaimerSheet');
  var discExitScreen = $('#disclaimerExitScreen');
  function disclaimerAccepted() {
    try { return localStorage.getItem(DISC_KEY) === 'accepted'; } catch (e) { return true; }
  }
  function showDisclaimer(readonly) {
    if (!discMask) return;
    discMask.hidden = false;
    discMask.classList.add('show');
    if (discExitScreen) discExitScreen.hidden = true;
    if (discSheet) discSheet.hidden = false;
    var exitBtn = $('#disclaimerExit');
    var agreeBtn = $('#disclaimerAgree');
    if (exitBtn) exitBtn.hidden = !!readonly;
    if (agreeBtn) agreeBtn.textContent = readonly ? '我知道了' : '同意并继续';
    if (discSheet) discSheet.scrollTop = 0;
  }
  function hideDisclaimer() {
    if (!discMask) return;
    discMask.hidden = true;
    discMask.classList.remove('show');
  }
  if ($('#disclaimerAgree')) {
    $('#disclaimerAgree').addEventListener('click', function () {
      try { localStorage.setItem(DISC_KEY, 'accepted'); } catch (e) {}
      hideDisclaimer();
    });
  }
  if ($('#disclaimerExit')) {
    $('#disclaimerExit').addEventListener('click', function () {
      if (discSheet) discSheet.hidden = true;
      if (discExitScreen) discExitScreen.hidden = false;
    });
  }
  if ($('#disclaimerBack')) {
    $('#disclaimerBack').addEventListener('click', function () {
      if (discExitScreen) discExitScreen.hidden = true;
      if (discSheet) discSheet.hidden = false;
    });
  }
  if ($('#showDisclaimerBtn')) {
    $('#showDisclaimerBtn').addEventListener('click', function () { showDisclaimer(true); });
  }

  /* ---------- boot ---------- */
  // 启动遮罩：内核应答就淡出，但至少停留 700ms —— 一闪而过等于没有动画
  var splashEl = $('#splash');
  var splashGone = false;
  var splashStart = Date.now();
  function dismissSplash() {
    if (splashGone || !splashEl) return;
    var wait = Math.max(0, 700 - (Date.now() - splashStart));
    setTimeout(function () {
      if (splashGone || !splashEl) return;
      splashGone = true;
      splashEl.classList.add('done');
      setTimeout(function () {
        if (splashEl && splashEl.parentNode) splashEl.parentNode.removeChild(splashEl);
        // 首次使用要先同意免责声明。放在启动遮罩淡出之后，
        // 否则两层遮罩会叠在一起。
        if (!disclaimerAccepted()) showDisclaimer(false);
      }, 700);
    }, wait);
  }
  setTimeout(dismissSplash, 1400);

  loadDelayCache();       // 恢复上次测速结果，避免刷新后满屏 ⚡
  renderDelayCacheInfo();
  navigate('dashboard');
  applyPowerUI(false, false, { noPersist: true });
  idleSvc();          // 未启动：显示「未启动」+ 灰点，探测留到启动之后
  renderSvcCard();    // 服务状态列表（数量随窗口宽度变化）
  loadDashboardInfo();
  openTrafficStream();
  setInterval(tickRuntime, 1000);
  setInterval(function () {
    if (state.page === 'connections') loadConnections();
    if (state.page === 'dashboard') loadDashboardInfo();
    // 代理页：核心 reload 后订阅节点是陆续加载的，页面只拉一次会停在「1/3」。
    // 低频后台同步；只有节点池数量真的变了才重绘，避免打断滚动/搜索。
    if (state.page === 'proxies' && !state.testing) {
      api('/proxies', { silent: true }).then(function (data) {
        var pool = Object.keys(data.proxies || {}).filter(function (n) {
          return !isNonProbeMember(n);
        }).length;
        if (pool !== state.backgroundPoolSize) {
          state.backgroundPoolSize = pool;
          loadProxies();
        }
      }).catch(function () {});
    }
  }, 5000);
  // GitHub / Google reachability is a real network round trip; do not hammer it
  setInterval(function () {
    if (state.page === 'dashboard') probeServiceDelays();
  }, 60000);
})();

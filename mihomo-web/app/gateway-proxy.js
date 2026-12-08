// Reverse proxy: fnOS unified gateway (unix socket) -> mihomo external-controller (TCP)
// Strips the /app/fnclash prefix and forwards HTTP + WebSocket.

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

const SOCKET_PATH = process.argv[2];
const PREFIX = process.argv[3] || '/app/fnclash';
const TARGET_HOST = process.argv[4] || '127.0.0.1';
const TARGET_PORT = parseInt(process.argv[5] || '9090', 10);
const CORE_PID = process.argv[6] || '';
const CONF_PATH = process.argv[7] || '';

// 启动行为设置（autoProxy / kernelAutostart）持久化在同目录，避免依赖
// 浏览器 localStorage —— 网关启动时要读它，那时还没有浏览器。
const SETTINGS_PATH = CONF_PATH ? path.join(path.dirname(CONF_PATH), 'launch-settings.json') : '';
const DEFAULT_LAUNCH = { autoProxy: false, kernelAutostart: true };
function readLaunchSettings() {
  const out = Object.assign({}, DEFAULT_LAUNCH);
  if (!SETTINGS_PATH) return out;
  try {
    const j = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    if (typeof j.autoProxy === 'boolean') out.autoProxy = j.autoProxy;
    if (typeof j.kernelAutostart === 'boolean') out.kernelAutostart = j.kernelAutostart;
  } catch (e) {}
  return out;
}
function writeLaunchSettings(patch) {
  const next = Object.assign(readLaunchSettings(), patch || {});
  if (!SETTINGS_PATH) return next;
  try {
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(next, null, 2), 'utf8');
  } catch (e) {
    throw new Error('写入启动设置失败: ' + e.message);
  }
  return next;
}

if (!SOCKET_PATH) {
  console.error('usage: node gateway-proxy.js <socket> <prefix> <host> <port>');
  process.exit(1);
}

// Remove a stale socket left from a previous run.
try {
  fs.unlinkSync(SOCKET_PATH);
} catch (e) {
  if (e.code !== 'ENOENT') {
    console.error('cannot remove socket:', e.message);
    process.exit(1);
  }
}

function stripPrefix(url) {
  if (!url) return '/';
  if (url === PREFIX) return '/';
  if (url.startsWith(PREFIX + '/')) return url.slice(PREFIX.length);
  if (url.startsWith(PREFIX + '?')) return '/' + url.slice(PREFIX.length);
  // Gateway may already strip the prefix; if the path is one of mihomo's own
  // routes, pass it through unchanged.
  if (/^\/(ui|proxies|rules|connections|traffic|logs|configs|profile|dns|cache|version|group|providers|runtime|sessions)(\/|$|\?)/.test(url)) {
    return url;
  }
  return url;
}

// Seconds a pid has been alive, from /proc/<pid>/stat field 22 (starttime in
// clock ticks since boot) plus /proc/stat btime. Returns null if unavailable.
function readProcUptime(pid) {
  try {
    const st = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    // comm can contain spaces and parens, so cut up to the last ')'
    const rest = st.slice(st.lastIndexOf(')') + 2).split(' ');
    const startTicks = parseInt(rest[19], 10); // field 3 is rest[0], so field 22 is rest[19]
    if (!isFinite(startTicks)) return null;
    const ps = fs.readFileSync('/proc/stat', 'utf8');
    const m = /^btime\s+(\d+)/m.exec(ps);
    if (!m) return null;
    const startedAt = parseInt(m[1], 10) + startTicks / 100; // CLK_TCK is 100 on x86/arm64
    const up = Math.floor(Date.now() / 1000 - startedAt);
    if (up < 0 || up > 60 * 60 * 24 * 3650) return null; // sanity check
    return up;
  } catch (e) {
    return null;
  }
}

// Query an IP echo service from THIS process, i.e. from the NAS itself.
// Two-step on purpose: first a mainland-reachable plain-text endpoint gets the
// IP (that part must not depend on overseas services), then geo details are
// enriched best-effort. If enrichment fails we still show the IP.
function httpGet(url, timeoutMs, cb) {
  const mod = url.indexOf('https:') === 0 ? require('https') : http;
  const req = mod.get(url, {
    timeout: timeoutMs,
    headers: { 'User-Agent': 'mihomo-panel/1.0', 'Accept': '*/*' },
  }, (r) => {
    if (r.statusCode && r.statusCode >= 400) {
      r.resume();
      return cb(new Error('HTTP ' + r.statusCode));
    }
    let b = '';
    r.setEncoding('utf8');
    r.on('data', (d) => (b += d));
    r.on('end', () => cb(null, b));
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', (e) => cb(e));
}

let _proxyPortCache = null;
// 代理端口（mixed-port 优先）。IP 探测要走它，而不是让 NAS 直连——
// TUN 未开时直连拿到的是宽带 IP，TUN 开了又可能被 fake-ip DNS 卡住，
// 走代理端口才能稳定拿到「当前出口 IP」，而且是 mihomo 自己解析域名。
function readProxyPort() {
  if (_proxyPortCache !== null) return _proxyPortCache;
  _proxyPortCache = 0;
  if (!CONF_PATH) return _proxyPortCache;
  try {
    const t = fs.readFileSync(CONF_PATH, 'utf8');
    const mix = /^mixed-port\s*:\s*(\d+)/m.exec(t);
    if (mix && parseInt(mix[1], 10) > 0) {
      _proxyPortCache = parseInt(mix[1], 10);
      return _proxyPortCache;
    }
    const one = /^port\s*:\s*(\d+)/m.exec(t);
    if (one) _proxyPortCache = parseInt(one[1], 10);
  } catch (e) {}
  return _proxyPortCache;
}

// 通过 HTTP 代理发 GET：Node 里把 path 写成绝对 URL 就是代理请求格式。
function httpGetProxy(url, port, timeoutMs, cb) {
  let host = '';
  try {
    host = new URL(url).host;
  } catch (e) {
    return cb(e);
  }
  const req = http.request({
    host: '127.0.0.1',
    port: port,
    method: 'GET',
    path: url,
    headers: {
      Host: host,
      'User-Agent': 'mihomo-panel/1.0',
      Accept: '*/*',
      Connection: 'close',
    },
    timeout: timeoutMs,
  }, (r) => {
    if (r.statusCode && r.statusCode >= 400) {
      r.resume();
      return cb(new Error('HTTP ' + r.statusCode));
    }
    let b = '';
    r.setEncoding('utf8');
    r.on('data', (d) => (b += d));
    r.on('end', () => cb(null, b));
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', (e) => cb(e));
  req.end();
}

// 先走代理端口，不通再直连。
function fetchText(url, timeoutMs, cb) {
  const port = readProxyPort();
  const direct = () => httpGet(url, timeoutMs, cb);
  if (!port) return direct();
  httpGetProxy(url, port, timeoutMs, (err, body) => {
    if (!err && body) return cb(null, body);
    direct();
  });
}

// ---- 服务状态：真·ping 目标站点 -------------------------------------------
// 面板原来用 mihomo 的 /proxies/{name}/delay 测，那条链路依赖节点名与组结构，
// 组里套组时会测不出来，而且它测的是「节点能否连上目标」，与「这台 NAS 现在
// 能不能访问目标」不完全等价。这里改为由网关进程自己发起 HTTPS 请求测往返，
// 走代理端口，超时即失败——跟真实访问路径一致。
const TLS = require('tls');

// 通过 HTTP 代理建立 CONNECT 隧道，再在隧道里做 TLS 握手并请求 /。
function pingViaProxy(host, proxyPort, timeoutMs, cb) {
  const started = Date.now();
  let done = false;
  const finish = (err, ms) => {
    if (done) return;
    done = true;
    cb(err, ms);
  };

  const req = http.request({
    host: '127.0.0.1',
    port: proxyPort,
    method: 'CONNECT',
    path: host + ':443',
    headers: { Host: host + ':443', 'User-Agent': 'mihomo-panel/1.0' },
    timeout: timeoutMs,
  });

  req.on('connect', (res, socket) => {
    if (res.statusCode !== 200) {
      socket.destroy();
      return finish(new Error('CONNECT ' + res.statusCode));
    }
    const t = TLS.connect({ socket, servername: host, rejectUnauthorized: false }, () => {
      t.write('HEAD / HTTP/1.1\r\nHost: ' + host +
        '\r\nUser-Agent: mihomo-panel/1.0\r\nConnection: close\r\n\r\n');
    });
    t.once('data', () => {
      const ms = Date.now() - started;
      t.destroy();
      finish(null, ms);
    });
    t.setTimeout(timeoutMs, () => {
      t.destroy();
      finish(new Error('timeout'));
    });
    t.on('error', (e) => finish(e));
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', (e) => finish(e));
  req.end();
}

// 直连测（代理端口不可用时用；TUN 开着时这条其实也会经内核）
function pingDirect(host, timeoutMs, cb) {
  const started = Date.now();
  let done = false;
  const finish = (err, ms) => {
    if (done) return;
    done = true;
    cb(err, ms);
  };
  const req = require('https').request({
    host: host,
    port: 443,
    method: 'HEAD',
    path: '/',
    servername: host,
    rejectUnauthorized: false,
    headers: { 'User-Agent': 'mihomo-panel/1.0', Connection: 'close' },
    timeout: timeoutMs,
  }, (r) => {
    r.resume();
    finish(null, Date.now() - started);
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', (e) => finish(e));
  req.end();
}

function pingHost(host, timeoutMs, cb) {
  const port = readProxyPort();
  const direct = () => pingDirect(host, timeoutMs, cb);
  if (!port) return direct();
  pingViaProxy(host, port, timeoutMs, (err, ms) => {
    if (!err && ms) return cb(null, ms);
    direct();
  });
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

function probeEgressIP(cb) {
  const bare = (ip) => ({ ip: ip, countryCode: '', country: '', city: '', isp: '', org: '', ipType: '' });

  // Step 1: bare IP from a domestic endpoint (reachable without overseas access)
  fetchText('http://ip.3322.net', 7000, (err, txt) => {
    const ip = (txt || '').trim();
    if (err || !IPV4.test(ip)) {
      return probeRichSources(cb);
    }
    // Step 2: geo enrichment, never fatal
    fetchText('http://ip-api.com/json/' + ip +
      '?fields=status,country,countryCode,city,isp,org,as,hosting&lang=zh-CN', 6000, (e2, body) => {
      if (e2) return cb(null, bare(ip));
      try {
        const j = JSON.parse(body);
        if (j.status !== 'success') return cb(null, bare(ip));
        cb(null, {
          ip: ip,
          countryCode: j.countryCode || '',
          country: j.country || '',
          city: j.city || '',
          isp: j.isp || '',
          org: j.org || j.as || '',
          ipType: j.hosting ? '机房' : '住宅',
        });
      } catch (e) {
        cb(null, bare(ip));
      }
    });
  });
}

// Fallback when the domestic endpoint is unreachable: full-info services.
function probeRichSources(cb) {
  const sources = [
    {
      url: 'http://ip-api.com/json/?fields=status,message,country,countryCode,city,isp,org,as,query,hosting&lang=zh-CN',
      parse: (j) => {
        if (j.status !== 'success') throw new Error(j.message || 'ip-api rejected');
        return { ip: j.query || '', countryCode: j.countryCode || '', country: j.country || '',
          city: j.city || '', isp: j.isp || '', org: j.org || j.as || '',
          ipType: j.hosting ? '机房' : '住宅' };
      },
    },
    {
      url: 'https://api.ip.sb/geoip',
      parse: (j) => {
        if (!j.ip) throw new Error('ip.sb returned no ip');
        return { ip: j.ip, countryCode: j.country_code || '', country: j.country || '',
          city: j.city || '', isp: j.isp || '', org: j.organization || j.isp || '', ipType: '' };
      },
    },
  ];
  let idx = 0;
  const errors = [];
  const tryNext = (lastErr) => {
    if (lastErr) errors.push(lastErr.message);
    if (idx >= sources.length) return cb(new Error(errors.join(' / ') || 'all ip sources failed'));
    const src = sources[idx++];
    fetchText(src.url, 7000, (err, body) => {
      if (err) return tryNext(err);
      try {
        cb(null, src.parse(JSON.parse(body)));
      } catch (e) {
        tryNext(e);
      }
    });
  };
  tryNext(null);
}

// ---- subscription (proxy-provider) editing -------------------------------
// mihomo's REST API cannot create or delete providers: they live in config.yaml.
// So we edit the file, then ask the core to reload, and roll back if the core
// rejects the result. The file is text-edited rather than parsed to keep this
// dependency-free, so the helpers are strict about shape.
function readBody(req, cb) {
  let b = '';
  req.setEncoding('utf8');
  req.on('data', (d) => {
    b += d;
    if (b.length > 1e6) req.destroy();
  });
  req.on('end', () => {
    try { cb(null, b ? JSON.parse(b) : {}); } catch (e) { cb(e); }
  });
  req.on('error', cb);
}

// 订阅名的合法字符：ASCII 字母数字、下划线、短横线，外加中日韩汉字。
// 汉字直接写进 YAML 的 plain scalar 是完全合法的（yaml.v3 按 UTF-8 解析），
// 不需要加引号；但空格、冒号、# 之类会破坏 `path:` 与 `use: [...]` 的写法，
// 所以仍然不接受。
const PROVIDER_NAME_RE = /^[A-Za-z0-9_\-\u3400-\u4dbf\u4e00-\u9fff]{1,40}$/;

// 用户填的名字会拼进正则（重名检测、删除定位），不转义的话 `-`、`+` 之类
// 会把正则弄坏。汉字本身不需要转义。
function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function addProviderBlock(text, name, url) {
  const lines = text.split('\n');
  // 名字来自用户输入，直接拼进正则会被 `-`、`+` 这类字符破坏，必须转义
  const dup = new RegExp('^\\s+"?' + escapeRegExp(name) + '"?:\\s*$');
  if (lines.some((l) => dup.test(l))) return null;

  const block = [
    '  ' + name + ':',
    '    type: http',
    '    url: "' + url.replace(/"/g, '') + '"',
    '    interval: 3600',
    '    path: ./proxy_providers/' + name + '.yaml',
    '    health-check:',
    '      enable: true',
    '      interval: 600',
    '      url: http://www.gstatic.com/generate_204',
  ];

  const hIdx = lines.findIndex((l) => /^proxy-providers:\s*(\[\s*\])?\s*$/.test(l));
  if (hIdx === -1) {
    if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push('proxy-providers:', ...block);
  } else {
    lines[hIdx] = 'proxy-providers:';
    lines.splice(hIdx + 1, 0, ...block);
  }
  return lines.join('\n');
}

function removeProviderBlock(text, name) {
  const lines = text.split('\n');
  // 冒号后允许有内容：有人写成 `PROXY: {type: http, url: ...}` 或带锚点，
  // 只匹配 `NAME:` 结尾会漏掉这些写法，导致"明明在文件里却删不掉"。
  const re = new RegExp('^(\\s*)"?' + escapeRegExp(name) + '"?\\s*:(\\s|$)');
  const start = lines.findIndex((l) => re.test(l));
  if (start === -1) return null;

  const indent = (lines[start].match(/^\s*/) || [''])[0].length;
  let end = start + 1;
  while (end < lines.length) {
    const l = lines[end];
    if (l.trim() === '') { end++; continue; }
    const ind = (l.match(/^\s*/) || [''])[0].length;
    if (ind > indent) { end++; continue; }
    break;
  }
  while (end > start + 1 && lines[end - 1].trim() === '') end--;
  lines.splice(start, end - start);

  // 删掉最后一个订阅后，`proxy-providers:` 会剩下一个空值 —— YAML 解析成 null，
  // 内核未必认。归一成 []，与模板初始状态一致。
  const hIdx = lines.findIndex((l) => /^\s*proxy-providers\s*:\s*$/.test(l));
  if (hIdx !== -1) {
    const hIndent = (lines[hIdx].match(/^\s*/) || [''])[0].length;
    let next = hIdx + 1;
    while (next < lines.length && lines[next].trim() === '') next++;
    const nextIndent = next < lines.length
      ? (lines[next].match(/^\s*/) || [''])[0].length
      : 0;
    if (next >= lines.length || nextIndent <= hIndent) {
      lines[hIdx] = 'proxy-providers: []';
    }
  }
  return lines.join('\n');
}

// 编辑订阅：只改 config.yaml 里该 provider 的 url（和可选的健康检查地址），
// 保留名字/path/策略组引用不变 —— 这样不用动 proxy-groups 和 rules，
// 风险比「删除再添加」小得多。
function updateProviderBlock(text, name, url) {
  const lines = text.split('\n');
  const re = new RegExp('^(\\s*)"?' + escapeRegExp(name) + '"?\\s*:(\\s|$)');
  const start = lines.findIndex((l) => re.test(l));
  if (start === -1) return null;
  const indent = (lines[start].match(/^\s*/) || [''])[0].length;
  let end = start + 1;
  while (end < lines.length) {
    const l = lines[end];
    if (l.trim() === '') { end++; continue; }
    const ind = (l.match(/^\s*/) || [''])[0].length;
    if (ind > indent) { end++; continue; }
    break;
  }
  let found = false;
  for (let i = start + 1; i < end; i++) {
    if (/^\s*url\s*:/.test(lines[i])) {
      lines[i] = lines[i].replace(/^(\s*url\s*:\s*).*$/, '$1"' + url.replace(/"/g, '') + '"');
      found = true;
      break;
    }
  }
  if (!found) return null;
  // 顺便把 health-check 的测速目标归一为 HTTP：HTTPS 在 NAS 上 TLS 超时，
  // 会导致 URLTest 组健康检查和面板测速全部失败（用户反复反馈不出 ms）。
  for (let i = start + 1; i < end; i++) {
    if (/^\s*url\s*:\s*https:\/\/www\.gstatic\.com\/generate_204/.test(lines[i])) {
      lines[i] = lines[i].replace('https://www.gstatic.com/generate_204',
        'http://www.gstatic.com/generate_204');
    }
  }
  return lines.join('\n');
}

function reloadCore(cb) {
  const payload = '{}';
  const req = http.request({
    host: TARGET_HOST,
    port: TARGET_PORT,
    path: '/configs?force=true',
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
  }, (r) => {
    r.resume();
    cb(r.statusCode || 0);
  });
  req.on('error', () => cb(0));
  req.setTimeout(20000, () => req.destroy());
  req.end(payload);
}

// 应用自身版本。manifest 在包根目录（部署后是 app 目录的上一级），不同部署
// 布局略有差异，所以按候选路径逐个试；都读不到就返回空，由界面显示「—」，
// 绝不编一个版本号出来。
function readAppMeta() {
  const meta = {
    name: 'FnClash',
    version: process.env.FNF_APP_VERSION || '',
    changelog: '',
    prefix: PREFIX,
  };
  // 在 vm/测试沙箱里 __dirname 可能不存在，退化成 cwd，避免整个端点抛错。
  const base = typeof __dirname === 'string' ? __dirname : process.cwd();
  const cands = [
    path.resolve(base, '..', 'manifest'),
    path.resolve(base, 'manifest'),
    '/var/apps/fnclash/manifest',
  ];
  for (let i = 0; i < cands.length; i++) {
    let text;
    try {
      text = fs.readFileSync(cands[i], 'utf8');
    } catch (e) {
      continue;
    }
    const pick = (key) => {
      const re = new RegExp('^' + key + '\\s*=\\s*"?([^"\\r\\n]*)"?\\s*$', 'm');
      const m = text.match(re);
      return m ? m[1].trim() : '';
    };
    if (!meta.version) meta.version = pick('version');
    if (!meta.changelog) meta.changelog = pick('changelog');
    const dn = pick('display_name');
    if (dn) meta.name = dn;
    if (meta.version) break;
  }
  return meta;
}

// Which providers actually exist in config.yaml. mihomo's /providers/proxies
// also lists things it built itself (e.g. `default`, groups materialised as
// providers), and those cannot be deleted by editing the file. The panel needs
// this distinction so it never offers a button that is guaranteed to fail.
function listConfigProviders() {  const names = [];
  if (!CONF_PATH) return names;
  let text;
  try {
    text = fs.readFileSync(CONF_PATH, 'utf8');
  } catch (e) {
    return names;
  }
  const lines = text.split('\n');
  const h = lines.findIndex((l) => /^proxy-providers\s*:\s*(\[\s*\])?\s*$/.test(l));
  if (h === -1) return names;
  let base = -1;
  for (let i = h + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || l.trim().startsWith('#')) continue;
    const ind = (l.match(/^\s*/) || [''])[0].length;
    if (ind === 0) break;               // 段落结束
    if (base === -1) base = ind;        // 第一项决定层级缩进
    if (ind !== base) continue;         // 子字段，跳过
    const m = /^([^\s:#][^:]*?)\s*:/.exec(l.trim());
    if (m) names.push(m[1].trim());
  }
  return names;
}

// ---- 分流接线（wiring）----------------------------------------------------
// 这是「开了代理还是打不开谷歌」的根因所在，务必理解：
//   proxy-providers 只负责把订阅里的节点「下载到节点池」，它既不会自动创建
//   策略组，也不会改 rules。只写 provider 的结果是 proxy-groups 仍为 []、
//   rules 仍是 MATCH,DIRECT —— TUN 就算起来了，内核也只有 DIRECT 一条路，
//   所有流量（包括 google.com）照旧直连，于是表现成「代理开了但没用」。
// 所以订阅变动后必须把「组 + 兜底规则」一起接上：组负责选节点，规则负责
// 把非国内流量交给组。这两段是我们自己管理的，按顶层块整体替换，幂等。
const PROXY_GROUP = 'PROXY';
const AUTO_GROUP = '自动选择';
const TEST_URL = 'https://www.gstatic.com/generate_204';

function buildGroupLines(names) {
  const use = names.map((n) => '      - ' + n);
  return [
    'proxy-groups:',
    '  - name: ' + PROXY_GROUP,
    '    type: select',
    '    proxies:',
    '      - ' + AUTO_GROUP,
    '      - DIRECT',
    '    use:',
    ...use,
    '  - name: ' + AUTO_GROUP,
    '    type: url-test',
    '    url: "' + TEST_URL + '"',
    '    interval: 300',
    '    tolerance: 50',
    '    use:',
    ...use,
  ];
}

// 不用 GEOIP/GEOSITE：那两类规则要 country.mmdb / geosite.dat，包内没带，
// 内核会尝试联网下载，离线或受限环境直接让配置校验整体失败（这个坑踩过）。
// 用 CIDR + 域名关键字表达同样的意图，零外部数据依赖。
function buildRuleLines() {
  return [
    'rules:',
    '  # 内网与保留地址必须直连，否则开 TUN 后 NAS 会连不上局域网/面板',
    '  - IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    '  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    '  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    '  - IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    '  - IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
    '  - IP-CIDR,169.254.0.0/16,DIRECT,no-resolve',
    '  - DOMAIN-SUFFIX,local,DIRECT',
    '  - DOMAIN-SUFFIX,lan,DIRECT',
    '  # 国内常用站点直连，省掉一次代理绕行',
    '  - DOMAIN-SUFFIX,cn,DIRECT',
    '  - DOMAIN-KEYWORD,baidu,DIRECT',
    '  - DOMAIN-KEYWORD,qq.com,DIRECT',
    '  - DOMAIN-KEYWORD,weixin,DIRECT',
    '  - DOMAIN-KEYWORD,tencent,DIRECT',
    '  - DOMAIN-KEYWORD,taobao,DIRECT',
    '  - DOMAIN-KEYWORD,alicdn,DIRECT',
    '  - DOMAIN-KEYWORD,aliyun,DIRECT',
    '  - DOMAIN-KEYWORD,jd.com,DIRECT',
    '  - DOMAIN-KEYWORD,bilibili,DIRECT',
    '  - DOMAIN-KEYWORD,163.com,DIRECT',
    '  - DOMAIN-KEYWORD,fnos,DIRECT',
    '  # 其余流量（谷歌、GitHub 等）全部交给策略组',
    '  - MATCH,' + PROXY_GROUP,
  ];
}

const DIRECT_RULES = [
  'rules:',
  '  - MATCH,DIRECT',
];

// 按顶层 key 整体替换一个 YAML 段（从 `key:` 到下一个顶层 key 之前）。
function replaceTopBlock(text, key, blockLines) {
  const lines = text.split('\n');
  const re = new RegExp('^' + key + '\\s*:');
  const start = lines.findIndex((l) => re.test(l));

  if (start === -1) {
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    if (lines.length) lines.push('');
    lines.push(...blockLines, '');
    return lines.join('\n');
  }

  let end = start + 1;
  while (end < lines.length) {
    const l = lines[end];
    if (!l.trim()) { end++; continue; }
    if (/^\s/.test(l)) { end++; continue; }   // 缩进行属于本段
    break;                                     // 顶层非空行：下一段开始
  }
  let tail = end;
  while (tail > start + 1 && !lines[tail - 1].trim()) tail--;
  lines.splice(start, tail - start, ...blockLines);
  return lines.join('\n');
}

function getCoreConfig(cb) {
  const req = http.request({
    host: TARGET_HOST, port: TARGET_PORT, path: '/configs', method: 'GET',
  }, (r) => {
    let b = '';
    r.setEncoding('utf8');
    r.on('data', (d) => (b += d));
    r.on('end', () => {
      try { cb(null, JSON.parse(b)); } catch (e) { cb(e); }
    });
  });
  req.on('error', cb);
  req.setTimeout(6000, () => req.destroy(new Error('timeout')));
  req.end();
}

function patchCoreTun(tun, cb) {
  const payload = JSON.stringify({ tun: tun });
  const req = http.request({
    host: TARGET_HOST, port: TARGET_PORT, path: '/configs', method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
  }, (r) => {
    r.resume();
    cb(null, r.statusCode || 0);
  });
  req.on('error', cb);
  req.setTimeout(20000, () => req.destroy(new Error('timeout')));
  req.end(payload);
}

// 诊断：面板上要能说清「现在到底有没有接管分流」，而不是让用户猜。
function wiringStatus() {
  const providers = listConfigProviders();
  let text = '';
  try { text = fs.readFileSync(CONF_PATH, 'utf8'); } catch (e) {}
  const hasProxyGroup = /^\s*-\s*name:\s*['"]?PROXY['"]?\s*$/m.test(text);
  const hasMatchProxy = /^\s*-\s*MATCH,PROXY\s*$/m.test(text);
  const directOnly = /^\s*-\s*MATCH,DIRECT\s*$/m.test(text) && !hasMatchProxy;
  return {
    ok: true,
    providers: providers,
    wired: providers.length > 0 && hasProxyGroup && hasMatchProxy,
    hasProxyGroup: hasProxyGroup,
    directOnly: directOnly,
    ruleMode: hasMatchProxy ? 'proxy' : 'direct',
  };
}

// 把 config.yaml 的分流接线修到正确状态。幂等：已正确时不写文件。
// 关键细节：reload 会把 tun.enable 重置成文件里的 false，正在用代理的用户会
// 被静默断掉。所以先快照运行态，reload 之后原样补回去。
function applyWiring(cb) {
  cb = cb || function () {};
  if (!CONF_PATH) return cb(new Error('没有配置文件路径'));
  let text;
  try { text = fs.readFileSync(CONF_PATH, 'utf8'); } catch (e) { return cb(e); }

  const names = listConfigProviders();
  const next = names.length
    ? replaceTopBlock(replaceTopBlock(text, 'proxy-groups', buildGroupLines(names)), 'rules', buildRuleLines())
    : replaceTopBlock(replaceTopBlock(text, 'proxy-groups', ['proxy-groups: []']), 'rules', DIRECT_RULES);

  if (next === text) return cb(null, { changed: false, providers: names.length });

  getCoreConfig((err, before) => {
    const tunWas = !!(before && before.tun && before.tun.enable);
    // 连 route-exclude-address 一起快照：开启代理时可能已经把内网段从排除
    // 列表里去掉（为了让 DNS 进 TUN），reload 后必须按运行态恢复，
    // 否则会退回文件里的旧值，DNS 又绕开 TUN。
    const tunSnapshot = before && before.tun ? Object.assign({}, before.tun) : null;

    const bak = CONF_PATH + '.wiring.bak';
    try {
      fs.copyFileSync(CONF_PATH, bak);
      fs.writeFileSync(CONF_PATH, next, 'utf8');
    } catch (e) {
      return cb(e);
    }

    reloadCore((status) => {
      if (!(status >= 200 && status < 300)) {
        // 内核拒收（例如订阅还没下载成功导致组为空）：整段回退，别留坏配置
        try { fs.copyFileSync(bak, CONF_PATH); } catch (e) {}
        reloadCore(() => {});
        return cb(new Error('内核拒绝了新的分流配置（HTTP ' + status + '）'));
      }
      const done = (tunRestored) => cb(null, {
        changed: true, providers: names.length, tunRestored: tunRestored,
      });
      if (!tunWas) return done(false);
      if (!tunSnapshot) return done(false);
      patchCoreTun(Object.assign({}, tunSnapshot, { enable: true }), (e3, code) => {
        done(!e3 && code >= 200 && code < 400);
      });
    });
  });
}

function handleProviderEdit(action, body, send) {
  const name = String(body.name || '').trim();
  if (!PROVIDER_NAME_RE.test(name)) {
    return send(400, { ok: false, error: '订阅名只能用中文、字母、数字、下划线、短横线（1-40 字符）' });
  }
  if (!CONF_PATH) {
    return send(500, { ok: false, error: '未传入配置文件路径，请重装应用' });
  }

  let text;
  try {
    text = fs.readFileSync(CONF_PATH, 'utf8');
  } catch (e) {
    return send(500, { ok: false, error: '读取配置失败: ' + e.message });
  }

  let next;
  if (action === 'add' || action === 'update') {
    const url = String(body.url || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      return send(400, { ok: false, error: '订阅链接必须以 http:// 或 https:// 开头' });
    }
    if (action === 'add') {
      next = addProviderBlock(text, name, url);
      if (next === null) return send(400, { ok: false, error: '订阅名「' + name + '」已存在' });
    } else {
      next = updateProviderBlock(text, name, url);
      if (next === null) {
        const known = listConfigProviders();
        return send(400, { ok: false, error: 'config.yaml 里找不到「' + name + '」的 url 字段；现有订阅：' + known.join('、') });
      }
    }
  } else {
    next = removeProviderBlock(text, name);
    if (next === null) {
      const known = listConfigProviders();
      const hint = known.length
        ? 'config.yaml 的 proxy-providers 里没有「' + name + '」，它可能是内核内置项；现有订阅：' + known.join('、')
        : 'config.yaml 的 proxy-providers 段是空的';
      return send(400, { ok: false, error: '无法删除「' + name + '」：' + hint });
    }
  }

  const bak = CONF_PATH + '.bak';
  try {
    fs.copyFileSync(CONF_PATH, bak);
    fs.writeFileSync(CONF_PATH, next, 'utf8');
  } catch (e) {
    return send(500, { ok: false, error: '写入配置失败: ' + e.message });
  }

  // 订阅本身写好后，必须紧接着把策略组和兜底规则接上，否则节点池里有节点
  // 也永远不会被使用（rules 还是 MATCH,DIRECT）。applyWiring 内部完成 reload。
  applyWiring((werr, winfo) => {
    if (!werr) {
      return send(200, {
        ok: true,
        name: name,
        providers: winfo && winfo.providers,
        tunRestored: !!(winfo && winfo.tunRestored),
      });
    }
    // 内核拒收新配置：恢复改动前的整份文件，running 实例不能被留在坏状态
    try { fs.copyFileSync(bak, CONF_PATH); } catch (e) {}
    reloadCore(() => {});
    const hint = action === 'remove'
      ? '该订阅可能仍被 proxy-groups 的 use 引用，请先把它从策略组里去掉'
      : '订阅链接可能无效，或订阅内容不是 Clash 格式（需要 proxies 列表）';
    send(400, { ok: false, error: hint + '。' + werr.message });
  });
}

const server = http.createServer((req, res) => {
  const targetPath = stripPrefix(req.url);

  // Local endpoint: 启动行为设置（自动开代理 / 内核开机自启）
  if (/^\/_panel\/settings(\?|$)/.test(targetPath)) {
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET') return send(200, Object.assign({ ok: true }, readLaunchSettings()));
    if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' });
    return readBody(req, (err, body) => {
      if (err || !body || typeof body !== 'object') return send(400, { ok: false, error: 'bad body' });
      const patch = {};
      if (typeof body.autoProxy === 'boolean') patch.autoProxy = body.autoProxy;
      if (typeof body.kernelAutostart === 'boolean') patch.kernelAutostart = body.kernelAutostart;
      try {
        return send(200, Object.assign({ ok: true }, writeLaunchSettings(patch)));
      } catch (e) {
        return send(500, { ok: false, error: e.message });
      }
    });
  }

  // Local endpoint: 纯 TCP 握手测速（不做 TLS / HTTP），即 TCPing。
  // 走内核 mixed-port（如果开了代理）或直连，测的是「当前出口」到目标的
  // TCP 连通性 —— 内核没有逐节点的 TCP ping 接口，这一点面板会说明。
  if (/^\/_panel\/tcping(\?|$)/.test(targetPath)) {
    const q = new URL('http://x' + targetPath).searchParams;
    const target = String(q.get('host') || '').trim();
    const port = parseInt(q.get('port') || '443', 10);
    const send = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (!/^[A-Za-z0-9.-]{1,80}$/.test(target) || !(port > 0 && port <= 65535)) {
      return send({ ok: false, error: 'bad host or port' });
    }
    const started = Date.now();
    let done = false;
    const finish = (err, ms) => {
      if (done) return;
      done = true;
      send(err || !ms ? { ok: false, error: err ? err.message : 'failed' } : { ok: true, ms: ms });
    };
    const net = require('net');
    const sock = net.connect({ host: target, port: port, timeout: 6000 }, () => {
      finish(null, Date.now() - started);
      sock.destroy();
    });
    sock.on('timeout', () => sock.destroy(new Error('timeout')));
    sock.on('error', (e) => finish(e));
    return;
  }

  // Local endpoint: real latency to a site, measured from this box.
  if (/^\/_panel\/ping(\?|$)/.test(targetPath)) {
    const q = new URL('http://x' + targetPath).searchParams;
    const target = String(q.get('host') || '').trim();
    const send = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (!/^[A-Za-z0-9.-]{1,80}$/.test(target)) {
      return send({ ok: false, error: 'bad host' });
    }
    pingHost(target, 6000, (err, ms) => {
      if (err || !ms) return send({ ok: false, error: err ? err.message : 'failed' });
      send({ ok: true, ms: ms });
    });
    return;
  }

  // 各订阅实际拉到了多少节点。/providers/proxies 在 mihomo 不同版本里既可能
  // 是数组也可能是 map，两种都兼容，数不出来就返回空表（面板只是提示用）。
  function providerNodeCounts(cb) {
    const req = http.request({
      host: TARGET_HOST, port: TARGET_PORT, path: '/providers/proxies', method: 'GET',
    }, (r) => {
      let b = '';
      r.setEncoding('utf8');
      r.on('data', (d) => (b += d));
      r.on('end', () => {
        try {
          const j = JSON.parse(b);
          const raw = j.providers;
          const list = Array.isArray(raw) ? raw : Object.keys(raw || {}).map((k) => raw[k]);
          const out = {};
          list.forEach((p) => {
            if (p && p.name) out[p.name] = Array.isArray(p.proxies) ? p.proxies.length : 0;
          });
          cb(null, out);
        } catch (e) { cb(e); }
      });
    });
    req.on('error', cb);
    req.setTimeout(4000, () => req.destroy(new Error('timeout')));
    req.end();
  }

  // 分流接线：GET 诊断，POST 修复。面板在「点启动」前会先 POST 一次，
  // 保证即便用户装的是旧配置（只有订阅、没有组和规则），也能一键修好。
  if (/^\/_panel\/wiring(\?|$)/.test(targetPath)) {
    const reply = (code, obj) => {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'POST') {
      return applyWiring((err, info) => {
        if (err) return reply(500, { ok: false, error: err.message });
        reply(200, Object.assign(wiringStatus(), { changed: !!info.changed }));
      });
    }
    const st = wiringStatus();
    return providerNodeCounts((err, counts) => {
      const merged = Object.assign({}, st, { nodes: counts || {} });
      if (!err && st.providers.length) {
        merged.totalNodes = st.providers.reduce((n, p) => n + (counts[p] || 0), 0);
      }
      reply(200, merged);
    });
  }

// ---- TUN 开关（含 DNS 接管判定）-------------------------------------------
// 第二个真实故障点：TUN 只接管「路由」，不接管 NAS 的 DNS 配置。
// 如果 /etc/resolv.conf 里的 nameserver 是内网路由器（192.168.x.1 之类），
// 而 tun.route-exclude-address 又把整个内网段排除了，那么本机的域名解析
// 根本不进 TUN —— 浏览器拿到的还是被污染的结果，谷歌自然打不开。
// 这里的处理不改任何系统文件：检测到这种情形时，仅把「内网段」从本次
// TUN 的排除列表里去掉，让 DNS 查询落进 TUN 被 dns-hijack 接管；内网
// 单播流量仍由 rules 里的 IP-CIDR,...,DIRECT,no-resolve 直连放行。
// 全部是运行时配置，随 TUN 关闭一起消失，可逆。
const BASE_EXCLUDES = [
  '127.0.0.0/8',
  '192.168.0.0/16',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '169.254.0.0/16',
  '224.0.0.0/4',
  '255.255.255.255/32',
];

// 需要接管 DNS 时去掉私网段（否则发往内网 DNS 的查询根本进不了 TUN）；
// 169.254 是链路本地、224/4 是组播，无论如何都要留在外面，否则 NAS 的
// 局域网发现（mDNS/SSDP）会失效。
function tunExcludes(hijackDns) {
  if (!hijackDns) return BASE_EXCLUDES.slice();
  return BASE_EXCLUDES.filter((cidr) =>
    !(isPrivateV4(cidr.split('/')[0]) && !/^169\.254\./.test(cidr)));
}

// 测试时可用环境变量指向别的文件；生产环境就是系统默认路径。
const RESOLV_CONF = process.env.FNF_RESOLV_CONF || '/etc/resolv.conf';

function readSystemDns() {
  const servers = [];
  try {
    const t = fs.readFileSync(RESOLV_CONF, 'utf8');
    t.split('\n').forEach((l) => {
      const m = /^\s*nameserver\s+([^\s#]+)/.exec(l);
      if (m) servers.push(m[1]);
    });
  } catch (e) {}
  return servers;
}

function isPrivateV4(ip) {
  return /^10\./.test(ip) ||
    /^192\.168\./.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    /^169\.254\./.test(ip);
}

// 系统 DNS 是否会被内网排除项挡在 TUN 之外。
// 只要列表里出现「内网 DNS」就算：解析器会优先用它（甚至只用它），
// 哪怕后面还跟了一个公网 DNS，污染也已经发生了。
function dnsNeedsHijack() {
  const servers = readSystemDns().filter((ip) => !/^127\./.test(ip) && !/^::1$/.test(ip));
  if (!servers.length) return { needed: false, servers: [] };
  return { needed: servers.some(isPrivateV4), servers: servers };
}

function setTun(on, cb) {
  const dns = dnsNeedsHijack();
  const hijack = !!on && dns.needed;
  getCoreConfig((err, cfg) => {
    if (err || !cfg) return cb(err || new Error('内核未响应'));
    const tun = Object.assign({}, cfg.tun || {});
    tun.enable = !!on;
    // 排除列表每次都按目标状态重算（而不是"需要时才改"）：关掉再开、
    // 换了网络之后不会残留上一轮的取值，行为可预测。
    if (Array.isArray(tun['route-exclude-address'])) {
      tun['route-exclude-address'] = tunExcludes(hijack);
    }

    patchCoreTun(tun, (e2, code) => {
      if (e2) return cb(e2);
      if (!(code >= 200 && code < 400)) return cb(new Error('内核拒绝切换 TUN（HTTP ' + code + '）'));
      cb(null, { on: !!on, dnsServers: dns.servers, dnsHijacked: hijack });
    });
  });
}

  // Local endpoint: 开关 TUN。由网关统一处理，因为「能不能真正接管本机
  // 流量」取决于系统 DNS 是否会被路由排除项挡住，这个判断只有服务端能做。
  if (/^\/_panel\/tun(\?|$)/.test(targetPath)) {
    const reply = (code, obj) => {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(obj));
    };
    if (req.method !== 'POST') {
      const dns = dnsNeedsHijack();
      return reply(200, { ok: true, dnsServers: dns.servers, dnsNeedsHijack: dns.needed });
    }
    return readBody(req, (err, body) => {
      if (err) return reply(400, { ok: false, error: '请求体不是合法 JSON' });
      setTun(!!body.on, (e, info) => {
        if (e) return reply(500, { ok: false, error: e.message });
        reply(200, Object.assign({ ok: true }, info));
      });
    });
  }

  // Local endpoint: 应用自身信息（名称 / 版本 / 更新说明 / 网关前缀）。
  // 工具页拿它和 /version（内核版本）一起显示，避免用户只能靠猜。
  if (/^\/_panel\/about(\?|$)/.test(targetPath)) {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    let app;
    try {
      app = readAppMeta();
    } catch (e) {
      app = { name: 'FnClash', version: '', changelog: '', prefix: PREFIX };
    }
    res.end(JSON.stringify({ ok: true, app: app }));
    return;
  }

  // Local endpoint: which providers are editable in config.yaml.
  if (/^\/_panel\/providers(\?|$)/.test(targetPath)) {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ ok: true, names: listConfigProviders() }));
    return;
  }

  // Local endpoint: add / remove a subscription by editing config.yaml and
  // asking the core to reload, with automatic rollback on rejection.
  if (/^\/_panel\/providers\/(add|remove|update)(\?|$)/.test(targetPath)) {
    const action = targetPath.indexOf('/add') !== -1 ? 'add'
      : (targetPath.indexOf('/update') !== -1 ? 'update' : 'remove');
    readBody(req, (err, body) => {
      if (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: '请求体不是合法 JSON' }));
      }
      handleProviderEdit(action, body, (code, obj) => {
        res.writeHead(code, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(obj));
      });
    });
    return;
  }

  // Local endpoint (never proxied): lets the panel tell the user whether TUN
  // can actually work on this box, instead of failing silently.
  if (/^\/_panel\/env(\?|$)/.test(targetPath)) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
    let tunDevice = false;
    try { tunDevice = fs.existsSync('/dev/net/tun'); } catch (e) {}
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({
      uid: uid,
      isRoot: uid === 0,
      tunDevice: tunDevice,
      tunCapable: uid === 0 && tunDevice,
    }));
    return;
  }

  // Local endpoint: real RSS + real uptime of the mihomo process.
  // Uptime comes from /proc/<pid>/stat starttime combined with boot time, so
  // the panel shows how long the CORE has been running — not how long the
  // browser tab has been open.
  if (/^\/_panel\/memory(\?|$)/.test(targetPath)) {
    let out = { ok: false };
    try {
      const pid = CORE_PID.trim();
      const st = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
      const m = /VmRSS:\s+(\d+)\s+kB/.exec(st);
      if (m) out = { ok: true, inuse: parseInt(m[1], 10) * 1024 };
      out.uptime = readProcUptime(pid);
    } catch (e) {
      out = { ok: false, error: e.message };
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(out));
    return;
  }

  // Local endpoint: public egress IP, probed FROM the NAS.
  // This is the whole point: when TUN is on, this request leaves through the
  // proxy, so the panel shows the proxy's exit IP instead of the NAS's.
  if (/^\/_panel\/ip(\?|$)/.test(targetPath)) {
    probeEgressIP((err, data) => {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      if (err) res.end(JSON.stringify({ ok: false, error: err.message }));
      else res.end(JSON.stringify(Object.assign({ ok: true }, data)));
    });
    return;
  }

  const headers = Object.assign({}, req.headers, { host: `${TARGET_HOST}:${TARGET_PORT}` });

  const opts = {
    hostname: TARGET_HOST,
    port: TARGET_PORT,
    path: targetPath,
    method: req.method,
    headers: headers,
  };

  const upstream = http.request(opts, (upRes) => {
    res.writeHead(upRes.statusCode || 502, upRes.headers);
    upRes.pipe(res);
  });

  upstream.on('error', (err) => {
    console.error('upstream error:', err.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end('mihomo upstream unavailable: ' + err.message);
  });

  req.pipe(upstream);
});

// WebSocket / Connection: Upgrade support (metacubexd traffic & logs streams).
server.on('upgrade', (req, clientSocket, head) => {
  const targetPath = stripPrefix(req.url);
  const headers = Object.assign({}, req.headers, { host: `${TARGET_HOST}:${TARGET_PORT}` });

  const upstreamSocket = net.connect(TARGET_PORT, TARGET_HOST, () => {
    let raw = `${req.method} ${targetPath} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(headers)) {
      if (Array.isArray(v)) {
        for (const item of v) raw += `${k}: ${item}\r\n`;
      } else if (v !== undefined) {
        raw += `${k}: ${v}\r\n`;
      }
    }
    raw += '\r\n';
    upstreamSocket.write(raw);
    if (head && head.length) upstreamSocket.write(head);
    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);
  });

  upstreamSocket.on('error', (err) => {
    console.error('ws upstream error:', err.message);
    clientSocket.end();
  });
  clientSocket.on('error', () => upstreamSocket.destroy());
});

server.listen(SOCKET_PATH, () => {
  try { fs.chmodSync(SOCKET_PATH, 0o666); } catch (e) {}
  console.log('listening on ' + SOCKET_PATH);

  // 应用启动后自动修一次分流接线。老版本的 config.yaml 里只有订阅、
  // 没有策略组和兜底规则，不修就永远只会直连——用户会以为「代理没生效」。
  // 幂等：已正确时不写文件、不 reload。延迟等内核把 provider 拉起来。
  setTimeout(() => {
    applyWiring((err, info) => {
      if (err) {
        console.error('wiring: ' + err.message);
      } else if (info && info.changed) {
        console.log('wiring: repaired groups/rules for ' + info.providers + ' provider(s)');
      }
      // 自动开代理：等接线完成后再开 TUN，且必须有可用订阅。
      const cfg = readLaunchSettings();
      if (!cfg.autoProxy) return;
      if (!info || !info.providers || !info.providers.length) {
        console.log('autoProxy: skipped (no subscription)');
        return;
      }
      setTun(true, (e, tunInfo) => {
        if (e) console.error('autoProxy: failed: ' + e.message);
        else console.log('autoProxy: TUN enabled' + (tunInfo && tunInfo.dnsHijacked ? ' (DNS hijacked)' : ''));
      });
    });
  }, 2500);
});

function cleanup() {
  try { fs.unlinkSync(SOCKET_PATH); } catch (e) {}
  process.exit(0);
}
process.on('SIGTERM', cleanup);
process.on('SIGINT', cleanup);

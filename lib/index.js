/**
 * dsh-github-optimizer —— GitHub 节点优选（宿主半侧）
 *
 * 提供三个工具：
 *   github_node_scan    扫描各 GitHub 域名候选 IP（严格校验证书 + 正确状态码），给出排序
 *   github_node_apply   把选出的 IP 写入 hosts 托管块（自动备份、刷新 DNS、写后复验）
 *   github_node_status  读取当前托管的 hosts 条目
 *
 * 为什么需要它：GitHub 各域名由不同边缘集群承载，本机 DNS 经常轮换到
 * 已经进黑洞窗口的 IP；而部分可用 IP 的证书只覆盖 *.github.com，不覆盖裸
 * github.com，git 的严格校验会直接失败。手工钉 hosts 很容易踩这两个坑，
 * 且一个域名钉多条 IP 会让客户端在死 IP 上白等。
 *
 * 规则（都是从实测教训里来的）：
 *   1. 一个域名只钉一个 IP —— 多 IP 时 getaddrinfo 会轮换，首个死 IP 让每次
 *      请求多等数秒，git 还可能连到证书不匹配那台。
 *   2. 证书必须严格校验（rejectUnauthorized: true）—— 否则会把只发
 *      *.github.com 的 20.x 边缘当成可用。
 *   3. 状态码按域名分别判定 —— codeload 正常回 301，github.com 必须 200；
 *      拿「有响应」当可用会把任意 Host 都回 301 的机器选进来。
 */

import { connect as tlsConnect } from 'node:tls';
import { resolve4, lookup } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { existsSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

export const name = 'dsh-github-optimizer';

/* ------------------------------------------------------------------ *
 * defineTool：宿主通常通过 @deepseek-ai/dsh-tools 提供，取不到时退回
 * 恒等实现（注册表只依赖对象形状）。
 * ------------------------------------------------------------------ */
let defineTool = (tool) => tool;
try {
  const mod = await import('@deepseek-ai/dsh-tools');
  if (typeof mod.defineTool === 'function') defineTool = mod.defineTool;
} catch {
  /* 宿主未提供该模块时使用回退实现 */
}

const HOSTS_PATH = 'C:\\Windows\\System32\\drivers\\etc\\hosts';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-github-optimizer';
const BLOCK_START = '# >>> dsh-github-optimizer >>>';
const BLOCK_END = '# <<< dsh-github-optimizer <<<';
const BLOCK_RE = /# >>> dsh-github-optimizer >>>[\s\S]*?# <<< dsh-github-optimizer <<<\r?\n?/g;
// .test() 不能拿带 g 的正则用（lastIndex 会被推着走），另留一个不带 g 的
const BLOCK_START_RE = /# >>> dsh-github-optimizer >>>/;

/** Fastly 段（185.199.108-111）批量生成 */
const fastly = (suffix, lastOctets = [108, 109, 110, 111]) =>
  lastOctets.map((n) => `185.199.${n}.${suffix}`);

/** 140.82.112-121 段批量生成（这些边缘发 CN=github.com） */
const azure = (lastOctet, prefixOctets = [112, 113, 114, 115, 116, 121]) =>
  prefixOctets.map((n) => `140.82.${n}.${lastOctet}`);

/**
 * 每个域名的探测规格：
 *   path     探测用的请求路径
 *   okCodes  视为「正常」的状态码集合（按域名分别定义）
 *   pool     候选 IP（Fastly / Azure 段 + 实测记录过的亚洲边缘）
 *   其余      尽量避开：gist 走独立服务、当前大面积不可用
 */
/**
 * Cloudflare 边缘候选池（PokéCatch 家族实测可用的一批；CF 的 anycast 对任意托管 zone 都服务，
 * 只要 SNI 对得上、证书校验通过）
 */
const CF_POOL = [
  '104.20.17.115', '172.67.74.226', '104.26.6.66', '172.67.199.159', '104.21.39.107',
  '104.18.120.61', '172.67.222.12', '104.24.65.115', '188.114.97.3', '188.114.97.7',
  '172.66.43.14', '104.17.116.122', '104.16.85.5', '104.17.33.6', '104.17.76.110',
  '172.67.144.144', '172.64.155.209', '104.16.0.7', '104.18.0.115',
];

/**
 * Fastly / 其它边缘的候选池（各自 DNS 段，实测能过严格证书校验）
 * - pypi / files.pythonhosted 走 Fastly 的 151.101.x.223
 * - jsdelivr 走 Fastly 的 151.101.x.229
 * - unpkg 只认它自己的两个 CF 边缘（换别的 CF IP 会被 302 到别处）
 * - hf-mirror.com 是 HuggingFace 的可用镜像（huggingface.co 本体是 SNI 级阻断，hosts 救不了，故不收录）
 */
const FASTLY_PYPI = ['151.101.0.223', '151.101.64.223', '151.101.128.223', '151.101.192.223'];
const FASTLY_JSD = ['151.101.1.229', '151.101.65.229', '151.101.129.229', '151.101.193.229'];
const UNPKG_POOL = ['104.18.0.22', '104.18.1.22'];
const HFM_POOL = ['104.250.143.18', '104.250.143.19'];

const DOMAINS = {
  'github.com': {
    path: '/',
    okCodes: [200],
    pool: [...azure(4), ...azure(3), '20.205.243.166', '20.247.166.64', '20.6.7.17', '57.155.223.240'],
  },
  'www.github.com': {
    path: '/',
    okCodes: [200, 301, 302],
    pool: [...azure(4), ...azure(3), '20.205.243.166', '20.247.166.64'],
  },
  'api.github.com': {
    path: '/zen',
    okCodes: [200, 301],
    pool: [...azure(6), '20.27.177.116', '20.205.243.168'],
  },
  'codeload.github.com': {
    path: '/',
    okCodes: [200, 301, 302],
    pool: [...azure(9), '57.155.223.241', '20.6.7.16', '20.205.243.165'],
  },
  'github.githubassets.com': {
    path: '/favicon.svg',
    okCodes: [200, 301, 302, 404],
    pool: fastly(215, [108, 109, 110, 111]),
  },
  'raw.githubusercontent.com': {
    path: '/',
    okCodes: [200, 301, 404],
    pool: fastly(133),
  },
  'objects.githubusercontent.com': {
    path: '/',
    okCodes: [200, 301, 404],
    pool: fastly(133),
  },
  'avatars.githubusercontent.com': {
    path: '/',
    okCodes: [200, 301, 302, 404],
    pool: fastly(133),
  },
  'live.github.com': {
    path: '/',
    okCodes: [200, 301, 302, 404],
    pool: [...azure(25), '185.199.111.133'],
  },
  'collector.github.com': {
    path: '/',
    okCodes: [200, 301, 302, 404],
    pool: [...azure(21), '185.199.109.133'],
  },

  /* ---- PokéCatch 家族（Cloudflare + Netlify(新加坡 AWS) + Supabase(Cloudflare)） ---- */
  'pokecatch-online.app': { path: '/', okCodes: [200], pool: CF_POOL },
  'www.pokecatch-online.app': { path: '/', okCodes: [200, 301, 302], pool: CF_POOL },
  // 这个 zone 的根路径本来就超时（只服务 /cdn-cgi/... 这条路径），必须按真实资源探测
  'static.cloudflareinsights.com': {
    path: '/cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js',
    okCodes: [200],
    pool: CF_POOL,
  },
  'pokecatch-online.netlify.app': { path: '/', okCodes: [200, 301, 302], pool: ['52.74.6.109', '13.215.239.219'] },
  'qglircqqrtgdvxawisoz.supabase.co': { path: '/', okCodes: [404], pool: ['104.18.38.10', '172.64.149.246'] },

  /* ---- 通用开发源（npm / PyPI / jsdelivr / unpkg / cdnjs / HF 镜像） ---- */
  'registry.npmjs.org': { path: '/-/ping', okCodes: [200], pool: CF_POOL },
  'pypi.org': { path: '/simple/', okCodes: [200], pool: FASTLY_PYPI },
  'files.pythonhosted.org': {
    path: '/packages/source/s/six/six-1.16.0.tar.gz',
    okCodes: [200, 302],
    pool: FASTLY_PYPI,
  },
  'cdn.jsdelivr.net': { path: '/npm/jquery/package.json', okCodes: [200], pool: FASTLY_JSD },
  'unpkg.com': { path: '/react@18/package.json', okCodes: [200, 301, 302], pool: UNPKG_POOL },
  'cdnjs.cloudflare.com': { path: '/ajax/libs/jquery/3.7.1/jquery.min.js', okCodes: [200], pool: CF_POOL },
  'hf-mirror.com': { path: '/', okCodes: [200, 301, 302], pool: HFM_POOL },
};

/** 默认应用的域名（gist 故意不默认——独立服务、当前全灭、不在 140.82 段） */
const DEFAULT_DOMAINS = [
  'github.com',
  'www.github.com',
  'api.github.com',
  'codeload.github.com',
  'github.githubassets.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'avatars.githubusercontent.com',
  'live.github.com',
  'collector.github.com',
];


/**
 * 站点分组：一个 site 是一组「同一条链路上一起优化」的域名。
 * GitHub 与 PokéCatch 分开，是因为它们的边缘完全不同（Azure/Fastly vs Cloudflare/AWS）。
 */
const SITES = {
  github: { label: 'GitHub', domains: DEFAULT_DOMAINS },
  pokecatch: {
    label: 'PokéCatch',
    domains: [
      'pokecatch-online.app',
      'www.pokecatch-online.app',
      'static.cloudflareinsights.com',
      'pokecatch-online.netlify.app',
      'qglircqqrtgdvxawisoz.supabase.co',
    ],
  },
  common: {
    label: '通用源',
    domains: [
      'registry.npmjs.org',
      'pypi.org',
      'files.pythonhosted.org',
      'cdn.jsdelivr.net',
      'unpkg.com',
      'cdnjs.cloudflare.com',
      'hf-mirror.com',
    ],
  },
};

const CUSTOM_SITE = 'custom';

function siteOf(domain, cfg = null) {
  for (const [id, site] of Object.entries(SITES)) {
    if (site.domains.includes(domain)) return id;
  }
  // 自定义域名单独归一组，界面上和内置站点分开列
  if (cfg && customDomains(cfg).some((item) => item.domain === domain)) return CUSTOM_SITE;
  return 'unknown';
}

/** 自定义域名（用户填的网址）+ 它自己的探测规格；没存规格时用默认 */
function customDomains(cfg) {
  return loadUiConfig(cfg).custom ?? [];
}

function specFor(domain, cfg) {
  return customDomains(cfg).find((item) => item.domain === domain)?.spec ?? DOMAINS[domain] ?? null;
}

/** 内置站点 + 自定义域名；重名时以自定义规格为准（用户可能指定了特定路径） */
function allDomains(cfg) {
  // 注意：自定义这一组必须受勾选状态控制。原先这里无条件并入 customDomains，
  // 用户取消勾选「自定义」组、或只想扫 GitHub 时，自定义域名照样被扫。
  return activeDomains(cfg);
}

/** 本次要处理的站点（配置里可以只选一部分，默认全选） */
function activeSites(cfg) {
  const raw = Array.isArray(cfg.sites) ? cfg.sites : [];
  const picked = raw.filter((id) => SITES[id] || id === CUSTOM_SITE);
  return picked.length ? picked : Object.keys(SITES);
}

function activeDomains(cfg) {
  const ids = activeSites(cfg);
  const known = ids.filter((id) => SITES[id]).flatMap((id) => SITES[id].domains);
  // 自定义这一组不是固定清单，要按配置展开；用户取消勾选时就不参与扫描
  const custom = ids.includes(CUSTOM_SITE) ? customDomains(cfg).map((item) => item.domain) : [];
  return [...new Set([...known, ...custom])];
}

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */
function normalizeConfig(raw = {}) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return {
    backupDir: raw.backupDir || join(home, 'gh-optimizer', 'backups'),
    // 按钮状态与界面配置的存放目录（和备份目录分开，清备份不会丢「已优化」标记）
    stateDir: raw.stateDir || join(home, 'gh-optimizer'),
    hostsPath: raw.hostsPath || HOSTS_PATH,
    // 只处理这些站点（空=全部）；桥接页/工具都可以覆盖
    sites: Array.isArray(raw.sites) ? raw.sites.filter((id) => typeof id === 'string') : [],
    timeoutMs: clampInt(raw.timeoutMs, 6000, 1000, 30000),
    concurrency: clampInt(raw.concurrency, 6, 1, 16),
  };
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/* ------------------------------------------------------------------ *
 * 探测：TCP → 严格 TLS（SNI + 证书校验）→ 首行状态码
 * ------------------------------------------------------------------ */
function probeOnce(domain, ip, spec, timeoutMs) {
  return new Promise((resolve) => {
    const started = performance.now();
    let settled = false;
    let socket;
    let buffer = '';
    let cert = '';

    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        socket?.destroy();
      } catch {
        /* 已关闭 */
      }
      resolve({
        ip,
        ms: Math.max(0, Math.round(performance.now() - started)),
        cert,
        ...result,
      });
    };

    try {
      socket = tlsConnect({
        host: ip,
        port: 443,
        servername: domain, // 关键：SNI 用真实域名，证书按真实域名校验
        rejectUnauthorized: true,
        ALPNProtocols: ['http/1.1'],
      });
    } catch (error) {
      return finish({ ok: false, error: error.code || error.message });
    }

    socket.setTimeout(timeoutMs);
    socket.once('timeout', () => finish({ ok: false, error: 'ETIMEDOUT' }));
    socket.once('error', (error) => finish({ ok: false, error: error.code || error.message }));

    socket.once('secureConnect', () => {
      const peer = socket.getPeerCertificate() || {};
      cert = peer.subject?.CN || '';
      const request =
        `GET ${spec.path} HTTP/1.1\r\n` +
        `Host: ${domain}\r\n` +
        `User-Agent: ${UA}\r\n` +
        `Accept: */*\r\n` +
        `Accept-Encoding: identity\r\n` +
        `Connection: close\r\n\r\n`;
      socket.write(request);
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      const lineEnd = buffer.indexOf('\r\n');
      if (lineEnd === -1) return;
      const first = buffer.slice(0, lineEnd);
      const status = Number.parseInt(first.split(/\s+/)[1] ?? '', 10);
      const code = Number.isFinite(status) ? String(status) : '';
      finish({ ok: spec.okCodes.includes(status), code });
    });

    socket.once('end', () => finish({ ok: false, code: '', error: 'ECLOSED' }));
  });
}

/** 简单信号量：限制并发，避免把边缘节点打限速（并发探测会互相拖累） */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/* ------------------------------------------------------------------ *
 * 扫描 + 排序
 * ------------------------------------------------------------------ */
async function scanDomain(domain, spec, rounds, cfg) {
  let dns = [];
  try {
    dns = await resolve4(domain);
  } catch {
    dns = [];
  }
  const candidates = [...new Set([...spec.pool, ...dns])];

  const jobs = [];
  for (const ip of candidates) {
    for (let round = 0; round < rounds; round += 1) jobs.push(ip);
  }

  const results = await mapLimit(jobs, cfg.concurrency, (ip) => probeOnce(domain, ip, spec, cfg.timeoutMs));

  const byIp = new Map();
  results.forEach((result) => {
    const row = byIp.get(result.ip) ?? { ip: result.ip, ok: 0, ms: [], codes: new Set(), cert: new Set(), errors: new Set() };
    if (result.ok) {
      row.ok += 1;
      row.ms.push(result.ms);
      if (result.code) row.codes.add(result.code);
      if (result.cert) row.cert.add(result.cert);
    } else if (result.error) {
      row.errors.add(result.error);
    }
    byIp.set(result.ip, row);
  });

  const ranked = [...byIp.values()]
    .map((row) => ({
      ip: row.ip,
      pass: row.ok,
      rounds,
      avgMs: row.ms.length ? Math.round(row.ms.reduce((a, b) => a + b, 0) / row.ms.length) : null,
      codes: [...row.codes].sort(),
      cert: [...row.cert][0] || '',
      errors: [...row.errors].slice(0, 3),
    }))
    // 先看通过次数，再看延迟；通过次数相同才比速度
    .sort((a, b) => b.pass - a.pass || (a.avgMs ?? Number.MAX_SAFE_INTEGER) - (b.avgMs ?? Number.MAX_SAFE_INTEGER));

  let best = ranked.find((row) => row.pass === rounds) ?? null;
  if (!best) {
    // 没有全轮通过的（网络抖一下就掉一轮）：挑一个至少通过过的，补一次确认探测。
    // 确认也过才用 —— 不会把「偶尔能通」当稳定 IP，也不会因为抖一次就整站不钉。
    const candidate = ranked.find((row) => row.pass > 0) ?? null;
    if (candidate) {
      const confirm = await probeOnce(domain, candidate.ip, spec, cfg.timeoutMs);
      if (confirm.ok) {
        best = { ...candidate, avgMs: Math.round(((candidate.avgMs ?? confirm.ms) + confirm.ms) / 2), confirmed: true };
      }
    }
  }
  return { domain, rounds, candidates: candidates.length, ranked, best };
}

/** 扫描任意域名（含自定义），逐条取各自规格；没有规格的直接报 unknown */
async function scanDomainList(domains, rounds, cfg) {
  const out = [];
  const unknown = [];
  for (const domain of domains) {
    const spec = specFor(domain, cfg);
    if (!spec) {
      unknown.push(domain);
      continue;
    }
    out.push(await scanDomain(domain, spec, rounds, cfg));
  }
  return { domains: out, unknown };
}

async function scanDomains(domains, rounds, cfg) {
  const picked = domains.filter((domain) => DOMAINS[domain]);
  const out = [];
  for (const domain of picked) {
    // 域名之间串行：并发扫描会让同一批边缘节点互相拖慢
    out.push(await scanDomain(domain, DOMAINS[domain], rounds, cfg));
  }
  const unknown = domains.filter((domain) => !DOMAINS[domain]);
  return { domains: out, unknown };
}

/* ------------------------------------------------------------------ *
 * hosts 读写
 * ------------------------------------------------------------------ */
function readHosts(hostsPath) {
  return existsSync(hostsPath) ? readFileSync(hostsPath, 'utf8') : '';
}

function currentEntries(hostsPath) {
  const content = readHosts(hostsPath);
  const match = content.match(BLOCK_RE);
  if (!match) return [];
  return match[0]
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const [ip, ...hosts] = line.split(/\s+/);
      return { ip, domain: hosts[0] ?? '', hosts };
    })
    .filter((entry) => entry.domain);
}

function backupHosts(hostsPath, backupDir) {
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\..+$/, '')
    .replace('T', '-');
  const target = join(backupDir, `hosts.bak-${stamp}`);
  copyFileSync(hostsPath, target);
  return target;
}

function renderBlock(entries) {
  const lines = [
    BLOCK_START,
    `# 由 dsh-github-optimizer 生成于 ${new Date().toISOString()} —— 手工改会被下次写入覆盖`,
    '## 一个域名只钉一个 IP：多 IP 时客户端会轮换，首个死 IP 会让每次请求白等数秒',
  ];
  for (const entry of entries) lines.push(`${entry.ip}\t${entry.domain}`);
  lines.push(BLOCK_END);
  return lines.join('\r\n');
}

function writeBlock(hostsPath, entries) {
  const original = readHosts(hostsPath);
  const stripped = original.replace(BLOCK_RE, '').replace(/\s+$/, '');
  const next = `${stripped}${stripped ? '\r\n\r\n' : ''}${renderBlock(entries)}\r\n`;
  writeFileSync(hostsPath, next, 'utf8');
  return next;
}

function flushDns() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({ ok: false });
    // 只取成功与否：ipconfig 的输出是本地化的，直接转字符串会出现乱码
    execFile('ipconfig', ['/flushdns'], { windowsHide: true }, (error) => resolve({ ok: !error }));
  });
}

/* ------------------------------------------------------------------ *
 * 工具输出渲染
 * ------------------------------------------------------------------ */
const fmtScan = (args, value) => {
  const v = value ?? args;
  const lines = [];
  for (const row of v.domains) {
    if (!row.best) {
      const top = row.ranked[0];
      lines.push(`- ${row.domain}: 无稳定 IP（最好 ${top ? `${top.ip} ${top.pass}/${row.rounds}` : '无'}）`);
      continue;
    }
    const { ip, avgMs, cert } = row.best;
    lines.push(`- ${row.domain}: ${ip}  ${row.rounds}/${row.rounds}  ${avgMs}ms  cert=${cert || '?'}`);
  }
  if (v.unknown?.length) lines.push(`- 未知域名（未扫描）：${v.unknown.join(', ')}`);
  return [{ type: 'text', text: `GitHub 节点扫描（每域名 ${v.domains[0]?.rounds ?? '?'} 轮）\n${lines.join('\n')}` }];
};

const fmtApply = (args, value) => {
  const v = value ?? args;
  const lines = v.applied.map((entry) => `- ${entry.domain} -> ${entry.ip}${entry.ms != null ? `  ${entry.ms}ms` : ''}`);
  const lines2 = [
    v.dryRun ? 'DRY RUN（未写入）' : `已写入 hosts：${v.hostsPath}`,
    ...lines,
  ];
  if (v.backupPath) lines2.push(`备份：${v.backupPath}`);
  if (v.flush) lines2.push(v.flush.ok ? 'DNS 缓存已刷新' : 'DNS 缓存刷新失败（不影响 hosts 生效）');
  if (v.failed?.length) lines2.push(`未采纳：${v.failed.map((f) => `${f.domain}(${f.reason})`).join(', ')}`);
  if (v.verified?.length) {
    lines2.push('写后复验：');
    for (const item of v.verified) lines2.push(`  ${item.domain} ${item.ip} -> ${item.ok ? 'OK' : 'FAIL'}${item.ms != null ? ` ${item.ms}ms` : ''}`);
  }
  return [{ type: 'text', text: lines2.join('\n') }];
};

const fmtStatus = (args, value) => {
  const v = value ?? args;
  if (!v.entries.length) return [{ type: 'text', text: '当前没有 dsh-github-optimizer 托管的 hosts 条目。' }];
  return [
    {
      type: 'text',
      text: `托管条目（${v.hostsPath}）\n` + v.entries.map((e) => `- ${e.ip}\t${e.domain}`).join('\n'),
    },
  ];
};

/* ------------------------------------------------------------------ *
 * 一键开关：状态 / 界面配置 / hosts 整文件快照恢复 / bridge 端点
 *
 * 按钮点一下 = 扫描 + 写入；再点一下 = 把优化前的 hosts 原样放回去。
 * 「优化前」是 apply 当时备份的**完整 hosts 文件**，恢复是整文件回写 ——
 * 不是只摘掉托管块，这样连用户当时自己的临时改动也一并还原。
 * ------------------------------------------------------------------ */
const STATE_VERSION = 1;
const PLACEMENTS = ['none', 'header', 'composer', 'floating', 'sidebar'];
const BRIDGE_PREFIX = '/api/dsh-github-optimizer';

// 单飞锁：按钮连点、或 agent 工具与按钮同时触发时，只跑一次
let bridgeInflight = null;

function statePaths(cfg) {
  return {
    dir: cfg.stateDir,
    stateFile: join(cfg.stateDir, 'state.json'),
    configFile: join(cfg.stateDir, 'config.json'),
  };
}

function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function sanitizeSites(value) {
  if (!Array.isArray(value)) return [];
  // custom 这组也要能存：否则界面上勾掉「自定义」存不下来，刷新后又被默认勾选
  return [...new Set(value.map((id) => String(id)).filter((id) => SITES[id] || id === CUSTOM_SITE))];
}

/** 用户填的自定义网址：只留合法域名 + 一份探测规格，其余字段丢掉 */
function sanitizeCustom(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const domain = String(item?.domain ?? '').toLowerCase();
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(domain)) continue;
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) continue;
    if (seen.has(domain) || out.length >= 20) continue;
    seen.add(domain);
    const path = typeof item?.spec?.path === 'string' && item.spec.path.startsWith('/') ? item.spec.path.slice(0, 200) : '/';
    const codes = Array.isArray(item?.spec?.okCodes)
      ? item.spec.okCodes.map(Number).filter((n) => n >= 100 && n < 600)
      : [];
    out.push({
      domain,
      addedAt: typeof item?.addedAt === 'string' ? item.addedAt : new Date().toISOString(),
      spec: { path, okCodes: codes.length ? [...new Set(codes)].sort() : [200] },
    });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 自定义网址：从用户输入解析出域名，实测它的 CDN 族，再选最优 IP
 * ------------------------------------------------------------------ */

/** 接受 "https://a.b/c"、"a.b/c"、"a.b:8443" 等形式，只认 http(s)，不认 IP 本身 */
function parseCustomUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return { error: '请输入网址或域名' };
  if (raw.length > 300) return { error: '输入太长' };
  let url;
  try {
    url = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`);
  } catch {
    return { error: '这不是一个能解析的网址' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { error: '只支持 http(s) 网址' };
  const domain = url.hostname.toLowerCase();
  // 钉一个 IP 到 hosts 再让插件去「优化」它没有意义，直接拒掉（IPv4 各段都是数字，
  // 域名正则会把它当成合法域名放行，必须单独判）
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(domain)) return { error: '不能直接填 IP，请填域名' };
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
    return { error: '需要带域名的网址（不能直接填 IP）' };
  }
  if (url.username || url.password) return { error: '网址里不要带账号密码' };
  // 用根路径探测：很多站对深路径回 404，但根路径才是「通不通」的标准
  return { domain };
}

/**
 * 用户自定义域名不预先知道它挂在哪家 CDN 上，所以要**先识别**：
 *   1. 真实 DNS 的 A 记录（hosts 里若已有钉住的记录要跳过，否则只会在原地打转）
 *   2. 证书 CN / SAN 后缀：cloudflare、fastly、netlify、supabase 等各有特征
 *   3. 已知共享池逐个试：CF 的 anycast 对任意 zone 都服务，Fastly 也类似
 * 探测始终 rejectUnauthorized:true，证书对不上的一律不算可用。
 */
const CERT_FAMILY = [
  { match: /cloudflare/i, family: 'cloudflare', pool: () => CF_POOL },
  { match: /fastly/i, family: 'fastly', pool: () => [...FASTLY_PYPI, ...FASTLY_JSD] },
  { match: /netlify/i, family: 'netlify', pool: () => [] },
  { match: /supabase/i, family: 'supabase', pool: () => [] },
  { match: /github/i, family: 'github', pool: () => [] },
];

async function gatherCustomCandidates(domain, cfg) {
  const dns = [];
  try {
    dns.push(...(await resolve4(domain)));
  } catch {
    /* DNS 被污染时拿不到，继续走共享池 */
  }
  const candidates = [...new Set([...dns, ...CF_POOL, ...FASTLY_PYPI, ...FASTLY_JSD])];
  const result = await scanDomain(domain, { path: '/', okCodes: [200, 301, 302, 401, 403, 404], pool: candidates }, 1, cfg);
  // 证书族：从通过的探测里挑一个，告诉用户这是哪家 CDN（也决定后续刷新用什么池）
  const cert = result.ranked.find((row) => row.cert)?.cert ?? '';
  const family = CERT_FAMILY.find((item) => item.match.test(cert))?.family ?? '';
  const viaDns = dns.length > 0;
  return { candidates, dns, ranked: result.ranked, cert, family, viaDns };
}

/** 给一个自定义域名找可用 IP：先多轮扫，再确认；返回可直接写 hosts 的条目或失败原因 */
async function resolveCustomDomain(domain, rounds, cfg) {
  // okCodes 放宽：自定义站点可能回 401/403（要登录）或 404（根路径没内容），
  // 这些同样证明「TCP + TLS + 应用层」都通。证书仍然严格校验。
  const spec = { path: '/', okCodes: [200, 201, 204, 301, 302, 303, 307, 308, 400, 401, 403, 404, 405], pool: [] };
  const gathered = await gatherCustomCandidates(domain, cfg);
  const scan = await scanDomain(domain, { ...spec, pool: gathered.candidates }, rounds, cfg);
  if (!scan.best) {
    return {
      ok: false,
      domain,
      code: 'no-ip',
      message: `${domain} 没找到能稳定连通的 IP（可能是 SNI 级阻断，hosts 救不了）`,
      ranked: scan.ranked.slice(0, 5),
      cert: gathered.cert,
    };
  }
  const confirm = await probeOnce(domain, scan.best.ip, spec, cfg.timeoutMs);
  if (!confirm.ok) {
    return { ok: false, domain, code: 'verify-failed', message: `${domain} 写前复验失败，未写入 hosts`, cert: gathered.cert };
  }
  return {
    ok: true,
    domain,
    entry: { domain, site: CUSTOM_SITE, ip: scan.best.ip, ms: scan.best.avgMs },
    cert: confirm.cert || gathered.cert,
    family: gathered.family,
    code: confirm.code,
  };
}

/** 把单个自定义域名写进托管块，**只动这一个域名**，其它条目原样保留 */
async function applyCustomDomain(cfg, entry) {
  const existing = currentEntries(cfg.hostsPath).filter((row) => row.domain !== entry.domain);
  const state = loadState(cfg);
  // 恢复点：第一次优化时留的那一份，自定义域名也沿用；没有就现在留一份
  let backupPath = state.backupPath ?? null;
  if (!backupPath) backupPath = backupHosts(cfg.hostsPath, cfg.backupDir);
  const snapshot = backupHosts(cfg.hostsPath, cfg.backupDir);
  writeBlock(cfg.hostsPath, [...existing, entry]);
  await flushDns();
  const config = loadUiConfig(cfg);
  const custom = [...config.custom.filter((item) => item.domain !== entry.domain), {
    domain: entry.domain,
    addedAt: new Date().toISOString(),
    spec: { path: '/', okCodes: [200, 301, 302, 401, 403, 404] },
  }];
  writeJson(statePaths(cfg).configFile, { ...config, custom });
  const entries = [...(state.entries ?? []).filter((row) => row.domain !== entry.domain), entry];
  saveState(cfg, {
    ...state,
    phase: 'optimized',
    appliedAt: new Date().toISOString(),
    refreshedAt: new Date().toISOString(),
    backupPath,
    snapshotPath: snapshot,
    entries,
    lastError: null,
  });
  return { backupPath, snapshot };
}

/** 移除一个自定义域名：从 hosts 摘掉 + 从清单删掉 */
async function removeCustomDomain(cfg, domain) {
  const existing = currentEntries(cfg.hostsPath).filter((row) => row.domain !== domain);
  const state = loadState(cfg);
  const snapshot = backupHosts(cfg.hostsPath, cfg.backupDir);
  writeBlock(cfg.hostsPath, existing);
  await flushDns();
  const config = loadUiConfig(cfg);
  writeJson(statePaths(cfg).configFile, { ...config, custom: config.custom.filter((item) => item.domain !== domain) });
  saveState(cfg, { ...state, entries: (state.entries ?? []).filter((row) => row.domain !== domain) });
  return { snapshot };
}

/**
 * 摘掉一条已钉的 IP：hosts、state、备份三处一起动。
 * 与 removeCustomDomain 的差别：它连清单一起删；这里只摘 IP，域名还在扫描清单里，
 * 下次点「更新节点」如果重新扫到，会再钉回来 —— 这正是想要的语义。
 */
async function unpinDomain(cfg, domain) {
  const existing = currentEntries(cfg.hostsPath).filter((row) => row.domain !== domain);
  const state = loadState(cfg);
  const snapshot = backupHosts(cfg.hostsPath, cfg.backupDir);
  writeBlock(cfg.hostsPath, existing);
  await flushDns();
  saveState(cfg, {
    ...state,
    entries: (state.entries ?? []).filter((row) => row.domain !== domain),
    verified: (state.verified ?? []).filter((row) => row.domain !== domain),
  });
  return { snapshot };
}

function loadUiConfig(cfg) {
  const raw = readJson(statePaths(cfg).configFile, {}) || {};
  const placement = PLACEMENTS.includes(raw.buttonPlacement) ? raw.buttonPlacement : 'none';
  const sites = sanitizeSites(raw.sites).length ? sanitizeSites(raw.sites) : sanitizeSites(cfg.sites);
  return { buttonPlacement: placement, sites, custom: sanitizeCustom(raw.custom) };
}

function saveUiConfig(cfg, patch) {
  const next = { ...loadUiConfig(cfg), ...(patch && typeof patch === 'object' ? patch : {}) };
  if (!PLACEMENTS.includes(next.buttonPlacement)) next.buttonPlacement = 'none';
  next.sites = sanitizeSites(next.sites);
  next.custom = sanitizeCustom(next.custom);
  writeJson(statePaths(cfg).configFile, next);
  return next;
}

function loadState(cfg) {
  const raw = readJson(statePaths(cfg).stateFile, null);
  if (!raw || raw.version !== STATE_VERSION) {
    return { version: STATE_VERSION, phase: 'idle' };
  }
  return raw;
}

function saveState(cfg, state) {
  writeJson(statePaths(cfg).stateFile, { ...state, version: STATE_VERSION });
  return state;
}

/** 已经优化过：重新扫描，把最新最优 IP 写回；恢复点始终保留最初那一份。 */
async function refreshNow(cfg, rounds = 3) {
  const state = loadState(cfg);
  const hasBlock = BLOCK_START_RE.test(readHosts(cfg.hostsPath));
  if (state.phase !== 'optimized' && !hasBlock) return optimizeNow(cfg, rounds);

  const before = currentEntries(cfg.hostsPath);
  const wanted = allDomains(cfg);
  const scan = await scanDomainList(wanted, clampInt(rounds, 3, 1, 5), cfg);
  const applied = [];
  for (const row of scan.domains) {
    if (row.best) applied.push({ domain: row.domain, site: siteOf(row.domain, cfg), ip: row.best.ip, ms: row.best.avgMs });
  }
  // 本次没扫的域名（用户取消了那一组，或这轮没找到稳定 IP）必须**原样保留**。
  // 整块覆盖会把它们从 hosts 抹掉，表现为「勾掉一组，那组的优化就没了」。
  const scanned = new Set(scan.domains.map((row) => row.domain));
  const carried = before.filter((row) => !scanned.has(row.domain));
  if (!applied.length && !carried.length) {
    saveState(cfg, { ...state, lastError: '这一轮没有任何域名找到稳定 IP，hosts 保持不动' });
    return { ok: false, code: 'no-ip', message: '这一轮没有任何域名找到稳定 IP，hosts 保持不动' };
  }

  // 恢复点只留最初那一份，绝不用「已优化」的 hosts 覆盖它
  let backupPath = state.backupPath ?? null;
  if (!backupPath) backupPath = backupHosts(cfg.hostsPath, cfg.backupDir);
  // 刷新前再留一个当下快照，写坏了能退回来
  const snapshot = backupHosts(cfg.hostsPath, cfg.backupDir);

  // 没扫到的域名一起写入，否则取消勾选的那组会在刷新时被抹掉
  writeBlock(cfg.hostsPath, [...carried, ...applied]);
  const flush = await flushDns();

  const verified = [];
  for (const entry of applied) {
    const spec = specFor(entry.domain, cfg);
    if (!spec) continue;
    const result = await probeOnce(entry.domain, entry.ip, spec, cfg.timeoutMs);
    verified.push({ domain: entry.domain, ip: entry.ip, ok: result.ok, ms: result.ms });
  }

  // 写后复验没通过的条目必须摘掉：留着死 IP 比不钉更糟（每次请求白等数秒）
  // carried 必须传进去：摘除失败条目时它也会重写 hosts，漏传就等于把没扫的条目删了
  const { kept: keptScanned, verifiedKept, failed } = await dropDeadEntries(cfg, applied, verified, carried);
  const kept = [...carried, ...keptScanned];

  const changed = kept.filter((item) => {
    const old = before.find((prev) => prev.domain === item.domain);
    return !old || old.ip !== item.ip;
  });

  saveState(cfg, {
    phase: 'optimized',
    appliedAt: new Date().toISOString(),
    refreshedAt: new Date().toISOString(),
    backupPath,
    snapshotPath: snapshot,
    entries: kept,
    verified: verifiedKept,
    failed,
  });
  return {
    ok: true,
    phase: 'optimized',
    refreshed: true,
    changed: changed.length,
    entries: kept,
    verified: verifiedKept,
    failed,
    // 这轮没碰的条目数，界面上要能说清「勾掉的那组还在 hosts 里」
    carried: carried.length,
    dropped: applied.length - keptScanned.length,
    backupPath,
    snapshot,
    flush,
  };
}

/** 扫描 + 写入 hosts，并把「优化前」的整份 hosts 留作恢复点。 */
async function optimizeNow(cfg, rounds = 3) {
  const state = loadState(cfg);
  if (state.phase === 'optimized') {
    return { ok: true, already: true, phase: 'optimized', entries: state.entries ?? [] };
  }

  const scan = await scanDomainList(allDomains(cfg), clampInt(rounds, 3, 1, 5), cfg);
  const applied = [];
  for (const row of scan.domains) {
    if (row.best) applied.push({ domain: row.domain, site: siteOf(row.domain, cfg), ip: row.best.ip, ms: row.best.avgMs });
  }
  if (!applied.length) {
    saveState(cfg, { ...state, lastError: '没有任何域名找到稳定 IP，hosts 未改动' });
    return { ok: false, code: 'no-ip', message: '没有任何域名找到稳定 IP，hosts 未改动' };
  }

  const backupPath = backupHosts(cfg.hostsPath, cfg.backupDir);
  writeBlock(cfg.hostsPath, applied);
  const flush = await flushDns();

  const verified = [];
  for (const entry of applied) {
    const spec = specFor(entry.domain, cfg);
    if (!spec) continue;
    const result = await probeOnce(entry.domain, entry.ip, spec, cfg.timeoutMs);
    verified.push({ domain: entry.domain, ip: entry.ip, ok: result.ok, ms: result.ms });
  }

  // 写后复验没通过的条目必须摘掉：留着死 IP 比不钉更糟（每次请求白等数秒）
  // optimizeNow 是全量扫描，没有 carried（carried 只在 refreshNow 里存在）
  const { kept, verifiedKept, failed } = await dropDeadEntries(cfg, applied, verified);

  saveState(cfg, {
    phase: 'optimized',
    appliedAt: new Date().toISOString(),
    backupPath,
    entries: kept,
    verified: verifiedKept,
    failed,
  });
  return {
    ok: true,
    phase: 'optimized',
    entries: kept,
    verified: verifiedKept,
    failed,
    // carried 是 refreshNow 的局部量；optimizeNow 扫全量，返回 0
    carried: 0,
    dropped: applied.length - kept.length,
    backupPath,
    flush,
  };
}

/**
 * 写后复验失败的条目：先各重试一次（6 秒超时常常只是抖了一下），还不过才从 hosts 摘掉。
 * 摘掉比留死 IP 好，但一次抖动就摘掉一个能用的入口，也让「更新节点」显得很没用。
 */
async function dropDeadEntries(cfg, applied, verified, carried = []) {
  for (const row of verified) {
    if (row.ok) continue;
    // 自定义域名也要复验，不能因为没有内置规格就跳过（否则死 IP 会留在 hosts 里）
    const spec = specFor(row.domain, cfg) ?? { path: '/', okCodes: [200, 301, 302, 401, 403, 404] };
    const retry = await probeOnce(row.domain, row.ip, spec, cfg.timeoutMs);
    if (retry.ok) {
      row.ok = true;
      row.ms = retry.ms;
      row.retried = true;
    }
  }
  const dead = verified.filter((row) => !row.ok);
  const deadKeys = new Set(dead.map((row) => `${row.domain}|${row.ip}`));
  const kept = dead.length ? applied.filter((entry) => !deadKeys.has(`${entry.domain}|${entry.ip}`)) : applied;
  if (dead.length) {
    // carried 是本轮没扫、要原样保留的条目；漏掉它们就等于把取消勾选的那组删了
    writeBlock(cfg.hostsPath, [...carried, ...kept]);
    await flushDns();
  }
  const keptKeys = new Set(kept.map((entry) => `${entry.domain}|${entry.ip}`));
  return {
    kept,
    verifiedKept: verified.filter((row) => keptKeys.has(`${row.domain}|${row.ip}`)),
    failed: dead.map(({ domain, ip, ms }) => ({ domain, ip, ms })),
  };
}

/** 把 hosts 还原到最近一次「优化前」的快照。 */
async function restoreNow(cfg) {
  const state = loadState(cfg);
  // hosts 里已经有托管块（比如是工具 github_node_apply 写的、或状态文件丢过），
  // 那也算「优化过」——否则点恢复会空转，块却一直留在 hosts 里。
  const hasBlock = BLOCK_START_RE.test(readHosts(cfg.hostsPath));
  if (state.phase !== 'optimized' && !hasBlock) {
    return { ok: true, noop: true, phase: 'idle', message: '当前没有优化过，hosts 未改动' };
  }

  if (state.backupPath && existsSync(state.backupPath)) {
    copyFileSync(state.backupPath, cfg.hostsPath);
    await flushDns();
    saveState(cfg, {
      phase: 'idle',
      restoredAt: new Date().toISOString(),
      restoredFrom: state.backupPath,
      entries: [],
    });
    return { ok: true, mode: 'full-restore', phase: 'idle', restoredFrom: state.backupPath };
  }

  // 备份丢了（或压根不是这个插件优化的）：退而求其次，至少把托管块摘干净
  const original = readHosts(cfg.hostsPath);
  writeFileSync(cfg.hostsPath, `${original.replace(BLOCK_RE, '').replace(/\s+$/, '')}\r\n`, 'utf8');
  await flushDns();
  saveState(cfg, {
    phase: 'idle',
    restoredAt: new Date().toISOString(),
    mode: 'block-removed',
    entries: [],
  });
  return { ok: true, mode: 'block-removed', phase: 'idle' };
}

function statusPayload(cfg) {
  const state = loadState(cfg);
  // 工具通道写过托管块但没写状态文件时，按钮要显示成「恢复」，不能装作没事
  const hasBlock = BLOCK_START_RE.test(readHosts(cfg.hostsPath));
  const entries = state.entries ?? [];
  let current = entries;
  if (!current.length && hasBlock) {
    // 从 hosts 读回的条目没有 site 字段，按清单补上，否则前端分组全靠猜
    current = currentEntries(cfg.hostsPath).map((row) => ({ ...row, site: siteOf(row.domain, cfg) }));
  }
  return {
    ok: true,
    phase: bridgeInflight ? 'optimizing' : state.phase === 'optimized' || hasBlock ? 'optimized' : 'idle',
    hostsPath: cfg.hostsPath,
    entries: current,
    appliedAt: state.appliedAt ?? null,
    verified: state.verified ?? [],
    // 写的时候验过、但没通过（已被从 hosts 摘掉）——界面上要能看见是哪几个
    failed: state.failed ?? [],
    backupPath: state.backupPath ?? null,
    lastError: state.lastError ?? null,
    sites: [
      // 带上完整域名清单：界面要把「这组有哪些、哪几个没钉上」都列出来，
      // 只给条数的话未命中的域名在前端无从得知
      ...Object.entries(SITES).map(([id, site]) => ({
        id,
        label: site.label,
        domains: site.domains.length,
        list: site.domains,
      })),
      // 自定义网址这一组：只有用户真的加过才出现，避免空组占位
      ...(customDomains(cfg).length
        ? [{ id: CUSTOM_SITE, label: '自定义', domains: customDomains(cfg).length, list: customDomains(cfg).map((x) => x.domain) }]
        : []),
    ],
    activeSites: activeSites(cfg),
    config: loadUiConfig(cfg),
    placements: PLACEMENTS,
  };
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) finish(undefined);
    });
    req.on('end', () => {
      if (!raw.trim()) return finish({});
      try {
        finish(JSON.parse(raw));
      } catch {
        finish(undefined);
      }
    });
    req.on('error', () => finish(undefined));
  });
}

function bridgeRoutes(cfg) {
  return [
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/status`,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'POST') return sendJson(res, 405, { ok: false });
        sendJson(res, 200, statusPayload(cfg));
      },
    },
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/optimize`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: 'POST only' });
        if (bridgeInflight) return sendJson(res, 200, { ok: true, started: false, phase: 'optimizing' });
        const body = await readBody(req);
        const rounds = clampInt(body?.rounds, 3, 1, 5);
        // 没显式传 sites 时用界面上保存的勾选（否则勾掉某组，点按钮照样全扫）
        const sites = sanitizeSites(body?.sites).length ? sanitizeSites(body.sites) : loadUiConfig(cfg).sites;
        bridgeInflight = optimizeNow(sites.length ? { ...cfg, sites } : cfg, rounds)
          .catch((error) => {
            saveState(cfg, { ...loadState(cfg), lastError: error?.message || String(error) });
            return { ok: false, message: error?.message || String(error) };
          })
          .finally(() => {
            bridgeInflight = null;
          });
        sendJson(res, 200, { ok: true, started: true, phase: 'optimizing' });
      },
    },
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/refresh`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: 'POST only' });
        if (bridgeInflight) return sendJson(res, 200, { ok: true, started: false, phase: 'optimizing' });
        const body = await readBody(req);
        const rounds = clampInt(body?.rounds, 3, 1, 5);
        const sites = sanitizeSites(body?.sites).length ? sanitizeSites(body.sites) : loadUiConfig(cfg).sites;
        bridgeInflight = refreshNow(sites.length ? { ...cfg, sites } : cfg, rounds)
          .catch((error) => {
            saveState(cfg, { ...loadState(cfg), lastError: error?.message || String(error) });
            return { ok: false, message: error?.message || String(error) };
          })
          .finally(() => {
            bridgeInflight = null;
          });
        sendJson(res, 200, { ok: true, started: true, phase: 'optimizing', refresh: true });
      },
    },
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/restore`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: 'POST only' });
        try {
          sendJson(res, 200, await restoreNow(cfg));
        } catch (error) {
          sendJson(res, 500, { ok: false, message: error?.message || String(error) });
        }
      },
    },
    {
      kind: 'exact',
      // 自定义网址：输入网址 → 自动识别 CDN → 选最优 IP → 只钉这一个域名
      path: `${BRIDGE_PREFIX}/custom/add`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: 'POST only' });
        if (bridgeInflight) return sendJson(res, 200, { ok: false, code: 'busy', message: '正在优化中，等这一轮结束再加' });
        const body = await readBody(req);
        const parsed = parseCustomUrl(body?.url);
        if (parsed.error) return sendJson(res, 200, { ok: false, code: 'bad-url', message: parsed.error });
        const rounds = clampInt(body?.rounds, 2, 1, 5);
        try {
          const found = await resolveCustomDomain(parsed.domain, rounds, cfg);
          if (!found.ok) return sendJson(res, 200, found);
          const written = await applyCustomDomain(cfg, found.entry);
          sendJson(res, 200, { ...found, ...written, config: loadUiConfig(cfg) });
        } catch (error) {
          // 没权限写 hosts 时要明说，别假装成功
          sendJson(res, 200, { ok: false, code: error?.code || 'error', message: error?.message || String(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/custom/remove`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: 'POST only' });
        const body = await readBody(req);
        const domain = String(body?.domain ?? '').toLowerCase();
        if (!domain) return sendJson(res, 200, { ok: false, message: '缺少 domain' });
        try {
          const written = await removeCustomDomain(cfg, domain);
          sendJson(res, 200, { ok: true, domain, ...written, config: loadUiConfig(cfg) });
        } catch (error) {
          sendJson(res, 200, { ok: false, code: error?.code || 'error', message: error?.message || String(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/pin/remove`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: 'POST only' });
        const body = await readBody(req);
        const domain = String(body?.domain ?? '').toLowerCase();
        if (!domain) return sendJson(res, 200, { ok: false, message: '缺少 domain' });
        try {
          const written = await unpinDomain(cfg, domain);
          sendJson(res, 200, { ok: true, domain, ...written });
        } catch (error) {
          sendJson(res, 200, { ok: false, code: error?.code || 'error', message: error?.message || String(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/config`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: 'POST only' });
        const body = await readBody(req);
        if (body === undefined) return sendJson(res, 400, { ok: false, message: 'malformed JSON body' });
        try {
          sendJson(res, 200, { ok: true, config: saveUiConfig(cfg, body) });
        } catch (error) {
          sendJson(res, 500, { ok: false, message: error?.message || String(error) });
        }
      },
    },
  ];
}

/* ------------------------------------------------------------------ *
 * 插件入口
 * ------------------------------------------------------------------ */
export function apply(ctx, rawConfig = {}) {
  const cfg = normalizeConfig(rawConfig);

  // bridge：给浏览器里的按钮用（状态查询 / 一键优化 / 一键恢复 / 按钮位置配置）
  ctx.inject(['webServer'], (sctx) => {
    sctx.effect(() => {
      const server = sctx.get('webServer');
      const disposers = bridgeRoutes(cfg).map((route) => server.register(route));
      return () => {
        for (const dispose of disposers) {
          try {
            dispose?.();
          } catch {
            /* 卸载失败不影响宿主退出 */
          }
        }
      };
    }, 'github-optimizer: bridge routes');
  });

  // 工具版恢复：按钮之外，agent 也能把 hosts 放回去
  ctx.inject(['tools'], (sctx) => {
    sctx.tools.register(
      defineTool({
        name: 'github_node_restore',
        description:
          '把 hosts 还原到上一次 github_node_apply / 一键优化之前的整份快照（备份文件回写 + 刷新 DNS）。' +
          '没有优化过时什么都不改，返回 noop。',
        parameters: {},
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean' },
              phase: { type: 'string' },
              mode: { type: 'string' },
              restoredFrom: { type: 'string' },
              message: { type: 'string' },
            },
          },
          render(args, value) {
            const v = value ?? args;
            if (!v.ok) return [{ type: 'text', text: `恢复失败：${v.message ?? '未知错误'}` }];
            if (v.mode === undefined) return [{ type: 'text', text: `未做改动：${v.message ?? '当前没有优化过'}` }];
            return [
              {
                type: 'text',
                text:
                  v.mode === 'full-restore'
                    ? `hosts 已还原为优化前的快照：${v.restoredFrom ?? ''}`
                    : '备份文件已丢失，只摘除了托管块（用户自己的条目未受影响）',
              },
            ];
          },
        },
        async execute() {
          const result = await restoreNow(cfg);
          return {
            ok: result.ok !== false,
            phase: result.phase ?? 'idle',
            ...(result.mode ? { mode: result.mode } : {}),
            ...(result.restoredFrom ? { restoredFrom: result.restoredFrom } : {}),
            ...(result.message ? { message: result.message } : {}),
          };
        },
      }),
    );
  });

  ctx.inject(['tools'], (sctx) => {
    sctx.tools.register(
      defineTool({
        name: 'github_node_scan',
        description:
          '扫描站点各域名（GitHub：github.com/api/codeload/assets/raw/objects/avatars/live/collector；PokéCatch：主站/静态/Netlify/Supabase）的候选 IP，' +
          '按「严格 TLS 证书校验 + 该域名正常状态码」逐 IP 多轮探测并排序，返回每个域名最稳的 IP。只读，不改任何文件。',
        parameters: {
          domains: {
            type: 'array',
            description: '要扫描的域名；留空用默认 10 个域名',
            items: { type: 'string' },
          },
          sites: {
            type: 'array',
            description: "站点分组，可选 'github' / 'pokecatch'；留空=全部",
            items: { type: 'string' },
          },
          rounds: {
            type: 'number',
            description: '每个 IP 探测轮数，1-5，默认 2；轮数越多越能识别间歇性黑洞窗口',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              domains: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    domain: { type: 'string' },
                    rounds: { type: 'number' },
                    candidates: { type: 'number' },
                    best: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        ip: { type: 'string' },
                        pass: { type: 'number' },
                        avgMs: { type: 'number' },
                        cert: { type: 'string' },
                        codes: { type: 'array', items: { type: 'string' } },
                      },
                    },
                    ranked: {
                      type: 'array',
                      items: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                          ip: { type: 'string' },
                          pass: { type: 'number' },
                          avgMs: { type: 'number' },
                          cert: { type: 'string' },
                          codes: { type: 'array', items: { type: 'string' } },
                          errors: { type: 'array', items: { type: 'string' } },
                        },
                      },
                    },
                  },
                },
              },
              unknown: { type: 'array', items: { type: 'string' } },
            },
          },
          render: fmtScan,
        },
        async execute(args = {}) {
          const rounds = clampInt(args.rounds, 2, 1, 5);
          const pickedSites =
            Array.isArray(args.sites) && args.sites.length ? args.sites : cfg.sites;
          const domains =
            Array.isArray(args.domains) && args.domains.length
              ? args.domains
              : activeDomains({ ...cfg, sites: pickedSites });
          return scanDomains(domains, rounds, cfg);
        },
      }),
    );

    sctx.tools.register(
      defineTool({
        name: 'github_node_apply',
        description:
          '把站点各域名（GitHub / PokéCatch）的优选 IP 写入 hosts（托管块，自动备份原文件、刷新 DNS 缓存、写后复验）。' +
          '不传 entries 时先扫描再自动选每个域名最稳的 IP。一个域名只写一条，避免客户端在死 IP 上轮换白等。',
        parameters: {
          entries: {
            type: 'array',
            description: '手工指定要写入的条目；留空则自动扫描选优',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                domain: { type: 'string' },
                ip: { type: 'string' },
              },
              required: ['domain', 'ip'],
            },
          },
          domains: {
            type: 'array',
            description: '自动扫描时限定域名，留空用默认集合',
            items: { type: 'string' },
          },
          sites: {
            type: 'array',
            description: "站点分组，可选 'github' / 'pokecatch'；留空=全部",
            items: { type: 'string' },
          },
          rounds: { type: 'number', description: '自动扫描时每个 IP 的探测轮数，默认 3' },
          dryRun: { type: 'boolean', description: '只出结果不写入，用于预览' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              dryRun: { type: 'boolean' },
              hostsPath: { type: 'string' },
              backupPath: { type: 'string' },
              applied: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    domain: { type: 'string' },
                    site: { type: 'string' },
                    ip: { type: 'string' },
                    ms: { type: 'number' },
                  },
                },
              },
              failed: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    domain: { type: 'string' },
                    reason: { type: 'string' },
                  },
                },
              },
              verified: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    domain: { type: 'string' },
                    ip: { type: 'string' },
                    ok: { type: 'boolean' },
                    ms: { type: 'number' },
                  },
                },
              },
              flush: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  ok: { type: 'boolean' },
                },
              },
            },
          },
          render: fmtApply,
        },
        async execute(args = {}) {
          const dryRun = args.dryRun === true;
          const applied = [];
          const failed = [];

          if (Array.isArray(args.entries) && args.entries.length) {
            for (const entry of args.entries) {
              const domain = String(entry.domain || '').trim();
              const ip = String(entry.ip || '').trim();
              const spec = specFor(domain, cfg);
              if (!spec) {
                failed.push({ domain, reason: '未知域名（内置清单和用户自定义网址里都没有）' });
                continue;
              }
              const result = await probeOnce(domain, ip, spec, cfg.timeoutMs);
              if (!result.ok) {
                failed.push({ domain, reason: result.error || `状态码 ${result.code}` });
                continue;
              }
              applied.push({ domain, site: siteOf(domain, cfg), ip, ms: result.ms });
            }
          } else {
            const rounds = clampInt(args.rounds, 3, 1, 5);
            const pickedSites =
              Array.isArray(args.sites) && args.sites.length ? args.sites : cfg.sites;
            const domains =
              Array.isArray(args.domains) && args.domains.length
                ? args.domains
                : activeDomains({ ...cfg, sites: pickedSites });
            const scan = await scanDomains(domains, rounds, cfg);
            for (const row of scan.domains) {
              if (row.best) applied.push({ domain: row.domain, site: siteOf(row.domain, cfg), ip: row.best.ip, ms: row.best.avgMs });
              else failed.push({ domain: row.domain, reason: `无 ${rounds}/${rounds} 稳定的 IP` });
            }
          }

          const payload = {
            dryRun,
            hostsPath: cfg.hostsPath,
            applied,
            failed,
          };
          if (dryRun || !applied.length) return payload;

          let backupPath;
          try {
            backupPath = backupHosts(cfg.hostsPath, cfg.backupDir);
            writeBlock(cfg.hostsPath, applied);
          } catch (error) {
            return { ...payload, failed: [...failed, { domain: '*', reason: `写 hosts 失败：${error.code || error.message}（需要管理员权限）` }] };
          }

          const flush = await flushDns();
          // 写后复验：用刚写入的 IP 再打一次，确认不是写进去就死
          const verified = [];
          for (const entry of applied) {
            const spec = specFor(entry.domain, cfg) ?? { path: '/', okCodes: [200, 301, 302, 401, 403, 404] };
            const result = await probeOnce(entry.domain, entry.ip, spec, cfg.timeoutMs);
            verified.push({ domain: entry.domain, ip: entry.ip, ok: result.ok, ms: result.ms });
          }

          return { ...payload, backupPath, flush, verified };
        },
      }),
    );

    sctx.tools.register(
      defineTool({
        name: 'github_node_status',
        description: '读取 hosts 里由 dsh-github-optimizer 托管的 GitHub 条目（只读）。',
        parameters: {},
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              hostsPath: { type: 'string' },
              entries: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    domain: { type: 'string' },
                    ip: { type: 'string' },
                  },
                },
              },
            },
          },
          render: fmtStatus,
        },
        async execute() {
          return {
            hostsPath: cfg.hostsPath,
            entries: currentEntries(cfg.hostsPath).map(({ domain, ip }) => ({ domain, ip })),
          };
        },
      }),
    );
  });
}

/** 只给测试用：把内部表暴露出来，避免测试复制一份常量导致漂移 */
export const __testing = {
  parseCustomUrl,
  sanitizeCustom,
  specFor,
  allDomains,
  customDomains,
  scanDomainList,
  resolveCustomDomain,
  applyCustomDomain,
  removeCustomDomain,
  dropDeadEntries, SITES, DOMAINS, CF_POOL, siteOf, activeSites, activeDomains, sanitizeSites, normalizeConfig, optimizeNow, refreshNow, restoreNow, statusPayload };

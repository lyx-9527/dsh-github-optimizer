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
import { resolve4 } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { existsSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
const DOMAINS = {
  'github.com': {
    path: '/',
    okCodes: [200],
    pool: [...azure(4), ...azure(3), '20.205.243.166', '20.247.166.64', '20.6.7.17', '57.155.223.240'],
  },
  'www.github.com': {
    path: '/',
    okCodes: [200],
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

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */
function normalizeConfig(raw = {}) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return {
    backupDir: raw.backupDir || join(home, 'gh-optimizer', 'backups'),
    hostsPath: raw.hostsPath || HOSTS_PATH,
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

  const best = ranked.find((row) => row.pass === rounds) ?? null;
  return { domain, rounds, candidates: candidates.length, ranked, best };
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
    if (process.platform !== 'win32') return resolve({ ok: false, note: 'non-windows' });
    execFile('ipconfig', ['/flushdns'], { windowsHide: true }, (error, stdout) => {
      resolve({ ok: !error, output: (stdout || '').trim().split(/\r?\n/).slice(-2).join(' | ') });
    });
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
  if (v.flush?.output) lines2.push(`DNS 缓存：${v.flush.output}`);
  if (v.failed?.length) lines2.push(`未采纳：${v.failed.map((f) => `${f.domain}(${f.reason})`).join(', ')}`);
  if (v.verified?.length) {
    lines2.push('写后复验：');
    for (const v of v.verified) lines2.push(`  ${v.domain} ${v.ip} -> ${v.ok ? 'OK' : 'FAIL'}${v.ms != null ? ` ${v.ms}ms` : ''}`);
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
 * 插件入口
 * ------------------------------------------------------------------ */
export function apply(ctx, rawConfig = {}) {
  const cfg = normalizeConfig(rawConfig);

  ctx.inject(['tools'], (sctx) => {
    sctx.tools.register(
      defineTool({
        name: 'github_node_scan',
        description:
          '扫描 GitHub 各域名（github.com / api / codeload / assets / raw / objects / avatars / live / collector）的候选 IP，' +
          '按「严格 TLS 证书校验 + 该域名正常状态码」逐 IP 多轮探测并排序，返回每个域名最稳的 IP。只读，不改任何文件。',
        parameters: {
          domains: {
            type: 'array',
            description: '要扫描的域名；留空用默认 10 个域名',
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
          const domains = Array.isArray(args.domains) && args.domains.length ? args.domains : DEFAULT_DOMAINS;
          return scanDomains(domains, rounds, cfg);
        },
      }),
    );

    sctx.tools.register(
      defineTool({
        name: 'github_node_apply',
        description:
          '把 GitHub 各域名的优选 IP 写入 hosts（托管块，自动备份原文件、刷新 DNS 缓存、写后复验）。' +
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
                  output: { type: 'string' },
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
              const spec = DOMAINS[domain];
              if (!spec) {
                failed.push({ domain, reason: '未知域名' });
                continue;
              }
              const result = await probeOnce(domain, ip, spec, cfg.timeoutMs);
              if (!result.ok) {
                failed.push({ domain, reason: result.error || `状态码 ${result.code}` });
                continue;
              }
              applied.push({ domain, ip, ms: result.ms });
            }
          } else {
            const rounds = clampInt(args.rounds, 3, 1, 5);
            const domains = Array.isArray(args.domains) && args.domains.length ? args.domains : DEFAULT_DOMAINS;
            const scan = await scanDomains(domains, rounds, cfg);
            for (const row of scan.domains) {
              if (row.best) applied.push({ domain: row.domain, ip: row.best.ip, ms: row.best.avgMs });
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
            const spec = DOMAINS[entry.domain];
            if (!spec) continue;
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
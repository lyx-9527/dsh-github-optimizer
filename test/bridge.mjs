/**
 * bridge 测试：不启动 DSH，用假 ctx 把 webServer 路由和 tools 抓下来，
 * 再用假 req/res 走一遍「状态 → 选位置 → 一键优化 → 一键恢复」。
 *
 * 跑：node test/bridge.mjs
 * 全程只碰临时目录，不写真实 hosts。
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const root = dirname(pathToFileURL(process.argv[1] ?? '.').pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const pluginRoot = join(root, '..');

const work = join(tmpdir(), `dgho-bridge-${Date.now()}`);
const hostsFile = join(work, 'hosts');
mkdirSync(work, { recursive: true });
writeFileSync(
  hostsFile,
  ['# 用户自己的条目', '127.0.0.1 pokebonk.com', '::1 localhost', ''].join('\r\n'),
  'utf8',
);

const { apply } = await import(pathToFileURL(join(pluginRoot, 'lib', 'index.js')).href);

const routes = new Map();
const tools = [];
const effects = [];
const fakeCtx = {
  inject(services, fn) {
    const bag = {
      get(name) {
        if (name === 'webServer') {
          return {
            register(route) {
              routes.set(route.path, route);
              return () => routes.delete(route.path);
            },
          };
        }
        return undefined;
      },
      tools: { register(def) { tools.push(def); } },
      effect(fn2, label) { effects.push({ label, dispose: fn2() }); },
    };
    fn(bag);
  },
  effect(fn2, label) { effects.push({ label, dispose: fn2() }); },
  logger: { info() {}, warn() {}, error() {} },
};

apply(fakeCtx, {
  hostsPath: hostsFile,
  backupDir: join(work, 'backups'),
  stateDir: join(work, 'state'),
  timeoutMs: 900,
  concurrency: 8,
});

const PREFIX = '/api/dsh-github-optimizer';
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  —  ${detail}` : ''}`);
}

function call(method, endpoint, body) {
  const route = routes.get(`${PREFIX}/${endpoint}`);
  if (!route) throw new Error(`路由不存在: ${endpoint}`);
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    // 宿主按 req.on('data'/'end') 收 body，这里用真 EventEmitter 模拟流
    const req = new EventEmitter();
    req.method = method;
    req.url = route.path;
    req.headers = { 'content-type': 'application/json' };
    setImmediate(() => {
      if (payload) req.emit('data', Buffer.from(payload));
      req.emit('end');
    });
    const res = {
      statusCode: 200,
      headers: {},
      writeHead(code, headers2) {
        this.statusCode = code;
        Object.assign(this.headers, headers2 ?? {});
      },
      end(chunk) {
        clearTimeout(timer);
        try {
          resolve({ status: this.statusCode, body: chunk ? JSON.parse(chunk.toString()) : null });
        } catch (cause) {
          reject(new Error(`响应不是 JSON：${String(chunk).slice(0, 120)} (${cause.message})`));
        }
      },
    };
    const timer = setTimeout(() => reject(new Error(`超时: ${endpoint}`)), 20000);
    Promise.resolve(route.handler(req, res)).catch(reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1) 路由与工具都注册上了
check('八条 bridge 路由（含自定义网址与单条摘除）', routes.size === 8, [...routes.keys()].join(', '));
check('自定义网址路由已注册', routes.has(`${PREFIX}/custom/add`) && routes.has(`${PREFIX}/custom/remove`), 'custom/add + custom/remove');
check('多出 github_node_restore 工具', tools.some((t) => t.name === 'github_node_restore'));
check('工具总数 4', tools.length === 4, tools.map((t) => t.name).join(', '));

// 2) 初始状态
let r = await call('GET', 'status');
check('初始 status', r.status === 200 && r.body.ok, `phase=${r.body?.phase}`);
check('初始未优化', r.body.phase === 'idle', r.body.phase);
check('默认按钮位置 none', r.body.config?.buttonPlacement === 'none', r.body.config?.buttonPlacement);
check('五种位置都给前端', Array.isArray(r.body.placements) && r.body.placements.length === 5, r.body.placements?.length);

// 3) 切换按钮位置并持久化
r = await call('POST', 'config', { buttonPlacement: 'floating' });
check('保存位置 floating', r.body?.ok === true && r.body.phase !== 'optimizing');
r = await call('GET', 'status');
check('位置已持久化', r.body.config.buttonPlacement === 'floating', r.body.config.buttonPlacement);
const badPlacement = await call('POST', 'config', { buttonPlacement: 'nowhere' });
check('非法位置回落默认', badPlacement.body?.ok === true);

// 4) 没优化过时点「恢复」= 不改任何东西
const before = readFileSync(hostsFile, 'utf8');
r = await call('POST', 'restore', {});
check('空转恢复', r.body?.ok === true && r.body.mode === undefined, `mode=${r.body?.mode}`);
check('hosts 未被改动', readFileSync(hostsFile, 'utf8') === before);

// 5) 一键优化：立刻返回 started，后台跑；等到终态
r = await call('POST', 'optimize', { rounds: 1, sites: ['github'] });
check('optimize 立即返回', r.body?.ok === true && (r.body.started === true || r.body.already === true), JSON.stringify(r.body).slice(0, 120));
const t0 = Date.now();
let terminal = null;
while (Date.now() - t0 < 240000) {
  await sleep(1500);
  const s = await call('GET', 'status');
  if (s.body.phase !== 'optimizing') {
    terminal = s.body;
    break;
  }
}
check('优化跑到终态', terminal !== null, terminal ? `phase=${terminal.phase}` : '240s 内没结束');
if (terminal) {
  console.log(`      终态: phase=${terminal.phase} entries=${terminal.entries?.length ?? 0} lastError=${terminal.lastError ?? '-'}`);
  if (terminal.phase === 'optimized') {
    const hosts = readFileSync(hostsFile, 'utf8');
    check('托管块已写入', hosts.includes('>>> dsh-github-optimizer >>>'));
    check('用户原条目保留', hosts.includes('127.0.0.1 pokebonk.com'));
    check('备份存在', !!terminal.backupPath && existsSync(terminal.backupPath), terminal.backupPath);

    // 5.5) 已优化态再点「更新节点」：重写块、换新快照、最初恢复点不动
    {
      const origBackup = JSON.parse(readFileSync(join(work, 'state', 'state.json'), 'utf8')).backupPath;
      const rr = await call('POST', 'refresh', { rounds: 1, sites: ['github'] });
      check('refresh 已启动', rr.body?.ok === true, JSON.stringify(rr.body).slice(0, 100));
      const tStart = Date.now();
      while (Date.now() - tStart < 240000) {
        await sleep(1500);
        const st = await call('GET', 'status');
        if (st.body.phase !== 'optimizing') break;
      }
      const stFile = JSON.parse(readFileSync(join(work, 'state', 'state.json'), 'utf8'));
      const hosts2 = readFileSync(hostsFile, 'utf8');
      check('refresh 后回到优化态', stFile.phase === 'optimized', stFile.phase);
      check('refresh 留下新快照', Boolean(stFile.snapshotPath) && existsSync(stFile.snapshotPath));
      check('refresh 没换掉最初恢复点', stFile.backupPath === origBackup, `${stFile.backupPath} vs ${origBackup}`);
      check('refresh 后托管块还在', hosts2.includes('>>> dsh-github-optimizer >>>'));
      check('refresh 后用户条目还在', hosts2.includes('127.0.0.1 pokebonk.com'));
    }

    // 6) 再点一下：恢复
    r = await call('POST', 'restore', {});
    check('恢复返回 ok', r.body?.ok === true, `mode=${r.body?.mode}`);
    const after = readFileSync(hostsFile, 'utf8');
    check('hosts 回到优化前', after === before);
    const s2 = await call('GET', 'status');
    check('状态回到 idle', s2.body.phase === 'idle', s2.body.phase);
  } else {
    console.log('      本次探测无可用 IP（网络原因），跳过写 hosts / 恢复两段');
  }
}

// 7) 状态文件丢失、但 hosts 里还留着托管块（工具通道写的那种）：
//    按钮必须显示「恢复」，点了要把块摘干净、用户条目不动
const baseline = readFileSync(hostsFile, 'utf8');
writeFileSync(
  hostsFile,
  `${baseline.replace(/\s+$/, '')}\r\n# >>> dsh-github-optimizer >>>\r\n140.82.121.4 github.com\r\n# <<< dsh-github-optimizer <<<\r\n`,
  'utf8',
);

// 造一个「状态文件说 idle」的现场
writeFileSync(join(work, 'state', 'state.json'), JSON.stringify({ version: 1, phase: 'idle' }), 'utf8');
let s3 = await call('GET', 'status');
check('块在就算已优化', s3.body.phase === 'optimized', s3.body.phase);
check('从块里读回条目', s3.body.entries.length === 1 && s3.body.entries[0].domain === 'github.com', JSON.stringify(s3.body.entries));
r = await call('POST', 'restore', {});
check('无备份也能恢复', r.body?.ok === true && r.body.mode === 'block-removed', `mode=${r.body?.mode}`);
const cleaned = readFileSync(hostsFile, 'utf8');
check('托管块已摘除', !cleaned.includes('dsh-github-optimizer'));
check('用户条目还在', cleaned.includes('127.0.0.1 pokebonk.com'));
s3 = await call('GET', 'status');
check('恢复后回到 idle', s3.body.phase === 'idle', s3.body.phase);

// 卸载不留垃圾
for (const e of effects) {
  try {
    e.dispose?.();
  } catch {
    /* ignore */
  }
}
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
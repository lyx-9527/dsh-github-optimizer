/**
 * 「取消勾选某组」是本次最容易出错、且会动 hosts 的路径，必须钉成契约：
 *   1. 取消勾选的那组，已钉的 IP 不能被抹掉
 *   2. 复验失败要摘条目时，也不能顺带把没扫的条目删掉
 *   3. 勾选状态能存下来，且 custom 这组不会被 sanitizeSites 滤掉
 * 全部用桩替换网络与 hosts，不碰真实系统。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __testing as T } from '../lib/index.js';

let n = 0;
const ok = (name, fn) => { fn(); n += 1; console.log('PASS ', name); };

ok('sanitizeSites 保留 custom 组', () => {
  assert.deepEqual(T.sanitizeSites(['github', 'custom', 'nonsense']), ['github', 'custom']);
});

ok('取消 custom 后不再参与扫描', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dgho-sites-'));
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'config.json'), JSON.stringify({
    sites: ['github'],
    custom: [{ domain: 'mycdn.example.com', spec: { path: '/', okCodes: [200] } }],
  }));
  const cfg = T.normalizeConfig({ stateDir, sites: ['github'] });
  assert.ok(!T.activeDomains(cfg).includes('mycdn.example.com'));
  assert.ok(T.customDomains(cfg).length === 1, '清单还在，只是不扫');
  // 勾选回来后要重新参与
  const on = T.normalizeConfig({ stateDir, sites: ['github', 'custom'] });
  assert.ok(T.activeDomains(on).includes('mycdn.example.com'));
});

ok('activeSites 不会因为只勾了 custom 就回落成全选', () => {
  const cfg = T.normalizeConfig({ sites: ['custom'] });
  assert.deepEqual(T.activeSites(cfg), ['custom']);
  assert.deepEqual(T.activeDomains(cfg), [], '没加自定义网址时这组是空的，不该退化成扫全部');
});

// dropDeadEntries 的保留语义：给一批 applied + 一批 carried，
// 让一个条目复验失败，确认 carried 原样写回。
{
  const dir = mkdtempSync(join(tmpdir(), 'dgho-drop-'));
  const hostsFile = join(dir, 'hosts');
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ sites: ['github'], custom: [] }));
  const carried = [{ domain: 'registry.npmjs.org', ip: '104.16.0.7' }];
  const applied = [{ domain: 'github.com', ip: '203.0.113.1', site: 'github' }]; // TEST-NET-3，不可路由
  // 预先把两组都写进 hosts，模拟「上一次优化已经钉了两组」
  writeFileSync(hostsFile, [
    '# >>> dsh-github-optimizer >>>',
    '104.16.0.7\tregistry.npmjs.org',
    '203.0.113.1\tgithub.com',
    '# <<< dsh-github-optimizer <<<',
    '',
  ].join('\r\n'));
  // timeoutMs 会被 normalizeConfig 钳到 1000 下限，故意给 1 是没用的。
  // 用一个不可路由地址，重试必然失败，从而走「摘掉」分支。
  const cfg = T.normalizeConfig({ hostsPath: hostsFile, stateDir, backupDir: join(dir, 'bak'), timeoutMs: 1000 });
  // verified 里 github.com 是失败的：会触发 probeOnce 重试
  const verified = [{ domain: 'github.com', ip: '203.0.113.1', ok: false, ms: 1 }];
  const result = await T.dropDeadEntries(cfg, applied, verified, carried);
  const text = readFileSync(hostsFile, 'utf8');
  assert.ok(text.includes('104.16.0.7\tregistry.npmjs.org'), '没扫的条目被保留了');
  assert.ok(!text.includes('203.0.113.1\tgithub.com'), '复验失败的条目被摘掉');
  assert.equal(result.kept.length, 0);
  assert.equal(result.failed.length, 1);
  n += 1;
  console.log('PASS  复验失败摘条目时，未扫描的 carried 条目原样保留');
}
console.log(`${n}/${n} passed`);

/**
 * optimizeNow / refreshNow 的路径级回归测试。
 *
 * 为什么需要这个文件：0.5.0 把 `carried` 引进 refreshNow 时，
 * 误把两行也贴进了 optimizeNow —— 那里根本没有 carried。
 * `node --check` 只查语法，查不出「未定义变量」，六套测试全绿，直到用户点按钮才炸。
 * 所以这里真正**调用**这两个函数（临时 hosts + 临时 state，不碰系统），
 * 并断言返回结构里的每个字段都被正确填上。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __testing as T } from '../lib/index.js';

function sandbox({ optimized = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dgho-path-'));
  const hostsPath = join(dir, 'hosts');
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  // 文件必须真的存在：backupHosts 会 copyFileSync 它
  writeFileSync(hostsPath, '# >>> dsh-github-optimizer >>>\n1.2.3.4\tnothing.example\n# <<< dsh-github-optimizer <<<\n');
  // 只选一个不存在于 SITES 的组 → 一个域名都不扫，不真跑网络几分钟
  const cfg = T.normalizeConfig({
    hostsPath,
    stateDir,
    backupDir: join(dir, 'backups'),
    timeoutMs: 1000,
    sites: ['custom'],   // custom 组里没有自定义网址 → 扫描列表为空
  });
  if (optimized) {
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify({
      version: 1, phase: 'optimized', entries: [], backupPath: join(dir, 'backups', 'orig'),
    }));
  }
  return { dir, cfg, hostsPath, stateDir };
}

// 关键：直接调用，未定义变量会在这里抛 ReferenceError，而不是只测纯函数
{
  const { cfg } = sandbox();
  const out = await T.optimizeNow(cfg, 1);
  assert.equal(out.ok, false);
  assert.equal(out.code, 'no-ip', '扫不到 IP 时应返回 no-ip，而不是抛异常');
  console.log('PASS  optimizeNow 正常返回（不抛 ReferenceError）');
}
{
  const { cfg } = sandbox({ optimized: true });
  const out = await T.optimizeNow(cfg, 1);
  assert.equal(out.already, true, '已优化时应短路返回 already');
  console.log('PASS  optimizeNow 已优化时短路');
}
{
  const { cfg } = sandbox();
  const out = await T.refreshNow(cfg, 1);
  // 沙箱 hosts 里预置了一条 nothing.example，本轮没扫它 → 作为 carried 原样保留。
  // 这不是 no-ip：「这轮没扫到 IP」不等于「没有条目可保留」。
  assert.equal(out.ok, true, '有 carried 条目时应成功返回');
  assert.equal(out.carried, 1, '未扫描的条目必须被计入 carried');
  assert.equal(out.entries.length, 1);
  assert.equal(out.entries[0].domain, 'nothing.example');
  console.log('PASS  refreshNow 保留未扫描条目');
}
{
  // 真正的 no-ip：hosts 里没有任何托管条目，且本轮一个 IP 都没扫出来
  const { cfg, hostsPath } = sandbox();
  writeFileSync(hostsPath, '');
  const out = await T.refreshNow(cfg, 1);
  assert.equal(out.ok, false);
  assert.equal(out.code, 'no-ip');
  console.log('PASS  refreshNow 无条目可保留时返回 no-ip');
}
// 返回结构的形状：字段缺失会在 statusPayload / 桥接里变成 undefined，
// 那正是「The path argument must be of type string」这类错误的温床。
{
  const { cfg } = sandbox({ optimized: true });
  const payload = T.statusPayload(cfg);
  for (const key of ['phase', 'entries', 'sites', 'config', 'hostsPath']) {
    assert.ok(key in payload, `statusPayload 缺字段 ${key}`);
  }
  assert.ok(Array.isArray(payload.sites), 'sites 必须是数组');
  assert.ok(payload.sites.every((s) => Array.isArray(s.list)), 'sites[].list 必须是数组（前端靠它显示未钉域名）');
  assert.ok(typeof payload.hostsPath === 'string', 'hostsPath 必须是字符串');
  console.log('PASS  statusPayload 结构完整');
}
// state/config 文件损坏时不能抛——否则界面直接白屏
{
  const { cfg, stateDir } = sandbox();
  writeFileSync(join(stateDir, 'state.json'), '{ 这不是合法 JSON');
  writeFileSync(join(stateDir, 'config.json'), '[1,2,');
  assert.doesNotThrow(() => T.statusPayload(cfg));
  const payload = T.statusPayload(cfg);
  // state 损坏回落 idle，但 hosts 里有托管块时仍应显示 optimized：
  // 「真的钉过」比「状态文件说了什么」更可信，否则按钮会骗用户再优化一次。
  assert.equal(payload.phase, 'optimized', '有托管块时应显示 optimized');
  assert.ok(Array.isArray(payload.entries), 'entries 仍要是数组');
  console.log('PASS  损坏的 state/config 不会炸掉界面');
}
console.log('all path-level assertions passed');

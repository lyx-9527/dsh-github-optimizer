/**
 * 自定义网址的真实网络链路：在**临时 hosts** 上跑，不碰系统 hosts。
 * 用一个当前没钉住的域名（cdnjs 已被内置收录，这里挑 jsDelivr 的备用域名做识别演示）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __testing as T } from '../lib/index.js';

const work = mkdtempSync(join(tmpdir(), 'dgho-custom-'));
const hostsFile = join(work, 'hosts');
copyFileSync('C:\\Windows\\System32\\drivers\\etc\\hosts', hostsFile);
const before = readFileSync(hostsFile, 'utf8');
const cfg = T.normalizeConfig({ hostsPath: hostsFile, stateDir: join(work, 'state'), backupDir: join(work, 'bak'), timeoutMs: 6000 });
console.log('临时工作区', work);

const domain = process.argv[2] || 'www.jsdelivr.com';
console.log(`\n== 解析 ${domain}（真实 DNS + CDN 识别 + 选 IP）==`);
const found = await T.resolveCustomDomain(domain, 2, cfg);
console.log(JSON.stringify({ ok: found.ok, domain: found.domain, entry: found.entry, cert: found.cert, family: found.family, message: found.message }, null, 2));

if (found.ok) {
  await T.applyCustomDomain(cfg, found.entry);
  const after = readFileSync(hostsFile, 'utf8');
  assert.ok(after.includes(`${found.entry.ip}\t${domain}`), '写进了临时 hosts');
  // 只加这一条，原有条目一个不能少
  const beforeLines = before.split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
  for (const line of beforeLines) {
    assert.ok(after.includes(line.trim()) || after.includes(line), `原条目丢失: ${line}`);
  }
  assert.ok(existsSync(T.statusPayload(cfg).backupPath), '有恢复点');
  console.log('PASS  只新增这一条，原 hosts 条目全保留，恢复点在');

  // 清单里要有它，刷新时才会被一起重扫
  const custom = T.customDomains(cfg);
  assert.ok(custom.some((x) => x.domain === domain), '自定义清单里要有这个域名');
  assert.ok(T.allDomains(cfg).includes(domain), '刷新范围里要包含它');
  assert.equal(T.specFor(domain, cfg).path, '/');
  console.log('PASS  已入自定义清单，刷新会一起重扫');

  // 再加一次同域名：不能重复
  await T.applyCustomDomain(cfg, { ...found.entry, ip: found.entry.ip });
  const dup = readFileSync(hostsFile, 'utf8').split(/\r?\n/).filter((l) => l.endsWith(`\t${domain}`));
  assert.equal(dup.length, 1, '同一域名只能钉一条');
  console.log('PASS  重复添加不会钉两条');

  await T.removeCustomDomain(cfg, domain);
  const removed = readFileSync(hostsFile, 'utf8');
  assert.ok(!removed.includes(`\t${domain}`), '移除后 hosts 里没有它了');
  assert.ok(!T.customDomains(cfg).some((x) => x.domain === domain), '清单也删了');
  console.log('PASS  移除干净');
} else {
  console.log('（这个域名当前没找到可用 IP —— 这正是要展示给用户的失败路径）');
  assert.ok(found.message, '失败必须有可读原因');
  assert.equal(readFileSync(hostsFile, 'utf8'), before, '失败时 hosts 一个字节都不能动');
  console.log('PASS  失败时 hosts 保持原样');
}
console.log('\ndone');

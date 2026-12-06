/**
 * 写入链路测试：把 hostsPath 指向临时文件，验证 备份 → 托管块写入 → 复验 全流程，
 * 不碰真实 hosts。用法：node test/apply-test.mjs
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { apply } from '../lib/index.js';

const workdir = join(process.cwd(), '.tmp-test');
mkdirSync(workdir, { recursive: true });
const hostsPath = join(workdir, 'hosts');
const backupDir = join(workdir, 'backups');
writeFileSync(hostsPath, '127.0.0.1 localhost\r\n# 用户自己的条目\r\n', 'utf8');

const tools = new Map();
apply(
  {
    inject(_deps, cb) {
      cb({ tools: { register: (t) => (tools.set(t.name, t), () => {}) } });
    },
  },
  { hostsPath, backupDir, timeoutMs: 5000 },
);

// 1) dryRun：不写文件
const before = readFileSync(hostsPath, 'utf8');
const dry = await tools.get('github_node_apply').execute({
  domains: ['api.github.com', 'codeload.github.com'],
  rounds: 2,
  dryRun: true,
});
console.log('dryRun applied:', dry.applied.map((e) => `${e.domain}->${e.ip}`).join(', '));
if (readFileSync(hostsPath, 'utf8') !== before) throw new Error('dryRun 不应改写文件');
console.log('dryRun 未改文件: OK');

// 2) 显式 entries：真正写入
const res = await tools.get('github_node_apply').execute({
  entries: [
    { domain: 'api.github.com', ip: '20.27.177.116' },
    { domain: 'codeload.github.com', ip: '57.155.223.241' },
  ],
});
console.log('written:', res.applied.map((e) => `${e.domain}->${e.ip}`).join(', '));
console.log('backup:', res.backupPath, existsSync(res.backupPath ?? '') ? '(存在)' : '(缺失)');
console.log('verified:', res.verified?.map((v) => `${v.domain}=${v.ok ? 'OK' : 'FAIL'}`).join(', '));

const content = readFileSync(hostsPath, 'utf8');
console.log('\n--- 写入后的 hosts ---\n' + content);

// 3) 幂等：再写一次不应堆叠托管块
await tools.get('github_node_apply').execute({ entries: [{ domain: 'api.github.com', ip: '20.27.177.116' }] });
const again = readFileSync(hostsPath, 'utf8');
const blocks = (again.match(/# >>> dsh-github-optimizer >>>/g) || []).length;
console.log('托管块数量:', blocks, blocks === 1 ? '(幂等 OK)' : '(堆叠了！)');

// 4) status 能读回
const status = await tools.get('github_node_status').execute({});
console.log('status:', status.entries.map((e) => `${e.domain}->${e.ip}`).join(', '));

if (blocks !== 1 || !again.includes('用户自己的条目')) {
  console.log('\nAPPLY-TEST: FAILED');
  process.exit(1);
}
console.log('\nAPPLY-TEST: OK');
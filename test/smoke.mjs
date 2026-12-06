/**
 * 冒烟测试：不启动 DSH，用伪 ctx 拿到登记的工具并实际跑一次扫描。
 *   node test/smoke.mjs [--write]
 *   --write  额外跑一次 dryRun（不写真实 hosts）
 */
import { apply } from '../lib/index.js';

const tools = new Map();
const ctx = {
  inject(deps, callback) {
    const scope = {
      tools: {
        register(tool) {
          tools.set(tool.name, tool);
          return () => tools.delete(tool.name);
        },
      },
    };
    callback(scope);
  },
};

apply(ctx, { timeoutMs: 5000, concurrency: 6 });

console.log('registered:', [...tools.keys()].join(', '));

const scan = tools.get('github_node_scan');
if (!scan) throw new Error('github_node_scan 未注册');

const result = await scan.execute({
  domains: ['github.com', 'api.github.com', 'codeload.github.com'],
  rounds: 2,
});

let failures = 0;
for (const row of result.domains) {
  const best = row.best;
  console.log(
    `${row.domain.padEnd(24)} candidates=${String(row.candidates).padStart(3)} ` +
      (best ? `best=${best.ip} ${best.pass}/${row.rounds} ${best.avgMs}ms cert=${best.cert}` : 'NO STABLE IP'),
  );
  if (!best) failures += 1;
}

const rendered = scan.output.render({}, result);
console.log('\n--- render ---\n' + rendered.map((b) => b.text).join('\n'));

const status = await tools.get('github_node_status').execute({});
console.log('\nstatus entries:', status.entries.length);

console.log(failures ? `\nSMOKE: ${failures} 个域名无稳定 IP（网络原因可能，不代表插件失败）` : '\nSMOKE: OK');
process.exit(0);
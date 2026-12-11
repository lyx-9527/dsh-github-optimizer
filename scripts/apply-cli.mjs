/**
 * 命令行一次性应用：等价于点一次「一键优化」，但可以在 DSH 之外跑（需要管理员）。
 * 用法：node scripts/apply-cli.mjs [rounds]
 */
import { __testing as T } from '../lib/index.js';

const rounds = Number(process.argv[2] ?? 2) || 2;
const cfg = T.normalizeConfig({});

console.log(`[apply-cli] sites=${T.activeSites(cfg).join(',')} domains=${T.activeDomains(cfg).length} rounds=${rounds}`);

try {
  // 状态文件说「已优化」时 optimizeNow 会直接返回 already（界面里点的是「更新节点」），
  // 命令行要的是「按现在的网络重写一遍」，所以这里退到 refresh。
  const first = await T.optimizeNow(cfg, rounds);
  if (first && first.already) {
    console.log('[apply-cli] state=optimized -> 走 refresh 重写');
    const second = await T.refreshNow(cfg, rounds);
    if (second && second.ok === false) console.error('[apply-cli] refresh:', second.code, second.message);
  }
} catch (cause) {
  console.error('[apply-cli] FAILED:', cause?.message || cause);
  process.exitCode = 1;
}

const payload = T.statusPayload(cfg);
const { phase, activeSites, config, sites, entries, verified, lastError } = payload;
const counts = Object.fromEntries((sites ?? []).map((site) => [site.id, site.domains]));

console.log(
  JSON.stringify(
    { phase, activeSites, configButtonPlacement: config?.buttonPlacement, counts, entries, verified, lastError },
    null,
    2,
  ),
);
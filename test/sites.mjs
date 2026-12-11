/**
 * 站点表自检：github / pokecatch 两个站点都要能被正确切分，且关键规格不退化。
 * 把「域名清单 / 探测路径 / 判定码 / 候选池」当成契约来钉，防止以后改一处漏一处。
 */
import assert from 'node:assert/strict';
import { __testing as T } from '../lib/index.js';

let pass = 0;
const check = (label, fn) => {
  fn();
  pass += 1;
  console.log(`PASS  ${label}`);
};

check('三个站点都在', () => {
  assert.deepEqual(Object.keys(T.SITES).sort(), ['common', 'github', 'pokecatch']);
  assert.equal(T.SITES.github.domains.length, 10);
  assert.equal(T.SITES.pokecatch.domains.length, 5);
  assert.equal(T.SITES.common.domains.length, 7);
});

check('域名表覆盖三个站点的全部域名', () => {
  const all = Object.values(T.SITES)
    .flatMap((site) => site.domains)
    .sort();
  assert.deepEqual(Object.keys(T.DOMAINS).sort(), all);
});

check('siteOf 正确归类', () => {
  assert.equal(T.siteOf('github.com'), 'github');
  assert.equal(T.siteOf('raw.githubusercontent.com'), 'github');
  assert.equal(T.siteOf('pokecatch-online.app'), 'pokecatch');
  assert.equal(T.siteOf('qglircqqrtgdvxawisoz.supabase.co'), 'pokecatch');
  // 未知域名归到 unknown，不会被扫（sanitizeSites 会把它丢掉）
  assert.equal(T.siteOf('unknown.example.com'), 'unknown');
  assert.deepEqual(T.sanitizeSites(['unknown']), []);
});

check('站点筛选：空=全部，指定=只扫那一个，非法值被丢弃', () => {
  assert.equal(T.activeDomains({}).length, 22);
  assert.equal(T.activeDomains({ sites: [] }).length, 22);
  assert.deepEqual(T.activeDomains({ sites: ['pokecatch'] }).sort(), [...T.SITES.pokecatch.domains].sort());
  assert.equal(T.activeDomains({ sites: ['github'] }).length, 10);
  assert.deepEqual(T.sanitizeSites(['github', 'nope', 'pokecatch']), ['github', 'pokecatch']);
  assert.deepEqual(T.sanitizeSites(['common']), ['common']);
  assert.equal(T.activeDomains({ sites: ['common'] }).length, 7);
  assert.deepEqual(T.sanitizeSites('github'), []);
  assert.deepEqual(T.sanitizeSites(['github', 'github']), ['github']);
});

check('key 域名的探测规格是实测得到的，不是猜的', () => {
  // 云镜分流根路径必然超时，只有这个脚本路径回 200
  assert.equal(T.DOMAINS['static.cloudflareinsights.com'].path, '/cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js');
  assert.deepEqual(T.DOMAINS['static.cloudflareinsights.com'].okCodes, [200]);
  // supabase 根路径正常响应就是 404
  assert.deepEqual(T.DOMAINS['qglircqqrtgdvxawisoz.supabase.co'].okCodes, [404]);
  // 主站必须 200，ph 的 301 不算成功
  assert.deepEqual(T.DOMAINS['pokecatch-online.app'].okCodes, [200]);
  assert.deepEqual(T.DOMAINS['github.com'].okCodes, [200]);
  assert.deepEqual(T.DOMAINS['codeload.github.com'].okCodes, [200, 301, 302]);
});

check('CF 候选池：IPv4 合法且不重复', () => {
  assert.ok(T.CF_POOL.length >= 10, `pool too small: ${T.CF_POOL.length}`);
  const set = new Set(T.CF_POOL);
  assert.equal(set.size, T.CF_POOL.length, 'pool has duplicates');
  for (const ip of T.CF_POOL) {
    assert.match(ip, /^(\d{1,3}\.){3}\d{1,3}$/);
    for (const part of ip.split('.')) assert.ok(Number(part) >= 0 && Number(part) <= 255, ip);
  }
});

check('通用源规格（实测：npm/cdnjs 走 CF，pypi/jsdelivr 走 Fastly，unpkg 只认自己两个 IP）', () => {
  assert.equal(T.DOMAINS['registry.npmjs.org'].path, '/-/ping');
  assert.deepEqual(T.DOMAINS['unpkg.com'].pool, ['104.18.0.22', '104.18.1.22']);
  assert.deepEqual(T.DOMAINS['pypi.org'].pool, ['151.101.0.223', '151.101.64.223', '151.101.128.223', '151.101.192.223']);
  assert.deepEqual(T.DOMAINS['cdn.jsdelivr.net'].pool, ['151.101.1.229', '151.101.65.229', '151.101.129.229', '151.101.193.229']);
  assert.deepEqual(T.DOMAINS['files.pythonhosted.org'].okCodes, [200, 302]);
  assert.deepEqual(T.DOMAINS['hf-mirror.com'].pool, ['104.250.143.18', '104.250.143.19']);
  // huggingface.co 是 SNI 级阻断，hosts 无效，绝不能进表
  assert.equal(T.DOMAINS['huggingface.co'], undefined);
});

check('CF 站点都用同一份池子', () => {
  for (const domain of ['pokecatch-online.app', 'www.pokecatch-online.app', 'static.cloudflareinsights.com']) {
    assert.deepEqual(T.DOMAINS[domain].pool, T.CF_POOL, domain);
  }
  assert.deepEqual(T.DOMAINS['pokecatch-online.netlify.app'].pool, ['52.74.6.109', '13.215.239.219']);
});

console.log(`\n${pass}/${pass} passed`);
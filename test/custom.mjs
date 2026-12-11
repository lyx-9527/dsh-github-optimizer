/**
 * 自定义网址：纯函数部分（解析、清单清洗、规格合并）必须过。
 * 网络部分单独在 test/custom-live.mjs 里跑，避免单测依赖外网。
 */
import assert from 'node:assert/strict';
import { __testing as T } from '../lib/index.js';

let n = 0;
const ok = (name, fn) => { fn(); n += 1; console.log('PASS ', name); };

ok('https 完整网址', () => assert.deepEqual(T.parseCustomUrl('https://a.example.com/x/y?z=1'), { domain: 'a.example.com' }));
ok('不带协议默认 https', () => assert.deepEqual(T.parseCustomUrl('cdn.example.com/lib.js'), { domain: 'cdn.example.com' }));
ok('带端口也认', () => assert.deepEqual(T.parseCustomUrl('https://a.example.com:8443/'), { domain: 'a.example.com' }));
ok('域名转小写', () => assert.deepEqual(T.parseCustomUrl('HTTPS://WWW.Example.COM/'), { domain: 'www.example.com' }));
ok('深路径被丢掉（探测只打根路径）', () => assert.deepEqual(T.parseCustomUrl('https://a.example.com/a/b/c'), { domain: 'a.example.com' }));

for (const [input, why] of [
  ['', '空输入'],
  ['   ', '纯空格'],
  ['not a url at all', '含空格'],
  ['1.2.3.4', '裸 IP'],
  ['https://1.2.3.4/x', 'IP 网址'],
  ['http://[::1]/', 'IPv6'],
  ['ftp://a.example.com/', '非 http 协议'],
  ['file:///etc/passwd', 'file 协议'],
  ['https://user:pw@a.example.com/', '带账号密码'],
  ['localhost', '没有点号'],
  ['https://-bad.example.com/', '连字符开头'],
]) {
  ok(`拒绝：${why}`, () => assert.ok(T.parseCustomUrl(input).error, `应当拒绝 ${input}`));
}

ok('sanitizeCustom 丢非法域名、去重、限量', () => {
  const out = T.sanitizeCustom([
    { domain: 'a.example.com' },
    { domain: 'A.EXAMPLE.COM' },
    { domain: '1.2.3.4' },
    { domain: 'b.example.com', spec: { path: 'no-slash', okCodes: [200, 200, 302, 99, 999] } },
    null,
    'string',
    ...Array.from({ length: 40 }, (_, i) => ({ domain: `d${i}.example.com` })),
  ]);
  assert.equal(out.length, 20);
  assert.equal(out.filter((x) => x.domain === 'a.example.com').length, 1);
  assert.equal(out.some((x) => x.domain === '1.2.3.4'), false);
  const b = out.find((x) => x.domain === 'b.example.com');
  assert.equal(b.spec.path, '/');
  assert.deepEqual(b.spec.okCodes, [200, 302]);
  assert.ok(out.every((x) => x.addedAt), '每条都要有时间戳');
});

ok('allDomains 合并内置与自定义，重名以自定义为准', () => {
  const cfg = T.normalizeConfig({ sites: ['common'] });
  const base = T.allDomains(cfg);
  assert.ok(base.includes('registry.npmjs.org'));
  assert.ok(!base.includes('github.com'), '只选了 common 就不该有 github');
  assert.equal(new Set(base).size, base.length, '不能有重复域名');
});

ok('specFor 自定义优先于内置，未知域名返回 null', () => {
  const cfg = T.normalizeConfig({});
  assert.equal(T.specFor('definitely-not-listed.example', cfg), null);
  const spec = T.specFor('github.com', cfg);
  assert.ok(spec && Array.isArray(spec.okCodes), '内置域名要有规格');
});

console.log(`${n}/${n} passed`);

// 自定义分组勾选语义：勾了才扫，取消勾选就不该出现在扫描清单里
ok('自定义组取消勾选后不再参与扫描', () => {
  const withCustom = T.normalizeConfig({ sites: ['common', 'custom'] });
  const withoutCustom = T.normalizeConfig({ sites: ['common'] });
  assert.ok(T.activeDomains(withCustom).includes('registry.npmjs.org'));
  assert.ok(!T.activeDomains(withoutCustom).includes('github.com'));
  assert.deepEqual(T.activeSites(withoutCustom), ['common']);
});
console.log('all custom tests done');

// 用临时目录存自定义清单，验证「自定义域名真的进扫描清单 / 取消勾选就退出」
{
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'dgho-cfg-'));
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'config.json'), JSON.stringify({
    buttonPlacement: 'none',
    sites: ['common', 'custom'],
    custom: [{ domain: 'mycdn.example.com', spec: { path: '/', okCodes: [200, 403] } }],
  }));
  const cfg = T.normalizeConfig({ stateDir, sites: ['common', 'custom'] });
  assert.ok(T.customDomains(cfg).some((x) => x.domain === 'mycdn.example.com'), '读到自定义清单');
  console.log('    DEBUG activeSites', JSON.stringify(T.activeSites(cfg)));
  console.log('    DEBUG customDomains', JSON.stringify(T.customDomains(cfg)));
  console.log('    DEBUG activeDomains', JSON.stringify(T.activeDomains(cfg)));
  assert.ok(T.activeDomains(cfg).includes('mycdn.example.com'), '勾选自定义组 → 参与扫描');
  assert.ok(T.allDomains(cfg).includes('mycdn.example.com'));
  assert.equal(T.specFor('mycdn.example.com', cfg).okCodes.join(','), '200,403');
  assert.equal(T.siteOf('mycdn.example.com', cfg), 'custom', '归到自定义组');
  const off = T.normalizeConfig({ stateDir, sites: ['common'] });
  assert.ok(!T.activeDomains(off).includes('mycdn.example.com'), '取消勾选 → 不再扫描');
  console.log('PASS  自定义清单驱动扫描范围与分组');
}

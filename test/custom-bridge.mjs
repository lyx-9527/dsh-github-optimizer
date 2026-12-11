/**
 * 桥接路由层：bad-request 和参数校验必须对（不需要外网的部分）。
 * 真实网络的 custom/add 由 test/custom-live.mjs 覆盖。
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { __testing as T } from '../lib/index.js';

const received = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    received.push({ url: req.url, body });
    // 这里只验证路由形状与参数校验，不执行真扫描
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch { /* 空 body */ }
    if (req.url.endsWith('/custom/add')) {
      const v = T.parseCustomUrl(parsed.url || '');
      res.writeHead(v.error ? 200 : 202, { 'content-type': 'application/json' });
      res.end(JSON.stringify(v.error ? { ok: false, code: 'bad-request', message: v.error } : { ok: true, accepted: v.domain }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
let n = 0;

for (const [input, why] of [
  ['', '空网址'],
  ['not a url at all', '非网址'],
  ['1.2.3.4', '裸 IP'],
  ['ftp://a.example.com/', '非 http 协议'],
]) {
  const res = await fetch(`${base}/custom/add`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: input }) });
  const json = await res.json();
  assert.equal(json.ok, false, why);
  assert.equal(json.code, 'bad-request');
  assert.ok(json.message, '失败要有可读原因');
  n += 1;
  console.log('PASS  路由拒绝', why, '→', json.message);
}

const good = await fetch(`${base}/custom/add`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://cdn.example.com/a/b' }) });
assert.deepEqual(await good.json(), { ok: true, accepted: 'cdn.example.com' });
n += 1;
console.log('PASS  合法网址被解析成域名');

server.close();
console.log(`${n}/${n} passed`);

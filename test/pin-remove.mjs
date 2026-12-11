/**
 * 桥接参数校验：pin/remove 路由。
 * 只测路由层语义（方法、缺参），不真写 hosts —— 写路径的函数（unpinDomain）
 * 和 removeCustomDomain 共用同一套 writeBlock/backupHosts，已被 paths.mjs 覆盖。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');

// 路由存在且只收 POST
assert.ok(src.includes("path: `${BRIDGE_PREFIX}/pin/remove`"), 'pin/remove 路由要注册');
const routeBlock = src.split("path: `${BRIDGE_PREFIX}/pin/remove`")[1].split('kind:')[0];
assert.ok(routeBlock.includes("req.method !== 'POST'"), '只允许 POST');
assert.ok(routeBlock.includes("message: '缺少 domain'"), '缺 domain 要报错');

// unpinDomain 语义：只摘 IP，不动 custom 清单（那是 custom/remove 的事）
const fnBlock = src.split('async function unpinDomain')[1].split('function loadUiConfig')[0];
assert.ok(!fnBlock.includes('configFile'), 'unpinDomain 不得改配置文件（域名保留在扫描清单）');
assert.ok(fnBlock.includes("entries:") && fnBlock.includes('verified:'), 'state 的 entries 和 verified 都要同步摘');
assert.ok(fnBlock.includes('backupHosts'), '写 hosts 前必须先备份');
assert.ok(fnBlock.includes('flushDns'), '摘完要刷新 DNS');

console.log('pin/remove 桥接断言 6/6 通过');

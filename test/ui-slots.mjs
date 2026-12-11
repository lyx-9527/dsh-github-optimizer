import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

// 把浏览器半侧塞进一个最小的模块加载桩里跑，只验证**注册与渲染决策**，不依赖真浏览器
const registrations = [];
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
};
const hooks = {
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useEffect: () => {}, useCallback: (fn) => fn, useRef: (v) => ({ current: v }),
};
global.window = {
  __ModuleLoader__: {
    load({ factory }) {
      const req = (id) => (id === 'react' ? { ...fakeReact, ...hooks } : {});
      factory(req);
    },
  },
  addEventListener() {}, removeEventListener() {},
};
const code = readFileSync('lib/client.js', 'utf8');
// 用动态 import 执行真实文件（顶层就是 window.__ModuleLoader__.load）
await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

// 从源码里抓出 isOurPage 做纯函数测试：它是模块内私有函数，用同样的规则重写一份做契约断言没意义，
// 这里改为**直接渲染** DetailCard 的槽位包装：模拟 apply(ctx)，拿到注册的组件再喂不同 subject。
const ctx = {
  effect() {},
  slots: {
    inject(owner, gen) {
      const it = gen();
      let step;
      while (!(step = it.next()).done) registrations.push(step.value);
    },
    register(meta, Cmp) { return { meta, Cmp }; },
  },
};

// apply 是模块导出，但我们没拿到 exports；直接从源码里执行一次 apply
const applyMatch = code.match(/function apply\(ctx\) \{[\s\S]*?\n    \}/);
assert.ok(applyMatch, 'apply() 源码没找到');
const h = fakeReact.createElement;
const fn = new Function('ctx', 'window', 'document', 'React', 'h', `
  const { useState, useEffect, useCallback, useRef } = React;
  ${code.slice(code.indexOf('const ROW_ID'), code.lastIndexOf('exports.apply = apply;'))}
  apply(ctx);
  return { isOurPage };
`);
const { isOurPage } = fn(ctx, global.window, { createElement: () => ({ remove() {} }), head: { append() {} } }, { ...fakeReact, ...hooks }, h);

const cases = [
  [{ kind: 'bundle', pkg: { name: 'dsh-github-optimizer' } }, true, '自己的包页'],
  [{ kind: 'row', pkg: { name: 'dsh-github-optimizer' }, row: { rowId: 'dsh-github-optimizer' } }, true, '自己的行页'],
  [{ kind: 'bundle', pkg: { name: 'dsh-pet' } }, false, '别人的包页'],
  [{ kind: 'row', pkg: { name: 'dsh-pet' }, row: { rowId: 'dsh-pet' } }, false, '别人的行页'],
  [{ kind: 'item', id: 'dsh-ops' }, false, '官方插件页'],
  [undefined, false, '没有 subject'],
  [{}, false, '空 subject'],
];
for (const [subject, expected, label] of cases) {
  const got = isOurPage(subject);
  assert.equal(got, expected, `${label}: 期望 ${expected} 实得 ${got}`);
  console.log(`PASS  ${label}`);
}

const names = registrations.map((r) => r?.meta?.name).filter(Boolean);
for (const want of ['settings.section', 'settings.section.icon', 'plugins.bundle.config', 'plugins.row.config', 'plugins.detail.section']) {
  assert.ok(names.includes(want), `缺少槽位注册 ${want}（实得 ${names.join(', ')}）`);
  console.log(`PASS  已注册 ${want}`);
}
const section = registrations.find((r) => r?.meta?.name === 'settings.section');
assert.equal(section.meta.id, 'network-optimizer');
assert.equal(section.meta.label(), '网络节点优化');
const icon = registrations.find((r) => r?.meta?.name === 'settings.section.icon');
assert.equal(icon.meta.id, 'network-optimizer', '图标 id 必须与 section id 一致，否则侧栏不显示');
console.log('PASS  设置入口 id/label/图标一致');
const iconEl = icon.Cmp({ size: 20, active: true });
assert.equal(iconEl.type, 'svg');
assert.equal(iconEl.props.width, 20);
console.log('PASS  图标按 size 渲染 SVG');
console.log('all UI assertions passed');

/**
 * dsh-github-optimizer —— 浏览器半侧
 *
 * 主入口在「设置 → 插件 → GitHub 优化器」这一页：一个大按钮，
 * 点一下自动扫描 + 写 hosts，再点一下整份还原。
 * 另外可选在对话界面里放一个小按钮（默认不放）。
 *
 * 槽位写法照宿主已装的 dsh-ops：ctx.slots.inject(name, function* () { yield
 * ctx.slots.register(meta, Cmp) })，Cmp 收到 { subject, t, api, plugins, view }。
 */
window.__ModuleLoader__.load({
  id: 'dsh-github-optimizer',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const ROW_ID = 'dsh-github-optimizer';
    // 页面上要和 package.json 对得上：升级后一眼看出浏览器跑的是新是旧。
    // 这份文件由 scripts/sync-version.mjs 在构建时写入，别手改。
    const PLUGIN_VERSION = '0.5.3';
    const BRIDGE_PATH = 'api/dsh-github-optimizer';
    const CONFIG_EVENT = 'dsh-github-optimizer:config';

    const SLOTS = {
      header: 'conversation.session.header.utilities',
      composer: 'conversation.composer.dock',
      floating: 'shell.overlay',
      sidebar: 'sidebar.panellist',
    };

    const PLACEMENTS = [
      { id: 'none', label: '不放（只在插件这一页）', hint: '默认。需要的时候打开插件页点一下' },
      { id: 'composer', label: '输入框上方', hint: '发消息时随手就能点' },
      { id: 'header', label: '对话顶栏右侧', hint: '一直挂在会话标题旁' },
      { id: 'floating', label: '右下角悬浮球', hint: '全局都在，不占栏位' },
      { id: 'sidebar', label: '左侧栏', hint: '和插件面板放一起' },
    ];

    function bridgeUrl(endpoint) {
      try {
        return new URL(`${BRIDGE_PATH}/${endpoint}`, document.baseURI).toString();
      } catch {
        return `/${BRIDGE_PATH}/${endpoint}`;
      }
    }

    /**
     * 所有桥接调用都必须有超时。
     * 真实事故：宿主抛 TypeError / 扫描拖住时，这个 fetch 永远不返回，
     * 而 run() 的 busyRef 要等到 await 结束才复位 → 按钮永久转圈，用户只能重启。
     * 超时只让前端放弃等待并提示，不会取消后台那次扫描（状态仍靠轮询对齐）。
     */
    async function callBridge(endpoint, body) {
      const init = { method: body === undefined ? 'GET' : 'POST', cache: 'no-store' };
      if (body !== undefined) {
        init.headers = { 'content-type': 'application/json' };
        init.body = JSON.stringify(body);
      }
      const ctl = new AbortController();
      init.signal = ctl.signal;
      const timer = setTimeout(() => ctl.abort(), 20000);
      let response;
      try {
        response = await fetch(bridgeUrl(endpoint), init);
      } catch (cause) {
        if (cause?.name === 'AbortError') {
          throw new Error('后台 20 秒没有响应：可能还在跑旧版代码，请重启 DSH 后再试');
        }
        throw cause;
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok) {
        let detail = '';
        try {
          detail = (await response.json())?.message ?? '';
        } catch {
          /* 非 JSON 错误体 */
        }
        throw new Error(detail || `HTTP ${response.status}`);
      }
      return await response.json();
    }

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    /* ------------------------------------------------------------ *
     * 状态 + 触发
     * ------------------------------------------------------------ */
    function useOptimizer() {
      const [snap, setSnap] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const busyRef = useRef(false);

      const refresh = useCallback(async () => {
        try {
          const next = await callBridge('status');
          if (next && next.ok) setSnap(next);
          return next;
        } catch (cause) {
          setError(cause?.message || String(cause));
          return null;
        }
      }, []);

      useEffect(() => {
        let alive = true;
        void refresh();
        const timer = setInterval(() => {
          if (!alive || busyRef.current) return;
          void refresh();
        }, 6000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [refresh]);

      const run = useCallback(
        async (mode) => {
          if (busyRef.current) return;
          busyRef.current = true;
          setBusy(true);
          setError('');
          try {
            const result =
              mode === 'restore'
                ? await callBridge('restore', {})
                : await callBridge(mode === 'refresh' ? 'refresh' : 'optimize', { rounds: 3 });
            if (!result?.ok) setError(result?.message || '启动失败');
            // 轮询必须有上限：phase 卡在 optimizing（宿主崩了/旧代码）时，
            // 原先会等满 120×1.5s 后静默结束，用户看不到任何原因。
            for (let i = 0; i < 120; i += 1) {
              await sleep(1500);
              const next = await refresh();
              if (!next) break;
              if (next.phase !== 'optimizing') break;
            }
            const final = await refresh();
            if (final?.lastError) setError(final.lastError);
            else if (final?.phase === 'optimizing') {
              setError('等待超时，后台仍在扫描。可以稍等再看，或重启 DSH 重新优化。');
            }
          } catch (cause) {
            setError(cause?.message || String(cause));
          } finally {
            busyRef.current = false;
            setBusy(false);
          }
        },
        [refresh],
      );

      return { snap, busy, error, run, refresh, setError };
    }

    const phaseOf = (snap, busy) => (busy ? 'working' : snap?.phase ?? 'loading');

    /* ------------------------------------------------------------ *
     * 插件详情页的大按钮
     * ------------------------------------------------------------ */
    // 这个槽位会被渲染到**每一个**插件详情页上，必须只对「自己」渲染，
    // 其它一律返回 null —— 认不出来的 subject 也要挡住，否则每个页面下面都会挂一张卡片。
    function isOurPage(subject) {
      if (!subject || typeof subject !== 'object') return false;
      if (subject.kind === 'row') {
        const rowId = subject.row?.rowId ?? subject.row?.id ?? '';
        const pkg = subject.pkg?.name ?? subject.pkg?.id ?? '';
        // 行自己的 id（row config 那一页）或所属包，任一匹配就算我们的页面
        return String(rowId) === ROW_ID || String(pkg) === ROW_ID;
      }
      if (subject.kind === 'bundle') {
        const name = subject.pkg?.name ?? subject.pkg?.id ?? '';
        return String(name) === ROW_ID;
      }
      // item（官方插件页）和任何未知形状都不是我们的
      return false;
    }

    function DetailCard(props) {
      const { snap, busy, error, run, refresh } = useOptimizer();
      const [saving, setSaving] = useState('');
      // 自定义网址：输入框、正在处理的域名、这次操作的结果（成功/失败都要让用户看见）
      const [customUrl, setCustomUrl] = useState('');
      const [customBusy, setCustomBusy] = useState('');
      const [customMsg, setCustomMsg] = useState(null);
      const phase = phaseOf(snap, busy);
      const optimized = phase === 'optimized';
      const entries = Array.isArray(snap?.entries) ? snap.entries : [];
      const seen = new Set();
      const rows = [];
      for (const item of entries) {
        const domain = item.domain ?? item.host ?? '';
        if (!domain || seen.has(domain)) continue;
        seen.add(domain);
        const verifiedRow = (snap?.verified ?? []).find((x) => x.domain === domain);
        rows.push({
          domain,
          site: item.site ?? 'github',
          ip: item.ip ?? '',
          ok: verifiedRow ? verifiedRow.ok : null,
          ms: verifiedRow?.ms ?? item.ms ?? null,
        });
      }
      const siteLabels = new Map((snap?.sites ?? []).map((site) => [site.id, site.label]));
      const placement = snap?.config?.buttonPlacement ?? 'none';
      // 分组折叠：默认只展开有钉住条目的组，其余点标题展开
      const [collapsed, setCollapsed] = useState({});
      const [siteSaving, setSiteSaving] = useState('');
      const [pinBusy, setPinBusy] = useState('');
      const selectedSites = Array.isArray(snap?.config?.sites) && snap.config.sites.length
        ? snap.config.sites
        : (snap?.activeSites ?? []);
      // 常驻分组：不管有没有钉住都列出来，没钉的域名灰着显示
      const pinned = new Map(rows.map((row) => [row.domain, row]));
      const catalog = (snap?.sites ?? []).map((site) => {
        const list = Array.isArray(site.list) && site.list.length ? site.list : [];
        return {
          key: site.id,
          label: site.label,
          enabled: selectedSites.includes(site.id),
          rows: list.map((domain) => pinned.get(domain) ?? { domain, site: site.id, ip: '', ok: null, ms: null }),
        };
      });
      // 状态里有、但清单里没有的（比如从 hosts 读回来的自定义域名），别丢
      for (const row of rows) {
        if (!catalog.some((group) => group.rows.some((x) => x.domain === row.domain))) {
          let group = catalog.find((item) => item.key === row.site);
          if (!group) {
            group = { key: row.site, label: siteLabels.get(row.site) ?? row.site, enabled: true, rows: [] };
            catalog.push(group);
          }
          group.rows.push(row);
        }
      }

      const toggleSite = async (id) => {
        const all = (snap?.sites ?? []).map((site) => site.id);
        const current = selectedSites.length ? selectedSites : all;
        const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
        if (!next.length) {
          window.alert?.('至少留一组，不然没有可优化的对象。');
          return;
        }
        setSiteSaving(id);
        try {
          const result = await callBridge('config', { sites: next });
          if (!result?.ok) throw new Error(result?.message || '保存失败');
          await refresh();
        } catch (cause) {
          window.alert?.(`保存失败：${cause?.message || cause}`);
        } finally {
          setSiteSaving('');
        }
      };


      const pick = async (id) => {
        setSaving(id);
        try {
          const result = await callBridge('config', { buttonPlacement: id });
          if (!result?.ok) throw new Error(result?.message || '保存失败');
          window.dispatchEvent(new CustomEvent(CONFIG_EVENT));
          await refresh();
        } catch (cause) {
          // 失败就让用户看见，不静默
          window.alert?.(`保存失败：${cause?.message || cause}`);
        } finally {
          setSaving('');
        }
      };

      return h(
        'section',
        { className: 'dgho-card' },
        h(
          'div',
          { className: 'dgho-card-head' },
          h(
            'div',
            { className: 'dgho-card-title' },
            '网络节点优化',
            h('span', { className: 'dgho-version' }, PLUGIN_VERSION),
          ),
          h(
            'div',
            { className: 'dgho-card-sub' },
            optimized ? '已钉住 hosts（GitHub + PokéCatch），网络抽风时不用管' : 'GitHub / PokéCatch 打不开时点一下，自动挑最快 IP 写进 hosts',
          ),
        ),
        optimized
          ? h(
              'div',
              { className: 'dgho-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: `dgho-main${phase === 'working' ? ' is-busy' : ''}`,
                  disabled: phase === 'working',
                  onClick: () => void run('refresh'),
                },
                h('span', { className: 'dgho-main-dot' }),
                h('span', { className: 'dgho-main-text' }, phase === 'working' ? '正在更新…（约 2 分钟）' : '更新节点'),
                h('span', { className: 'dgho-main-hint' }, '重新扫一遍，换成现在最快的 IP'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dgho-second',
                  disabled: phase === 'working',
                  onClick: () => void run('restore'),
                },
                '恢复原样',
              ),
            )
          : h(
              'button',
              {
                type: 'button',
                className: `dgho-main${phase === 'working' ? ' is-busy' : ''}`,
                disabled: phase === 'working',
                onClick: () => void run('optimize'),
              },
              h('span', { className: 'dgho-main-dot' }),
              h('span', { className: 'dgho-main-text' }, phase === 'working' ? '正在优化…（约 2 分钟）' : '一键优化'),
              h('span', { className: 'dgho-main-hint' }, '自动备份，可随时撤回'),
            ),
        error ? h('p', { className: 'dgho-err-line' }, error) : null,
        h(CustomUrlBox, {
          url: customUrl,
          setUrl: setCustomUrl,
          busy: customBusy,
          message: customMsg,
          disabled: phase === 'working',
          onAdd: async () => {
            const value = customUrl.trim();
            if (!value) {
              setCustomMsg({ ok: false, text: '先填一个网址，比如 https://example.com' });
              return;
            }
            setCustomBusy(value);
            setCustomMsg(null);
            try {
              const result = await callBridge('custom/add', { url: value, rounds: 2 });
              if (!result?.ok) {
                setCustomMsg({ ok: false, text: result?.message || '没找到可用 IP' });
              } else {
                setCustomMsg({
                  ok: true,
                  text: `已钉住 ${result.domain} → ${result.ip}（${result.ms}ms${result.cert ? `，证书 ${result.cert}` : ''}）`,
                });
                setCustomUrl('');
              }
              await refresh();
            } catch (cause) {
              setCustomMsg({ ok: false, text: cause?.message || String(cause) });
            } finally {
              setCustomBusy('');
            }
          },
        }),
        h(
          'div',
          { className: 'dgho-groups' },
          catalog.map((group) => {
            const pinnedCount = group.rows.filter((row) => row.ip).length;
            const open = collapsed[group.key] === undefined ? pinnedCount > 0 : !collapsed[group.key];
            return h(
              'div',
              { key: group.key, className: `dgho-group${group.enabled ? '' : ' is-off'}` },
              h(
                'div',
                { className: 'dgho-group-head' },
                h('input', {
                  type: 'checkbox',
                  className: 'dgho-group-check',
                  checked: group.enabled,
                  // 扫描中不改扫描范围是对的，但不该因此禁掉勾选：
                  // 保存的是「下一轮扫哪些」，本轮已经在跑的不受影响。
                  // 真正要防的是并发保存同一条配置 —— 用 siteSaving 守住就够了。
                  disabled: siteSaving !== '',
                  title: group.enabled ? '取消后这组不再参与扫描（已钉的 IP 会保留）' : '勾选后下次优化会扫这组',
                  onChange: () => void toggleSite(group.key),
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dgho-group-toggle',
                    'aria-expanded': open,
                    onClick: () => setCollapsed((prev) => ({ ...prev, [group.key]: open })),
                  },
                  h('span', { className: 'dgho-caret' }, open ? '▾' : '▸'),
                  h('span', { className: 'dgho-group-label' }, group.label),
                  h('span', { className: 'dgho-group-count' }, `${pinnedCount}/${group.rows.length} 已钉`),
                  group.enabled ? null : h('span', { className: 'dgho-group-off' }, '不参与扫描'),
                  siteSaving === group.key ? h('span', { className: 'dgho-group-off' }, '保存中…') : null,
                ),
              ),
              open
                ? h(
                    'ul',
                    { className: 'dgho-list' },
                    group.rows.map((row) =>
                      h(
                        'li',
                        {
                          key: row.domain,
                          className: `${row.ok === false ? 'is-bad' : ''}${row.ip ? '' : ' is-unpinned'}`,
                        },
                        h('code', null, row.domain),
                        row.ip
                          ? h('span', { className: 'dgho-arrow' }, '→')
                          : h('span', { className: 'dgho-unpinned' }, group.enabled ? '这轮没找到可用 IP' : '未优化'),
                        row.ip ? h('code', null, row.ip) : null,
                        row.ok === false ? h('span', { className: 'dgho-bad' }, '这次没连上') : null,
                        row.ms ? h('span', { className: 'dgho-ms' }, `${Math.round(row.ms)}ms`) : null,
                        row.ip
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'dgho-remove',
                                title: '从 hosts 摘掉这条 IP（域名还在扫描清单里，下轮更新可能钉回来）',
                                disabled: pinBusy !== '',
                                onClick: async () => {
                                  setPinBusy(row.domain);
                                  try {
                                    const result = await callBridge('pin/remove', { domain: row.domain });
                                    if (!result?.ok) setCustomMsg({ ok: false, text: result?.message || '摘除失败' });
                                    await refresh();
                                  } catch (cause) {
                                    setCustomMsg({ ok: false, text: cause?.message || String(cause) });
                                  } finally {
                                    setPinBusy('');
                                  }
                                },
                              },
                              pinBusy === row.domain ? '摘除中…' : '摘除',
                            )
                          : null,
                        row.site === 'custom'
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'dgho-remove',
                                title: '从 hosts 摘掉这个域名',
                                disabled: customBusy !== '',
                                onClick: async () => {
                                  setCustomBusy(row.domain);
                                  try {
                                    const result = await callBridge('custom/remove', { domain: row.domain });
                                    if (!result?.ok) setCustomMsg({ ok: false, text: result?.message || '移除失败' });
                                    await refresh();
                                  } catch (cause) {
                                    setCustomMsg({ ok: false, text: cause?.message || String(cause) });
                                  } finally {
                                    setCustomBusy('');
                                  }
                                },
                              },
                              '移除',
                            )
                          : null,
                      ),
                    ),
                  )
                : null,
            );
          }),
        ),
        h('div', { className: 'dgho-divider' }),
        h('div', { className: 'dgho-sub-title' }, '顺手把按钮放到对话界面？'),
        h(
          'div',
          { className: 'dgho-chips' },
          PLACEMENTS.map((item) =>
            h(
              'button',
              {
                key: item.id,
                type: 'button',
                title: item.hint,
                className: `dgho-chip${placement === item.id ? ' is-active' : ''}`,
                disabled: saving !== '',
                onClick: () => void pick(item.id),
              },
              item.label,
              saving === item.id ? ' …' : '',
            ),
          ),
        ),
        h('p', { className: 'dgho-foot' }, '改完立即生效，不用重启。'),
      );
    }

    /* ------------------------------------------------------------ *
     * 插件列表行上的摘要
     * ------------------------------------------------------------ */
    // 自定义网址：只负责表单与结果展示，网络判断全在宿主半侧
    function CustomUrlBox({ url, setUrl, busy, message, disabled, onAdd }) {
      return h(
        'div',
        { className: 'dgho-custom' },
        h('div', { className: 'dgho-sub-title' }, '添加自定义网址'),
        h(
          'div',
          { className: 'dgho-custom-row' },
          h('input', {
            className: 'dgho-input',
            type: 'text',
            value: url,
            placeholder: 'https://example.com 或直接填域名',
            spellCheck: false,
            disabled: Boolean(busy),
            onChange: (event) => setUrl(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter' && !busy && !disabled) {
                event.preventDefault();
                void onAdd();
              }
            },
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'dgho-second',
              disabled: Boolean(busy) || disabled,
              onClick: () => void onAdd(),
            },
            busy ? '检测中…' : '检测并优化',
          ),
        ),
        h(
          'p',
          { className: 'dgho-custom-hint' },
          '自动识别这家站点挂在哪个 CDN，挑一个证书对得上、现在真能连通的 IP 写进 hosts，只动这一个域名。',
        ),
        message
          ? h('p', { className: `dgho-custom-msg${message.ok ? ' is-ok' : ' is-bad'}` }, message.text)
          : null,
      );
    }

    function RowConfig(props) {
      if (props?.view === 'summary') {
        return h('span', { className: 'dgho-row-summary' }, '一键优化 GitHub 节点（hosts）');
      }
      return h(DetailCard, props);
    }

    /* ------------------------------------------------------------ *
     * 会话里的小按钮（可选）
     * ------------------------------------------------------------ */
    function SessionButton() {
      const { snap, busy, error, run } = useOptimizer();
      const phase = phaseOf(snap, busy);
      const optimized = phase === 'optimized';
      const text = phase === 'working' ? '优化中…' : optimized ? '恢复 GitHub' : 'GitHub 加速';
      return h(
        'button',
        {
          type: 'button',
          className: `dgho-btn${optimized ? ' dgho-btn-on' : ''}${error ? ' dgho-btn-err' : ''}`,
          disabled: phase === 'working',
          title: error || (optimized ? '点一下还原 hosts' : '点一下自动优化'),
          onClick: () => void run(optimized ? 'restore' : 'optimize'),
        },
        h('span', { className: 'dgho-btn-dot' }),
        h('span', null, text),
      );
    }

    const CSS = `
.dgho-card{display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:12px;
  border:1px solid var(--dsh-border,rgba(127,127,127,.25));background:var(--dsh-surface-2,rgba(127,127,127,.04))}
.dgho-card-head{display:flex;flex-direction:column;gap:4px}
.dgho-card-title{font-size:14px;font-weight:600}
.dgho-card-sub{font-size:12px;opacity:.65;line-height:1.5}
.dgho-main{display:flex;align-items:center;gap:10px;width:100%;padding:14px 16px;border-radius:10px;
  border:1px solid rgba(45,164,78,.5);background:rgba(45,164,78,.1);color:inherit;cursor:pointer;text-align:left;
  font-size:14px;font-weight:600;transition:background .15s,transform .08s}
.dgho-main:hover:not(:disabled){background:rgba(45,164,78,.18)}
.dgho-main:active:not(:disabled){transform:translateY(1px)}
.dgho-main:disabled{cursor:progress;opacity:.8}
.dgho-main.is-on{border-color:rgba(207,34,46,.45);background:rgba(207,34,46,.08)}
.dgho-main.is-on:hover:not(:disabled){background:rgba(207,34,46,.14)}
.dgho-main-dot{width:9px;height:9px;border-radius:50%;background:#2da44e;flex:none}
.dgho-main.is-on .dgho-main-dot{background:#cf222e}
.dgho-main.is-busy .dgho-main-dot{animation:dgho-pulse 1s infinite;background:#bf8700}
@keyframes dgho-pulse{0%,100%{opacity:.3}50%{opacity:1}}
.dgho-main-text{flex:none}
.dgho-main-hint{font-size:11.5px;font-weight:400;opacity:.6;margin-left:auto}
.dgho-err-line{margin:0;font-size:12px;color:#cf222e;line-height:1.5}
.dgho-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px;
  max-height:220px;overflow:auto}
.dgho-list li{display:flex;align-items:center;gap:6px;font-size:11.5px;opacity:.8}
.dgho-list code{font-family:ui-monospace,Consolas,monospace;font-size:11px}
.dgho-arrow{opacity:.4}
.dgho-cert{margin-left:auto;opacity:.45;font-size:10.5px}
.dgho-actions{display:flex;gap:8px;align-items:stretch}
.dgho-actions .dgho-main{flex:1}
.dgho-second{flex:none;padding:0 14px;border-radius:10px;font-size:12.5px;cursor:pointer;color:inherit;
  border:1px solid rgba(207,34,46,.45);background:transparent}
.dgho-second:hover:not(:disabled){background:rgba(207,34,46,.1)}
.dgho-second:disabled{cursor:progress;opacity:.6}
.dgho-list li.is-bad{opacity:.55}
.dgho-bad{margin-left:6px;font-size:10.5px;color:#cf222e}
.dgho-ms{margin-left:auto;font-size:10.5px;opacity:.45}
.dgho-divider{height:1px;background:var(--dsh-border,rgba(127,127,127,.2))}
.dgho-sub-title{font-size:12px;opacity:.75}
.dgho-chips{display:flex;flex-wrap:wrap;gap:6px}
.dgho-chip{padding:6px 10px;border-radius:14px;font-size:11.5px;cursor:pointer;color:inherit;
  border:1px solid var(--dsh-border,rgba(127,127,127,.3));background:transparent}
.dgho-chip:hover:not(:disabled){background:rgba(127,127,127,.1)}
.dgho-chip.is-active{border-color:#2da44e;color:#2da44e;background:rgba(45,164,78,.1)}
.dgho-chip:disabled{cursor:progress;opacity:.6}
/* 分组：常驻 + 折叠 + 每组勾选 */
.dgho-groups{display:flex;flex-direction:column;gap:6px}
.dgho-group{border:1px solid var(--dsh-border,rgba(127,127,127,.18));border-radius:8px;padding:6px 8px}
.dgho-group.is-off{opacity:.65}
.dgho-group-head{display:flex;align-items:center;gap:8px}
.dgho-group-check{margin:0;cursor:pointer;flex:none}
.dgho-group-toggle{display:flex;align-items:center;gap:6px;flex:1;min-width:0;padding:2px 0;
  background:transparent;border:none;color:inherit;font:inherit;font-size:12px;cursor:pointer;text-align:left}
.dgho-caret{opacity:.55;font-size:10px;width:10px;flex:none}
.dgho-group-label{font-weight:600;flex:none}
.dgho-group-count{font-size:11px;opacity:.55}
.dgho-group-off{margin-left:auto;font-size:11px;opacity:.5;flex:none}
.dgho-list li.is-unpinned{opacity:.45}
.dgho-unpinned{margin-left:auto;font-size:10.5px;opacity:.7}
.dgho-foot{margin:0;font-size:11px;opacity:.5}
.dgho-row-summary{font-size:12px;opacity:.8}
.dgho-btn{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border-radius:14px;
  border:1px solid var(--dsh-border,rgba(127,127,127,.35));background:transparent;color:inherit;
  font-size:12px;cursor:pointer;white-space:nowrap}
.dgho-btn:hover:not(:disabled){background:rgba(127,127,127,.12)}
.dgho-btn:disabled{cursor:progress;opacity:.7}
.dgho-btn-on{border-color:#2da44e;color:#2da44e}
.dgho-btn-err{border-color:#cf222e;color:#cf222e}
.dgho-btn-dot{width:7px;height:7px;border-radius:50%;background:#8c959f}
.dgho-btn-on .dgho-btn-dot{background:#2da44e}
.dgho-float{position:fixed;right:18px;bottom:18px;z-index:60}
/* 设置页里卡片不再需要外框，和宿主其它设置行一样平铺 */
.dgho-settings .dgho-card{padding:4px 0 0;border:none;background:transparent;max-width:760px}
/* 自定义网址输入：跟宿主的输入框同一套 token，不自己配色 */
.dgho-custom{display:flex;flex-direction:column;gap:8px;padding-top:4px}
.dgho-custom-row{display:flex;gap:8px;align-items:stretch;flex-wrap:wrap}
.dgho-input{flex:1 1 260px;min-width:0;padding:8px 10px;font:inherit;font-size:13px;
  color:var(--dsh-text,inherit);background:var(--dsh-surface,rgba(127,127,127,.06));
  border:1px solid var(--dsh-border,rgba(127,127,127,.25));border-radius:8px;outline:none}
.dgho-input:focus-visible{border-color:var(--dsh-accent,#4a7cff)}
.dgho-input:disabled{opacity:.6}
.dgho-custom-hint{margin:0;font-size:12px;opacity:.6;line-height:1.5}
.dgho-custom-msg{margin:0;font-size:12px;line-height:1.5;word-break:break-all}
.dgho-custom-msg.is-ok{color:var(--dsh-success,#3ba55d)}
.dgho-custom-msg.is-bad{color:var(--dsh-danger,#e5534b)}
.dgho-version{margin-left:8px;padding:1px 7px;font-size:10px;font-weight:500;opacity:.55;border:1px solid currentColor;border-radius:999px;vertical-align:2px}
.dgho-remove{margin-left:8px;padding:2px 8px;font:inherit;font-size:11px;cursor:pointer;
  color:inherit;background:transparent;border:1px solid var(--dsh-border,rgba(127,127,127,.25));
  border-radius:6px;opacity:.7}
.dgho-remove:hover{opacity:1}
.dgho-remove:disabled{opacity:.35;cursor:default}
`;

    // 设置页的内容：外层壳（标题、导航、关闭按钮）由宿主画，这里只给页面本体
    function SettingsSection() {
      return h('div', { className: 'dgho-settings' }, h(DetailCard, {}));
    }

    // 侧栏图标：一个「节点 + 连线」的图形，继承宿主当前文字颜色，深浅色都跟
    function NetworkIcon({ size = 18, active = false }) {
      const s = Number(size) || 18;
      const node = (cx, cy, r) => h('circle', { cx, cy, r, fill: 'currentColor' });
      return h(
        'svg',
        { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true', opacity: active ? 1 : 0.85 },
        h('path', {
          d: 'M12 6.5 L12 11 M12 11 L5.5 15.5 M12 11 L18.5 15.5',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
        }),
        node(12, 4.4, 2.6),
        node(5, 18, 2.6),
        node(19, 18, 2.6),
      );
    }

    /* ------------------------------------------------------------ *
     * 挂载
     * ------------------------------------------------------------ */
    function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style');
        style.dataset.dshGithubOptimizer = 'true';
        style.textContent = CSS;
        document.head.append(style);
        return () => style.remove();
      }, 'github-optimizer: styles');

      // 插件详情页：主按钮
      ctx.slots.inject('plugins.detail.section', function* () {
        yield ctx.slots.register({ name: 'plugins.detail.section', id: 'dsh-github-optimizer.main', order: 40 }, (props) =>
          isOurPage(props?.subject) ? h(DetailCard, props) : null,
        );
      });

      // 插件列表行：摘要 + 同一张卡片
      ctx.slots.inject('plugins.row.config', function* () {
        yield ctx.slots.register({ name: 'plugins.row.config', key: `${ROW_ID}#${ROW_ID}` }, RowConfig);
      });
      // 我们自己的包详情页（bundle 那一级）：同样的卡片 + 摘要
      ctx.slots.inject('plugins.bundle.config', function* () {
        yield ctx.slots.register({ name: 'plugins.bundle.config', key: ROW_ID }, RowConfig);
      });

      // 设置侧栏：单独一个「网络节点优化」入口，不再挤在插件管理里
      ctx.slots.inject('settings.section', function* () {
        yield ctx.slots.register(
          { name: 'settings.section', id: 'network-optimizer', order: 46, label: () => '网络节点优化' },
          SettingsSection,
        );
      });
      // 侧栏图标：与上面的 id 一一对应，没注册就只剩默认字形
      ctx.slots.inject('settings.section.icon', function* () {
        yield ctx.slots.register({ name: 'settings.section.icon', id: 'network-optimizer' }, NetworkIcon);
      });

      // 会话里的小按钮：按配置挂到某个槽位，配置变了就换位置
      let mounted = null;
      const mountSession = async () => {
        let placement = 'none';
        try {
          const snap = await callBridge('status');
          placement = snap?.config?.buttonPlacement ?? 'none';
        } catch {
          placement = 'none';
        }
        if (mounted && mounted.placement === placement) return;
        try {
          mounted?.dispose?.();
        } catch {
          /* 槽位可能已随页面卸载 */
        }
        mounted = null;
        const slot = SLOTS[placement];
        if (!slot) return;
        const meta =
          placement === 'sidebar'
            ? { name: slot, id: ROW_ID, order: 40, label: () => 'GitHub 加速' }
            : { name: slot, key: ROW_ID, order: 60 };
        try {
          const dispose = ctx.slots.inject(slot, function* () {
            yield ctx.slots.register(meta, placement === 'floating' ? SessionButton : SessionButton);
          });
          mounted = { placement, dispose };
        } catch {
          mounted = null;
        }
      };

      const onConfig = () => void mountSession();
      ctx.effect(() => {
        window.addEventListener(CONFIG_EVENT, onConfig);
        void mountSession();
        return () => {
          window.removeEventListener(CONFIG_EVENT, onConfig);
          try {
            mounted?.dispose?.();
          } catch {
            /* ignore */
          }
          mounted = null;
        };
      }, 'github-optimizer: session button');
    }

    exports.apply = apply;
    exports.inject = ['slots'];
    exports.name = ROW_ID;
    return module.exports;
  },
});
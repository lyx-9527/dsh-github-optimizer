/**
 * dsh-github-optimizer —— 浏览器半侧
 *
 * 一个开关按钮：网络不通时点一下 → 自动扫描 + 写 hosts；再点一下 → 把
 * 优化前的 hosts 整份还原。按钮放在四个位置之一，用户自己选（设置 → 插件 →
 * GitHub 优化器）。
 *
 * 约定（照宿主已装插件的客户端产物总结，别改）：
 *   - 由 window.__ModuleLoader__.load({ id, factory }) 装载，factory(require)
 *     返回 CommonJS 形状的 exports（apply / inject / name）。
 *   - 只通过 ctx.slots.inject(slot, () => ctx.slots.register(meta, Cmp)) 挂载；
 *     slot 名必须是宿主真实存在的：conversation.session.header.utilities /
 *     conversation.composer.dock / shell.overlay / sidebar.panellist。
 *   - 与宿主通信走自建 bridge：new URL('api/<前缀>/<端点>', document.baseURI)。
 */
window.__ModuleLoader__.load({
  id: 'dsh-github-optimizer',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    const BRIDGE_PATH = 'api/dsh-github-optimizer';

    const SLOTS = {
      header: 'conversation.session.header.utilities',
      composer: 'conversation.composer.dock',
      floating: 'shell.overlay',
      sidebar: 'sidebar.panellist',
    };

    const PLACEMENTS = [
      { id: 'header', label: '对话顶栏右侧', hint: '发消息时也一直看得见' },
      { id: 'composer', label: '输入框上方', hint: '就在输入框上面，最顺手' },
      { id: 'floating', label: '右下角悬浮球', hint: '全局都在，不占任何栏位' },
      { id: 'sidebar', label: '左侧栏', hint: '和插件面板放一起' },
    ];

    const CONFIG_EVENT = 'dsh-github-optimizer:config';

    function bridgeUrl(endpoint) {
      try {
        return new URL(`${BRIDGE_PATH}/${endpoint}`, document.baseURI).toString();
      } catch {
        return `/${BRIDGE_PATH}/${endpoint}`;
      }
    }

    async function callBridge(endpoint, body) {
      const init = { method: body === undefined ? 'GET' : 'POST', cache: 'no-store' };
      if (body !== undefined) {
        init.headers = { 'content-type': 'application/json' };
        init.body = JSON.stringify(body);
      }
      const response = await fetch(bridgeUrl(endpoint), init);
      if (!response.ok) {
        let detail = '';
        try {
          detail = (await response.json())?.message ?? '';
        } catch {
          /* 非 JSON 错误体：只报状态码 */
        }
        throw new Error(detail || `HTTP ${response.status}`);
      }
      return await response.json();
    }

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    /* ---------------------------------------------------------------- *
     * 数据：状态轮询 + 触发
     * ---------------------------------------------------------------- */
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
        }, 5000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [refresh]);

      const toggle = useCallback(async () => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        setError('');
        try {
          const optimized = snap?.phase === 'optimized';
          if (optimized) {
            const result = await callBridge('restore', {});
            if (!result?.ok) setError(result?.message || '恢复失败');
          } else {
            const result = await callBridge('optimize', { rounds: 3 });
            if (!result?.ok) {
              setError(result?.message || '启动优化失败');
            }
          }
          // 优化是后台跑的：这里等到 phase 离开 optimizing 为止（最多 3 分钟）
          for (let i = 0; i < 120; i += 1) {
            await sleep(1500);
            const next = await refresh();
            if (!next) break;
            if (next.phase !== 'optimizing') break;
          }
          if (snap?.phase !== 'optimized') {
            const final = await refresh();
            if (final?.lastError) setError(final.lastError);
          }
        } catch (cause) {
          setError(cause?.message || String(cause));
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      }, [snap, refresh]);

      return { snap, busy, error, toggle, refresh };
    }

    /* ---------------------------------------------------------------- *
     * 按钮
     * ---------------------------------------------------------------- */
    function buttonView(snap, busy) {
      const phase = busy ? 'working' : snap?.phase ?? 'loading';
      if (phase === 'working') return { cls: 'dgho-working', dot: 'busy', text: '正在优化…', tip: '正在扫描各 GitHub 域名并写入 hosts，完成后自动变成「恢复」' };
      if (phase === 'optimizing') return { cls: 'dgho-working', dot: 'busy', text: '正在优化…', tip: '后台正在扫描各 GitHub 域名' };
      if (phase === 'optimized') {
        const n = Array.isArray(snap?.entries) ? snap.entries.length : 0;
        return { cls: 'dgho-on', dot: 'on', text: '恢复 GitHub', tip: `已钉住 ${n} 个域名。再点一下就把 hosts 还原成优化前的样子` };
      }
      if (phase === 'loading') return { cls: 'dgho-idle', dot: 'off', text: 'GitHub 加速', tip: '读取状态中…' };
      return { cls: 'dgho-idle', dot: 'off', text: 'GitHub 加速', tip: '点一下：扫描各域名的最优 IP 并写入 hosts（自动备份，可随时还原）' };
    }

    function ToggleButton() {
      const { snap, busy, error, toggle } = useOptimizer();
      const view = buttonView(snap, busy);
      const label = error ? '重试' : view.text;
      return h(
        'button',
        {
          type: 'button',
          className: `dgho-btn ${view.cls}${error ? ' dgho-err' : ''}`,
          title: error ? `上一次失败：${error}` : view.tip,
          'aria-label': label,
          disabled: view.dot === 'busy',
          onClick: () => {
            void toggle();
          },
        },
        h('span', { className: `dgho-dot dgho-dot-${view.dot}` }),
        h('span', { className: 'dgho-text' }, label),
      );
    }

    function FloatingButton() {
      const { snap, busy, error, toggle } = useOptimizer();
      const view = buttonView(snap, busy);
      const count = Array.isArray(snap?.entries) ? snap.entries.length : 0;
      const sub = error ? String(error).slice(0, 60) : view.dot === 'on' ? `${count} 个域名已钉住` : 'DNS 抽风时点这里';
      return h(
        'div',
        { className: 'dgho-float' },
        h(
          'button',
          {
            type: 'button',
            className: `dgho-fab ${view.cls}${error ? ' dgho-err' : ''}`,
            title: error ? `上一次失败：${error}` : view.tip,
            disabled: view.dot === 'busy',
            onClick: () => {
              void toggle();
            },
          },
          h('span', { className: `dgho-dot dgho-dot-${view.dot}` }),
          h(
            'span',
            { className: 'dgho-fab-body' },
            h('span', { className: 'dgho-fab-title' }, error ? '重试' : view.text),
            h('span', { className: 'dgho-fab-sub' }, sub),
          ),
        ),
      );
    }

    /* ---------------------------------------------------------------- *
     * 插件页：选择按钮位置
     * ---------------------------------------------------------------- */
    function SettingsPanel() {
      const { snap, refresh } = useOptimizer();
      const [saving, setSaving] = useState('');
      const [note, setNote] = useState('');
      const current = snap?.config?.buttonPlacement ?? 'header';

      const pick = useCallback(
        async (id) => {
          setSaving(id);
          setNote('');
          try {
            const result = await callBridge('config', { buttonPlacement: id });
            if (!result?.ok) throw new Error(result?.message || '保存失败');
            window.dispatchEvent(new CustomEvent(CONFIG_EVENT, { detail: { buttonPlacement: id } }));
            setNote('已保存，按钮位置已切换');
            await refresh();
          } catch (cause) {
            setNote(`保存失败：${cause?.message || cause}`);
          } finally {
            setSaving('');
          }
        },
        [refresh],
      );

      return h(
        'section',
        { className: 'dgho-settings', 'aria-label': 'GitHub 优化器' },
        h('h3', { className: 'dgho-settings-title' }, '按钮位置'),
        h(
          'p',
          { className: 'dgho-settings-hint' },
          '网络不通时点按钮一键优化，再点一下就还原。选一个你最顺手的位置，改完立即生效，不用重启。',
        ),
        h(
          'div',
          { className: 'dgho-options' },
          PLACEMENTS.map((item) =>
            h(
              'label',
              { key: item.id, className: `dgho-option${current === item.id ? ' dgho-option-active' : ''}` },
              h('input', {
                type: 'radio',
                name: 'dgho-placement',
                value: item.id,
                checked: current === item.id,
                disabled: saving !== '',
                onChange: () => {
                  void pick(item.id);
                },
              }),
              h(
                'span',
                { className: 'dgho-option-body' },
                h('span', { className: 'dgho-option-label' }, item.label),
                h('span', { className: 'dgho-option-hint' }, item.hint),
              ),
              saving === item.id ? h('span', { className: 'dgho-option-saving' }, '保存中') : null,
            ),
          ),
        ),
        note ? h('p', { className: 'dgho-settings-note', role: 'status' }, note) : null,
        h(
          'p',
          { className: 'dgho-settings-foot' },
          snap?.phase === 'optimized'
            ? `当前：已优化${snap.appliedAt ? `（${String(snap.appliedAt).replace('T', ' ').slice(0, 16)}）` : ''}`
            : '当前：未优化，hosts 保持原样',
        ),
      );
    }

    /* ---------------------------------------------------------------- *
     * 样式
     * ---------------------------------------------------------------- */
    const CSS = `
.dgho-btn{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border-radius:14px;
  border:1px solid var(--dsh-border, rgba(127,127,127,.35));background:var(--dsh-surface, transparent);
  color:var(--dsh-text, inherit);font-size:12px;line-height:1;cursor:pointer;white-space:nowrap;
  transition:background .15s,border-color .15s,opacity .15s}
.dgho-btn:hover:not(:disabled){background:var(--dsh-hover, rgba(127,127,127,.12))}
.dgho-btn:disabled{cursor:progress;opacity:.7}
.dgho-on{border-color:#2da44e;color:#2da44e}
.dgho-err{border-color:#cf222e;color:#cf222e}
.dgho-dot{width:7px;height:7px;border-radius:50%;background:#8c959f;flex:none}
.dgho-dot-on{background:#2da44e}
.dgho-dot-busy{background:#bf8700;animation:dgho-pulse 1s ease-in-out infinite}
.dgho-dot-off{background:#8c959f}
.dgho-working .dgho-dot{animation:dgho-pulse 1s ease-in-out infinite}
@keyframes dgho-pulse{0%,100%{opacity:.35}50%{opacity:1}}
.dgho-float{position:fixed;right:18px;bottom:18px;z-index:60;pointer-events:auto}
.dgho-fab{display:flex;align-items:center;gap:9px;padding:9px 14px;border-radius:12px;cursor:pointer;
  border:1px solid var(--dsh-border, rgba(127,127,127,.35));background:var(--dsh-surface, Canvas);
  color:var(--dsh-text, CanvasText);box-shadow:0 6px 20px rgba(0,0,0,.18);font-size:13px}
.dgho-fab:hover:not(:disabled){transform:translateY(-1px)}
.dgho-fab:disabled{cursor:progress;opacity:.75}
.dgho-fab-body{display:flex;flex-direction:column;align-items:flex-start;line-height:1.25}
.dgho-fab-title{font-weight:600;font-size:12.5px}
.dgho-fab-sub{font-size:11px;opacity:.65}
.dgho-settings{display:flex;flex-direction:column;gap:10px;padding:4px 0}
.dgho-settings-title{margin:0;font-size:14px;font-weight:600}
.dgho-settings-hint{margin:0;font-size:12px;opacity:.7;line-height:1.6}
.dgho-options{display:flex;flex-direction:column;gap:6px}
.dgho-option{display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:8px;cursor:pointer;
  border:1px solid var(--dsh-border, rgba(127,127,127,.25))}
.dgho-option-active{border-color:#2da44e;background:rgba(45,164,78,.08)}
.dgho-option-body{display:flex;flex-direction:column;gap:2px;flex:1}
.dgho-option-label{font-size:13px}
.dgho-option-hint{font-size:11px;opacity:.6}
.dgho-option-saving{font-size:11px;opacity:.7}
.dgho-settings-note{margin:0;font-size:12px;color:#2da44e}
.dgho-settings-foot{margin:0;font-size:11px;opacity:.55}
`;

    /* ---------------------------------------------------------------- *
     * 挂载
     * ---------------------------------------------------------------- */
    let mounted = null;

    function registerButton(ctx, placement) {
      const slot = SLOTS[placement];
      if (!slot) return null;
      const meta =
        placement === 'sidebar'
          ? { name: slot, id: 'dsh-github-optimizer', order: 40, label: () => 'GitHub 加速' }
          : { name: slot, key: 'dsh-github-optimizer', order: 60 };
      const component = placement === 'floating' ? FloatingButton : ToggleButton;
      const dispose = ctx.slots.inject(slot, () => ctx.slots.register(meta, component));
      return { placement, dispose };
    }

    function apply(ctx) {
      let disposed = false;

      const sync = async () => {
        try {
          const snap = await callBridge('status');
          const wanted = snap?.config?.buttonPlacement;
          const placement = SLOTS[wanted] ? wanted : 'header';
          if (disposed) return;
          if (mounted && mounted.placement === placement) return;
          try {
            mounted?.dispose?.();
          } catch {
            /* 旧槽位可能已随页面卸载 */
          }
          mounted = null;
          mounted = registerButton(ctx, placement);
        } catch {
          // 读不到配置（宿主还没就绪 / bridge 未挂上）就用默认位置，别让按钮消失
          if (disposed || mounted) return;
          mounted = registerButton(ctx, 'header');
        }
      };

      const onConfig = () => {
        void sync();
      };

      ctx.effect(() => {
        window.addEventListener(CONFIG_EVENT, onConfig);
        void sync();
        return () => {
          disposed = true;
          window.removeEventListener(CONFIG_EVENT, onConfig);
          try {
            mounted?.dispose?.();
          } catch {
            /* ignore */
          }
          mounted = null;
        };
      }, 'github-optimizer: button mount');

      ctx.effect(() => {
        const style = document.createElement('style');
        style.dataset.dshGithubOptimizer = 'true';
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => style.remove();
      }, 'github-optimizer: styles');

      ctx.slots.inject('plugins.row.config', () =>
        ctx.slots.register(
          { name: 'plugins.row.config', key: 'dsh-github-optimizer#dsh-github-optimizer' },
          SettingsPanel,
        ),
      );
    }

    exports.apply = apply;
    exports.inject = ['slots'];
    exports.name = 'dsh-github-optimizer';
    return module.exports;
  },
});
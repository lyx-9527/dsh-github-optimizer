# dsh-github-optimizer

给 [DeepSeek Harness](https://github.com/deepseek-ai) 用的网络节点优选插件：自动扫描各站点的最优 IP，写进 hosts，绕开 DNS 轮换、黑洞 IP 和证书不匹配这三个坑。

覆盖三组站点（可在配置里只选一部分）：

| 分组 | 域名 |
| --- | --- |
| **GitHub** | github.com / www / api / codeload / assets / raw / objects / avatars / live / collector |
| **PokéCatch** | pokecatch-online.app / www / static.cloudflareinsights.com / netlify / supabase |
| **通用源** | registry.npmjs.org / pypi.org / files.pythonhosted.org / cdn.jsdelivr.net / unpkg.com / cdnjs.cloudflare.com / hf-mirror.com |

> 没收录的：`huggingface.co`（SNI 级阻断，hosts 救不了，请用 `hf-mirror.com`）、Docker Hub（DNS 返回黑洞 IP，需代理）、`gist.github.com`（独立服务，IP 不在 140.82 段）。

> 一句话：**不是"找个快 IP"，而是按域名的证书和服务语义选出唯一可用 IP，并保证它不会拖慢客户端。**

## 为什么需要它

在国内网络环境里，GitHub 的"打不开"通常由三件互不相干的事叠加而成，本机 DNS 一个都解决不了：

1. **DNS 轮换到黑洞 IP。** 同一个域名的多个边缘 IP 里，有一部分已经进了黑洞窗口（TCP 连得上、握手后就超时）。本机 DNS 每次随机给一个，于是时好时坏。
2. **证书只覆盖 `*.github.com`。** 部分边缘节点（如 `20.205.243.x` 段）只发 `CN=*.github.com`，通配符**不匹配裸域名 `github.com`**。把这类 IP 钉进 hosts，`git clone` 会直接报
   `SSL: no alternative certificate subject name matches target hostname 'github.com'`；
   而浏览器在某些路径下会放行，于是表现为"网页能开、git 打不开"。
3. **一个域名钉多条 IP 反而更慢。** `getaddrinfo` 会轮换返回顺序，客户端顺序尝试：首个死 IP 让每次请求白等 6 秒以上；git 还可能连到证书不匹配那台直接失败。

本插件按域名逐个用**严格 TLS 校验 + 该域名自己的正常状态码**多轮探测，最后每个域名只保留一条最稳的 IP。

## 功能

| 工具 | 作用 |
| --- | --- |
| `github_node_scan` | 扫描已选站点（含自定义网址），逐 IP 多轮探测（TCP → 严格 TLS → 状态码），按通过率、延迟排序。只读。 |
| `github_node_apply` | 把优选结果写入 hosts 托管块：自动备份、刷新 DNS 缓存、写后逐条复验。可 `dryRun` 预览。 |
| `github_node_status` | 读取当前托管的 hosts 条目。只读。 |
| `github_node_restore` | 把 hosts 整份还原到优化前的快照；没优化过就什么都不做。 |

**只收录实测通过的域名**，且每个域名的「正常状态码」不同：github.com 必须 200，www 会 301 到 github.com，codeload 301 也正常，supabase 根路径就是 404，`static.cloudflareinsights.com` 根路径超时、只服务 `/cdn-cgi/...`。这些规格都写在 `lib/index.js` 的 `DOMAINS` 表里，测试 `test/sites.mjs` 把它们钉成契约。

两条实测教训（0.3.0 起的行为）：

1. **网络抖一下就整站不钉**太可惜：没有全轮通过的候选时，会挑一个通过过的补一次确认探测，确认也过才用。
2. **写后复验不过的条目绝不能留**：留着死 IP 比不钉更糟（每次请求白等 6 秒）。复验失败会先重试一次，还不过就从 hosts 摘掉，状态里单独列在 `failed`，界面上能看见是哪几个。

## 站点分组（0.5.0 起）

页面上的三组站点**常驻显示**，不再只列已钉住的：

- 每组一个复选框，勾选才参与扫描；**取消勾选不会把已钉的 IP 抹掉**，只是这轮跳过它。至少留一组。
- 点组名折叠/展开。默认展开有钉住条目的组。
- 标题右侧显示「已钉/总数」，例如 `GitHub 6/10 已钉`；没钉的域名灰显，标注「这轮没找到可用 IP」或「未优化」。
- 自定义网址进「自定义」组，同样可勾选、可折叠。

这里有个反直觉的设计，写在这里免得后人改回去：**刷新节点时，本轮没扫的条目会原样保留**（`carried`）。因为「这轮没找到可用 IP」不等于「原来那条 IP 不能用了」——整块覆盖反而会把还能用的条目删掉。

## 自定义网址（0.4.0 起）

内置清单之外的站点，在 **设置 → 网络节点优化** 页底部的「添加自定义网址」里填进去就行：

```
https://www.jsdelivr.com      ← 完整网址、裸域名、带端口都可以
```

回车或点「检测并优化」后，插件会：

1. **解析出域名**，丢掉深路径（探测只打根路径）。裸 IP、IPv6、`file:` 协议、带账号密码的网址会被拒掉——钉一个 IP 再「优化」它没有意义。
2. **用真实 DNS A 记录 + 内置 CF/Fastly 候选池**认出它挂在哪个 CDN，按证书 CN 再确认一次。
3. **严格 TLS 校验 + 多轮探测**挑一个现在真能连通的 IP，写进 hosts，**只动这一个域名**，其它条目原样保留。
4. 加进「自定义」分组，以后点「更新节点」会一起重扫；每组行尾有「移除」按钮，从 hosts 和清单里一起删掉。

自定义域名最多存 20 条，在站点分组里可以单独勾选/取消。找不到可用 IP 时会直接告诉你原因（比如 SNI 级阻断），**不会硬写一个不通的 IP 进去**。

实测通过的：jsDelivr（`www.jsdelivr.com`）、走 Imperva 的 `www.pokemon.com`——后者不在任何内置 CDN 族里，靠真实 DNS 也挑出了可用 IP。

## 一键按钮（可选）

除了让 agent 调工具，插件还带一个按钮，自己就能用：

- **按钮有两个入口**：插件详情页（设置 → 插件 → GitHub 优化器），以及设置侧栏的独立一页 **网络节点优化**（就在「插件管理」附近）。两个入口用的是同一张卡片、同一份状态。
  **网络不通时点一下** → 后台扫描 + 写入 hosts，按钮变成「恢复原样」
- **再点一下** → 把 hosts 整份还原成优化前的样子（有备份就整文件回写，备份丢了就只摘托管块）

**默认只在插件页**，不占对话界面。想随手点的话，同一页下面可以再选一个位置（输入框上方 / 顶栏 / 右下角悬浮 / 左侧栏），改完立即生效，不用重启。

| 位置 | 实际落点 |
| --- | --- |
| 对话顶栏右侧 | `conversation.session.header.utilities` |
| 输入框上方 | `conversation.composer.dock` |
| 右下角悬浮球 | `shell.overlay` |
| 左侧栏 | `sidebar.panellist` |

按钮状态直接反映真实情况：如果 hosts 里已经有托管块（哪怕是 `github_node_apply` 写的、或状态文件丢过），它会显示成「恢复」，不会假装没事。

## 安装

本插件只支持 Windows（要写 `C:\Windows\System32\drivers\etc\hosts`），且 DSH 需要以管理员身份运行。

```bash
# 在 DSH 的 profile 目录里
npm install dsh-github-optimizer
```

或者从源码装：

```bash
git clone <this-repo> dsh-github-optimizer
cd dsh-github-optimizer
```

然后在 DSH 的 **设置 → 插件** 里启用 `dsh-github-optimizer`（bundle patch 会自动把它挂进配置树）。

## 用法

装好后直接对 agent 说"优化一下 GitHub 节点"，或手动调用：

```
github_node_scan   { rounds: 3 }          # 先看每域名选出来的 IP
github_node_apply  { dryRun: true }       # 预览要写什么
github_node_apply  { rounds: 3 }          # 扫描 + 写入 + 复验
```

写入后 hosts 里会多出这样一段（下一次写入会整体替换）：

```
# >>> dsh-github-optimizer >>>
# 由 dsh-github-optimizer 生成于 2026-12-06T09:52:11.000Z —— 手工改会被下次写入覆盖
## 一个域名只钉一个 IP：多 IP 时客户端会轮换，首个死 IP 会让每次请求白等数秒
140.82.121.4	github.com
20.27.177.116	api.github.com
57.155.223.241	codeload.github.com
185.199.111.215	github.githubassets.com
185.199.111.133	raw.githubusercontent.com
185.199.110.133	objects.githubusercontent.com
185.199.109.133	avatars.githubusercontent.com
185.199.111.133	live.github.com
185.199.109.133	collector.github.com
# <<< dsh-github-optimizer <<<
```

## 配置

`cordis.patch.yml` 里可调（也可以在插件详情页覆盖）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `backupDir` | `<DSH_HOME>/gh-optimizer/backups` | hosts 备份目录；每次写入前自动备份 |
| `hostsPath` | `C:\Windows\System32\drivers\etc\hosts` | 目标 hosts 文件 |
| `timeoutMs` | `6000` | 单次探测超时 |
| `concurrency` | `6` | 域名内并发；不建议调高（并发探测会把边缘节点打出限速） |

## 设计要点（踩过的坑）

- **严格证书校验不能关。** `rejectUnauthorized: false` 会让只发 `*.github.com` 的边缘被误判为可用，写进 hosts 后 git 立刻失败。
- **状态码要按域名分别定义。** `codeload.github.com` 正常回 301，`github.com` 必须 200。拿"有响应"当可用，会把任意 Host 都回 301 的机器选进来。
- **域名之间串行、域名内限并发。** 并发探测会互相拖累，测出来的延迟全是假的。
- **一个域名一条 IP。** 多 IP 的 hosts 条目会让客户端在死 IP 上轮换，比不钉还慢。
- **写后复验。** 边缘 IP 可能在几分钟内进黑洞窗口，写进去就死的条目必须当场发现。
- **托管块可整体替换。** 用 `# >>> ... >>>` / `# <<< ... <<<` 标记包裹，重跑不会堆叠。

## 已知限制

- 只支持 Windows（hosts 路径与 `ipconfig /flushdns`）。
- 需要管理员权限写 hosts；非管理员会返回明确错误而不是静默失败。
- 候选 IP 池是内置的常用段 + 本机 DNS 结果；GitHub 换边缘段时需要更新 `DOMAINS[*].pool`。
- 不处理 SNI 阻断：如果链路对特定 SNI 直接 RST，换任何 IP 都没用，本插件不会假装能修好。

## License

MIT
> 首次安装或升级到带按钮的版本后，重启一次 DSH，浏览器里的按钮才会加载（宿主启动时才读 `dsh.client`）。之后换位置、优化、还原都不用再重启。

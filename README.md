这是一个简单美观的 VPS 剩余价值计算器，支持多种货币、自定义汇率，并可以生成精美的分享图片。

![demo](./public/demo1.webp)

![demo](./public/demo2.webp)

✨ **特性**：
- 💰 支持多币种自动汇率转换 (USD, EUR, GBP, JPY 等)
- 📅 自动计算剩余天数和金额
- 🎨 支持深色/浅色模式切换
- 🖼️ **一键生成交易卡片图片** (纯前端生成，无隐私泄露)
- 🔗 **图片可复制为直链分享**（可选，需配置 Cloudflare KV，见下文）
- 🧮 **参数可复算**：点「链接」拿到带 `#` 的地址，对方打开即是同一套价格/周期/日期/手动汇率（自动汇率按打开当天行情重新取数；链接未带溢价时清空本地残留溢价）
- 🕒 **汇率带取数日**：复制文案里写明「1 USD ≈ x CNY（er-api · 2026-12-09）」，争议时有据
- 💾 **输入保存 30 天**：隔天回来价格和日期还在，不用重填
- ⚡ **首屏内联**：构建时把 CSS 与入口 JS 直接内联进 `index.html`，首屏无阻塞外链请求
- 📱 适配移动端和 PC 端

### 汇率来源

1. 主源 [open.er-api.com](https://www.exchangerate-api.com)：每日更新，覆盖全部币种（含 TWD）；
2. 备源 ECB（[frankfurter.dev](https://frankfurter.dev/)）：欧洲央行工作日参考价，不含 TWD，日期是上一个欧洲工作日；
3. 两家都不通时退回手动填写，输入框旁会提示币种没有汇率。

主源不可用自动切备源，页面上的「来源」链接会显示实际用的是哪家、哪一天。

---



## 🚀 部署

### 1Panel / Node.js（自托管）

- **使用源码时**：在项目根目录运行 `npm ci --include=dev` 安装构建依赖，再运行 `npm start` 自动构建并启动服务。使用 1Panel 时，可开启「安装 node_modules」并选择启动命令 `start`，确保安装时包含开发依赖。
- **使用预构建包时**：保留 `dist/`、`package.json`、`server.js`，在项目根目录运行 `node server.js` 即可，无需安装依赖。

服务默认监听 `0.0.0.0:4173`。在 1Panel 中，容器端口填 `4173`，主机端口可自选，例如 `14173`。如设置了环境变量 `PORT`，容器端口需与其一致。

> Node 服务只托管页面与静态资源；「图片直链分享」依赖 Cloudflare Workers 的 KV 绑定，自托管模式下不会出现那两个按钮，其余功能不受影响。

### Cloudflare Pages / Vercel / EdgeOne Pages

本项目是纯静态网站，支持直接部署到任何静态托管平台。

- **构建命令**: `npm run build`
- **输出目录**: `dist`
- EdgeOne Pages：直接导入仓库即可，`edgeone.json` 已配置好构建命令与输出目录。

### Cloudflare Workers

已配置 `wrangler.toml`，支持通过 Workers 部署静态资源：

```bash
npx wrangler deploy
```
#### 一键 Cloudflare 部署：

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/justin0406/vps-jsq)

## 🔗 图片直链分享（可选）

生成分享图后，预览框里会出现两个按钮：

- **复制图片链接** —— 图片上传到 Cloudflare KV，得到 `https://<你的域名>/i/<id>` 直链，可直接贴到聊天里；
- **复制 Markdown** —— 复制 `![VPS 剩余价值](直链)`，直接粘进 README、论坛或笔记。

图片保留 90 天（详见下方额度说明）。

启用步骤：

1. Cloudflare 后台 → **Storage & databases → KV** → Create namespace（如 `vps-jsq-share`），复制其 ID；
2. 把 ID 填进 `wrangler.toml` 的 `[[kv_namespaces]]` 段（本仓库已预填自己的 namespace，换用你自己的时替换 `id` 即可）；
3. 重新部署。

未配置时按钮自动隐藏，站点其余功能不受影响。

接口限制：单图 ≤512KB、仅 webp/png/jpeg、单 IP 每天 4 张、全站每天 12 张，图片保留 90 天。
按这个组合，最坏存储用量 12 × 90 × 512KB ≈ 540MB，低于 KV 免费额度（1GB 存储 / 每天 1000 次写入 /
10 万次读取）；实际导出图 84~120KB，正常使用 90 天只占 20~130MB。
注意三点：① 全站/单 IP 每日额度由 KV 计数器实现，KV 读改写非原子（并发可能漏计数），只能算**软上限**；
代码侧已把上限从 20/10 下调到 12/4 留并发余量，计数键合并成一个 JSON（每张图 2 次 KV 写），计数/落库写失败
返回 503（带 `Retry-After`）而不是 500；② 图片链接的边缘缓存期与 90 天 TTL 对齐，但个别边缘节点可能在 TTL
过期后短暂继续提供副本；③ 分享链接的可复算参数含价格、周期、日期与手动汇率，自动汇率按打开当天行情重新
取数（不保证跨天一致），链接带价格但未带溢价时会清空接收方本地残留的溢价/总价。

建议的 Cloudflare 速率规则（控制台 → Security → WAF → Rate limiting rules，平台侧执行，不随代码部署；
免费档可用规则条数与计数窗口以控制台实测为准）：

| 路径 | 方法 | 建议阈值（同 IP） | 动作 | 作用 |
|---|---|---|---|---|
| `/api/share` | POST | 5 次 / 分钟 | Block（或 Managed Challenge） | 压住并发突发，给 KV 非原子计数兜底 |
| `/i/*` | GET / HEAD | 60 次 / 分钟 | Managed Challenge | 防脚本刷 KV 读（已有边缘缓存 + 404 负缓存兜底） |

费用：Workers **Free 计划**下 KV 超额只会让接口报错（功能当日不可用，UTC 0 点重置），不会产生任何费用。
只有主动升级到 Workers Paid 后，超出部分才计费（约 $0.50/百万次读、$5/百万次写、$0.50/GB·月），
按上面的用量估算即使跑满每月也不到 1 美元。

## 🛠️ 开发与构建

本项目使用 Vite + Tailwind CSS 构建。

1. 安装依赖：
   ```bash
   npm install
   ```

2. 启动本地开发服务器：
   ```bash
   npm run dev
   ```

3. 构建生产环境代码（生成 `dist/` 目录）：
   ```bash
   npm run build
   ```

4. 跑测试（计算逻辑 + Worker 接口冒烟）：
   ```bash
   npm test
   ```

---

## 🔀 上游同步

本仓库是 `verkyer/vps-jsq` 的长期 fork，有明确的偏离面（放弃上游 SVG 卡片分享路线、保留 Worker 分享图 + 可复算链接 + 导出补丁模块）。
偏离清单、分叉现状与合并演练记录见 [UPSTREAM.md](./UPSTREAM.md)；跟上游发版前先读它，不要直接 `git merge`。

---

## 📝 许可证
Apache-2.0 License

# 上游跟进与偏离清单（UPSTREAM）

本仓库是 [`verkyer/vps-jsq`](https://github.com/verkyer/vps-jsq) 的 fork（`justin0406/vps-jsq`）。
上游继续按自己的路线演进（SVG 卡片分享 / 客户端 WebP 导出），本 fork 走的是
「html-to-image 截图 + Canvas 阴影合成 + Worker 分享图 KV」路线。**这不是待 merge 的落后分支，
而是有明确偏离面的长期 fork**：每次跟上游发版时，按本文件逐块决策，不要直接 `git merge` 了事。

> 最近核对：2026-12-27（只读，无网络写入；上游 HEAD `5cfc484`，2026-12-26）。

## 1. 分叉现状（2026-12-27）

| 项 | 值 |
|---|---|
| 上游 / fork | `verkyer/vps-jsq` → `justin0406/vps-jsq` |
| 上游 HEAD | `5cfc484`（v1.5.0a，2026-12-26） |
| fork 基线（三轮审计合并后） | `028c1d0`（main，2026-12-27） |
| ahead / behind | **17 ahead / 3 behind**（`git rev-list --left-right --count upstream/main...HEAD`） |
| behind 的 3 个提交 | `a9a5939` v1.5.0 支持 SVG 卡片分享、WebP 导出和多平台部署；`0c274ca` 修复移动端 Chrome 深色模式周期选中描边；`5cfc484` v1.5.0a 构建期内联首屏资源/加载提示/静态缓存 |
| 为什么 ahead 比报告里的 13 多 4 | 报告（2026-12-27 上午）记的是 13 ahead；之后合并了当天/一周审计修复：`5ea453d`、`661cb19`、`d737585`、`028c1d0` |

查看当前分叉（不触网也需要先有 upstream ref）：

```bash
git remote add upstream https://github.com/verkyer/vps-jsq.git   # 只需一次
git fetch upstream --no-tags
git rev-list --left-right --count upstream/main...HEAD          # -> behind  ahead
git log --oneline HEAD..upstream/main                           # 上游新增，供逐条评估
```

## 2. 永久偏离（合并时拒绝/删除，不要吸收）

| 上游内容 | 本 fork 的替代实现 | 合并动作 |
|---|---|---|
| `src/card.js` + `/card.svg` SVG 卡片分享（v1.5.0） | 纯前端 `html-to-image` 截图（`src/main.js` + `src/export-patches.js`，Canvas 合成阴影） | 不引入 `src/card.js`，不注册 `/card.svg`；冲突时删除该文件及其引用 |
| `@stacksjs/ts-webp` 客户端 WebP 导出 | 浏览器 `canvas.toBlob('image/webp')`，不支持时逐级降级 JPEG（`src/export.js` `encodeCardImage`） | `package.json` 不引入该依赖（含 lock） |
| `edge-functions/[file].js`（EdgeOne 另一套入口） | 根目录 `server.js`（1Panel/Node）+ `edgeone.json` + `public/_headers` | 不引入 `edge-functions/`；保留 fork 的部署形态 |
| 根目录 `demo1.webp` / `demo2.webp` | 已移到 `public/demo1.webp`、`public/demo2.webp`（构建随产物发布） | 不合回根目录 |
| `LICENSE = ISC`、`package.json` 版本 `1.5.0-a`、`repository` 指向上游 | fork 保留 `Apache-2.0`、版本 `1.5.1`、`repository` 指向 fork；`wrangler.toml` 绑 `SHARE_KV` | 冲突取 fork；不要被上游覆盖 |

## 3. fork 自有模块（上游没有，冲突时以 fork 为准）

| 文件 | 职责 |
|---|---|
| `src/worker.js` | 分享图 `POST/GET /api/share`、`GET/HEAD /i/<id>`；KV 存储、日配额（单 IP 4 / 全站 12，单 JSON 键）、流式限长 + 魔数嗅探、nosniff/安全头、边缘缓存 key 去 query、404 负缓存、429 `Retry-After` |
| `src/state.js` | URL hash 可复算链接编解码（`parseState`/`encodeState`）、双汇率源解析（er-api 主 + ECB 备）、`deriveRate` 汇率归属、`buildCopyMarkdown`/`withQuoteFields` 复制文案 |
| `src/calc.js` | 剩余价值计算纯函数（UTC 天数、进度封顶、非法输入归零） |
| `src/rates.js` | 汇率源常量与 `fetchRate`（er-api 主源失败自动切 ECB，8s 超时） |
| `src/quote.js` | 报价联动纯函数（溢价/总价互算与色调状态，`deriveQuoteValues`） |
| `src/export-patches.js` | 导出前 DOM 补丁（日期/数字/下拉）与阴影绘制；阴影参数读 CSS 变量 `--export-shadow-*` |
| `src/export.js` | 导出图像编码降级链（WebP→JPEG→缩放 70%）与 `computeExportPixelRatio` |
| `src/cycles.js` | 周期名称/配色单一来源（`cycles`、`CYCLE_VALUES`、`cycleLabel`） |
| `test/*.test.mjs` + `eslint.config.js` + `.github/workflows/ci.yml` | 单测（calc/state/worker/export/rates/quote）、ESLint、CI（lint → test → build → wrangler dry-run） |
| `server.js` / `edgeone.json` / `public/_headers` | 非 CF 部署形态与静态安全头 |
| `wrangler.toml` 的 `[[kv_namespaces]]` / `[[assets]]` | 绑定 `SHARE_KV` 与 `ASSETS`（上游只声明 assets） |

## 4. 合并演练（2026-12-27，只读，在 /tmp 副本执行）

演练步骤（不碰交付工作区，不改 fork 分支）：

```bash
# 1) 取上游（克隆到 /tmp 是为了让演练副本自带 upstream ref，原工作区不留 remote 改动）
git clone https://github.com/verkyer/vps-jsq.git /tmp/vps-jsq-upstream-probe/up
git clone <本仓库> /tmp/vps-jsq-merge-probe
cd /tmp/vps-jsq-merge-probe
git remote add upstream /tmp/vps-jsq-upstream-probe/up
git fetch upstream
git rev-list --left-right --count upstream/main...HEAD

# 2) 临时合并（--no-commit），只看冲突面；不想动工作区可用 git merge-tree --write-tree HEAD upstream/main
git checkout -b merge-rehearsal
git merge --no-commit --no-ff upstream/main
git status --short
for f in $(git diff --name-only --diff-filter=U); do echo "$f $(grep -c '^<<<<<<<' "$f")"; done
```

### 演练结果：11 个冲突文件 / 34 处冲突块

| 文件 | 冲突块 | 类型 | 处理原则 |
|---|---:|---|---|
| `src/main.js` | 9 | content | 冲突最大。保留 fork 的模块化（state/calc/rates/quote/export/export-patches）+ V1/V2/V7/V8 修复 + 分享/导出逻辑；上游 v1.5.0 把卡片分享/WebP 导出换成了 `card.js` 路线，相关 hunk 直接丢弃；上游 v1.5.0a 的加载条/inert/首屏内联已在 `c4da3e0` 吸收，重复冲突取 fork |
| `server.js` | 5 | add/add | 保留 fork 版（仅托管页面与静态资源，不暴露 KV 依赖） |
| `index.html` | 4 | content | 以 fork 为主（hash 按钮/导出布局/加载条/inert）；只人工摘取上游移动端样式修复类改动（如 `0c274ca` 周期描边是否尚未吸收） |
| `package-lock.json` | 4 | content | 不手工合并：取 fork 的 `package.json` 后 `npm install` 重新生成 |
| `README.md` | 3 | content | 保留 fork 的部署/额度/UPSTREAM 说明，摘入上游新增的使用说明 |
| `package.json` | 2 | content | 保留 fork 依赖与脚本（eslint / html-to-image / wrangler / 测试脚本）；不引入 `@stacksjs/ts-webp`；版本号取高 |
| `src/style.css` | 2 | content | 保留 fork 的 `--export-shadow-*` 与分享按钮样式，再叠加上游视觉修复 |
| `vite.config.js` | 2 | content | 保留 fork 的内联插件防崩 + 产物断言（上游也有内联实现，但无断言） |
| `public/_headers` | 1 | add/add | 保留 fork 版（nosniff / Referrer-Policy / Permissions-Policy） |
| `src/cycles.js` | 1 | add/add | 保留 fork 版（`CYCLE_VALUES`/`cycleLabel` 为单一来源；配色与上游对照后补差） |
| `src/worker.js` | 1 | content | 保留 fork 版（分享 API + KV + 配额 + 安全头）；只摘取上游真正的 bug 修复（若有） |

合并时上游会以「新增文件」带入（无冲突，但需主动删除/决定）：
`src/card.js`、`edge-functions/[file].js`、`demo1.webp`、`demo2.webp`。

### 合并后必跑（任一步失败不得提交/推送）

```bash
npm ci
npm test                 # 48+ 用例全绿（含新增 rates/quote/export）
npm run lint
npm run build            # 含 vite 产物断言
npx wrangler deploy --dry-run --outdir ./dist-dry
```

再人工浏览器冒烟：生成图片（Chrome WebP / Safari JPEG 降级）、复制文本/链接/Markdown、
切换币种窗口期提示、分享图上传与 `/i/<id>` 取图。演练/合并后把新的 ahead/behind 与冲突面
更新回本文件第 1、4 节。

## 5. 明确不做的事

- 不把上游 SVG 卡片分享 / `src/card.js` / `/card.svg` / `@stacksjs/ts-webp` 路线合并进来。
- 不把分享图计数迁到 Durable Objects（继续 KV + 边缘缓存 + WAF 速率规则 + 额度收紧，见 README）。
- 不引入前端框架/构建期 SSR 或替换 `html-to-image`。
- 不为了「自动汇率也写进 hash」改变可复算链接口径（自动汇率按打开当天行情，已在 README 写明）。

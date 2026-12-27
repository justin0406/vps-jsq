import { defineConfig } from 'vite';

// 只处理构建后的首页，保留分享图导出等动态导入的独立文件。
const MAX_INLINE_PAGE_BYTES = 300 * 1024;

export function optimizePage(_, bundle) {
  const page = bundle['index.html'];
  if (!page) throw new Error('optimize-page：构建产物缺少 index.html');
  const html = page.source.replace(
    /<(script|style|pre|textarea)\b[^>]*>[\s\S]*?<\/\1>|<!--[\s\S]*?-->|[ \t]*\r?\n\s*/gi,
    part => part.startsWith('<!--') ? '' : part.startsWith('<') ? part : ' ',
  );

  let entry = '';
  let inlinedCss = 0;
  page.source = html
    .replace(/<link rel="stylesheet"[^>]* href="\/(assets\/[^" ]+\.css)">/g, (match, file) => {
      // Vite 输出形态变化导致找不到产物时不要崩在 undefined.source，
      // 保留原标签交给末尾断言报明确错误（不静默退化成外链）
      const css = bundle[file]?.source;
      if (typeof css !== 'string') return match;
      delete bundle[file];
      inlinedCss++;
      return `<style>${css.replace(/<\/style/gi, '<\\/style')}</style>`;
    })
    .replace(/<script type="module"[^>]* src="\/([^" ]+\.js)"><\/script>/g, (tag, file) => {
      if (!bundle[file]?.isEntry) return tag;
      if (bundle[file].exports.length) throw new Error('入口被其他模块引用，不能直接内联');
      const js = bundle[file].code;
      delete bundle[file];
      entry += `<script type="module">${js.replace(/<\/script/gi, '<\\/script')}</script>`;
      return '';
    })
    .replace('</body>', () => `${entry}</body>`);

  // 产物断言：内联形态一旦退化（如 Vite 升级后属性顺序/格式变化导致正则不再命中），
  // 在构建期直接失败（CI 的 build 步骤即门禁），而不是线上留一个指向不存在文件的外链脚本
  const output = page.source;
  const problems = [];
  if (/<link\b[^>]*rel="stylesheet"/i.test(output)) problems.push('仍存在未内联的外链样式');
  if (/<script\b[^>]*type="module"[^>]*\bsrc=/i.test(output)) problems.push('仍存在未内联的外链入口脚本');
  if (inlinedCss === 0 || !/<style>[\s\S]*<\/style>/.test(output)) problems.push('缺少内联 <style>');
  if (!/<script type="module">[\s\S]*<\/script>/.test(output)) problems.push('缺少内联入口 <script type="module">');
  const bytes = new TextEncoder().encode(output).length;
  if (bytes > MAX_INLINE_PAGE_BYTES) {
    problems.push(`内联后 index.html 过大（${bytes} 字节 > ${MAX_INLINE_PAGE_BYTES} 字节）`);
  }
  if (problems.length) {
    throw new Error(`optimize-page 构建产物断言失败：${problems.join('；')}`);
  }
}

export default defineConfig({
  root: '.',
  plugins: [
    {
      name: 'optimize-page',
      apply: 'build',
      enforce: 'pre',
      generateBundle: { order: 'post', handler: optimizePage },
    },
  ],
  server: {
    // 默认只绑回环：局域网暴露的 dev server 曾是 esbuild CVE 的利用面；
    // 需要手机真机联调时用 `npm run dev -- --host` 显式打开
    host: '127.0.0.1',
    port: 5173,
  },
  build: {
    modulePreload: { polyfill: false },
    // 入口与 index.html 同级，内联后相对动态导入仍指向 ./assets/。
    rollupOptions: { output: { entryFileNames: '[name]-[hash].js' } },
    outDir: 'dist',
    emptyOutDir: true,
  }
});

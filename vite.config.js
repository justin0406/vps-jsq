import { defineConfig } from 'vite';

// 只处理构建后的首页，保留分享图导出等动态导入的独立文件。
function optimizePage(_, bundle) {
  const page = bundle['index.html'];
  const html = page.source.replace(
    /<(script|style|pre|textarea)\b[^>]*>[\s\S]*?<\/\1>|<!--[\s\S]*?-->|[ \t]*\r?\n\s*/gi,
    part => part.startsWith('<!--') ? '' : part.startsWith('<') ? part : ' ',
  );

  let entry = '';
  page.source = html
    .replace(/<link rel="stylesheet"[^>]* href="\/(assets\/[^" ]+\.css)">/g, (_, file) => {
      const css = bundle[file].source;
      delete bundle[file];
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

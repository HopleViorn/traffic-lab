// 把 vite build 产物压成单文件 HTML：内联全部 CSS 与 JS，无任何外部请求。
// 用法：node tools/export-standalone.js [--out 路径]
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = path.join(root, 'dist');

const argOut = process.argv.indexOf('--out');
const outPath = argOut > -1 && process.argv[argOut + 1]
  ? path.resolve(process.argv[argOut + 1])
  : path.join(dist, 'standalone', 'traffic-lab.html');

const read = (p) => readFile(p, 'utf8');

// 1. 收集 dist 里的静态资源
const assets = await readdir(path.join(dist, 'assets'));
const cssFile = assets.find((f) => f.endsWith('.css'));
const jsFile = assets.find((f) => f.endsWith('.js'));
if (!jsFile) throw new Error('dist/assets 里没有找到 js 产物，先跑 npm run build');

const css = cssFile ? await read(path.join(dist, 'assets', cssFile)) : '';
const js = await read(path.join(dist, 'assets', jsFile));
let html = await read(path.join(dist, 'index.html'));

// 内联的 JS 不能出现字面量 </script，否则 HTML 解析器会提前收尾
const safeJs = js.replace(/<\/script/gi, '<\\/script');
const safeCss = css.replace(/<\/style/gi, '<\\/style');

// 2. 去掉预加载与旧引用，换成内联块
html = html
  .replace(/<link[^>]+rel="modulepreload"[^>]*>\s*/gi, '')
  .replace(/<link[^>]+rel="stylesheet"[^>]*href="([^"]+)"[^>]*>\s*/gi, '')
  .replace(/<script[^>]+src="([^"]+)"[^>]*><\/script>\s*/gi, '');

const headClose = html.indexOf('</head>');
if (headClose < 0) throw new Error('index.html 缺少 </head>');
const injection = [
  safeCss ? `<style>${safeCss}</style>` : '',
  `<script type="module">${safeJs}</script>`
].filter(Boolean).join('\n');
html = html.slice(0, headClose) + injection + '\n' + html.slice(headClose);

// 3. 记一笔构建来源
let sha = '';
try {
  sha = execSync('git rev-parse --short HEAD', { cwd: root }).toString().trim();
} catch { /* 不是 git 仓库也无所谓 */ }
const stamp = `<!-- Traffic Lab standalone · ${sha || 'unknown'} · ${new Date().toISOString()} · 无外部依赖 -->\n`;
html = stamp + html;

// 4. 校验：不应再有任何外部引用
const external = [...html.matchAll(/(?:src|href)="(?!data:|#|javascript:)([^"]+)"/gi)].map((m) => m[1]);
if (external.length) {
  throw new Error('仍然存在外部引用：' + external.join(', '));
}

await mkdir(path.dirname(outPath), { recursive: true });
await writeFile(outPath, html);
const kb = (Buffer.byteLength(html) / 1024).toFixed(1);
console.log(`✓ 单文件导出 ${path.relative(root, outPath) || outPath} (${kb} kB, js ${(js.length / 1024).toFixed(1)} kB + css ${(css.length / 1024).toFixed(1)} kB)`);
console.log(`  外部请求：0，可直接双击打开或放到任意静态托管`);

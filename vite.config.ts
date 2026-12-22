import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

/**
 * Emit sw.js with the exact list of built files, so the service worker can
 * cache the whole game on the first visit and it works offline afterwards.
 */
function serviceWorker(): Plugin {
  return {
    name: 'tidebound-service-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      const files = Object.keys(bundle)
        .filter((f) => !f.endsWith('.map'))
        .map((f) => `./${f}`);
      const icons = ['./icon.svg', './favicon.ico', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];
      const precache = ['./', ...files.filter((f) => f !== './index.html'), './index.html', './manifest.webmanifest', ...icons];
      // Built files have a hash in their names, but the page, icons and manifest
      // don't. Hash their contents too, or changing only those would never
      // reach anyone who already has the old copies cached.
      const hash = createHash('sha256').update(precache.join('\n'));
      const root = (path: string) => new URL(path, import.meta.url);
      hash.update(readFileSync(root('./index.html')));
      for (const name of readdirSync(root('./public')).sort()) hash.update(name).update(readFileSync(root(`./public/${name}`)));
      const version = hash.digest('hex').slice(0, 12);
      const source = readFileSync(new URL('./sw.template.js', import.meta.url), 'utf8')
        .replace('__PRECACHE__', JSON.stringify([...new Set(precache)], null, 2))
        .replace('__VERSION__', version);
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

/** Where the game is published. Used for the sitemap and robots.txt. */
const SITE_URL = 'https://tidebound.isstiaung.me/';

/** robots.txt and a sitemap, dated with the build so search engines see fresh content. */
function seoFiles(): Plugin {
  return {
    name: 'tidebound-seo-files',
    apply: 'build',
    generateBundle() {
      const today = new Date().toISOString().slice(0, 10);
      this.emitFile({ type: 'asset', fileName: 'robots.txt', source: `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}sitemap.xml\n` });
      this.emitFile({
        type: 'asset',
        fileName: 'sitemap.xml',
        source: `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${SITE_URL}</loc>
    <lastmod>${today}</lastmod>
  </url>
</urlset>
`,
      });
    },
  };
}

/** The bundled fonts, with the copyright notice embedded in each font file. */
const FONTS = [
  {
    name: 'im-fell-english',
    notice: '© 2007 Igino Marini (www.iginomarini.com)\nWith Reserved Font Names IM FELL English Roman and IM FELL English Italic',
  },
  { name: 'outfit', notice: 'Copyright 2021 The Outfit Project Authors (https://github.com/Outfitio/Outfit-Fonts)' },
];

/** The fonts' license (OFL 1.1) says it must travel with the font files, so publish it beside them. */
function fontLicenses(): Plugin {
  return {
    name: 'tidebound-font-licenses',
    apply: 'build',
    generateBundle() {
      for (const { name, notice } of FONTS) {
        const text = readFileSync(new URL(`./node_modules/@fontsource/${name}/LICENSE`, import.meta.url), 'utf8');
        // The package's own first line isn't always the real copyright holder.
        const license = text.slice(text.indexOf('This Font Software is licensed'));
        this.emitFile({ type: 'asset', fileName: `licenses/${name}.txt`, source: `${notice}\n\n${license}` });
      }
    },
  };
}

// base: './' keeps every asset path relative, so the build works from any
// host or sub-path (GitHub Pages, Netlify, Vercel, S3, a USB stick...).
export default defineConfig({
  base: './',
  build: { target: 'es2022' },
  plugins: [serviceWorker(), seoFiles(), fontLicenses()],
});

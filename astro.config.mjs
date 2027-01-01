import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import sitemap from '@astrojs/sitemap';

import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  site: 'https://k-patch.github.io',
  integrations: [
    react(),
    sitemap({
      // List canonical patch pages and omit game hubs and retired URLs.
      filter: (page) => {
        const pathname = decodeURI(new URL(page).pathname);
        if (/^\/games\/[^/]+\/?$/.test(pathname)) return false;
        if (/^\/patches\//.test(pathname)) return false;
        if (/^\/games\/브레스엣지\/한글-음성-패치\/?$/.test(pathname)) return false;
        return true;
      },
      i18n: {
        defaultLocale: 'ko',
        locales: {
          ko: 'ko-KR',
        },
      },
    }),
  ],
  output: 'static',

  build: {
    assets: 'assets'
  },
  vite: {
    plugins: [tailwindcss()]
  }
});

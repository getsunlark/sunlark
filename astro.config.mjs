import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  site: 'https://getsunlark.com',
  output: 'server',
  security: {
    // Stripe webhooks POST without an Origin header and are verified via HMAC-SHA256
    checkOrigin: false,
  },
  adapter: cloudflare({
    platformProxy: {
      enabled: true,
    },
    imageService: 'passthrough',
  }),
  vite: {
    plugins: [tailwindcss()],
  },
});

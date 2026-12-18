import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  output: 'server',
  session: false,
  security: {
    // Stripe webhooks POST without an Origin header and are verified via HMAC-SHA256
    checkOrigin: false,
  },
  adapter: cloudflare({
    imageService: 'passthrough',
    ...(process.env.WRANGLER_CONFIG_PATH ? { configPath: process.env.WRANGLER_CONFIG_PATH } : {}),
  }),
  vite: {
    plugins: [tailwindcss()],
  },
});

import { defineConfig } from 'astro/config';
import site from './ladder.config.ts';
import ladder from './src/integrations/ladder.ts';

export default defineConfig({
  integrations: [ladder(site)],
  devToolbar: { enabled: false },
});

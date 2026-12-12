import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/ui/**/*.test.{js,jsx}'],
    environment: 'jsdom',
    setupFiles: ['test/ui/setup.js'],
  },
});

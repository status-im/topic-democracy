import { defineConfig } from 'vite';
export default defineConfig({
  root: 'app',
  base: './',
  publicDir: '../deployments',
  server: { host: '127.0.0.1' },
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rolldownOptions: { input: ['app/index.html', 'app/delegation.html'], output: { codeSplitting: { groups: [
      { name: 'react', test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/ },
    ] } } },
  },
});

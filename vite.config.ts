import { defineConfig } from 'vite';
import { execFile } from 'node:child_process';
import { glob } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const project = fileURLToPath(new URL('.', import.meta.url));
const factoryModules = new Map([
  ['virtual:verified-enrolled-factory-bytecode', 'PackedProposalFactory.sol:VerifiedEnrolledProposalFactory'],
  ['virtual:complete-token-factory-bytecode', 'PackedProposalFactory.sol:PackedProposalFactory'],
  ['virtual:private-factory-bytecode', 'PrivateProposalFactory.sol:PrivateProposalFactory'],
  ['virtual:batch-private-factory-bytecode', 'BatchPrivateProposalFactory.sol:BatchPrivateProposalFactory'],
  ['virtual:optimistic-factory-bytecode', 'OptimisticProposalFactory.sol:OptimisticProposalFactory']
]);

export default defineConfig({
  root: 'app',
  base: './',
  publicDir: '../deployments',
  server: { host: '127.0.0.1' },
  plugins: [{
    name: 'proposal-factory-bytecode',
    resolveId(id) { if (factoryModules.has(id)) return '\0' + id; },
    async load(id) {
      const contract = id.startsWith('\0') && factoryModules.get(id.slice(1));
      if (!contract) return;
      this.addWatchFile(resolve(project, 'foundry.toml'));
      for await (const file of glob('contracts/**/*.sol', { cwd: project })) this.addWatchFile(resolve(project, file));
      const { stdout } = await run('forge', ['inspect', 'contracts/democracy/proposal/' + contract, 'bytecode'],
        { cwd: project, windowsHide: true });
      const code = stdout.trim();
      if (!/^0x(?:[\da-f]{2})+$/i.test(code)) throw Error('Forge returned invalid proposal factory creation bytecode.');
      return `export default "${code}"`;
    }
  }],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rolldownOptions: { input: ['app/index.html', 'app/delegation.html'], output: { codeSplitting: { groups: [
      { name: 'react', test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/ },
    ] } } },
  },
});

import * as esbuild from 'esbuild';
import { readdirSync, rmSync, existsSync } from 'node:fs';

const prod = process.argv.includes('--production');
const tests = process.argv.includes('--tests');
const watch = process.argv.includes('--watch');

const common = { bundle: true, sourcemap: !prod, minify: prod, logLevel: 'info', target: 'es2022' };

const builds = [
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'out/extension.js', platform: 'node', format: 'cjs', external: ['vscode'] },
  { ...common, entryPoints: ['webview/request.ts', 'webview/env.ts'], outdir: 'out/webview', platform: 'browser', format: 'iife' },
];

if (tests) {
  if (existsSync('out-test')) rmSync('out-test', { recursive: true });
  const unit = readdirSync('test/unit').filter((f) => f.endsWith('.test.ts')).map((f) => `test/unit/${f}`);
  builds.push({ ...common, logLevel: 'warning', entryPoints: unit, outdir: 'out-test', platform: 'node', format: 'cjs', external: ['vscode'] });
}
if (existsSync('test/e2e')) {
  builds.push({ ...common, logLevel: 'warning', entryPoints: readdirSync('test/e2e').filter((f) => f.endsWith('.ts')).map((f) => `test/e2e/${f}`), outdir: 'out-test-e2e', platform: 'node', format: 'cjs', external: ['vscode', '@vscode/test-electron', 'mocha'] });
}

if (watch) {
  for (const b of builds) (await esbuild.context(b)).watch();
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}

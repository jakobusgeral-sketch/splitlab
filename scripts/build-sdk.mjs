// Builds the SDK: an IIFE bundle for <script> tags and an ES module for bundlers/Node.
import { build } from 'esbuild';
import { execSync } from 'node:child_process';

const common = { bundle: true, sourcemap: true, target: ['es2019'], logLevel: 'info' };
await build({ ...common, entryPoints: ['src/sdk/browser.ts'], outfile: 'dist/sdk/splitlab.js', format: 'iife', minify: true, platform: 'browser' });
await build({ ...common, entryPoints: ['src/sdk/index.ts'], outfile: 'dist/sdk/splitlab.mjs', format: 'esm', platform: 'neutral' });
await build({ ...common, entryPoints: ['src/sdk/index.ts'], outfile: 'dist/sdk/splitlab.cjs', format: 'cjs', platform: 'node' });
// Type declarations.
execSync('npx tsc src/sdk/index.ts --declaration --emitDeclarationOnly --skipLibCheck --target es2022 --moduleResolution bundler --module esnext --lib es2022,dom --outDir dist/sdk/types', { stdio: 'inherit' });

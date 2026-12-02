import { build } from 'esbuild';

await build({
  entryPoints: ['src/client.mjs'],
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
  format: 'esm',
  outfile: 'dist/checkout.js',
  minify: true,
});

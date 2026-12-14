// Chạy kịch bản e2e (mock server + module crypto thật) trong Node: npm run test:e2e
import { build } from 'esbuild';
const result = await build({
  entryPoints: ['test-e2e/e2e.mjs'], bundle: true, platform: 'node', format: 'esm', jsx: 'automatic', write: false, logLevel: 'error',
  footer: { js: '//# sourceURL=medshare-e2e.mjs' },
  define: { 'import.meta.env.BASE_URL': '"/"', 'import.meta.env.VITE_USE_MOCK': '"true"', 'import.meta.env.VITE_API_BASE': '"/api/v1"', 'import.meta.env.VITE_CSRF_HEADER': '"X-CSRF-Token"' },
});
await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}#medshare-e2e`);

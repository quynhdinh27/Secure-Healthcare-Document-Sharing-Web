// Anonymous GETs only. No cookie jar, credentials, redirects or response dumps.
import { ok } from 'node:assert/strict';

const origin = URL.parse(process.argv[2]);
if (!origin || !['http:', 'https:'].includes(origin.protocol) || origin.pathname !== '/'
    || origin.username || origin.password || origin.search || origin.hash || process.argv.length !== 3) {
  console.error('Usage: node deploy/smoke.mjs https://medkey.example.com');
  process.exit(2);
}

async function get(path, status, mime) {
  const response = await fetch(new URL(path, origin), {
    redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(10_000),
    headers: { Accept: mime === 'text/html' ? mime : '*/*' },
  }).catch((error) => {
    throw new Error(`${path} request failed (${error.cause?.code || error.name})`);
  });
  ok(response.status === status, `${path} expected HTTP ${status}, received ${response.status}`);
  const type = response.headers.get('content-type')?.split(';')[0].trim();
  ok(type === mime || (mime === 'text/javascript' && type === 'application/javascript'),
    `${path} expected ${mime}`);
  return response;
}

async function json(path, status = 200) {
  const response = await get(path, status, 'application/json');
  const data = await response.json().catch(() => { throw new Error(`${path} returned invalid JSON`); });
  return { data, headers: response.headers };
}

async function verify() {
  const page = await (await get('/', 200, 'text/html')).text();
  const deepLink = await (await get('/folders/demo/members', 200, 'text/html')).text();
  ok(page.includes('id="root"') && page === deepLink, 'SPA fallback failed');
  const assets = [...page.matchAll(/(?:src|href)="(\/assets\/[\w.-]+-[\w-]{6,}\.(js|css))"/g)];
  for (const ext of ['js', 'css']) {
    ok(assets.some((match) => match[2] === ext), `Missing hashed ${ext} asset`);
  }
  for (const [, path, ext] of assets) {
    const asset = await get(path, 200, ext === 'js' ? 'text/javascript' : 'text/css');
    const body = await asset.text();
    ok(body.trim() && !body.trimStart().startsWith('<'), `${path} expected built asset`);
    if (ext === 'js') ok(!/\/mock-[\w-]+\.js/.test(body), 'Mock API bundle detected');
  }
  console.log('PASS  SPA deep link and production assets');

  for (const path of ['/health/live', '/health/ready']) {
    const { data } = await json(path);
    ok(data?.status === 'ok' && data.mode !== 'in-memory', `${path} failed`);
  }
  console.log('PASS  API liveness and database readiness');

  const { data: me } = await json('/api/v1/auth/me', 401);
  ok(me?.code === 'UNAUTHENTICATED', 'Unexpected anonymous session');
  const { data, headers } = await json('/api/v1/auth/csrf');
  const local = origin.origin === 'http://127.0.0.1:4180';
  const prefix = local ? 'medkey_local_csrf=' : 'medshare_csrf=';
  const cookie = headers.getSetCookie().find((value) => value.startsWith(prefix));
  ok(typeof data?.csrfToken === 'string' && data.csrfToken.length > 0
    && cookie?.split(';')[0] === prefix + encodeURIComponent(data.csrfToken), 'CSRF cookie mismatch');
  if (local || origin.protocol === 'https:') ok(/;\s*Secure(?:;|$)/i.test(cookie), 'Missing Secure on CSRF cookie');
  await json('/api/v1/__smoke_missing', 404);
  console.log('PASS  Anonymous session, CSRF cookie and API 404');
}

verify().catch((error) => {
  console.error('FAIL ', error.message);
  process.exitCode = 1;
});

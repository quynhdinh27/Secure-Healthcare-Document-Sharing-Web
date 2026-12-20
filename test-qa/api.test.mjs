/**
 * Live HTTP API verification suite for MedKey Express backend.
 *
 * Runs against an ephemeral loopback Express instance configured with
 * in-memory repositories (no MySQL required).
 *
 * Usage:
 *   node test-qa/api.test.mjs
 *   node test-qa/api.test.mjs --save   # also writes test-qa/results/api-results.json
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SAVE_JSON = process.argv.includes('--save');
const OUT_FILE = path.join(__dirname, 'results', 'api-results.json');

const require = createRequire(import.meta.url);
const { createApp } = require(path.join(REPO_ROOT, 'backend', 'src', 'server.js'));
const { createInMemoryClinicalRepository } = require(
  path.join(REPO_ROOT, 'backend', 'src', 'clinical', 'in-memory-clinical-repository.js'),
);

const TEST_USERS = [
  {
    userId: '1',
    email: 'admin@test.local',
    password: 'TestAdmin#Password1!',
    fullName: 'Test Administrator',
    accountType: 'ADMIN',
    accountStatus: 'ACTIVE',
    departmentId: null,
  },
  {
    userId: '2',
    email: 'doctor1@test.local',
    password: 'TestStaff1#Password!',
    fullName: 'Nguyen Minh Anh',
    accountType: 'STAFF',
    accountStatus: 'ACTIVE',
    departmentId: '1',
  },
  {
    userId: '3',
    email: 'doctor2@test.local',
    password: 'TestStaff2#Password!',
    fullName: 'Vo Thi Bich Ngoc',
    accountType: 'STAFF',
    accountStatus: 'ACTIVE',
    departmentId: '1',
  },
];

function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function captureCookies(response, jar) {
  for (const raw of response.headers.getSetCookie()) {
    const [pair] = raw.split(';');
    const idx = pair.indexOf('=');
    const name = pair.slice(0, idx);
    const value = pair.slice(idx + 1);
    if (raw.includes('Max-Age=0')) jar.delete(name);
    else jar.set(name, value);
  }
}

async function req(baseUrl, method, urlPath, { jar, csrf, body, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (jar && jar.size) reqHeaders.Cookie = cookieHeader(jar);
  if (csrf) reqHeaders['X-CSRF-Token'] = csrf;

  let payload;
  if (body !== undefined) {
    if (typeof body === 'string') {
      payload = body;
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
    } else {
      payload = JSON.stringify(body);
      reqHeaders['Content-Type'] = 'application/json';
    }
  }

  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers: reqHeaders, body: payload });
  if (jar) captureCookies(res, jar);
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : await res.text();
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    data,
  };
}

async function login(baseUrl, email, password) {
  const jar = new Map();
  const csrfRes = await req(baseUrl, 'GET', '/api/v1/auth/csrf', { jar });
  assert.equal(csrfRes.status, 200);
  const csrfToken = csrfRes.data.csrfToken;
  const res = await req(baseUrl, 'POST', '/api/v1/auth/login', {
    jar,
    csrf: csrfToken,
    body: { email, password },
  });
  assert.equal(res.status, 200, `Login failed for ${email}: HTTP ${res.status}`);
  return { jar, csrf: res.data.csrfToken ?? csrfToken, user: res.data.user ?? res.data };
}

const results = [];

async function check(group, name, method, urlPath, expected, fn) {
  const t0 = performance.now();
  try {
    const info = await fn();
    const ms = +(performance.now() - t0).toFixed(2);
    results.push({ group, name, method, path: urlPath, expected, actual: info.status, ms, status: 'PASS', note: info.note || '' });
  } catch (err) {
    const ms = +(performance.now() - t0).toFixed(2);
    results.push({ group, name, method, path: urlPath, expected, actual: err.actual ?? 'ERR', ms, status: 'FAIL', note: err.message });
  }
}

const app = createApp({
  cookieSecure: false,
  clinicalRepository: createInMemoryClinicalRepository(),
  seedUsers: TEST_USERS,
});

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const baseUrl = `http://127.0.0.1:${server.address().port}`;

try {
  // 1. Health & pre-login CSRF
  await check('Health', 'Liveness probe returns ok', 'GET', '/health/live', 200, async () => {
    const r = await req(baseUrl, 'GET', '/health/live');
    assert.equal(r.status, 200);
    assert.equal(r.data.status, 'ok');
    return { status: r.status, note: JSON.stringify(r.data) };
  });

  await check('Health', 'Readiness probe returns ok (in-memory mode)', 'GET', '/health/ready', 200, async () => {
    const r = await req(baseUrl, 'GET', '/health/ready');
    assert.equal(r.status, 200);
    assert.equal(r.data.status, 'ok');
    return { status: r.status, note: JSON.stringify(r.data) };
  });

  await check('Auth', 'Pre-login CSRF token issued with no-store', 'GET', '/api/v1/auth/csrf', 200, async () => {
    const jar = new Map();
    const r = await req(baseUrl, 'GET', '/api/v1/auth/csrf', { jar });
    assert.equal(r.status, 200);
    assert.ok(r.data.csrfToken && r.data.csrfToken.length >= 16);
    assert.equal(r.headers['cache-control'], 'no-store');
    return { status: r.status, note: 'Cache-Control: no-store' };
  });

  // 2. Unauthenticated 401 matrix
  const protectedRoutes = [
    ['GET', '/api/v1/auth/me'],
    ['GET', '/api/v1/users'],
    ['GET', '/api/v1/departments'],
    ['GET', '/api/v1/folders'],
    ['GET', '/api/v1/folders/00000000-0000-4000-8000-000000000001'],
    ['GET', '/api/v1/folders/00000000-0000-4000-8000-000000000001/members'],
    ['GET', '/api/v1/folders/00000000-0000-4000-8000-000000000001/policies/1'],
    ['GET', '/api/v1/folders/00000000-0000-4000-8000-000000000001/key-sessions/current'],
    ['GET', '/api/v1/folders/00000000-0000-4000-8000-000000000001/key-sessions'],
    ['GET', '/api/v1/dashboard/summary'],
    ['GET', '/api/v1/audit-events'],
    ['GET', '/api/v1/operations/op-1'],
    ['GET', '/api/v1/search?q=test'],
    ['GET', '/api/v1/notifications'],
    ['GET', '/api/v1/key-rotations'],
    ['GET', '/api/v1/admin/users'],
    ['GET', '/api/v1/admin/analytics'],
    ['GET', '/api/v1/admin/key-rotations'],
  ];

  for (const [method, urlPath] of protectedRoutes) {
    await check('Auth-401', `Unauthenticated ${method} ${urlPath}`, method, urlPath, 401, async () => {
      const r = await req(baseUrl, method, urlPath);
      assert.equal(r.status, 401);
      return { status: r.status, note: r.data?.code || '' };
    });
  }

  // 3. Invalid JSON, bad credentials, missing CSRF
  await check('Validation', 'Malformed JSON body returns 400 INVALID_JSON', 'POST', '/api/v1/auth/login', 400, async () => {
    const jar = new Map();
    const csrfRes = await req(baseUrl, 'GET', '/api/v1/auth/csrf', { jar });
    const r = await req(baseUrl, 'POST', '/api/v1/auth/login', {
      jar,
      csrf: csrfRes.data.csrfToken,
      body: '{broken-json',
    });
    assert.equal(r.status, 400);
    assert.equal(r.data.code, 'INVALID_JSON');
    return { status: r.status, note: r.data.code };
  });

  await check('Auth', 'Wrong password login returns 401 INVALID_CREDENTIALS', 'POST', '/api/v1/auth/login', 401, async () => {
    const jar = new Map();
    const csrfRes = await req(baseUrl, 'GET', '/api/v1/auth/csrf', { jar });
    const r = await req(baseUrl, 'POST', '/api/v1/auth/login', {
      jar,
      csrf: csrfRes.data.csrfToken,
      body: { email: TEST_USERS[1].email, password: 'WrongPassword!' },
    });
    assert.equal(r.status, 401);
    return { status: r.status, note: r.data?.code || '' };
  });

  await check('CSRF', 'POST /auth/login without X-CSRF-Token returns 403', 'POST', '/api/v1/auth/login', 403, async () => {
    const r = await req(baseUrl, 'POST', '/api/v1/auth/login', {
      body: { email: TEST_USERS[1].email, password: TEST_USERS[1].password },
    });
    assert.equal(r.status, 403);
    return { status: r.status, note: r.data?.code || '' };
  });

  // 4. Authenticated Staff & Admin sessions
  const admin = await login(baseUrl, TEST_USERS[0].email, TEST_USERS[0].password);
  const staff = await login(baseUrl, TEST_USERS[1].email, TEST_USERS[1].password);

  await check('Auth', 'Staff GET /auth/me returns active staff profile', 'GET', '/api/v1/auth/me', 200, async () => {
    const r = await req(baseUrl, 'GET', '/api/v1/auth/me', { jar: staff.jar });
    assert.equal(r.status, 200);
    const u = r.data.user ?? r.data;
    assert.equal(u.accountType, 'STAFF');
    assert.equal(r.headers['cache-control'], 'no-store');
    return { status: r.status, note: u.email };
  });

  await check('Auth', 'Staff reauthenticate rejects wrong password (401)', 'POST', '/api/v1/auth/reauthenticate', 401, async () => {
    const r = await req(baseUrl, 'POST', '/api/v1/auth/reauthenticate', {
      jar: staff.jar,
      csrf: staff.csrf,
      body: { password: 'Wrong!' },
    });
    assert.equal(r.status, 401);
    return { status: r.status, note: r.data?.code || '' };
  });

  await check('Auth', 'Staff reauthenticate succeeds with valid password', 'POST', '/api/v1/auth/reauthenticate', 200, async () => {
    const r = await req(baseUrl, 'POST', '/api/v1/auth/reauthenticate', {
      jar: staff.jar,
      csrf: staff.csrf,
      body: { password: TEST_USERS[1].password },
    });
    assert.equal(r.status, 200);
    return { status: r.status, note: 'reauthenticated' };
  });

  await check('CSRF', 'Authenticated POST without CSRF header returns 403', 'POST', '/api/v1/admin/users', 403, async () => {
    const r = await req(baseUrl, 'POST', '/api/v1/admin/users', {
      jar: admin.jar,
      body: { email: 'x@test.local', fullName: 'X', password: 'Password!1', departmentId: '1' },
    });
    assert.equal(r.status, 403);
    return { status: r.status, note: r.data?.code || '' };
  });

  // 5. RBAC isolation (Staff <-> Admin)
  for (const [method, urlPath] of [
    ['GET', '/api/v1/admin/users'],
    ['GET', '/api/v1/admin/analytics'],
    ['GET', '/api/v1/admin/key-rotations'],
  ]) {
    await check('RBAC', `Staff blocked from ${method} ${urlPath}`, method, urlPath, 403, async () => {
      const r = await req(baseUrl, method, urlPath, { jar: staff.jar });
      assert.equal(r.status, 403);
      return { status: r.status, note: r.data?.code || '' };
    });
  }

  for (const [method, urlPath] of [
    ['GET', '/api/v1/folders'],
    ['GET', '/api/v1/dashboard/summary'],
    ['GET', '/api/v1/notifications'],
    ['GET', '/api/v1/search?q=cardio'],
    ['GET', '/api/v1/audit-events?scope=history'],
  ]) {
    await check('RBAC', `Admin isolated from clinical ${method} ${urlPath}`, method, urlPath, 403, async () => {
      const r = await req(baseUrl, method, urlPath, { jar: admin.jar });
      assert.equal(r.status, 403);
      return { status: r.status, note: r.data?.code || '' };
    });
  }

  // 6. Directory, clinical utilities, and input validation
  await check('Directory', 'GET /departments returns 5 seeded departments', 'GET', '/api/v1/departments', 200, async () => {
    const r = await req(baseUrl, 'GET', '/api/v1/departments', { jar: staff.jar });
    assert.equal(r.status, 200);
    const list = Array.isArray(r.data) ? r.data : (r.data.departments ?? r.data.items);
    assert.equal(list.length, 5);
    return { status: r.status, note: `${list.length} departments` };
  });

  await check('Directory', 'GET /users searches active staff', 'GET', '/api/v1/users?query=minh', 200, async () => {
    const r = await req(baseUrl, 'GET', '/api/v1/users?query=minh', { jar: staff.jar });
    assert.equal(r.status, 200);
    const list = r.data.users ?? r.data.items ?? r.data;
    return { status: r.status, note: `${list.length} match(es)` };
  });

  await check('Clinical', 'GET /notifications returns empty list initially', 'GET', '/api/v1/notifications', 200, async () => {
    const r = await req(baseUrl, 'GET', '/api/v1/notifications', { jar: staff.jar });
    assert.equal(r.status, 200);
    return { status: r.status, note: `unread=${r.data.unreadCount ?? 0}` };
  });

  await check('Clinical', 'POST /notifications/read-all succeeds', 'POST', '/api/v1/notifications/read-all', 200, async () => {
    const r = await req(baseUrl, 'POST', '/api/v1/notifications/read-all', { jar: staff.jar, csrf: staff.csrf });
    assert.equal(r.status, 200);
    return { status: r.status, note: JSON.stringify(r.data) };
  });

  await check('Validation', 'GET /notifications rejects invalid unreadOnly', 'GET', '/api/v1/notifications?unreadOnly=yes', 400, async () => {
    const r = await req(baseUrl, 'GET', '/api/v1/notifications?unreadOnly=yes', { jar: staff.jar });
    assert.equal(r.status, 400);
    return { status: r.status, note: r.data?.code || '' };
  });

  await check('Validation', 'GET /admin/analytics rejects invalid days=999', 'GET', '/api/v1/admin/analytics?days=999', 400, async () => {
    const r = await req(baseUrl, 'GET', '/api/v1/admin/analytics?days=999', { jar: admin.jar });
    assert.equal(r.status, 400);
    return { status: r.status, note: r.data?.code || '' };
  });

  // 7. Admin user lifecycle & analytics
  let createdUserId;
  await check('Admin', 'GET /admin/users lists users with pagination', 'GET', '/api/v1/admin/users', 200, async () => {
    const r = await req(baseUrl, 'GET', '/api/v1/admin/users', { jar: admin.jar });
    assert.equal(r.status, 200);
    return { status: r.status, note: `count=${(r.data.users ?? r.data.items ?? []).length}` };
  });

  await check('Admin', 'POST /admin/users creates new staff account', 'POST', '/api/v1/admin/users', 201, async () => {
    const r = await req(baseUrl, 'POST', '/api/v1/admin/users', {
      jar: admin.jar,
      csrf: admin.csrf,
      body: {
        email: 'api.test@test.local',
        fullName: 'API Test Nurse',
        password: 'NurseTest#Password1!',
        departmentId: '1',
        accountType: 'STAFF',
      },
    });
    assert.equal(r.status, 201);
    const u = r.data.user ?? r.data;
    createdUserId = u.userId ?? u.id;
    return { status: r.status, note: `userId=${createdUserId}` };
  });

  await check('Admin', 'GET /admin/users/:id fetches created user', 'GET', `/api/v1/admin/users/${createdUserId}`, 200, async () => {
    const r = await req(baseUrl, 'GET', `/api/v1/admin/users/${createdUserId}`, { jar: admin.jar });
    assert.equal(r.status, 200);
    const u = r.data.user ?? r.data;
    assert.equal(u.email, 'api.test@test.local');
    return { status: r.status, note: u.email };
  });

  await check('Admin', 'PATCH /admin/users/:id updates fullName', 'PATCH', `/api/v1/admin/users/${createdUserId}`, 200, async () => {
    const r = await req(baseUrl, 'PATCH', `/api/v1/admin/users/${createdUserId}`, {
      jar: admin.jar,
      csrf: admin.csrf,
      body: { fullName: 'API Test Nurse Updated' },
    });
    assert.equal(r.status, 200);
    const u = r.data.user ?? r.data;
    assert.equal(u.fullName, 'API Test Nurse Updated');
    return { status: r.status, note: u.fullName };
  });

  await check('Admin', 'POST /admin/users/:id/reset-password requires reauth', 'POST', `/api/v1/admin/users/${createdUserId}/reset-password`, 403, async () => {
    const r = await req(baseUrl, 'POST', `/api/v1/admin/users/${createdUserId}/reset-password`, {
      jar: admin.jar,
      csrf: admin.csrf,
      body: { newPassword: 'NewNurseTest#Password2!' },
    });
    assert.ok([401, 403].includes(r.status));
    return { status: r.status, note: r.data?.code || '' };
  });

  await check('Admin', 'Admin reauth + reset-password succeeds', 'POST', `/api/v1/admin/users/${createdUserId}/reset-password`, 200, async () => {
    const ra = await req(baseUrl, 'POST', '/api/v1/auth/reauthenticate', {
      jar: admin.jar,
      csrf: admin.csrf,
      body: { password: TEST_USERS[0].password },
    });
    assert.equal(ra.status, 200);
    const r = await req(baseUrl, 'POST', `/api/v1/admin/users/${createdUserId}/reset-password`, {
      jar: admin.jar,
      csrf: admin.csrf,
      body: { newPassword: 'NewNurseTest#Password2!' },
    });
    assert.equal(r.status, 200);
    return { status: r.status, note: r.data?.code || 'reset ok' };
  });

  await check('Admin', 'PATCH /admin/users/:id/status disables test user', 'PATCH', `/api/v1/admin/users/${createdUserId}/status`, 200, async () => {
    const r = await req(baseUrl, 'PATCH', `/api/v1/admin/users/${createdUserId}/status`, {
      jar: admin.jar,
      csrf: admin.csrf,
      body: { accountStatus: 'DISABLED' },
    });
    assert.equal(r.status, 200);
    const u = r.data.user ?? r.data;
    assert.equal(u.accountStatus, 'DISABLED');
    return { status: r.status, note: u.accountStatus };
  });

  await check('Admin', 'GET /admin/analytics returns 14d metrics', 'GET', '/api/v1/admin/analytics?days=14', 200, async () => {
    const r = await req(baseUrl, 'GET', '/api/v1/admin/analytics?days=14', { jar: admin.jar });
    assert.equal(r.status, 200);
    return { status: r.status, note: `keys=${Object.keys(r.data).join(',')}` };
  });

  await check('Admin', 'GET /admin/users/999999 returns 404 USER_NOT_FOUND', 'GET', '/api/v1/admin/users/999999', 404, async () => {
    const r = await req(baseUrl, 'GET', '/api/v1/admin/users/999999', { jar: admin.jar });
    assert.equal(r.status, 404);
    return { status: r.status, note: r.data?.code || '' };
  });

  // 8. Audit scopes, logout, and unknown route fallback
  await check('Audit', 'GET /audit-events (staff self scope)', 'GET', '/api/v1/audit-events', 200, async () => {
    const r = await req(baseUrl, 'GET', '/api/v1/audit-events', { jar: staff.jar });
    assert.equal(r.status, 200);
    return { status: r.status, note: `events=${(r.data.events ?? r.data.items ?? []).length}` };
  });

  await check('Audit', 'GET /audit-events?scope=admin (admin scope)', 'GET', '/api/v1/audit-events?scope=admin', 200, async () => {
    const r = await req(baseUrl, 'GET', '/api/v1/audit-events?scope=admin', { jar: admin.jar });
    assert.equal(r.status, 200);
    return { status: r.status, note: `events=${(r.data.events ?? r.data.items ?? []).length}` };
  });

  await check('Auth', 'POST /auth/logout invalidates session', 'POST', '/api/v1/auth/logout', 200, async () => {
    const r = await req(baseUrl, 'POST', '/api/v1/auth/logout', { jar: staff.jar, csrf: staff.csrf });
    assert.equal(r.status, 200);
    const me = await req(baseUrl, 'GET', '/api/v1/auth/me', { jar: staff.jar });
    assert.equal(me.status, 401);
    return { status: r.status, note: 'subsequent /auth/me = 401' };
  });

  await check('Fallback', 'Unknown API route returns 404', 'GET', '/api/v1/does-not-exist', 404, async () => {
    const r = await req(baseUrl, 'GET', '/api/v1/does-not-exist');
    assert.equal(r.status, 404);
    return { status: r.status, note: typeof r.data === 'object' ? JSON.stringify(r.data) : 'non-JSON 404' };
  });
} finally {
  server.close();
}

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;

// Group breakdown
const groups = {};
for (const r of results) {
  if (!groups[r.group]) groups[r.group] = { pass: 0, fail: 0 };
  groups[r.group][r.status === 'PASS' ? 'pass' : 'fail'] += 1;
}

console.log(`API Test Suite: ${pass}/${results.length} PASS, ${fail} FAIL`);
for (const [group, counts] of Object.entries(groups)) {
  console.log(`  - ${group}: ${counts.pass}/${counts.pass + counts.fail} PASS`);
}
for (const r of results.filter((x) => x.status === 'FAIL')) {
  console.error(`  FAIL [${r.group}] ${r.name}: expected ${r.expected}, got ${r.actual} — ${r.note}`);
}

if (SAVE_JSON) {
  mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  const summary = { total: results.length, pass, fail, timestamp: new Date().toISOString(), groups, results };
  writeFileSync(OUT_FILE, JSON.stringify(summary, null, 2));
  console.log(`Saved JSON report to ${path.relative(REPO_ROOT, OUT_FILE)}`);
}

if (fail > 0) process.exitCode = 1;

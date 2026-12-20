/**
 * Performance benchmark suite for MedKey E2EE crypto primitives and Express API.
 *
 * Usage:
 *   node test-qa/perf.bench.mjs
 *   node test-qa/perf.bench.mjs --save    # writes test-qa/results/perf-results.json
 *   node test-qa/perf.bench.mjs --quick   # fewer iterations for a fast sanity run
 */
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SAVE_JSON = process.argv.includes('--save');
const QUICK = process.argv.includes('--quick');
const OUT_FILE = path.join(__dirname, 'results', 'perf-results.json');

const importRepo = (relPath) => import(pathToFileURL(path.join(REPO_ROOT, relPath)).href);
const require = createRequire(import.meta.url);

const { createApp } = require(path.join(REPO_ROOT, 'backend', 'src', 'server.js'));
const { createInMemoryClinicalRepository } = require(
  path.join(REPO_ROOT, 'backend', 'src', 'clinical', 'in-memory-clinical-repository.js'),
);

const { deriveArgon2id } = await importRepo('src/crypto/argon2.js');
const { backupProfile } = await importRepo('src/crypto/keys/backup.js');
const cryptoMod = await importRepo('src/crypto/index.js');
const { generateDek, encryptAesGcm, decryptAesGcm } = await importRepo('src/crypto/primitives/aes-gcm.js');
const { wrapDek, unwrapDek } = await importRepo('src/crypto/primitives/rsa-oaep.js');
const { sha256 } = await importRepo('src/crypto/primitives/sha256.js');
const { signRecord, verifyRecord } = await importRepo('src/crypto/primitives/ecdsa.js');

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
];

function fillRandom(bytes) {
  const buf = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i += 65536) {
    crypto.getRandomValues(buf.subarray(i, Math.min(i + 65536, bytes)));
  }
  return buf;
}

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  const pct = (p) => s[Math.min(s.length - 1, Math.floor(s.length * p))];
  return {
    n: s.length,
    min: +s[0].toFixed(2),
    avg: +(sum / s.length).toFixed(2),
    p50: +pct(0.50).toFixed(2),
    p95: +pct(0.95).toFixed(2),
    p99: +pct(0.99).toFixed(2),
    max: +s[s.length - 1].toFixed(2),
  };
}

async function bench(name, iterations, fn) {
  await fn(); // warmup
  const times = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  const st = stats(times);
  console.log(`[CRYPTO] ${name}: avg=${st.avg}ms p50=${st.p50}ms p95=${st.p95}ms max=${st.max}ms (n=${st.n})`);
  return { name, ...st };
}

const scale = (full, fast) => (QUICK ? fast : full);

// ---------- 1. WebCrypto / E2EE Benchmarks ----------
console.log('=== WebCrypto / E2EE Benchmarks ===');
const cryptoResults = [];

const signEnroll = await cryptoMod.beginKeyEnrollment({ userId: 'u1', purpose: 'SIGN' });
const encEnroll1 = await cryptoMod.beginKeyEnrollment({ userId: 'u1', purpose: 'ENC' });
const encEnroll2 = await cryptoMod.beginKeyEnrollment({ userId: 'u2', purpose: 'ENC' });
const encEnroll3 = await cryptoMod.beginKeyEnrollment({ userId: 'u3', purpose: 'ENC' });

cryptoResults.push(await bench('ECDSA P-256 Key Generation', scale(15, 5), () => cryptoMod.beginKeyEnrollment({ userId: 'bench', purpose: 'SIGN' })));
cryptoResults.push(await bench('RSA-OAEP-3072 Key Generation', scale(5, 2), () => cryptoMod.beginKeyEnrollment({ userId: 'bench', purpose: 'ENC' })));

const sampleRecord = { purpose: 'DOCUMENT_VERSION_UPLOAD', docId: 'doc-1', size: 1048576, ts: '2026-12-21T00:00:00Z' };
let signed;
cryptoResults.push(await bench('ECDSA P-256 Sign (RFC 8785 JSON)', scale(50, 15), async () => { signed = await signRecord(sampleRecord, signEnroll.pair.privateKey); }));
cryptoResults.push(await bench('ECDSA P-256 Verify (RFC 8785 JSON)', scale(50, 15), () => verifyRecord(signed, signEnroll.pair.publicKey)));

const salt = crypto.getRandomValues(new Uint8Array(16));
cryptoResults.push(await bench(
  `Argon2id Key Derivation (${backupProfile.memoryKiB / 1024} MiB, t=${backupProfile.iterations}, p=${backupProfile.parallelism})`,
  scale(5, 2),
  () => deriveArgon2id('Test-Recovery-Passphrase-2026!', salt, backupProfile),
));

const benchDek = await generateDek();
const rsaLabel = new TextEncoder().encode('medkey-bench-label');
let wrappedDek;
cryptoResults.push(await bench('RSA-OAEP-3072 Wrap DEK', scale(50, 15), async () => { wrappedDek = await wrapDek(benchDek, encEnroll1.pair.publicKey, rsaLabel); }));
cryptoResults.push(await bench('RSA-OAEP-3072 Unwrap DEK', scale(20, 5), () => unwrapDek(wrappedDek, encEnroll1.pair.privateKey, rsaLabel)));

// AES-256-GCM + SHA-256 across file sizes
const aesResults = [];
const dek = await generateDek();
const nonce = crypto.getRandomValues(new Uint8Array(12));
const aad = new TextEncoder().encode('medkey-bench-aad');

for (const [label, bytes] of [
  ['10 KB', 10 * 1024],
  ['100 KB', 100 * 1024],
  ['1 MB', 1024 * 1024],
  ['5 MB', 5 * 1024 * 1024],
  ['10 MB', 10 * 1024 * 1024],
]) {
  const data = fillRandom(bytes);
  const iters = bytes >= 5 * 1024 * 1024 ? scale(10, 3) : scale(25, 8);
  const encTimes = [];
  const decTimes = [];
  const hashTimes = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    const ct = new Uint8Array(await encryptAesGcm(dek, nonce, aad, data));
    encTimes.push(performance.now() - t0);

    const t1 = performance.now();
    await sha256(ct);
    hashTimes.push(performance.now() - t1);

    const t2 = performance.now();
    await decryptAesGcm(dek, nonce, aad, ct);
    decTimes.push(performance.now() - t2);
  }
  const mb = bytes / (1024 * 1024);
  const es = stats(encTimes);
  const ds = stats(decTimes);
  const hs = stats(hashTimes);
  const row = {
    size: label,
    bytes,
    encryptAvgMs: es.avg,
    encryptP95Ms: es.p95,
    encryptMBps: +(mb / (es.avg / 1000)).toFixed(1),
    decryptAvgMs: ds.avg,
    decryptP95Ms: ds.p95,
    decryptMBps: +(mb / (ds.avg / 1000)).toFixed(1),
    sha256AvgMs: hs.avg,
    sha256MBps: +(mb / (hs.avg / 1000)).toFixed(1),
  };
  aesResults.push(row);
  console.log(`[AES/SHA] ${label}: enc=${row.encryptAvgMs}ms (${row.encryptMBps} MB/s) | dec=${row.decryptAvgMs}ms (${row.decryptMBps} MB/s) | sha256=${row.sha256AvgMs}ms (${row.sha256MBps} MB/s)`);
}

// End-to-end 1 MB document upload & open pipeline (3 recipients)
const oneMb = fillRandom(1024 * 1024);
const signer = { userId: 'u1', keyId: 'k-sign-1', privateKey: signEnroll.pair.privateKey };
const ctx = {
  purpose: 'NEW_DOCUMENT',
  contextId: 'ctx-1',
  expiresAt: '2099-01-01T00:00:00Z',
  folderId: 'f-1',
  documentId: 'd-1',
  versionId: 'v-1',
  cryptoRevisionId: 'r-1',
  keySessionId: 's-1',
  policyHash: 'p-1',
  keyRegistryRevision: 'reg-1',
  recipients: [
    { membershipId: 'm-1', recipientEncryptionKeyId: 'k-enc-1', publicKey: encEnroll1.registration.publicKey },
    { membershipId: 'm-2', recipientEncryptionKeyId: 'k-enc-2', publicKey: encEnroll2.registration.publicKey },
    { membershipId: 'm-3', recipientEncryptionKeyId: 'k-enc-3', publicKey: encEnroll3.registration.publicKey },
  ],
};
const trust = {
  resolveSigningKey: () => signEnroll.registration.publicKey,
  verifyPolicyProof: ({ record, policyProof }) => policyProof === record.policyHash,
};

let lastUpload;
cryptoResults.push(await bench('Full E2EE prepareUpload (1 MB, 3 recipients)', scale(10, 3), async () => {
  lastUpload = await cryptoMod.prepareUpload({
    file: oneMb,
    metadata: { fileName: 'sample-record.dcm', mimeType: 'application/dicom' },
    context: ctx,
    signer,
  });
}));

const expected = { ...ctx, purpose: 'document-upload/v1' };
const recipient = { membershipId: 'm-2', recipientEncryptionKeyId: 'k-enc-2', privateKey: encEnroll2.pair.privateKey };
cryptoResults.push(await bench('Full E2EE openDocument (1 MB, verify+unwrap+decrypt)', scale(10, 3), () =>
  cryptoMod.openDocument({
    bundle: { ...lastUpload, envelope: lastUpload.envelopes.find((e) => e.membershipId === 'm-2'), policyProof: 'p-1' },
    expected,
    recipient,
    trust,
  }),
));

// ---------- 2. Express HTTP API Load Benchmarks ----------
console.log('\n=== Express HTTP API Load Benchmarks ===');
const app = createApp({
  cookieSecure: false,
  clinicalRepository: createInMemoryClinicalRepository(),
  seedUsers: TEST_USERS,
});
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const baseUrl = `http://127.0.0.1:${server.address().port}`;

async function getSession(email, password) {
  const jar = new Map();
  const c = await fetch(`${baseUrl}/api/v1/auth/csrf`);
  for (const raw of c.headers.getSetCookie()) {
    const [p] = raw.split(';');
    const i = p.indexOf('=');
    jar.set(p.slice(0, i), p.slice(i + 1));
  }
  const { csrfToken } = await c.json();
  const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  const r = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ email, password }),
  });
  for (const raw of r.headers.getSetCookie()) {
    const [p] = raw.split(';');
    const i = p.indexOf('=');
    jar.set(p.slice(0, i), p.slice(i + 1));
  }
  const data = await r.json();
  return { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '), csrf: data.csrfToken ?? csrfToken };
}

async function httpLoad(name, urlPath, { method = 'GET', headers = {}, body, total = 200, concurrency = 10 } = {}) {
  const times = [];
  let errors = 0;
  let nextIdx = 0;
  for (let w = 0; w < 5; w++) {
    const warm = await fetch(`${baseUrl}${urlPath}`, { method, headers, body });
    await warm.arrayBuffer();
  }
  const tStart = performance.now();
  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= total) break;
      const t0 = performance.now();
      try {
        const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body });
        await res.arrayBuffer();
        if (res.status >= 400) errors++;
      } catch {
        errors++;
      }
      times.push(performance.now() - t0);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const wallMs = performance.now() - tStart;
  const rps = +(total / (wallMs / 1000)).toFixed(1);
  const st = stats(times);
  const row = {
    name,
    path: urlPath,
    method,
    total,
    concurrency,
    wallMs: +wallMs.toFixed(1),
    rps,
    errors,
    errorRatePct: +((errors / total) * 100).toFixed(2),
    ...st,
  };
  console.log(`[API] ${name} (c=${concurrency}, n=${total}): ${rps} req/s | p50=${st.p50}ms p95=${st.p95}ms p99=${st.p99}ms | err=${errors}`);
  return row;
}

const apiResults = [];
try {
  const staff = await getSession(TEST_USERS[1].email, TEST_USERS[1].password);
  const admin = await getSession(TEST_USERS[0].email, TEST_USERS[0].password);

  apiResults.push(await httpLoad('Health Liveness', '/health/live', { total: scale(500, 100), concurrency: 10 }));
  apiResults.push(await httpLoad('Health Liveness (High Concurrency)', '/health/live', { total: scale(1000, 200), concurrency: 50 }));
  apiResults.push(await httpLoad('GET /auth/csrf', '/api/v1/auth/csrf', { total: scale(300, 60), concurrency: 25 }));
  apiResults.push(await httpLoad('GET /auth/me (Authenticated)', '/api/v1/auth/me', { headers: { Cookie: staff.cookie }, total: scale(500, 100), concurrency: 25 }));
  apiResults.push(await httpLoad('GET /auth/me (High Concurrency)', '/api/v1/auth/me', { headers: { Cookie: staff.cookie }, total: scale(1000, 200), concurrency: 50 }));
  apiResults.push(await httpLoad('GET /departments', '/api/v1/departments', { headers: { Cookie: staff.cookie }, total: scale(300, 60), concurrency: 25 }));
  apiResults.push(await httpLoad('GET /users?query=minh', '/api/v1/users?query=minh', { headers: { Cookie: staff.cookie }, total: scale(300, 60), concurrency: 25 }));
  apiResults.push(await httpLoad('GET /notifications', '/api/v1/notifications', { headers: { Cookie: staff.cookie }, total: scale(300, 60), concurrency: 25 }));
  apiResults.push(await httpLoad('GET /audit-events (Staff)', '/api/v1/audit-events', { headers: { Cookie: staff.cookie }, total: scale(300, 60), concurrency: 25 }));
  apiResults.push(await httpLoad('GET /admin/users', '/api/v1/admin/users', { headers: { Cookie: admin.cookie }, total: scale(300, 60), concurrency: 25 }));
  apiResults.push(await httpLoad('GET /admin/analytics?days=14', '/api/v1/admin/analytics?days=14', { headers: { Cookie: admin.cookie }, total: scale(200, 40), concurrency: 10 }));

  // Password-verified login (scrypt)
  const loginCsrfRes = await fetch(`${baseUrl}/api/v1/auth/csrf`);
  const loginJar = new Map();
  for (const raw of loginCsrfRes.headers.getSetCookie()) {
    const [p] = raw.split(';');
    const i = p.indexOf('=');
    loginJar.set(p.slice(0, i), p.slice(i + 1));
  }
  const { csrfToken: loginCsrf } = await loginCsrfRes.json();
  const loginCookie = [...loginJar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  apiResults.push(await httpLoad('POST /auth/login (scrypt verify)', '/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: loginCookie, 'X-CSRF-Token': loginCsrf },
    body: JSON.stringify({ email: TEST_USERS[1].email, password: TEST_USERS[1].password }),
    total: scale(20, 8),
    concurrency: 4,
  }));
} finally {
  server.close();
}

if (SAVE_JSON) {
  mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  const out = {
    timestamp: new Date().toISOString(),
    mode: QUICK ? 'quick' : 'full',
    environment: {
      node: process.version,
      platform: `${os.type()} ${os.release()} ${os.arch()}`,
      cpu: `${os.cpus()[0]?.model ?? 'unknown'} (${os.cpus().length} logical cores)`,
      ramGB: +(os.totalmem() / 1024 / 1024 / 1024).toFixed(2),
    },
    cryptoResults,
    aesResults,
    apiResults,
  };
  writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
  console.log(`\nSaved JSON benchmark to ${path.relative(REPO_ROOT, OUT_FILE)}`);
}

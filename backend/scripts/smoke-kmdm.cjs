// Run against an isolated, migrated MySQL test schema and its own STORAGE_DIR.
// This exercise creates temporary accounts, real sessions, signed data and audit records.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createMysqlSigningCertificates, createSigningCertificateAuthority } = require('../src/kmdm');
const { buildApp, createPool } = require('../src/main');
const { loadConfig } = require('../src/config');
const { hashPassword } = require('../src/auth/password');
const { createLocalObjectStorage } = require('../src/storage/local-object-storage');
const { sweepPendingObjectDeletions } = require('../src/folders/folder-cleanup-worker');
const { createDevUser, createFolderWithMembers, addFolderMember, signPayload } = require('./lib/dev-accounts.cjs');
const { prepareUpload, downloadAndDecrypt } = require('./lib/dev-document-client.cjs');
const { prepareRotation } = require('./lib/dev-rotation-client.cjs');

// This CA exists only for the test. Never read a deployment's signing keys.
function createTestCa(cwd, pool) {
  const openssl = (...args) => execFileSync('openssl', args, { cwd, stdio: 'pipe' });
  openssl('req', '-new', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-noenc', '-keyout', 'root.key', '-out', 'root.pem', '-subj', '/CN=MedKey-Test',
    '-days', '2', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  const signingCaPath = join(cwd, 'root.pem');
  const authority = createSigningCertificateAuthority(readFileSync(signingCaPath));
  const certificates = createMysqlSigningCertificates(pool, authority);
  return {
    signingCaPath,
    async issue(userId, keyId) {
      writeFileSync(join(cwd, 'public.pem'), await certificates.exportPublicKey(userId, keyId));
      writeFileSync(join(cwd, 'extensions.cnf'), 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n');
      openssl('x509', '-new', '-force_pubkey', 'public.pem', '-subj', `/CN=medshare-user-${userId}`,
        '-CA', 'root.pem', '-CAkey', 'root.key', '-extfile', 'extensions.cnf', '-days', '1', '-out', 'leaf.pem');
      await certificates.provision(userId, keyId, readFileSync(join(cwd, 'leaf.pem'), 'utf8'));
    },
    invalidate: certificates.invalidate,
  };
}

function sessionClient(baseUrl) {
  const sessions = new Map();
  return async function call(path, userId, expected, { method = 'GET', body, form, raw, headers = {} } = {}) {
    if (!sessions.has(userId)) sessions.set(userId, { cookies: new Map() });
    const session = sessions.get(userId);
    const init = { method, headers: { ...headers } };
    if (session.csrfToken) init.headers['x-csrf-token'] = session.csrfToken;
    init.headers.cookie = [...session.cookies.values()].join('; ');
    if (form) init.body = form;
    else if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetch(baseUrl + path, init);
    for (const cookie of response.headers.getSetCookie()) {
      session.cookies.set(cookie.split('=')[0], cookie.split(';')[0]);
    }
    assert.equal(response.status, expected, `${method} ${path} returned ${response.status}`);
    if (raw) return { data: Buffer.from(await response.arrayBuffer()), headers: response.headers };
    const result = await response.json();
    if (result.csrfToken) session.csrfToken = result.csrfToken;
    return result;
  };
}

async function main() {
  const config = loadConfig();
  if (config.nodeEnv !== 'test' || !config.db.database.endsWith('_test') || !process.env.STORAGE_DIR) {
    throw new Error('Use NODE_ENV=test, a dedicated DB_NAME ending in _test and a separate STORAGE_DIR');
  }
  const pool = createPool(config.db);
  const storage = createLocalObjectStorage({ rootDir: config.storage.dir });
  const cwd = mkdtempSync(join(tmpdir(), 'medkey-smoke-'));
  let server;
  try {
    const ca = createTestCa(cwd, pool);
    server = buildApp({
      config: { ...config, signingCaPath: ca.signingCaPath, cookieSecure: false, authMode: 'session' }, pool,
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const call = sessionClient(`http://127.0.0.1:${server.address().port}/api/v1`);
    const post = (path, user, body, expected = 200) => call(path, user.userId, expected, { method: 'POST', body });
    async function account(fullName) {
      const email = `${randomUUID()}@medkey.test`;
      const password = randomUUID() + 'Ab1!';
      const user = await createDevUser(pool, { email, fullName });
      await pool.execute('UPDATE User SET password_hash = ? WHERE user_id = ?', [await hashPassword(password), user.userId]);
      await call('/auth/csrf', user.userId, 200);
      await post('/auth/login', user, { email, password });
      return { ...user, confirm: () => post('/auth/reauthenticate', user, { password }) };
    }
    const [owner, editor, viewer] = await Promise.all(['Owner', 'Editor', 'Viewer'].map(account));
    const folderId = await createFolderWithMembers({
      call, owner, folder: { name: 'KMDM test', patientRef: 'TEST', treatmentReference: randomUUID().slice(0, 12) },
    });
    const base = `/folders/${folderId}`;
    const signingKeyId = owner.keys.signing.keyId;
    async function signChange(change) {
      const context = await post(base + '/policy-contexts', owner, change, 201);
      const ownerSignature = await signPayload(owner.keys.signing.privateJwk, {
        purpose: 'FOLDER_MEMBERSHIP_CHANGE', context, signingKeyId,
      });
      return { policyContextId: context.contextId, ownerSignature, signingKeyId };
    }
    const addEditor = await signChange({ action: 'ADD_MEMBER', userId: editor.userId, role: 'EDITOR' });
    assert.equal((await post(base + '/members', owner, addEditor, 422)).code, 'SIGNING_CERTIFICATE_REQUIRED');
    await ca.issue(owner.userId, signingKeyId);
    await post(base + '/members', owner, addEditor, 202);
    const policy = await call(base + '/policies/2?includeKeys=1', owner.userId, 200);
    assert.equal(policy.signedPolicy.signingKeyId, signingKeyId);
    assert.equal(policy.signedPolicy.ownerSignature, addEditor.ownerSignature);
    console.log('PASS  missing Owner certificate rejected, same signed change accepted after X.509 provisioning');
    const bytes = Buffer.from('KMDM round-trip');
    const context = await post(base + '/upload-contexts', owner, { purpose: 'NEW_DOCUMENT' }, 201);
    const { form } = await prepareUpload({
      context, author: owner, plaintext: bytes, documentName: 'Sample', category: 'OTHER', mimeType: 'text/plain',
    });
    const { versionId } = await call(base + '/documents', owner.userId, 201, { method: 'POST', form });
    const { rotationId } = await addFolderMember({ call, owner, folderId, userId: viewer.userId, role: 'VIEWER' });
    for (const user of [owner, editor, viewer]) {
      await call(base + '/key-sessions/current', user.userId, 200);
      await call(base + '/key-sessions', user.userId, user === owner ? 200 : 403);
    }
    console.log('PASS  current session for all three roles, history only for Owner');
    const rotation = { call, owner, executor: editor, rotationId };
    const review = await prepareRotation(rotation);
    const retry = `/rotations/${rotationId}/retry`;
    const rejection = { generation: review.generation, rejectedItemIds: [versionId], reason: 'Review mismatch' };
    const revisions = async () => (await pool.execute(`
      SELECT r.revision_id AS id, r.status, r.storage_object_key AS objectKey, r.signed_manifest AS evidence,
        (SELECT COUNT(*) FROM DEK_Envelope AS e WHERE e.revision_id = r.revision_id) AS envelopes
      FROM Crypto_Revision AS r WHERE r.version_id = ? ORDER BY r.revision_number`, [versionId]))[0];
    const [source, staged] = await revisions();
    assert.equal(source.status, 'ACTIVE');
    assert.equal(staged.status, 'STAGED');
    const sourceBytes = await storage.get(source.objectKey);
    assert.equal((await post(retry, owner, rejection, 403)).code, 'REAUTHENTICATION_REQUIRED');
    await editor.confirm();
    assert.equal((await post(retry, editor, rejection, 403)).code, 'FORBIDDEN');
    await owner.confirm();
    await post(retry, owner, { ...rejection, reason: ' ' }, 400);
    await post(retry, owner, { ...rejection, rejectedItemIds: [randomUUID()] }, 404);
    await post(retry, owner, { ...rejection, generation: review.generation + 1 }, 409);
    await post(retry, owner, undefined, 409);
    assert.deepEqual(await revisions(), [source, staged]);
    assert.equal((await post(retry, owner, rejection)).status, 'PENDING');
    await post(retry, owner, rejection, 409);
    assert.deepEqual(await revisions(), [source]);
    assert.deepEqual(await storage.get(source.objectKey), sourceBytes);
    const [audits] = await pool.execute("SELECT details FROM Audit_Log WHERE target_id = ? AND action_type = 'ROTATION_RETRIED'", [rotationId]);
    assert.equal(audits.length, 1);
    assert.ok(!JSON.stringify(audits).includes(rejection.reason));
    console.log('PASS  signed staging, reauthentication, Owner decision, invalid requests and source preservation');

    // A later review has new revision IDs for the ciphertext, even though the logical
    // version is unchanged. The earlier signed commit cannot activate this generation.
    const replacement = await prepareRotation({ ...rotation, checkGuards: true });
    assert.ok(replacement.generation > review.generation);
    await post(review.endpoint('/commit'), owner, { signature: review.signature }, 409);
    const signature = { signature: replacement.signature };
    assert.equal((await post(replacement.endpoint('/commit'), owner, signature)).status, 'COMPLETED');
    assert.equal((await post(replacement.endpoint('/commit'), owner, signature)).status, 'COMPLETED');
    const [retired, active] = await revisions();
    assert.equal(retired.id, source.id);
    assert.equal(retired.status, 'SUPERSEDED');
    assert.deepEqual(retired.evidence, source.evidence);
    assert.equal(retired.envelopes, 0);
    assert.equal(active.status, 'ACTIVE');
    assert.notEqual(active.id, staged.id);
    assert.equal(active.envelopes, 3);
    assert.ok(active.evidence.manifest.generation > review.generation);
    await post(review.endpoint('/commit'), owner, { signature: review.signature }, 409);
    await post(`/key-rotations/${rotationId}/retry`, owner, rejection, 409);
    await sweepPendingObjectDeletions({ pool, objectStorage: storage });
    for (const { objectKey } of [source, staged]) {
      await assert.rejects(storage.get(objectKey), { code: 'ENOENT' });
    }
    for (const user of [owner, editor, viewer]) {
      assert.deepEqual(await downloadAndDecrypt({ call, user, versionId }), bytes);
    }
    console.log('PASS  new generation, stale commit blocked, superseded and rejected files cleaned, all 3 downloads match');
    const members = async () => (await call(base + '/members', owner.userId, 200)).members;
    const { membershipId } = (await members()).find((member) => member.userId === viewer.userId);
    const change = await signChange({ action: 'CHANGE_ROLE', membershipId, role: 'EDITOR' });
    await ca.invalidate(owner.userId, signingKeyId);
    const rejected = await call(base + '/members/' + membershipId, owner.userId, 422, { method: 'PATCH', body: change });
    assert.equal(rejected.code, 'SIGNING_CERTIFICATE_INVALID');
    assert.equal((await members()).find((member) => member.userId === viewer.userId).role, 'VIEWER');
    console.log('PASS  invalidated Owner certificate blocks a role change and preserves Viewer access');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.end();
  }
}
main().catch((error) => {
  console.error(error.code ?? error.message, error.stack?.split('\n')[1]);
  process.exitCode = 1;
});

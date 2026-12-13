const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { generateKeyPairSync, sign } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const canonicalize = require('canonicalize');
const { createSigningCertificateAuthority, createFolderPolicyVerifiers, createMysqlSigningCertificates } = require('../src/kmdm');

test('certified policy changes validate trust, time, purpose, session identity, key and signature', {
  skip: spawnSync('openssl', ['version']).status !== 0 ? 'OpenSSL CLI is unavailable' : false,
}, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'medshare-cert-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const openssl = (...args) => execFileSync('openssl', args, { cwd, stdio: 'pipe' });
  function makeCa(name) {
    openssl('req', '-new', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-noenc', '-keyout', `${name}.key`, '-out', `${name}.pem`, '-subj', `/CN=${name}`,
      '-days', '2', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  }
  makeCa('root');
  makeCa('foreign');
  const signer = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const differentSigner = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  writeFileSync(join(cwd, 'public.pem'), signer.publicKey.export({ type: 'spki', format: 'pem' }));

  function issue({ ca = 'root', userId = '12', usage = 'digitalSignature' } = {}) {
    writeFileSync(join(cwd, 'extensions.cnf'), `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,${usage}\n`);
    openssl('x509', '-new', '-force_pubkey', 'public.pem', '-subj', `/CN=medshare-user-${userId}`,
      '-CA', `${ca}.pem`, '-CAkey', `${ca}.key`, '-extfile', 'extensions.cnf', '-days', '1', '-out', 'leaf.pem');
    return readFileSync(join(cwd, 'leaf.pem'), 'utf8');
  }

  let now = new Date();
  const authority = createSigningCertificateAuthority(readFileSync(join(cwd, 'root.pem')), { clock: () => now });
  const good = issue();
  const wrongUse = issue({ usage: 'keyAgreement' });
  const wrongIdentity = issue({ userId: '13' });
  const untrusted = issue({ ca: 'foreign' });
  now = new Date();
  const keyId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const key = { userId: '12', publicKeyJwk: signer.publicKey.export({ format: 'jwk' }) };
  assert.match(authority.validate(good, key)?.serial, /^[0-9A-F]+$/);
  for (const pem of [wrongUse, wrongIdentity, untrusted, 'not a certificate', good + good]) {
    assert.equal(authority.validate(pem, key), null);
  }
  assert.equal(authority.validate(good, { ...key, publicKeyJwk: differentSigner.publicKey.export({ format: 'jwk' }) }), null);
  now = new Date(Date.now() + 36 * 60 * 60 * 1000);
  assert.equal(authority.validate(good, key), null);
  now = new Date();

  let row = { ...key, certificatePem: good, certificateStatus: 'ACTIVE' };
  const directory = {
    async lookupActiveSigningKey() { assert.fail('Certificate mode must never fall back to an uncertified key'); },
    async findCertifiedSigningKey(_executor, id, candidateId) { return id === '12' && candidateId === keyId ? row : null; },
    async canReceiveFolderKeys() { return true; },
  };
  const config = { requireSigningCertificate: true, signingCertificateAuthority: authority };
  const { verifyFolderPolicy } = createFolderPolicyVerifiers(directory, config);
  const context = { action: 'REVOKE_MEMBER', ownerId: '12', target: { membershipId: '7' } };
  const payload = { purpose: 'FOLDER_MEMBERSHIP_CHANGE', context, signingKeyId: keyId };
  const ownerSignature = sign('sha256', Buffer.from(canonicalize(payload)), {
    key: signer.privateKey, dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  const input = { ownerId: '12', context, ownerSignature, signingKeyId: keyId };
  assert.equal(await verifyFolderPolicy(input), true);
  assert.equal(await verifyFolderPolicy({ ...input, ownerId: '13' }), false);
  assert.equal(await verifyFolderPolicy({ ...input, signingKeyId: 'different' }), false);
  assert.equal(await verifyFolderPolicy({ ...input, context: { ...context, action: 'ADD_MEMBER' } }), false);
  assert.deepEqual(await verifyFolderPolicy({ ...input, signingKeyId: undefined }), { code: 'SIGNING_CERTIFICATE_REQUIRED' });
  assert.deepEqual(await createFolderPolicyVerifiers(directory, { requireSigningCertificate: true }).verifyFolderPolicy(input),
    { code: 'SIGNING_CA_UNAVAILABLE' });
  row = { ...key, certificateStatus: null };
  const events = [];
  const connection = {
    async beginTransaction() { events.push('begin'); },
    async commit() { events.push('commit'); },
    async rollback() { events.push('rollback'); },
    release() { events.push('release'); },
    async execute(sql, args) {
      if (sql.includes('FROM User_Key')) {
        assert.match(sql, /u.account_status = 'ACTIVE'/);
        assert.match(sql, /k.purpose = 'SIGNING' AND k.status = 'ACTIVE'/);
        assert.match(sql, /FOR UPDATE/);
        assert.deepEqual(args, ['12', keyId]);
        return [[row]];
      }
      if (sql.includes('UPDATE User_Key')) {
        assert.equal(args.at(-1), keyId);
        if (sql.includes("certificate_status = 'ACTIVE'")) {
          events.push('provision');
          row = { ...key, certificatePem: args[0], certificateStatus: 'ACTIVE' };
        } else {
          assert.match(sql, /certificate_status = 'INVALIDATED'/);
          events.push('invalidate');
          row.certificateStatus = 'INVALIDATED';
        }
      } else {
        assert.match(sql, /INSERT INTO Audit_Log/);
        events.push(args[1]);
      }
      return [{ affectedRows: 1 }];
    },
  };
  const certificates = createMysqlSigningCertificates({ async getConnection() { return connection; } }, authority);
  await assert.rejects(certificates.provision('12', keyId, wrongIdentity), /validation/);
  assert.deepEqual(events.splice(0), ['begin', 'rollback', 'release']);
  await certificates.provision('12', keyId, good);
  assert.deepEqual(events.splice(0), ['begin', 'provision', 'SIGNING_CERTIFICATE_PROVISIONED', 'commit', 'release']);
  assert.equal(await verifyFolderPolicy(input), true);
  await certificates.invalidate('12', keyId);
  assert.deepEqual(events, ['begin', 'invalidate', 'SIGNING_CERTIFICATE_INVALIDATED', 'commit', 'release']);
  assert.deepEqual(await verifyFolderPolicy(input), { code: 'SIGNING_CERTIFICATE_INVALID' });
});

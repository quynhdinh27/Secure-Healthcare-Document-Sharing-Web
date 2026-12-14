const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createFakeMysql } = require('./helpers/fake-mysql');
const { createSigner, createSignedUpload, createUploadContextFixture, sha256Hex } = require('./helpers/document-fixtures');
const { retireSuperseded } = require('../scripts/retire-superseded.cjs');

async function fixture() {
  const signer = await createSigner();
  const context = createUploadContextFixture();
  const candidate = { sourceRevisionId: randomUUID(), folderId: context.folderId };
  const upload = await createSignedUpload(context, signer);
  const manifest = {
    ...upload.manifest, purpose: 'DOCUMENT_ROTATION_RESULT', generation: 1,
    sourceRevisionId: candidate.sourceRevisionId, sourceManifestSha256: sha256Hex('prior'),
  };
  const row = {
    ...context, generation: 1, signer: signer.publicKeyJwk, nonce: Buffer.from(manifest.aead.nonce, 'base64url'),
    objectKey: 'active', digest: manifest.ciphertextSha256, size: manifest.ciphertextSize,
    evidence: { manifest, signature: await signer.sign(manifest) },
    priorEvidence: { manifest: { ...upload.manifest, revisionId: candidate.sourceRevisionId } },
  };
  const envelopes = context.recipients.map((r, i) => ({
    ...r, wrappedDek: Buffer.from(upload.envelopes[i].wrappedDek, 'base64url'),
  }));
  const state = { deleting: 0, policyVersion: context.policyVersion, rotationStatus: 'COMPLETED' };
  const storage = { async get(key) { assert.equal(key, 'active'); return upload.ciphertext; } };
  const { events, connection } = createFakeMysql((sql, args, log) => {
    if (sql.startsWith('SELECT d.folder_id')) return [[candidate]];
    if (sql.startsWith('SELECT folder_id FROM Treatment_Folder')) {
      assert.match(sql, /FOR UPDATE$/);
      assert.deepEqual(args, [context.folderId]);
      log.push('lock folder');
      return [[{}]];
    }
    if (sql.startsWith('SELECT p.policyVersion')) return [[state]];
    if (sql.startsWith('SELECT live.revision_id')) {
      assert.match(sql, /live.version_id = prior.version_id AND live.status = 'ACTIVE' AND live.revision_number > prior.revision_number/);
      assert.match(sql, /prior.status = 'SUPERSEDED'/);
      assert.match(sql, /NOT EXISTS \(SELECT 1 FROM Pending_Object_Deletion/);
      assert.equal(sql.endsWith('FOR UPDATE'), log.includes('lock folder'));
      return [[row]];
    }
    if (sql.includes('FROM Folder_Membership AS m')) return [context.recipients];
    if (sql.includes('FROM DEK_Envelope WHERE revision_id = ? ORDER BY')) return [envelopes];
    if (sql.startsWith('INSERT INTO Pending_Object_Deletion')) {
      assert.deepEqual(args, [candidate.sourceRevisionId, context.revisionId, context.folderId]);
      log.push('queue');
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('DELETE FROM DEK_Envelope')) {
      assert.deepEqual(args, [candidate.sourceRevisionId]);
      log.push('retire');
      return [{ affectedRows: 1 }];
    }
    assert.fail(sql);
  });
  return { connection, storage, events, state, row, envelopes };
}

test('legacy retirement previews without writes and applies only after a fresh locked check', async () => {
  const { connection, storage, events } = await fixture();
  assert.deepEqual(await retireSuperseded(connection, storage), { candidates: 1, eligible: 1, skipped: 0, queued: 0 });
  assert.deepEqual(events, []);
  assert.deepEqual(await retireSuperseded(connection, storage, { apply: true }),
    { candidates: 1, eligible: 1, skipped: 0, queued: 1 });
  assert.deepEqual(events, ['begin', 'lock folder', 'queue', 'retire', 'commit']);
});

test('legacy retirement skips a busy folder, incomplete envelopes, invalid evidence or unreadable replacement', async () => {
  for (const change of [
    ({ state }) => { state.deleting = 1; },
    ({ state }) => { state.rotationStatus = 'PENDING'; },
    ({ envelopes }) => { envelopes.pop(); },
    ({ envelopes }) => { envelopes[0].wrappedDek[0] ^= 1; },
    ({ row }) => { row.priorEvidence.manifest.versionId = randomUUID(); },
    ({ row }) => { row.priorEvidence = 'bad data'; },
    ({ row }) => { row.evidence.signature = ''; },
    ({ row }) => { row.size++; },
    ({ row }) => { row.digest = sha256Hex('other'); },
    ({ storage }) => { storage.get = async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); }; },
  ]) {
    const f = await fixture();
    change(f);
    assert.deepEqual(await retireSuperseded(f.connection, f.storage, { apply: true }),
      { candidates: 1, eligible: 0, skipped: 1, queued: 0 });
    assert.deepEqual(f.events, ['begin', 'lock folder', 'commit']);
  }
});

test('legacy retirement rolls back the queue insertion if removal of old envelopes fails', async () => {
  const { connection, storage, events } = await fixture();
  const execute = connection.execute;
  connection.execute = (sql, args) => {
    if (sql.includes('DELETE FROM DEK_Envelope')) throw new Error('write failed');
    return execute(sql, args);
  };
  await assert.rejects(retireSuperseded(connection, storage, { apply: true }), /write failed/);
  assert.deepEqual(events, ['begin', 'lock folder', 'queue', 'rollback']);
});

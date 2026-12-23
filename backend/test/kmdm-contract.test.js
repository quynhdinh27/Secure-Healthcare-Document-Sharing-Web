const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createFolderPolicyVerifiers } = require('../src/kmdm/verify-folder-policy');
const { verifyDocumentUpload, verifyManifestSignature } = require('../src/kmdm/verify-document-manifest');
const { recipientSnapshot, matchesRecipientSnapshot } = require('../src/kmdm/folder-recipients');
const { createSignedUpload, createSigner, createUploadContextFixture, sha256Hex } = require('./helpers/document-fixtures');

test('the Owner signs the whole change context, including the target membership and proposed roles', async () => {
  const owner = await createSigner();
  const { verifyFolderPolicy } = createFolderPolicyVerifiers({
    lookupActiveSigningKey: async () => owner.publicKeyJwk,
  });
  const context = {
    contextId: 'change', ownerId: '7', folderId: 'f', action: 'CHANGE_ROLE',
    target: { membershipId: '90', role: 'EDITOR' }, expectedPolicyVersion: 2,
    nonce: 'test', expiresAt: '2030-01-01T00:00:00.000Z',
    proposedPolicy: { policyVersion: 3, members: [{ userId: '7', role: 'OWNER' }, { userId: '9', role: 'EDITOR' }] },
  };
  const ownerSignature = await owner.sign({ purpose: 'FOLDER_MEMBERSHIP_CHANGE', context });
  const check = changes => verifyFolderPolicy({ context: { ...context, ...changes }, ownerId: '7', ownerSignature });
  assert.equal(await check({}), true);
  assert.equal(await check({ target: { ...context.target, membershipId: '91' } }), false);
  assert.equal(await check({ expectedPolicyVersion: 3 }), false);
  assert.equal(await check({ proposedPolicy: { ...context.proposedPolicy, members: [] } }), false);
  assert.equal(await check({ previousPolicyHash: 'extra' }), false);
});

test('membership identity is bound by the issued recipient snapshot and normalized into the envelope', async () => {
  const signer = await createSigner();
  const context = createUploadContextFixture();
  const issued = recipientSnapshot(context.recipients);
  const { manifest, signature, envelopes, ciphertext } = await createSignedUpload(context, signer);
  assert.deepEqual(Object.keys(manifest.recipients[0]).sort(), ['keyId', 'userId', 'wrappedDekSha256']);
  const input = {
    context, manifest, signature, envelopes, signerPublicJwk: signer.publicKeyJwk,
    ciphertext: { size: ciphertext.length, sha256: sha256Hex(ciphertext) },
  };
  assert.equal(matchesRecipientSnapshot(context.recipients, issued), true);
  assert.equal(verifyDocumentUpload(input).envelopes[1].membershipId, issued[1].membershipId);
  const rejoined = structuredClone(context.recipients);
  rejoined[1].membershipId = '91';
  assert.equal(matchesRecipientSnapshot(rejoined, issued), false);
  const changed = structuredClone(manifest);
  changed.recipients[1].membershipId = '91';
  assert.equal(verifyDocumentUpload({ ...input, manifest: changed, signature: await signer.sign(changed) }).code, 'MANIFEST_MISMATCH');
  assert.equal(verifyManifestSignature(signer.publicKeyJwk, { ...manifest, policyVersion: 4 }, signature), false);
});

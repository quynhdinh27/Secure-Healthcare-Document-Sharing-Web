import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import { asList, nDoc, nEvent, nFolder, nUser } from '../src/api/normalize.js';
import { encryptFileForUpload } from '../src/crypto/documents/encrypt-file-for-upload.js';
import { decryptAndVerifyFile } from '../src/crypto/documents/decrypt-and-verify-file.js';
import { canonicalRsaJwkFingerprint, verifyRecipientSetAgainstSignedPolicy } from '../src/crypto/documents/verify-upload-recipients.js';
import { signFolderCreation, signMembershipChange } from '../src/crypto/keys/sign-folder-policy.js';
import { signRotationCommit } from '../src/crypto/rotation/sign-rotation-commit.js';
import { saveLocalKey } from '../src/crypto/keys/storage.js';
import {
  clearClientAuthState,
  getAuthEpoch,
  request as apiRequest,
  setUnauthorizedHandler,
} from '../src/api/client.js';

const require = createRequire(import.meta.url);
const { createApp } = require('../backend/src/server.js');
const { createFolderPolicyVerifiers } = require('../backend/src/kmdm/verify-folder-policy.js');
const { createSessionCoordinator } = require('../backend/src/kmdm/session-coordinator.js');
const { verifyDocumentUpload, verifyManifestSignature } = require('../backend/src/kmdm/verify-document-manifest.js');

async function startServer(app, t) {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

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

async function login(baseUrl, email, password) {
  const jar = new Map();
  const csrfRes = await fetch(`${baseUrl}/api/v1/auth/csrf`);
  captureCookies(csrfRes, jar);
  const { csrfToken } = await csrfRes.json();
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(jar), 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200);
  captureCookies(res, jar);
  const body = await res.json();
  return { jar, csrfToken: body.csrfToken ?? csrfToken, body };
}

test('FE normalizers, Auth/Admin/Departments/Audit flows, and reauthenticate 401 safety work against live Express backend', async (t) => {
  const app = createApp({
    cookieSecure: false,
    seedUsers: [
      { userId: '1', email: 'admin@hospital.org', password: 'AdminPassword!1', fullName: 'Hospital Admin', accountType: 'ADMIN', accountStatus: 'ACTIVE', departmentId: null },
      { userId: '2', email: 'dr.an@hospital.org', password: 'StaffPassword!1', fullName: 'Dr. Nguyen Van An', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
    ],
  });
  const baseUrl = await startServer(app, t);

  // 1. Admin login + nUser detects isAdmin=true & accountType=ADMIN
  const adminSession = await login(baseUrl, 'admin@hospital.org', 'AdminPassword!1');
  const adminUser = nUser(adminSession.body);
  assert.equal(adminUser.isAdmin, true);
  assert.equal(adminUser.accountType, 'ADMIN');
  assert.equal(adminUser.status, 'ACTIVE');

  // 2. Wrong password on /auth/reauthenticate returns 401 INVALID_CREDENTIALS and keeps session alive
  const badReauth = await fetch(`${baseUrl}/api/v1/auth/reauthenticate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader(adminSession.jar),
      'X-CSRF-Token': adminSession.csrfToken,
    },
    body: JSON.stringify({ password: 'WrongPassword!' }),
  });
  assert.equal(badReauth.status, 401);
  const badBody = await badReauth.json();
  assert.equal(badBody.code, 'INVALID_CREDENTIALS');
  const meAfterBadReauth = await fetch(`${baseUrl}/api/v1/auth/me`, {
    headers: { Cookie: cookieHeader(adminSession.jar) },
  });
  assert.equal(meAfterBadReauth.status, 200);

  // 3. Departments + Admin User create/list/get/update/disable + asList + nUser
  const deptsJson = await (await fetch(`${baseUrl}/api/v1/departments`, {
    headers: { Cookie: cookieHeader(adminSession.jar) },
  })).json();
  const depts = asList(deptsJson);
  assert.equal(depts.length, 5);

  const createRes = await fetch(`${baseUrl}/api/v1/admin/users`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader(adminSession.jar),
      'X-CSRF-Token': adminSession.csrfToken,
    },
    body: JSON.stringify({
      email: 'nurse.mai@hospital.org',
      fullName: 'Nurse Tran Thi Mai',
      password: 'NursePassword!1',
      accountType: 'STAFF',
      departmentId: depts[0].departmentId,
    }),
  });
  assert.equal(createRes.status, 201);
  const created = nUser(await createRes.json());
  assert.equal(created.isAdmin, false);
  assert.equal(created.status, 'ACTIVE');
  assert.equal(created.departmentId, depts[0].departmentId);

  const listJson = await (await fetch(`${baseUrl}/api/v1/admin/users?pageSize=50`, {
    headers: { Cookie: cookieHeader(adminSession.jar) },
  })).json();
  assert.equal(asList(listJson).length, 3);

  const disableRes = await fetch(`${baseUrl}/api/v1/admin/users/${created.id}/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader(adminSession.jar),
      'X-CSRF-Token': adminSession.csrfToken,
    },
    body: JSON.stringify({ accountStatus: 'DISABLED', reason: 'Offboarding' }),
  });
  assert.equal(disableRes.status, 200);
  assert.equal(nUser(await disableRes.json()).status, 'DISABLED');

  // 4. Admin audit events endpoint returns ADMIN_USER_CREATE / ADMIN_USER_STATUS_CHANGE
  const auditJson = await (await fetch(`${baseUrl}/api/v1/audit-events?scope=admin`, {
    headers: { Cookie: cookieHeader(adminSession.jar) },
  })).json();
  const events = asList(auditJson).map(nEvent);
  assert.ok(events.some((e) => e.type === 'ADMIN_USER_CREATE'));
  assert.ok(events.some((e) => e.type === 'ADMIN_USER_STATUS_CHANGE'));
});

test('FE signatures, E2EE document uploads/downloads, and rotation commits verify byte-for-byte with backend verifiers', async () => {
  const signPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const encPair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    false,
    ['encrypt', 'decrypt'],
  );
  const signPubJwk = await crypto.subtle.exportKey('jwk', signPair.publicKey);
  const encPubJwk = await crypto.subtle.exportKey('jwk', encPair.publicKey);

  const ownerId = '2';
  const signKeyId = randomUUID();
  const encKeyId = randomUUID();
  await saveLocalKey(ownerId, encKeyId, encPair.privateKey);
  const signer = { userId: ownerId, keyId: signKeyId, privateKey: signPair.privateKey };

  // 1. Folder initial policy & membership policy signatures verified by backend/src/kmdm/verify-folder-policy.js
  const verifiers = createFolderPolicyVerifiers({
    async lookupActiveSigningKey() { return signPubJwk; },
    async canReceiveFolderKeys() { return true; },
  });
  const folderId = randomUUID();
  const folder = { folderId, name: 'Cardiology Follow-up', patientRef: 'PAT-001', treatmentReference: 'EP-100' };
  const signedPolicy = await signFolderCreation({ folder, ownerId, signer });
  assert.equal(await verifiers.verifyInitialFolderPolicy({ connection: null, folder, ownerId, signedPolicy, policyVersion: 1 }), true);

  const policyContext = {
    contextId: randomUUID(),
    folderId,
    ownerId,
    action: 'ADD_MEMBER',
    target: { userId: '3', role: 'EDITOR' },
    expectedPolicyVersion: 1,
    nonce: 'abcdef0123456789',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    proposedPolicy: { policyVersion: 2, members: [{ userId: ownerId, role: 'OWNER' }, { userId: '3', role: 'EDITOR' }] },
  };
  const ownerSignature = await signMembershipChange({ context: policyContext, signer, signingKeyId: signKeyId });
  assert.equal(await verifiers.verifyFolderPolicy({ connection: null, ownerId, context: policyContext, ownerSignature, signingKeyId: signKeyId }), true);

  // 2. Document upload prepared by FE verified by backend/src/kmdm/verify-document-manifest.js
  //    Also proves client verifies ECDSA signature on signed folder policy, exact RSA-3072 profile,
  //    recipient fingerprints, and refuses rogue recipient injection!
  const docId = randomUUID();
  const verId = randomUUID();
  const revId = randomUUID();
  const encFingerprint = await canonicalRsaJwkFingerprint(encPubJwk);
  const ownerSigningKeys = [{ keyId: signKeyId, userId: ownerId, status: 'ACTIVE', publicKeyJwk: signPubJwk }];
  const policyResponse = { folderId, policyVersion: 1, signedPolicy, ownerSigningKeys };
  const context = {
    contextId: randomUUID(),
    purpose: 'NEW_DOCUMENT',
    folderId,
    documentId: docId,
    versionId: verId,
    revisionId: revId,
    versionNumber: 1,
    baseVersionId: null,
    policyVersion: 1,
    userId: ownerId,
    signerKeyId: signKeyId,
    recipients: [{ userId: ownerId, membershipId: '10', keyId: encKeyId, fingerprint: encFingerprint, publicKeyJwk: encPubJwk }],
  };
  // Read through the same projection used by GET /folders/:id/policies/:version.
  // A hand-built response would hide missing signed fields in the repository.
  async function readMembershipPolicy(stored) {
    const sessions = createSessionCoordinator({
      async execute() {
        return [[{ policyVersion: 2, signedPolicy: JSON.stringify(stored), disabledRecipientUserIds: ['3'] }]];
      },
    });
    const response = await sessions.findPolicyForUser(ownerId, folderId, 2);
    assert.deepEqual(response.signedPolicy, stored);
    return { ...response, ownerSigningKeys };
  }
  const eligible = {
    folderId, policyVersion: 2, recipients: context.recipients,
    policyResponse: await readMembershipPolicy({ context: policyContext, ownerSignature, signingKeyId: signKeyId }),
  };
  await verifyRecipientSetAgainstSignedPolicy(eligible);
  await assert.rejects(verifyRecipientSetAgainstSignedPolicy({
    ...eligible, policyResponse: { ...eligible.policyResponse, ownerSigningKeys: [{ ...ownerSigningKeys[0], keyId: randomUUID() }] },
  }), /owner signing public key/);
  const legacySignature = await signMembershipChange({ context: policyContext, signer });
  await verifyRecipientSetAgainstSignedPolicy({
    ...eligible, policyResponse: await readMembershipPolicy({ context: policyContext, ownerSignature: legacySignature }),
  });
  await assert.rejects(
    verifyRecipientSetAgainstSignedPolicy({ ...eligible, policyResponse: { ...eligible.policyResponse, disabledRecipientUserIds: [] } }),
    /recipient set count/,
  );
  await assert.rejects(
    verifyRecipientSetAgainstSignedPolicy({
      ...eligible, recipients: [{ ...context.recipients[0], userId: '3' }],
    }),
    /do not match the eligible members/,
  );
  const plain = new TextEncoder().encode('Patient lab report PDF bytes');

  // Rejects tampered/forged ECDSA signature on folder policy (Codex Round 2 HIGH #1)
  await assert.rejects(
    encryptFileForUpload({
      file: new Blob([plain], { type: 'application/pdf' }),
      metadata: { fileName: 'lab.pdf', mimeType: 'application/pdf', size: plain.byteLength },
      documentName: 'Lab Report',
      category: 'LABORATORY_RESULT',
      mimeType: 'application/pdf',
      context,
      signer,
      policyResponse: { ...policyResponse, signedPolicy: { ...signedPolicy, signature: 'A'.repeat(86) } },
    }),
    /ECDSA digital signature verification failed/,
  );

  // Rejects rogue recipient injected outside the Owner-signed folder policy
  await assert.rejects(
    encryptFileForUpload({
      file: new Blob([plain], { type: 'application/pdf' }),
      metadata: { fileName: 'lab.pdf', mimeType: 'application/pdf', size: plain.byteLength },
      documentName: 'Lab Report',
      category: 'LABORATORY_RESULT',
      mimeType: 'application/pdf',
      context: {
        ...context,
        recipients: [
          ...context.recipients,
          { userId: '999', membershipId: '99', keyId: randomUUID(), fingerprint: encFingerprint, publicKeyJwk: encPubJwk },
        ],
      },
      signer,
      policyResponse,
    }),
    /does not match the signed folder policy/,
  );

  // Rejects non-3072-bit RSA key & mismatched fingerprint
  await assert.rejects(
    encryptFileForUpload({
      file: new Blob([plain], { type: 'application/pdf' }),
      metadata: { fileName: 'lab.pdf', mimeType: 'application/pdf', size: plain.byteLength },
      documentName: 'Lab Report',
      category: 'LABORATORY_RESULT',
      mimeType: 'application/pdf',
      context: {
        ...context,
        recipients: [{ userId: ownerId, membershipId: '10', keyId: encKeyId, fingerprint: encFingerprint, publicKeyJwk: { kty: 'RSA', n: 'AQAB', e: 'AQAB' } }],
      },
      signer,
      policyResponse,
    }),
    /required 3072-bit profile/,
  );
  await assert.rejects(
    encryptFileForUpload({
      file: new Blob([plain], { type: 'application/pdf' }),
      metadata: { fileName: 'lab.pdf', mimeType: 'application/pdf', size: plain.byteLength },
      documentName: 'Lab Report',
      category: 'LABORATORY_RESULT',
      mimeType: 'application/pdf',
      context: {
        ...context,
        recipients: [{ userId: ownerId, membershipId: '10', keyId: encKeyId, fingerprint: 'f'.repeat(64), publicKeyJwk: encPubJwk }],
      },
      signer,
      policyResponse,
    }),
    /fingerprint does not match/,
  );

  // Verify selfEncryptionKey matches exact SPKI base64url format returned by GET /api/v1/users/me/keys (43 chars)
  const encSpkiDer = createPublicKey({ key: encPubJwk, format: 'jwk' }).export({ type: 'spki', format: 'der' });
  const selfEncFromKeysApi = {
    userId: ownerId,
    keyId: encKeyId,
    publicKey: encSpkiDer.toString('base64url'),
    fingerprint: createHash('sha256').update(encSpkiDer).digest('base64url'),
  };
  assert.equal(selfEncFromKeysApi.fingerprint.length, 43);
  await assert.rejects(
    encryptFileForUpload({
      file: new Blob([plain], { type: 'application/pdf' }),
      metadata: { fileName: 'lab.pdf', mimeType: 'application/pdf', size: plain.byteLength },
      documentName: 'Lab Report',
      category: 'LABORATORY_RESULT',
      mimeType: 'application/pdf',
      context,
      signer,
      policyResponse,
      selfEncryptionKey: { ...selfEncFromKeysApi, fingerprint: 'A'.repeat(43) },
    }),
    /does not match your active encryption key/,
  );

  const upload = await encryptFileForUpload({
    file: new Blob([plain], { type: 'application/pdf' }),
    metadata: { fileName: 'lab.pdf', mimeType: 'application/pdf', size: plain.byteLength },
    documentName: 'Lab Report',
    category: 'LABORATORY_RESULT',
    mimeType: 'application/pdf',
    context,
    signer,
    policyResponse,
    selfEncryptionKey: selfEncFromKeysApi,
  });
  const parsedMeta = JSON.parse(upload.form.get('metadata'));
  assert.equal(parsedMeta.category, 'LABORATORY_RESULT');
  assert.equal(parsedMeta.documentName, 'Lab Report');
  const verified = verifyDocumentUpload({
    context,
    manifest: parsedMeta.manifest,
    signature: parsedMeta.signature,
    envelopes: parsedMeta.envelopes,
    signerPublicJwk: signPubJwk,
    ciphertext: { sha256: parsedMeta.manifest.ciphertextSha256, size: upload.ciphertext.byteLength },
  });
  assert.equal(verified.code, undefined);
  assert.equal(verified.envelopes.length, 1);

  // 3. FE decryptAndVerifyFile verifies & decrypts container cleanly (and verifies AuthorRecord signature on rotation too!)
  const validEvidence = {
    folderId,
    documentId: docId,
    versionId: verId,
    revisionId: revId,
    manifest: parsedMeta.manifest,
    signature: parsedMeta.signature,
    signer: { userId: ownerId, keyId: signKeyId, publicKeyJwk: signPubJwk },
    author: { userId: ownerId, keyId: signKeyId, publicKeyJwk: signPubJwk },
    envelope: { keyId: encKeyId, wrappedDek: parsedMeta.envelopes[0].wrappedDek },
  };
  const opened = await decryptAndVerifyFile({
    evidence: validEvidence,
    ciphertext: upload.ciphertext,
    userId: ownerId,
    expected: { folderId, documentId: docId, versionId: verId },
  });
  assert.equal(new TextDecoder().decode(opened.file), 'Patient lab report PDF bytes');
  assert.equal(opened.metadata.fileName, 'lab.pdf');
  assert.equal(opened.integrity.ok, true);
  assert.equal(opened.integrity.legacy, false);
  assert.equal(opened.integrity.partial, false);
  assert.equal(opened.integrity.checks.length, 4);

  // 3b. Rotated revision signed by a DIFFERENT executor (user 3) verifies AuthorRecord using evidence.author;
  //     without evidence.author it MUST report partial verification (ok: false, partial: true) (Codex Round 2 HIGH #2)!
  const editorSignPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const editorSignPubJwk = await crypto.subtle.exportKey('jwk', editorSignPair.publicKey);
  const editorSignKeyId = randomUUID();
  const rotatedRevId = randomUUID();
  const policyV2Response = {
    folderId,
    policyVersion: 2,
    signedPolicy: { context: policyContext, ownerSignature, signingKeyId: signKeyId },
    ownerSigningKeys,
  };
  const rotatedUpload = await encryptFileForUpload({
    plaintextBytes: opened.rawPayload,
    context: {
      contextId: randomUUID(),
      folderId,
      documentId: docId,
      versionId: verId,
      revisionId: rotatedRevId,
      versionNumber: 1,
      baseVersionId: null,
      policyVersion: 2,
      generation: 1,
      signerKeyId: editorSignKeyId,
      recipients: [
        { userId: ownerId, membershipId: '10', keyId: encKeyId, fingerprint: encFingerprint, publicKeyJwk: encPubJwk },
        { userId: '3', membershipId: '11', keyId: encKeyId, fingerprint: encFingerprint, publicKeyJwk: encPubJwk },
      ],
    },
    signer: { userId: '3', keyId: editorSignKeyId, privateKey: editorSignPair.privateKey },
    policyResponse: policyV2Response,
    sourceManifest: parsedMeta.manifest,
  });
  const rotMeta = JSON.parse(rotatedUpload.form.get('metadata'));
  const rotatedEvidenceBase = {
    folderId,
    documentId: docId,
    versionId: verId,
    revisionId: rotatedRevId,
    manifest: rotMeta.manifest,
    signature: rotMeta.signature,
    signer: { userId: '3', keyId: editorSignKeyId, publicKeyJwk: editorSignPubJwk },
    envelope: { keyId: encKeyId, wrappedDek: rotMeta.envelopes[0].wrappedDek },
  };
  const openedRotatedFull = await decryptAndVerifyFile({
    evidence: { ...rotatedEvidenceBase, author: { userId: ownerId, keyId: signKeyId, publicKeyJwk: signPubJwk } },
    ciphertext: rotatedUpload.ciphertext,
    userId: ownerId,
    expected: { folderId, documentId: docId, versionId: verId },
  });
  assert.equal(openedRotatedFull.integrity.ok, true);
  assert.equal(openedRotatedFull.integrity.partial, false);

  const openedRotatedPartial = await decryptAndVerifyFile({
    evidence: rotatedEvidenceBase,
    ciphertext: rotatedUpload.ciphertext,
    userId: ownerId,
    expected: { folderId, documentId: docId, versionId: verId },
  });
  assert.equal(openedRotatedPartial.integrity.ok, false);
  assert.equal(openedRotatedPartial.integrity.partial, true);

  // Rejects mismatched caller-expected folderId (Codex #2/#4)
  await assert.rejects(
    decryptAndVerifyFile({
      evidence: validEvidence,
      ciphertext: upload.ciphertext,
      userId: ownerId,
      expected: { folderId: randomUUID(), documentId: docId, versionId: verId },
    }),
    /does not match the requested folder/,
  );

  // Rejects envelope digest mismatch against manifest.recipients[].wrappedDekSha256 (Codex #2)
  await assert.rejects(
    decryptAndVerifyFile({
      evidence: { ...validEvidence, envelope: { keyId: encKeyId, wrappedDek: 'AAAA' } },
      ciphertext: upload.ciphertext,
      userId: ownerId,
      expected: { folderId, documentId: docId, versionId: verId },
    }),
    /envelope digest/,
  );

  // 4. Rotation commit signature verified by backend verifyManifestSignature
  const rotationId = randomUUID();
  const commitRecord = {
    purpose: 'DOCUMENT_ROTATION_COMMIT',
    rotationId,
    generation: 1,
    folderId,
    policyVersion: 2,
    actorUserId: ownerId,
    signerKeyId: signKeyId,
    results: [{ itemId: verId, revisionId: randomUUID(), manifestSha256: 'a'.repeat(64) }],
  };
  const commitSig = await signRotationCommit({
    rotationId,
    generation: 1,
    folderId,
    policyVersion: 2,
    actorUserId: ownerId,
    signerKeyId: signKeyId,
    results: commitRecord.results,
    privateKey: signPair.privateKey,
  });
  assert.equal(verifyManifestSignature(signPubJwk, commitRecord, commitSig), true);

  // 5. Normalizers handle backend folder & document schemas (including dynamic X-Max-Upload-Bytes)
  const nf = nFolder({ folderId, name: 'Cardiology', patientRef: 'PAT-001', treatmentReference: 'EP-100', role: 'OWNER', cryptoState: 'READY', maxCiphertextBytes: 52428800 });
  assert.equal(nf.patientRef, 'PAT-001');
  assert.equal(nf.treatmentRef, 'EP-100');
  assert.equal(nf.maxCiphertextBytes, 52428800);
  const nd = nDoc({ documentId: docId, documentName: 'Lab Report', category: 'LABORATORY_RESULT', ciphertextSize: 1024, currentVersionNumber: 2 });
  assert.equal(nd.title, 'Lab Report');
  assert.equal(nd.categoryLabel, 'Laboratory result');
  assert.equal(nd.size, 1024);
  assert.equal(nd.currentVersion, 2);
});

test('Pinned authEpoch aborts stale requests after logout/login without sending fetch or triggering onUnauthorized', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    setUnauthorizedHandler(() => {});
  });

  let fetchCalls = 0;
  let unauthorizedCalls = 0;
  setUnauthorizedHandler(() => { unauthorizedCalls += 1; });

  // Case 1: Session changes (logout/new login) BEFORE request fires -> pinned request aborts with zero fetch calls.
  const staleEpoch = getAuthEpoch();
  clearClientAuthState();
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ code: 'UNAUTHENTICATED' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  };
  await assert.rejects(
    apiRequest('POST', '/folders/11111111-1111-4111-8111-111111111111/documents', {
      authEpoch: staleEpoch,
      body: new FormData(),
    }),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(fetchCalls, 0);
  assert.equal(unauthorizedCalls, 0);

  // Case 2: Request started in epoch N, then logout/login advances epoch to N+1 while fetch is in flight -> 401 never triggers onUnauthorized.
  const inFlightEpoch = getAuthEpoch();
  let releaseFetch;
  globalThis.fetch = async (url) => {
    fetchCalls += 1;
    if (String(url).endsWith('/auth/csrf')) {
      return new Response(JSON.stringify({ csrfToken: 'tok-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    await new Promise((resolve) => { releaseFetch = resolve; });
    return new Response(JSON.stringify({ code: 'UNAUTHENTICATED' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  };
  const pending = apiRequest('POST', '/folders/11111111-1111-4111-8111-111111111111/documents', {
    authEpoch: inFlightEpoch,
    body: new FormData(),
  });
  // Wait for CSRF + POST fetch to be in flight, then advance session epoch (simulating logout + next login)
  while (!releaseFetch) await new Promise((r) => setTimeout(r, 5));
  clearClientAuthState();
  releaseFetch();
  await assert.rejects(pending, (err) => err?.name === 'AbortError');
  assert.equal(unauthorizedCalls, 0);

  // Case 3: Shared CSRF single-flight survives when caller 1 aborts its own signal; caller 2 still succeeds!
  clearClientAuthState();
  let releaseCsrf;
  let csrfFetches = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/auth/csrf')) {
      csrfFetches += 1;
      assert.equal(init?.signal, undefined, 'shared CSRF fetch must not bind caller signal');
      await new Promise((resolve) => { releaseCsrf = resolve; });
      return new Response(JSON.stringify({ csrfToken: 'shared-tok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    assert.equal(init?.headers?.['X-CSRF-Token'], 'shared-tok');
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const ctrl1 = new AbortController();
  const ctrl2 = new AbortController();
  const p1 = apiRequest('POST', '/folders/11111111-1111-4111-8111-111111111111/documents', {
    signal: ctrl1.signal,
    body: { a: 1 },
  });
  const p2 = apiRequest('POST', '/folders/11111111-1111-4111-8111-111111111111/documents', {
    signal: ctrl2.signal,
    body: { a: 2 },
  });
  while (!releaseCsrf) await new Promise((r) => setTimeout(r, 5));
  ctrl1.abort();
  await assert.rejects(p1, (err) => err?.name === 'AbortError');
  releaseCsrf();
  assert.deepEqual(await p2, { ok: true });
  assert.equal(csrfFetches, 1);

  // Case 4: Aborted request receiving 401 never triggers onUnauthorized or clears auth state.
  const ctrl3 = new AbortController();
  let release401;
  globalThis.fetch = async () => {
    await new Promise((resolve) => { release401 = resolve; });
    return new Response(JSON.stringify({ code: 'UNAUTHENTICATED' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  };
  const p3 = apiRequest('GET', '/folders', { signal: ctrl3.signal });
  while (!release401) await new Promise((r) => setTimeout(r, 5));
  ctrl3.abort();
  release401();
  await assert.rejects(p3, (err) => err?.name === 'AbortError');
  assert.equal(unauthorizedCalls, 0);

  // Case 5: Epoch change DURING successful 200 response body read rejects pinned request with AbortError.
  const readEpoch = getAuthEpoch();
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    async json() {
      clearClientAuthState();
      return { secret: 'stale-session-data' };
    },
  });
  await assert.rejects(
    apiRequest('GET', '/folders', { authEpoch: readEpoch }),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(unauthorizedCalls, 0);
});

test('A wrong current password keeps the user signed in, while an ended session signs them out', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    setUnauthorizedHandler(() => {});
  });
  let signedOut = 0;
  setUnauthorizedHandler(() => { signedOut += 1; });
  for (const [code, expected] of [['INVALID_CREDENTIALS', 0], ['UNAUTHENTICATED', 1]]) {
    globalThis.fetch = async (url) => (String(url).endsWith('/auth/csrf')
      ? Response.json({ csrfToken: 'tok' })
      : Response.json({ code }, { status: 401 }));
    await assert.rejects(
      apiRequest('POST', '/auth/change-password', { body: { currentPassword: 'a', newPassword: 'b' } }),
      { status: 401, code },
    );
    assert.equal(signedOut, expected);
  }
});

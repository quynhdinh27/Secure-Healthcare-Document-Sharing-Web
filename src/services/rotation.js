// Rotation phía client: executor (Owner/Editor) re-encrypt từng version; Owner verify + ký commit.
import { api } from '../api/endpoints';
import { getAuthEpoch, USE_MOCK } from '../api/client';
import { prepareRotationCommit, prepareRotationItem } from '../crypto';
import { StagedVerificationError } from '../crypto/rotation/staged-verification-error';
import { canonicalBytes } from '../crypto/encoding';
import { encryptFileForUpload } from '../crypto/documents/encrypt-file-for-upload.js';
import { decryptAndVerifyFile } from '../crypto/documents/decrypt-and-verify-file.js';
import { signRotationCommit } from '../crypto/rotation/sign-rotation-commit.js';
import { sha256Hex } from '../crypto/primitives/sha256.js';
import { loadKeys, loadSigner, purgeRetiredKeys, recipientFor } from './vault';
import { createTrust } from './trust';

const ACTIVE = ['PENDING', 'WAITING_FOR_KEY', 'WAITING_FOR_CLIENT', 'IN_PROGRESS', 'WAITING_FOR_OWNER', 'FAILED'];
export const isActiveJob = (j) => ACTIVE.includes(String(j.status).toUpperCase());

async function* rotationPages() {
  const authEpoch = getAuthEpoch();
  let page = 1;
  while (page) {
    const res = await api.listRotationsPage(page, { authEpoch });
    yield res.items;
    page = res.nextPage;
  }
}

export async function listActiveRotations() {
  const jobs = new Map();
  const latestPolicyByFolder = new Map();
  for await (const page of rotationPages()) {
    for (const job of page) {
      if (job.policyVersion != null) {
        const highest = latestPolicyByFolder.get(job.folderId) ?? 0;
        latestPolicyByFolder.set(job.folderId, Math.max(highest, Number(job.policyVersion)));
      }
      if (isActiveJob(job)) jobs.set(job.rotationId ?? job.id, job);
    }
  }
  return [...jobs.values()].filter((job) => (
    job.policyVersion == null || Number(job.policyVersion) === latestPolicyByFolder.get(job.folderId)
  ));
}

export async function findFolderRotation(folderId, policyVersion) {
  const authEpoch = getAuthEpoch();
  for await (const page of rotationPages()) {
    const found = page.find((job) => job.folderId === folderId && isActiveJob(job)
      && (job.policyVersion == null || policyVersion == null || String(job.policyVersion) === String(policyVersion)));
    if (found) return api.getRotation(found.rotationId ?? found.id, { authEpoch });
  }
  return null;
}

export function retryFailedRotation(rotationId, { signal, authEpoch = getAuthEpoch(), isActive } = {}) {
  return api.retryRotation(rotationId, { signal, authEpoch, isActive });
}

export function rejectStagedRotation(failure, reason, { signal, authEpoch = getAuthEpoch(), isActive } = {}) {
  return api.retryRotation(failure.rotationId, {
    signal, authEpoch, isActive,
    body: { generation: failure.generation, rejectedItemIds: [failure.itemId], reason: reason.trim() },
  });
}

async function readMockBundle(response) {
  const form = await response.formData();
  const parse = (k) => (form.has(k) ? JSON.parse(form.get(k)) : undefined);
  return {
    ciphertext: new Uint8Array(await form.get('ciphertext').arrayBuffer()),
    signedManifest: parse('signedManifest'),
    envelope: parse('envelope'),
    policyProof: parse('policyProof'),
    originalManifest: parse('originalManifest'),
    originalPolicyProof: parse('originalPolicyProof'),
  };
}

function makeAbortError() {
  return typeof DOMException !== 'undefined'
    ? new DOMException('The operation was aborted.', 'AbortError')
    : Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

function assertActive(signal, sessionEpoch) {
  if (signal?.aborted || (sessionEpoch != null && getAuthEpoch() !== sessionEpoch)) {
    throw makeAbortError();
  }
}

function isTerminalLeaseError(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return true;
  const s = Number(err.status);
  return s === 401 || s === 403 || s === 404 || s === 409;
}

function startLeaseHeartbeat({
  rotationId,
  generation,
  sessionEpoch,
  signal = undefined,
  renewFn = (opts) => api.renewRotationLease(rotationId, generation, opts),
  onRenewed = () => {},
  intervalMs = 60_000,
}) {
  const hbCtrl = new AbortController();
  let stopped = false;
  let inFlight = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    hbCtrl.abort();
    signal?.removeEventListener?.('abort', stop);
  };
  if (signal?.aborted) {
    hbCtrl.abort();
    return stop;
  }
  signal?.addEventListener?.('abort', stop, { once: true });
  const timer = setInterval(async () => {
    if (stopped || signal?.aborted || (sessionEpoch != null && getAuthEpoch() !== sessionEpoch)) {
      stop();
      return;
    }
    if (inFlight) return;
    inFlight = true;
    try {
      await renewFn({ signal: hbCtrl.signal, authEpoch: sessionEpoch });
      if (!stopped) onRenewed();
    } catch (err) {
      // Transient network and server errors retry at the next tick.
      if (isTerminalLeaseError(err)) stop();
    } finally {
      inFlight = false;
    }
  }, intervalMs);
  return stop;
}

async function openLiveRotationEvidence({
  rotationId, itemId, generation, staged, userId, expected = null, reqOpts = {},
}) {
  assertActive(reqOpts.signal, reqOpts.authEpoch);
  const fetcher = staged ? api.getStagedRotationItemResult : api.getRotationItemSource;
  const evidence = await fetcher(rotationId, itemId, { generation }, reqOpts);
  assertActive(reqOpts.signal, reqOpts.authEpoch);
  const blob = await fetcher(rotationId, itemId, { generation, content: '1', revisionId: evidence.revisionId }, reqOpts);
  assertActive(reqOpts.signal, reqOpts.authEpoch);
  const ciphertext = new Uint8Array(await blob.arrayBuffer());
  assertActive(reqOpts.signal, reqOpts.authEpoch);
  let opened;
  try {
    opened = await decryptAndVerifyFile({ evidence, ciphertext, userId, expected, rotationSource: !staged });
  } catch (error) {
    // Interruptions, missing local keys and unavailable storage do not condemn the prepared copy.
    assertActive(reqOpts.signal, reqOpts.authEpoch);
    if (!staged || error.code === 'DEVICE_KEY_UNAVAILABLE'
        || !['Error', 'TypeError', 'SyntaxError', 'OperationError', 'InvalidCharacterError', 'DataError'].includes(error.name)) {
      throw error;
    }
    throw new StagedVerificationError({ rotationId, generation }, itemId, 'The prepared version could not be verified.', error);
  }
  assertActive(reqOpts.signal, reqOpts.authEpoch);
  return { evidence, opened };
}

/** Executor: claim → re-encrypt từng item bằng DEK mới → submit kết quả staged. */
export async function runRotation({
  rotationId, userId, onProgress = () => {}, signal = undefined, authEpoch = undefined,
}) {
  const sessionEpoch = authEpoch ?? getAuthEpoch();
  const reqOpts = { signal, authEpoch: sessionEpoch };
  assertActive(signal, sessionEpoch);
  const keys = await loadKeys(reqOpts);
  assertActive(signal, sessionEpoch);
  const signer = await loadSigner(userId, keys, reqOpts);
  assertActive(signal, sessionEpoch);
  const selfEncKey = keys.find((k) => k.purpose === 'ENC' && k.status === 'ACTIVE');
  const selfEncryptionKey = selfEncKey
    ? { userId, keyId: selfEncKey.id, fingerprint: selfEncKey.fingerprint, publicKey: selfEncKey.publicKey }
    : null;
  const claim = await api.claimRotation(rotationId, reqOpts);
  assertActive(signal, sessionEpoch);

  if (USE_MOCK) {
    const job = await api.getRotation(rotationId, reqOpts);
    assertActive(signal, sessionEpoch);
    const items = await api.listRotationItems(rotationId, undefined, undefined, reqOpts);
    assertActive(signal, sessionEpoch);
    const trust = createTrust(job.folderId);
    for (let i = 0; i < items.length; i++) {
      assertActive(signal, sessionEpoch);
      const item = items[i];
      onProgress(`Re-encrypting ${i + 1} of ${items.length}…`);
      await api.renewRotationLease(rotationId, undefined, reqOpts);
      assertActive(signal, sessionEpoch);
      const source = await readMockBundle(await api.getRotationItemSource(rotationId, item.itemId, undefined, reqOpts));
      assertActive(signal, sessionEpoch);
      const recipient = await recipientFor(userId, source.envelope, { rotationSource: true });
      const common = {
        rotationId,
        generation: job.generation,
        folderId: job.folderId,
        keySessionId: job.keySessionId,
        policyHash: job.policyHash,
        keyRegistryRevision: job.keyRegistryRevision,
      };
      const out = await prepareRotationItem({
        source,
        expectedSource: { folderId: job.folderId, documentId: item.documentId, versionId: item.versionId, ...item.source },
        target: {
          ...common,
          itemId: item.itemId,
          documentId: item.documentId,
          versionId: item.versionId,
          cryptoRevisionId: item.targetCryptoRevisionId,
          recipients: item.recipients,
        },
        recipient,
        signer,
        trust,
      });
      assertActive(signal, sessionEpoch);
      const form = new FormData();
      form.append('ciphertext', new Blob([out.ciphertext]), 'ciphertext.bin');
      form.append('envelopes', JSON.stringify(out.envelopes));
      form.append('signedManifest', JSON.stringify(out.signedManifest));
      await api.submitRotationItemResult(rotationId, item.itemId, form, undefined, reqOpts);
      assertActive(signal, sessionEpoch);
    }
    onProgress('Waiting for the folder Owner to review.');
    return;
  }

  const generation = claim.generation;
  const LEASE_RENEW_GAP_MS = 60_000;
  const DEFAULT_LEASE_MS = 5 * 60_000;
  const LEASE_CRITICAL_BUFFER_MS = 45_000;
  let lastRenewedAt = Date.now();
  let leaseExpiresAtMs = Number.isFinite(Date.parse(claim.leaseExpiresAt))
    ? Date.parse(claim.leaseExpiresAt)
    : lastRenewedAt + DEFAULT_LEASE_MS;
  let execRenewInFlight = null;
  const sleep = (ms) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeAbortError());
    const id = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(id);
      reject(makeAbortError());
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
  const renewExecShared = (opts = reqOpts) => {
    if (execRenewInFlight) return execRenewInFlight;
    const promise = (async () => {
      const res = await api.renewRotationLease(rotationId, generation, opts);
      lastRenewedAt = Date.now();
      const parsedExp = Date.parse(res?.leaseExpiresAt);
      leaseExpiresAtMs = Number.isFinite(parsedExp) ? parsedExp : lastRenewedAt + DEFAULT_LEASE_MS;
      return res;
    })();
    execRenewInFlight = promise;
    const clearInFlight = () => {
      if (execRenewInFlight === promise) execRenewInFlight = null;
    };
    promise.then(clearInFlight, clearInFlight);
    return promise;
  };
  const ensureExecLeaseFresh = async () => {
    if (Date.now() - lastRenewedAt < LEASE_RENEW_GAP_MS) return;
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assertActive(signal, sessionEpoch);
      try {
        await renewExecShared(reqOpts);
        assertActive(signal, sessionEpoch);
        return;
      } catch (err) {
        if (isTerminalLeaseError(err)) throw err;
        lastError = err;
        const remainingMs = leaseExpiresAtMs - Date.now();
        if (attempt < 2 && remainingMs > 5_000) {
          await sleep(Math.min(1_000 * (2 ** attempt), remainingMs - 1_000));
        }
      }
    }
    if (leaseExpiresAtMs - Date.now() <= LEASE_CRITICAL_BUFFER_MS) {
      throw lastError;
    }
  };
  const stopHeartbeat = startLeaseHeartbeat({
    rotationId,
    generation,
    sessionEpoch,
    signal,
    renewFn: (opts) => renewExecShared(opts),
  });
  try {
    let after = '';
    const allItems = [];
    let batchMeta;
    do {
      assertActive(signal, sessionEpoch);
      await ensureExecLeaseFresh();
      const page = await api.listRotationItems(rotationId, generation, after || undefined, reqOpts);
      assertActive(signal, sessionEpoch);
      batchMeta = page;
      allItems.push(...(page.items ?? []));
      after = page.nextCursor ?? '';
    } while (after);

    const policyResponse = batchMeta?.folderId && batchMeta?.policyVersion != null
      ? await api.getFolderPolicy(batchMeta.folderId, batchMeta.policyVersion, reqOpts)
      : null;
    assertActive(signal, sessionEpoch);

    const pending = allItems.filter((item) => !item.stagedRevisionId);
    for (let i = 0; i < pending.length; i++) {
      assertActive(signal, sessionEpoch);
      await ensureExecLeaseFresh();
      const item = pending[i];
      onProgress(`Re-encrypting ${i + 1} of ${pending.length}…`);
      const { evidence, opened } = await openLiveRotationEvidence({
        rotationId,
        itemId: item.itemId,
        generation,
        staged: false,
        userId,
        expected: { folderId: batchMeta.folderId, documentId: item.documentId, versionId: item.itemId },
        reqOpts,
      });
      const context = {
        ...item,
        contextId: rotationId,
        folderId: batchMeta.folderId,
        versionId: item.itemId,
        revisionId: crypto.randomUUID(),
        generation,
        policyVersion: batchMeta.policyVersion,
        signerKeyId: batchMeta.signerKeyId,
        recipients: batchMeta.recipients,
      };
      const effectiveMaxCiphertextBytes = Math.max(
        batchMeta?.maxCiphertextBytes ?? 25 * 1024 * 1024,
        opened.rawPayload.byteLength + 64,
      );
      const { form } = await encryptFileForUpload({
        plaintextBytes: opened.rawPayload,
        context,
        signer,
        policyResponse,
        selfEncryptionKey,
        maxCiphertextBytes: effectiveMaxCiphertextBytes,
        sourceManifest: evidence.manifest,
      });
      assertActive(signal, sessionEpoch);
      await api.submitRotationItemResult(rotationId, item.itemId, form, generation, reqOpts);
      assertActive(signal, sessionEpoch);
    }
    onProgress('Waiting for the folder Owner to review.');
  } finally {
    stopHeartbeat();
  }
}

/** Owner: tải kết quả staged, decrypt + verify toàn bộ rồi ký commit. */
export async function commitRotationAsOwner({
  rotationId, userId, onProgress = () => {}, signal = undefined, authEpoch = undefined,
}) {
  const sessionEpoch = authEpoch ?? getAuthEpoch();
  const reqOpts = { signal, authEpoch: sessionEpoch };
  assertActive(signal, sessionEpoch);
  const job = await api.getRotation(rotationId, reqOpts);
  assertActive(signal, sessionEpoch);
  if (job.canCommit !== true) {
    throw new Error('This key update is no longer available for confirmation.');
  }
  const signer = await loadSigner(userId, await loadKeys(reqOpts), reqOpts);
  assertActive(signal, sessionEpoch);

  if (USE_MOCK) {
    const trust = createTrust(job.folderId);
    const staged = [];
    let recipient;
    const real = (job.items ?? []).filter((x) => !x.sample);
    for (let i = 0; i < real.length; i++) {
      assertActive(signal, sessionEpoch);
      const item = real[i];
      onProgress(`Verifying ${i + 1} of ${real.length}…`);
      const bundle = await readMockBundle(await api.getStagedRotationItemResult(rotationId, item.itemId, undefined, reqOpts));
      assertActive(signal, sessionEpoch);
      recipient ??= await recipientFor(userId, bundle.envelope);
      staged.push({
        bundle,
        expected: {
          itemId: item.itemId,
          documentId: item.documentId,
          versionId: item.versionId,
          cryptoRevisionId: item.targetCryptoRevisionId,
          sourceCryptoRevisionId: item.sourceCryptoRevisionId,
          sourceCryptoManifestHash: item.sourceCryptoManifestHash,
          authorRecordHash: item.authorRecordHash,
        },
      });
    }
    const signedCommit = await prepareRotationCommit({
      job: {
        rotationId,
        generation: job.generation,
        folderId: job.folderId,
        keySessionId: job.keySessionId,
        policyHash: job.policyHash,
        keyRegistryRevision: job.keyRegistryRevision,
        itemIds: job.itemIds,
      },
      items: staged,
      signer,
      recipient,
      trust,
    });
    assertActive(signal, sessionEpoch);
    await api.commitRotation(rotationId, { signedCommit }, undefined, reqOpts);
    assertActive(signal, sessionEpoch);
    await purgeRetiredKeys(userId).catch(() => {});
    return;
  }

  const generation = job.generation;
  const LEASE_RENEW_GAP_MS = 60_000;
  const DEFAULT_LEASE_MS = 5 * 60_000;
  const LEASE_CRITICAL_BUFFER_MS = 45_000;
  let lastRenewedAt = 0;
  let leaseExpiresAtMs = Number.isFinite(Date.parse(job.leaseExpiresAt))
    ? Date.parse(job.leaseExpiresAt)
    : Date.now() + DEFAULT_LEASE_MS;
  let renewInFlight = null;

  const sleep = (ms) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeAbortError());
    const id = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(id);
      reject(makeAbortError());
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });

  const renewReviewShared = (opts = reqOpts) => {
    if (renewInFlight) return renewInFlight;
    const promise = (async () => {
      const res = await api.renewRotationReviewLease(rotationId, generation, opts);
      lastRenewedAt = Date.now();
      const parsedExp = Date.parse(res?.leaseExpiresAt);
      leaseExpiresAtMs = Number.isFinite(parsedExp) ? parsedExp : lastRenewedAt + DEFAULT_LEASE_MS;
      return res;
    })();
    renewInFlight = promise;
    const clearInFlight = () => {
      if (renewInFlight === promise) renewInFlight = null;
    };
    promise.then(clearInFlight, clearInFlight);
    return promise;
  };

  const ensureReviewLeaseFresh = async ({ requireSuccess = false } = {}) => {
    if (!requireSuccess && Date.now() - lastRenewedAt < LEASE_RENEW_GAP_MS) {
      return;
    }
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assertActive(signal, sessionEpoch);
      try {
        await renewReviewShared(reqOpts);
        assertActive(signal, sessionEpoch);
        return;
      } catch (err) {
        if (isTerminalLeaseError(err)) throw err;
        lastError = err;
        const remainingMs = leaseExpiresAtMs - Date.now();
        if (attempt < 2 && (requireSuccess || remainingMs > 5_000)) {
          await sleep(1_000 * (2 ** attempt));
        }
      }
    }
    // Transient network/5xx error: keep the review progressing while the current lease
    // still has safe headroom (>45s) so the next heartbeat or item can renew it.
    if (requireSuccess || leaseExpiresAtMs - Date.now() <= LEASE_CRITICAL_BUFFER_MS) {
      throw lastError;
    }
  };

  const stopHeartbeat = startLeaseHeartbeat({
    rotationId,
    generation,
    sessionEpoch,
    signal,
    renewFn: (opts) => renewReviewShared(opts),
  });
  try {
    await ensureReviewLeaseFresh({ requireSuccess: true });
    assertActive(signal, sessionEpoch);
    let after = '';
    const allItems = [];
    let batchMeta;
    do {
      assertActive(signal, sessionEpoch);
      await ensureReviewLeaseFresh();
      const page = await api.listRotationItems(rotationId, generation, after || undefined, reqOpts);
      assertActive(signal, sessionEpoch);
      batchMeta = page;
      allItems.push(...(page.items ?? []));
      after = page.nextCursor ?? '';
    } while (after);

    const results = [];
    for (let i = 0; i < allItems.length; i++) {
      assertActive(signal, sessionEpoch);
      await ensureReviewLeaseFresh();
      const item = allItems[i];
      onProgress(`Verifying ${i + 1} of ${allItems.length}…`);
      const expected = { folderId: batchMeta.folderId, documentId: item.documentId, versionId: item.itemId };
      const source = await openLiveRotationEvidence({
        rotationId,
        itemId: item.itemId,
        generation,
        staged: false,
        userId,
        expected,
        reqOpts,
      });
      await ensureReviewLeaseFresh();
      const staged = await openLiveRotationEvidence({
        rotationId,
        itemId: item.itemId,
        generation,
        staged: true,
        userId,
        expected,
        reqOpts,
      });
      if (await sha256Hex(source.opened.rawPayload) !== await sha256Hex(staged.opened.rawPayload)) {
        throw new StagedVerificationError(job, item.itemId, 'The prepared copy differs from the original document.');
      }
      if (staged.opened.integrity?.partial || (!staged.opened.integrity?.ok && !source.opened.integrity?.legacy)) {
        throw new StagedVerificationError(job, item.itemId, 'The original author signature could not be verified.');
      }
      if (staged.evidence.manifest.sourceRevisionId !== source.evidence.revisionId
          || staged.evidence.manifest.authorRecordSha256 !== source.evidence.manifest.authorRecordSha256
          || staged.evidence.manifest.sourceManifestSha256 !== await sha256Hex(canonicalBytes(source.evidence.manifest))) {
        throw new StagedVerificationError(job, item.itemId, 'The prepared copy does not match the original version record.');
      }
      results.push({
        itemId: item.itemId,
        revisionId: staged.evidence.revisionId,
        manifestSha256: await sha256Hex(canonicalBytes(staged.evidence.manifest)),
      });
    }

    assertActive(signal, sessionEpoch);
    await ensureReviewLeaseFresh();
    const signature = await signRotationCommit({
      rotationId,
      generation,
      folderId: batchMeta.folderId,
      policyVersion: batchMeta.policyVersion,
      actorUserId: userId,
      signerKeyId: signer.keyId,
      results,
      privateKey: signer.privateKey,
    });
    assertActive(signal, sessionEpoch);
    await api.commitRotation(rotationId, { signature }, generation, reqOpts);
  } finally {
    stopHeartbeat();
  }
  if (!signal?.aborted && getAuthEpoch() === sessionEpoch) await purgeRetiredKeys(userId).catch(() => {});
}

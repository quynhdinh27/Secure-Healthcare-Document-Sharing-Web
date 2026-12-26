import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server.browser';
import { api } from '../src/api/endpoints.js';
import { getAuthEpoch } from '../src/api/client.js';
import { RejectUpdate } from '../src/components/RotationAction.jsx';
import { StagedVerificationError } from '../src/crypto/rotation/staged-verification-error.js';
import { commitRotationAsOwner, rejectStagedRotation, retryFailedRotation, runRotation } from '../src/services/rotation.js';

export async function checkRejectedRotation({ ok, rotationId, userId, login }) {
  const job = await api.getRotation(rotationId);
  const options = { rotationId, userId };
  const getResult = api.getStagedRotationItemResult;
  let failure;
  try {
    api.getStagedRotationItemResult = async () => { throw new Error('Connection lost'); };
    await assert.rejects(commitRotationAsOwner(options), (error) =>
      !(error instanceof StagedVerificationError) && error.message === 'Connection lost');
    api.getStagedRotationItemResult = async (...args) => {
      const form = await (await getResult(...args)).formData();
      if (args[1] === job.items[1].itemId) {
        const bytes = new Uint8Array(await form.get('ciphertext').arrayBuffer());
        bytes[0] ^= 1;
        form.set('ciphertext', new Blob([bytes]), 'ciphertext.bin');
      }
      return new Response(form);
    };
    await assert.rejects(commitRotationAsOwner(options), (error) => {
      failure = error;
      return error instanceof StagedVerificationError && error.rotationId === rotationId
        && error.itemId === job.items[1].itemId && error.generation === Number(job.generation);
    });
  } finally {
    api.getStagedRotationItemResult = getResult;
  }
  ok((await api.getRotation(rotationId)).canCommit,
    'A failed integrity check identifies the exact staged item and generation without auto-rejecting or signing');

  const dialog = renderToStaticMarkup(createElement(RejectUpdate, { failure, onClose() {}, onSubmit: assert.fail }));
  ok(dialog.includes('role="dialog"') && dialog.includes('Reason for rejection')
    && dialog.includes('required=""') && dialog.includes('maxLength="500"')
    && /type="submit"[^>]*disabled=""/.test(dialog),
    'Rejecting a prepared update needs a reason and explicit Owner confirmation');

  const reject = (opts) => rejectStagedRotation(failure, '  Prepared copy failed verification  ', opts);
  await login('alex@hospital.org');
  await api.reauthenticate('x');
  await assert.rejects(reject(), { status: 403, code: 'FORBIDDEN' });
  await login('riley@hospital.org');
  await assert.rejects(reject(), { status: 403, code: 'REAUTHENTICATION_REQUIRED' });
  await assert.rejects(retryFailedRotation(rotationId), { status: 403, code: 'REAUTHENTICATION_REQUIRED' });
  sessionStorage.setItem('mock.reauthenticatedAt', String(Date.now() - 6 * 60_000));
  await assert.rejects(reject(), { status: 403, code: 'REAUTHENTICATION_REQUIRED' });
  await api.reauthenticate('x');
  await assert.rejects(reject({ authEpoch: getAuthEpoch() - 1 }), { name: 'AbortError' });
  await assert.rejects(reject({ isActive: () => false }), { name: 'AbortError' });
  await assert.rejects(retryFailedRotation(rotationId), { code: 'ROTATION_NOT_RETRYABLE' });
  const body = { generation: failure.generation, rejectedItemIds: [failure.itemId], reason: 'Copy differs' };
  for (const invalid of [
    { reason: '  ' }, { reason: 'a'.repeat(501) }, { rejectedItemIds: [] },
    { rejectedItemIds: [failure.itemId, failure.itemId] }, { generation: '1' }, { generation: 4294967296 },
  ]) {
    await assert.rejects(api.retryRotation(rotationId, { body: { ...body, ...invalid } }),
      { status: 400, code: 'INVALID_ROTATION_REJECTION' });
  }
  await assert.rejects(api.retryRotation(rotationId, { body: { ...body, rejectedItemIds: [crypto.randomUUID()] } }),
    { code: 'ROTATION_ITEM_NOT_FOUND' });
  ok((await api.getRotation(rotationId)).done === job.done,
    'Editor, unconfirmed Owner, stale session or route, and malformed requests preserve prepared versions');

  await reject();
  const queued = await api.getRotation(rotationId);
  ok(queued.status === 'PENDING' && !queued.canCommit && queued.canClaim && queued.done === 0
    && queued.items.every((item, i) => item.sourceCryptoRevisionId === job.items[i].sourceCryptoRevisionId
      && item.targetCryptoRevisionId !== job.items[i].targetCryptoRevisionId),
    'Rejecting one item resets the entire generation and keeps every original source');
  await assert.rejects(api.getStagedRotationItemResult(rotationId, failure.itemId), { code: 'INVALID_STATE' });
  await runRotation(options);
  await assert.rejects(reject(), { status: 409, code: 'LEASE_EXPIRED' });
  const fresh = await api.getRotation(rotationId);
  ok(Number(fresh.generation) > failure.generation && fresh.done === job.done && fresh.canCommit,
    'Re-encryption produces a new reviewable generation immune to the stale rejection');
}

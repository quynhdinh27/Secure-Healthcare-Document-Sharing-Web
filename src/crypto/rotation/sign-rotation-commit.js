import { signCanonicalPayload } from '../primitives/ecdsa.js';

export async function signRotationCommit({
  rotationId, generation, folderId, policyVersion, actorUserId, signerKeyId, results, privateKey,
}) {
  const record = {
    purpose: 'DOCUMENT_ROTATION_COMMIT',
    rotationId,
    generation: Number(generation),
    folderId,
    policyVersion: Number(policyVersion),
    actorUserId: String(actorUserId),
    signerKeyId,
    results,
  };
  return signCanonicalPayload(record, privateKey);
}

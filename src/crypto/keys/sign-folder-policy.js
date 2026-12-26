import { signCanonicalPayload } from '../primitives/ecdsa.js';

// Owner signatures checked by backend/src/kmdm/verify-folder-policy.js.
export async function signFolderCreation({ folder, ownerId, signer }) {
  const payload = {
    purpose: 'INITIAL_FOLDER_POLICY',
    folder: {
      folderId: folder.folderId,
      name: folder.name,
      patientRef: folder.patientRef,
      treatmentReference: folder.treatmentReference,
    },
    ownerId: String(ownerId),
    policyVersion: 1,
    members: [{ userId: String(ownerId), role: 'OWNER' }],
  };
  const signature = await signCanonicalPayload(payload, signer.privateKey);
  return { payload, signature };
}

export async function signMembershipChange({ context, signer, signingKeyId }) {
  const payload = { purpose: 'FOLDER_MEMBERSHIP_CHANGE', context, ...(signingKeyId ? { signingKeyId } : {}) };
  return signCanonicalPayload(payload, signer.privateKey);
}

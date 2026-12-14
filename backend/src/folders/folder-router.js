const express = require('express');

const { rolesForAction, hasFolderPermission, presentFolder } = require('../kmdm/access-policy');

function createFolderRouter({
  authenticate, folderRepository, verifyInitialFolderPolicy, verifyFolderPolicy, queueFolderRotation,
  verifyFolderDeletionReauth, auditService = null, clinicalRepository = null, onFolderDeletionQueued = null, listOwnerSigningKeys = null,
  maxUploadBytes = 25 * 1024 * 1024,
} = {}) {
  const router = express.Router();

  async function recordAudit(entry) {
    if (!auditService || typeof auditService.record !== 'function') return;
    await auditService.record(entry).catch((error) => {
      console.error(`Audit write failed (${entry.actionType}): ${error?.message ?? error}`);
    });
  }

  if (authenticate) router.use(authenticate);
  router.use((request, response, next) => {
    if (!request.user?.id) return response.status(401).json({ code: 'UNAUTHENTICATED' });
    if (!folderRepository) return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
    next();
  });

  router.get('/', async function listFolders(request, response) {
    response.set('Cache-Control', 'no-store');
    const entries = await folderRepository.listForUser(request.user.id);
    const folders = entries
      .filter(({ membership }) => hasFolderPermission(membership, 'read'))
      .map((entry) => presentFolder(entry, request.query.include === 'capabilities'));
    response.json({ folders });
  });

  router.post('/', express.json(), async function createFolder(request, response) {
    const { folderId, name, patientRef, treatmentReference, description, signedPolicy } = request.body ?? {};
    const metadata = [name, patientRef, treatmentReference];
    if (typeof folderId !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(folderId)
        || !metadata.every((value) => typeof value === 'string' && value.trim() && value.trim().length <= 255)
        || (description != null && (typeof description !== 'string' || Array.from(description).length > 1000))
        || !signedPolicy || typeof signedPolicy !== 'object' || Array.isArray(signedPolicy)) {
      return response.status(400).json({ code: 'INVALID_FOLDER_INPUT' });
    }
    if (typeof verifyInitialFolderPolicy !== 'function' || typeof folderRepository.createForOwner !== 'function') {
      return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
    }

    const result = await folderRepository.createForOwner({
      folder: { folderId, name: name.trim(), patientRef: patientRef.trim(), treatmentReference: treatmentReference.trim() },
      ownerId: request.user.id,
      description: description?.trim() || null,
      signedPolicy,
      verifyInitialFolderPolicy,
    });
    if (result.code === 'INVALID_SIGNATURE') return response.status(422).json(result);
    if (result.code === 'FOLDER_ALREADY_EXISTS') return response.status(409).json(result);
    await recordAudit({
      actorId: String(request.user.id),
      actionType: 'FOLDER_CREATED',
      targetType: 'FOLDER',
      targetId: folderId,
      folderId,
      result: 'SUCCESS',
      details: { policyVersion: 1 },
      ipAddress: request.ip ?? null,
    });
    response.status(201).location('/api/v1/folders/' + folderId).json(result.folder);
  });

  router.get('/:folderId', async function getFolder(request, response) {
    response.set('Cache-Control', 'no-store');
    const entry = await folderRepository.findForUser(request.user.id, request.params.folderId);
    if (!hasFolderPermission(entry?.membership, 'read')) {
      return response.status(403).json({ code: 'FORBIDDEN' });
    }
    response.set('X-Max-Upload-Bytes', String(maxUploadBytes));
    response.json(presentFolder(entry, request.query.include === 'capabilities', true));
  });

  function getKeySessions(current) {
    return async (request, response) => {
      response.set('Cache-Control', 'no-store');
      if (typeof folderRepository.listKeySessionsForUser !== 'function') {
        return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
      }
      const sessions = await folderRepository.listKeySessionsForUser(
        request.user.id, request.params.folderId, { current },
      );
      if (!sessions) return response.status(403).json({ code: 'FORBIDDEN' });
      return response.json(current ? sessions[0] : { keySessions: sessions });
    };
  }
  router.get('/:folderId/key-sessions/current', getKeySessions(true));
  router.get('/:folderId/key-sessions', getKeySessions(false));

  router.get('/:folderId/members', async function listFolderMembers(request, response) {
    if (typeof folderRepository.listMembersForUser !== 'function') {
      return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
    }
    const members = await folderRepository.listMembersForUser(request.user.id, request.params.folderId);
    if (!members) return response.status(403).json({ code: 'FORBIDDEN' });
    response.json({ members });
  });

  router.get('/:folderId/policies/:policyVersion', async function getFolderPolicy(request, response) {
    response.set('Cache-Control', 'no-store');
    const { folderId, policyVersion } = request.params;
    const version = Number(policyVersion);
    if (!/^[1-9][0-9]{0,9}$/.test(policyVersion) || version > 4294967295) {
      return response.status(400).json({ code: 'INVALID_POLICY_VERSION' });
    }
    if (typeof folderRepository.findPolicyForUser !== 'function') {
      return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
    }
    const policy = await folderRepository.findPolicyForUser(request.user.id, folderId, version);
    if (policy.code === 'FORBIDDEN') return response.status(403).json(policy);
    if (policy.code === 'POLICY_NOT_FOUND') return response.status(404).json(policy);
    if (request.query.includeKeys === '1' && typeof listOwnerSigningKeys === 'function') {
      const sp = policy.signedPolicy ?? {};
      const ownerId = sp?.payload?.ownerId ?? sp?.context?.ownerId ?? null;
      const keys = ownerId ? await listOwnerSigningKeys(String(ownerId)) : [];
      return response.json({
        ...policy,
        ownerSigningKeys: keys.map((k) => ({
          keyId: k.keyId,
          userId: k.userId,
          status: k.status,
          fingerprint: k.fingerprint,
          publicKeyJwk: k.publicKeyJwk,
        })),
      });
    }
    response.json(policy);
  });

  router.post('/:folderId/policy-contexts', express.json(), async function createPolicyContext(request, response) {
    const { action, userId, membershipId, role } = request.body ?? {};
    const idPattern = /^[1-9][0-9]{0,19}$/;
    const validId = (id) => typeof id === 'string' && idPattern.test(id) && BigInt(id) <= 18446744073709551615n;
    const validRole = role === 'EDITOR' || role === 'VIEWER';
    const target = action === 'ADD_MEMBER' && validId(userId) && validRole
      ? { userId, role }
      : action === 'CHANGE_ROLE' && validId(membershipId) && validRole
        ? { membershipId, role }
        : action === 'REVOKE_MEMBER' && validId(membershipId)
          ? { membershipId }
          : null;
    if (!target) return response.status(400).json({ code: 'INVALID_POLICY_CONTEXT_INPUT' });
    if (typeof folderRepository.createPolicyContext !== 'function') {
      return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
    }

    const result = await folderRepository.createPolicyContext(request.user.id, request.params.folderId, action, target);
    if (result.code === 'FORBIDDEN') return response.status(403).json(result);
    if (result.code) return response.status(409).json(result);
    response.status(201).json(result);
  });

  router.patch('/:folderId', express.json(), async function updateFolder(request, response) {
    const body = request.body ?? {};
    const fields = Object.keys(body);
    const { name, description } = body;
    if (!fields.length || fields.some((field) => field !== 'name' && field !== 'description')) {
      return response.status(400).json({ code: 'INVALID_FOLDER_NAME' });
    }
    if (Object.hasOwn(body, 'name') && (typeof name !== 'string' || !name.trim() || Array.from(name.trim()).length > 255)) {
      return response.status(400).json({ code: 'INVALID_FOLDER_NAME' });
    }
    const editsDescription = Object.hasOwn(body, 'description');
    if (editsDescription && description !== null
        && (typeof description !== 'string' || Array.from(description.trim()).length > 1000)) {
      return response.status(400).json({ code: 'INVALID_FOLDER_DESCRIPTION' });
    }

    const userId = request.user.id;
    const { folderId } = request.params;
    const entry = await folderRepository.findForUser(userId, folderId);
    if (!hasFolderPermission(entry?.membership, 'renameFolder')) {
      return response.status(403).json({ code: 'FORBIDDEN' });
    }
    const method = editsDescription ? 'updateForUser' : 'renameForUser';
    if (typeof folderRepository[method] !== 'function') {
      return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
    }

    // The repository must check active membership and role in the same operation as the write.
    const change = editsDescription
      ? { name: name?.trim(), description: description?.trim() || null }
      : name.trim();
    const updated = await folderRepository[method](userId, folderId, change, rolesForAction('renameFolder'));
    if (!updated) {
      return response.status(403).json({ code: 'FORBIDDEN' });
    }
    await recordAudit({
      actorId: String(userId),
      actionType: 'FOLDER_UPDATED',
      targetType: 'FOLDER',
      targetId: folderId,
      folderId,
      result: 'SUCCESS',
      details: { updatedFields: fields },
      ipAddress: request.ip ?? null,
    });
    response.json({ ...updated.folder, role: updated.membership.role });
  });

  router.delete('/:folderId', async function deleteFolder(request, response) {
    response.set('Cache-Control', 'no-store');
    if (typeof verifyFolderDeletionReauth !== 'function' || typeof folderRepository.deleteForOwner !== 'function') {
      return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
    }
    if (await verifyFolderDeletionReauth(request) !== true) {
      return response.status(403).json({ code: 'REAUTHENTICATION_REQUIRED' });
    }
    const result = await folderRepository.deleteForOwner(request.user.id, request.params.folderId);
    if (result.code === 'FORBIDDEN') return response.status(403).json(result);
    await recordAudit({
      actorId: String(request.user.id),
      actionType: 'FOLDER_DELETION_REQUESTED',
      targetType: 'FOLDER',
      targetId: request.params.folderId,
      folderId: request.params.folderId,
      result: 'SUCCESS',
      details: { operationId: result.operationId, status: result.status },
      ipAddress: request.ip ?? null,
    });
    const pending = result.status === 'PENDING' || result.status === 'IN_PROGRESS';
    const shouldDispatch = pending || result.status === 'FAILED';
    if (shouldDispatch && typeof onFolderDeletionQueued === 'function') {
      setImmediate(() => {
        Promise.resolve(onFolderDeletionQueued({
          operationId: result.operationId,
          folderId: request.params.folderId,
        })).catch((error) => {
          console.error(`Folder cleanup worker failed (${result.operationId}): ${error?.message ?? error}`);
        });
      });
    }
    response.status(pending ? 202 : 200).location('/api/v1/operations/' + result.operationId).json(result);
  });

  function applyMemberChange(action) {
    return async (request, response) => {
      const isRevoke = action === 'REVOKE_MEMBER';
      const policyContextId = isRevoke ? request.get('X-Policy-Context-Id') : request.body?.policyContextId;
      const ownerSignature = isRevoke ? request.get('X-Policy-Signature') : request.body?.ownerSignature;
      const signingKeyId = isRevoke ? request.get('X-Signing-Key-Id') : request.body?.signingKeyId;
      if ((signingKeyId !== undefined
            && (typeof signingKeyId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(signingKeyId)))
          || typeof policyContextId !== 'string' || !/^[a-f0-9-]{36}$/.test(policyContextId)
          || typeof ownerSignature !== 'string' || !ownerSignature.trim()) {
        return response.status(400).json({ code: 'INVALID_POLICY_MUTATION_INPUT' });
      }
      if (typeof folderRepository.applyMemberChange !== 'function'
          || typeof verifyFolderPolicy !== 'function' || typeof queueFolderRotation !== 'function') {
        return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
      }
      const result = await folderRepository.applyMemberChange({
        ownerId: request.user.id, folderId: request.params.folderId,
        membershipId: request.params.membershipId, action, policyContextId, ownerSignature, signingKeyId,
        verifyFolderPolicy, queueFolderRotation,
      });
      if (result.code === 'FORBIDDEN') return response.status(403).json(result);
      if (result.code === 'SIGNING_CA_UNAVAILABLE') return response.status(503).json(result);
      if (['INVALID_SIGNATURE', 'SIGNING_CERTIFICATE_REQUIRED', 'SIGNING_CERTIFICATE_INVALID'].includes(result.code)) {
        return response.status(422).json(result);
      }
      if (result.code) return response.status(409).json(result);
      const actionMap = {
        ADD_MEMBER: 'MEMBER_ADDED',
        CHANGE_ROLE: 'MEMBER_ROLE_CHANGED',
        REVOKE_MEMBER: 'MEMBER_REVOKED',
      };
      await recordAudit({
        actorId: String(request.user.id),
        actionType: actionMap[action] ?? action,
        targetType: 'FOLDER_MEMBERSHIP',
        targetId: String(result.membershipId ?? request.params.membershipId ?? request.params.folderId),
        folderId: request.params.folderId,
        result: 'SUCCESS',
        details: { policyVersion: result.policyVersion ?? null, rotationId: result.rotationId ?? null },
        ipAddress: request.ip ?? null,
      });
      if (typeof clinicalRepository?.notifyMemberChange === 'function') {
        const meta = result._notification;
        if (meta?.target) {
          clinicalRepository.notifyMemberChange({
            folderId: request.params.folderId,
            actorUserId: request.user.id,
            actorName: request.user.fullName ?? null,
            action,
            membershipId: meta.target.membershipId ?? null,
            targetUserId: meta.target.userId ?? null,
            role: meta.target.role ?? null,
          }).catch(() => {});
        }
      }
      response.status(202).json(result);
    };
  }

  router.post('/:folderId/members', express.json(), applyMemberChange('ADD_MEMBER'));
  router.patch('/:folderId/members/:membershipId', express.json(), applyMemberChange('CHANGE_ROLE'));
  router.delete('/:folderId/members/:membershipId', applyMemberChange('REVOKE_MEMBER'));

  return router;
}

module.exports = { createFolderRouter };

const { randomBytes, randomUUID } = require('node:crypto');
const { hasFolderPermission, rolePredicateSql } = require('./access-policy');

// Caller holds a transaction through context creation or the entire signed commit.
async function createPolicyContext(connection, ownerId, folderId, action, target) {
  const [[folder]] = await connection.execute(
    'SELECT folder_id FROM Treatment_Folder WHERE folder_id = ? FOR UPDATE', [folderId],
  );
  const [members] = folder ? await connection.execute(`
    SELECT CAST(membership_id AS CHAR) AS membershipId, CAST(user_id AS CHAR) AS userId, role
    FROM Folder_Membership WHERE folder_id = ? AND status = 'ACTIVE' ORDER BY user_id FOR UPDATE
  `, [folderId]) : [[]];
  const owner = members.find((member) => member.userId === String(ownerId)
    && hasFolderPermission({ role: member.role, status: 'ACTIVE' }, 'manageMembers'));
  if (!owner) {
    return { code: 'FORBIDDEN' };
  }
  const [[policy]] = await connection.execute(
    'SELECT MAX(policy_version) AS version FROM Folder_Policy WHERE folder_id = ?', [folderId],
  );
  const expectedPolicyVersion = Number(policy.version);
  if (!expectedPolicyVersion || expectedPolicyVersion === 4294967295) {
    return { code: 'POLICY_NOT_READY' };
  }

  const member = members.find((entry) => entry.membershipId === target.membershipId);
  const proposedMembers = members.map(({ userId, role }) => ({ userId, role }));
  if (action === 'ADD_MEMBER') {
    if (members.some((entry) => entry.userId === target.userId)) {
      return { code: 'MEMBER_ALREADY_ACTIVE' };
    }
    proposedMembers.push({ userId: target.userId, role: target.role });
  } else {
    if (!member || member.role === 'OWNER' || member.role === target.role) {
      return { code: 'INVALID_MEMBERSHIP_CHANGE' };
    }
    const index = proposedMembers.findIndex((entry) => entry.userId === member.userId);
    if (action === 'CHANGE_ROLE') proposedMembers[index].role = target.role;
    else proposedMembers.splice(index, 1);
  }

  const context = {
    contextId: randomUUID(),
    folderId,
    ownerId: owner.userId,
    action,
    target,
    expectedPolicyVersion,
    nonce: randomBytes(16).toString('hex'),
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    proposedPolicy: { policyVersion: expectedPolicyVersion + 1, members: proposedMembers },
  };
  await connection.execute(
    'INSERT INTO Folder_Policy_Context (context_id, folder_id, owner_membership_id, payload, expires_at) VALUES (?, ?, ?, ?, ?)',
    [context.contextId, folderId, owner.membershipId, JSON.stringify(context), context.expiresAt.slice(0, -1).replace('T', ' ')],
  );
  return context;
}

async function writeMemberChange(connection, { folderId, ownerId, action, target }) {
  if (action === 'ADD_MEMBER') {
    await connection.execute(
      'INSERT INTO Folder_Membership (folder_id, user_id, role, granted_by) VALUES (?, ?, ?, ?)',
      [folderId, target.userId, target.role, ownerId],
    );
    return { targetUserId: target.userId == null ? null : String(target.userId), role: target.role ?? null };
  }
  const filter = " WHERE folder_id = ? AND membership_id = ? AND status = 'ACTIVE' AND role <> 'OWNER'";
  // R2-08: Capture affected user_id and role inside the commit transaction so notification delivery never needs a post-commit lookup.
  const [[affected]] = await connection.execute(
    'SELECT CAST(user_id AS CHAR) AS userId, role FROM Folder_Membership' + filter + ' FOR UPDATE',
    [folderId, target.membershipId],
  );
  const [result] = action === 'CHANGE_ROLE'
    ? await connection.execute('UPDATE Folder_Membership SET role = ?' + filter, [target.role, folderId, target.membershipId])
    : await connection.execute(
      "UPDATE Folder_Membership SET status = 'REVOKED', revoked_by = ?, revoked_at = CURRENT_TIMESTAMP" + filter,
      [ownerId, folderId, target.membershipId],
    );
  if (result.affectedRows !== 1) return null;
  return {
    targetUserId: affected?.userId != null ? String(affected.userId) : (target.userId == null ? null : String(target.userId)),
    role: action === 'CHANGE_ROLE' ? (target.role ?? null) : (affected?.role ?? target.role ?? null),
  };
}

async function commitMemberChange(connection, input) {
  const { ownerId, folderId, membershipId, action, policyContextId, ownerSignature, signingKeyId, verifyFolderPolicy, queueFolderRotation } = input;
  // Serialize folder policy changes with context creation.
  await connection.execute('SELECT folder_id FROM Treatment_Folder WHERE folder_id = ? FOR UPDATE', [folderId]);
  const [[owner]] = await connection.execute(
    `SELECT CAST(membership_id AS CHAR) AS membershipId FROM Folder_Membership WHERE folder_id = ? AND user_id = ? AND role ${rolePredicateSql('manageMembers')} AND status = 'ACTIVE' FOR UPDATE`,
    [folderId, ownerId],
  );
  if (!owner) return { code: 'FORBIDDEN' };

  const [[stored]] = await connection.execute(`
    SELECT payload, consumed_at AS consumedAt, expires_at <= UTC_TIMESTAMP(3) AS expired
    FROM Folder_Policy_Context
    WHERE context_id = ? AND folder_id = ? AND owner_membership_id = ? FOR UPDATE
  `, [policyContextId, folderId, owner.membershipId]);
  if (!stored || stored.consumedAt || Number(stored.expired)) return { code: 'POLICY_CONTEXT_INVALID' };
  const context = typeof stored.payload === 'string' ? JSON.parse(stored.payload) : stored.payload;
  if (context.action !== action || context.target.membershipId !== membershipId) {
    return { code: 'POLICY_CONTEXT_MISMATCH' };
  }
  const [[policy]] = await connection.execute(
    'SELECT MAX(policy_version) AS version FROM Folder_Policy WHERE folder_id = ?', [folderId],
  );
  if (Number(policy.version) !== context.expectedPolicyVersion) return { code: 'POLICY_CONTEXT_STALE' };

  // Verify the signature over the stored context using the active, account-bound key.
  // For ADD_MEMBER the verifier also checks the target account and both active keys.
  const verified = await verifyFolderPolicy({ connection, ownerId, context, ownerSignature, signingKeyId });
  if (verified !== true) {
    return { code: verified?.code ?? 'INVALID_SIGNATURE' };
  }

  const updated = await writeMemberChange(connection, { folderId, ownerId, action, target: context.target });
  if (!updated) return { code: 'INVALID_MEMBERSHIP_CHANGE' };
  const policyVersion = context.proposedPolicy.policyVersion;
  await connection.execute(
    'INSERT INTO Folder_Policy (folder_id, policy_version, signed_policy) VALUES (?, ?, ?)',
    [folderId, policyVersion, JSON.stringify({ context, ownerSignature, signingKeyId })],
  );
  const [consumed] = await connection.execute(`
    UPDATE Folder_Policy_Context SET consumed_at = UTC_TIMESTAMP(3)
    WHERE context_id = ? AND consumed_at IS NULL AND expires_at > UTC_TIMESTAMP(3)
  `, [policyContextId]);
  if (consumed.affectedRows !== 1) return { code: 'POLICY_CONTEXT_INVALID' };
  // The queue must write the job and transition the folder on this connection.
  const rotationId = await queueFolderRotation({ connection, folderId, policyVersion, ownerId, action });
  if (!rotationId) throw new Error('Folder rotation was not queued');
  const out = { policyVersion, rotationId };
  Object.defineProperty(out, '_notification', {
    value: {
      action,
      target: {
        ...context.target,
        userId: updated.targetUserId ?? context.target.userId ?? null,
        role: updated.role ?? context.target.role ?? null,
      },
    },
    enumerable: false,
  });
  return out;
}

module.exports = { createPolicyContext, commitMemberChange };

import { categoryLabel } from '../utils/constants.js';

const pick = (o, ...paths) => {
  for (const p of paths) {
    const v = p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
};
const str = (v) => (typeof v === 'string' ? v : undefined);
const up = (v, d = '') => String(v ?? d).toUpperCase();

export const asList = (r, key) => {
  if (Array.isArray(r)) return r;
  if (!r || typeof r !== 'object') {
    throw new TypeError('Unexpected API list payload shape.');
  }
  const list = (key ? r[key] : undefined)
    ?? r.items
    ?? r.folders
    ?? r.members
    ?? r.documents
    ?? r.versions
    ?? r.users
    ?? r.rotations
    ?? r.events
    ?? r.departments
    ?? r.keys
    ?? r.data
    ?? r.results;
  if (!Array.isArray(list)) {
    throw new TypeError('API response did not contain a valid list array.');
  }
  return list;
};

export const asPage = (r, key) => {
  if (Array.isArray(r)) {
    return { items: r, nextPage: null, nextCursor: null, pagination: null };
  }
  if (!r || typeof r !== 'object') {
    throw new TypeError('Unexpected API page payload shape.');
  }
  const items = key && Array.isArray(r[key]) ? r[key] : asList(r);
  return {
    items,
    nextPage: r.nextPage ?? null,
    nextCursor: r.nextCursor ?? null,
    pagination: r.pagination ?? null,
  };
};

export const shortId = (id) => (id ? String(id).slice(0, 8) : '');
export const humanize = (t) => {
  const s = String(t ?? '').toLowerCase().replace(/[_.-]+/g, ' ').trim();
  return s ? s[0].toUpperCase() + s.slice(1) : '—';
};

const INTERNAL_DETAILS = new Set(['policyVersion', 'generation']);
const detailValue = (value) => (Array.isArray(value) ? value.map(detailValue).join(', ')
  : typeof value === 'object' && value !== null ? describeDetails(value) : String(value));
const detailLabel = (key) => humanize(String(key).replace(/([a-z0-9])([A-Z])/g, '$1 $2'))
  .replace(/\b(id|ip)\b/gi, (word) => word.toUpperCase());

/** Readable audit details. `staff` leaves out internal IDs and counters that mean nothing on the ward. */
export function describeDetails(details, { staff = false } = {}) {
  return Object.entries(details ?? {})
    .filter(([key, value]) => value != null && value !== ''
      && !(staff && (/(^|[a-z])Ids?$|^ids?$|Sha256$|Hash$/.test(key) || INTERNAL_DETAILS.has(key))))
    .map(([key, value]) => `${detailLabel(key)}: ${detailValue(value)}`)
    .join(' · ');
}

export const nUser = (raw = {}) => {
  const u = raw?.user ?? raw ?? {};
  const accountType = up(pick(u, 'accountType', 'systemRole'), '');
  const isAdmin = !!(
    accountType === 'ADMIN'
    || accountType === 'HOSPITAL_ADMIN'
    || u.isHospitalAdmin
    || u.isAdmin
    || u.roles?.includes?.('HOSPITAL_ADMIN')
    || u.roles?.includes?.('ADMIN')
  );
  const rawStatus = pick(u, 'accountStatus', 'status');
  const status = up(rawStatus ?? (u.active === false ? 'DISABLED' : 'ACTIVE'));
  const id = pick(u, 'userId', 'id');
  return {
    id: id != null ? String(id) : undefined,
    userId: id != null ? String(id) : undefined,
    name: pick(u, 'fullName', 'name', 'displayName') ?? u.email,
    email: u.email,
    staffId: pick(u, 'staffId', 'staffCode') ?? (id != null ? `U-${id}` : undefined),
    accountType: isAdmin ? 'ADMIN' : (accountType || 'STAFF'),
    departmentId: u.departmentId == null ? null : String(u.departmentId),
    department: pick(u, 'departmentName', 'department') ?? null,
    status,
    isAdmin,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
    lastSignIn: pick(u, 'lastLoginAt', 'lastSignInAt', 'updatedAt'),
  };
};

export const nFolder = (f = {}) => {
  const id = pick(f, 'folderId', 'id');
  const rawMemberCount = pick(f, 'memberCount', 'membersCount');
  const cryptoState = f.cryptoState === undefined ? f.keySessionState : f.cryptoState;
  return {
    id,
    name: f.name,
    code: pick(f, 'code', 'folderCode', 'displayId') ?? shortId(id),
    patientRef: pick(f, 'patientRef', 'patientReference'),
    treatmentRef: pick(f, 'treatmentReference', 'treatmentRef', 'treatmentCode'),
    description: f.description,
    ownerName: pick(f, 'ownerName', 'owner.name', 'owner.fullName'),
    role: up(str(f.role)),
    ...(Object.hasOwn(f, 'membershipStatus') && { membershipStatus: up(str(f.membershipStatus)) }),
    ...(Object.hasOwn(f, 'permissions') && { permissions: f.permissions }),
    ...(Object.hasOwn(f, 'capabilities') && { capabilities: f.capabilities }),
    memberCount: rawMemberCount != null && Number.isFinite(Number(rawMemberCount)) ? Number(rawMemberCount) : null,
    policyVersion: f.policyVersion,
    updatedAt: pick(f, 'updatedAt', 'lastUpdatedAt'),
    status: f.status === undefined ? 'ACTIVE' : up(str(f.status)),
    cryptoState: cryptoState === undefined ? 'READY' : up(str(cryptoState)),
    maxCiphertextBytes: Number.isFinite(Number(f.maxCiphertextBytes)) && Number(f.maxCiphertextBytes) > 0
      ? Number(f.maxCiphertextBytes)
      : null,
  };
};

export const nDoc = (d = {}) => ({
  id: pick(d, 'documentId', 'id'),
  folderId: d.folderId,
  title: pick(d, 'documentName', 'title', 'name', 'fileName'),
  category: d.category,
  categoryLabel: categoryLabel(d.category),
  mimeType: pick(d, 'mimeType', 'contentType'),
  size: pick(d, 'size', 'sizeBytes', 'ciphertextSize'),
  uploadedBy: pick(d, 'uploadedByName', 'uploadedBy.name', 'author.name', 'createdBy.name')
    ?? str(d.uploadedBy)
    ?? (d.originalUploaderId ? `Staff #${d.originalUploaderId}` : undefined),
  createdAt: d.createdAt,
  updatedAt: pick(d, 'updatedAt', 'createdAt'),
  currentVersionId: d.currentVersionId,
  currentVersion: pick(d, 'currentVersionNumber', 'currentVersion.versionNumber', 'versionNumber')
    ?? (typeof d.currentVersion === 'number' ? d.currentVersion : undefined),
  status: up(d.status, 'AVAILABLE'),
});

export const nVersion = (v = {}) => ({
  id: pick(v, 'versionId', 'id'),
  number: pick(v, 'versionNumber', 'number'),
  isCurrent: !!pick(v, 'isCurrent', 'current'),
  updatedBy: pick(v, 'createdByName', 'authorName', 'createdBy.name', 'uploadedBy.name')
    ?? (v.createdBy ? `Staff #${v.createdBy}` : undefined),
  createdAt: v.createdAt,
  size: pick(v, 'size', 'sizeBytes', 'ciphertextSize'),
  mimeType: v.mimeType,
});

export const nMember = (m = {}) => {
  const id = pick(m, 'membershipId', 'id');
  const userId = pick(m, 'userId', 'user.userId', 'user.id');
  return {
    id: id != null ? String(id) : undefined,
    userId: userId != null ? String(userId) : undefined,
    name: pick(m, 'fullName', 'name', 'user.fullName', 'user.name') ?? (userId != null ? `Staff #${userId}` : '—'),
    email: pick(m, 'email', 'user.email') ?? '—',
    role: up(m.role),
    status: up(m.status, 'ACTIVE'),
  };
};

export const nKey = (k = {}) => {
  const purpose = up(pick(k, 'purpose', 'type', 'keyType'));
  return {
    id: pick(k, 'keyId', 'id'),
    purpose: purpose.startsWith('ENC') ? 'ENC' : 'SIGN',
    status: up(k.status),
    publicKey: k.publicKey,
    fingerprint: k.publicKeyFingerprint ?? k.fingerprint,
    createdAt: k.createdAt,
    revokedAt: k.revokedAt ?? null,
    hasActiveEnvelope: k.hasActiveEnvelope,
    neededForRotation: k.neededForRotation === true,
    backupFormat: k.backupFormat ?? null,
  };
};

export const nDevice = (d = {}) => ({
  id: pick(d, 'deviceId', 'id'),
  name: pick(d, 'name', 'deviceName') ?? 'Unnamed device',
  isCurrent: Boolean(d.isCurrent),
  createdAt: d.createdAt,
  lastActiveAt: pick(d, 'lastActiveAt', 'lastSeenAt'),
  status: up(d.status, 'ACTIVE'),
});

export const EVENT_LABELS = {
  AUTH_LOGIN: 'Signed in',
  AUTH_LOGOUT: 'Signed out',
  AUTH_REAUTHENTICATE: 'Verified password',
  DOCUMENT_UPLOADED: 'Uploaded document',
  DOCUMENT_VERSION_ADDED: 'Uploaded new version',
  DOCUMENT_DOWNLOADED: 'Downloaded document',
  CIPHERTEXT_SERVED: 'Accessed document',
  DOCUMENT_METADATA_UPDATED: 'Updated document details',
  DOCUMENT_DELETED: 'Deleted document',
  DOCUMENT_NOTE_ADDED: 'Added clinical note',
  DOCUMENT_NOTE_DELETED: 'Deleted clinical note',
  FOLDER_CREATED: 'Created folder',
  FOLDER_UPDATED: 'Updated folder',
  FOLDER_RENAMED: 'Renamed folder',
  FOLDER_DELETED: 'Deleted folder',
  FOLDER_DELETION_REQUESTED: 'Requested folder deletion',
  FOLDER_DELETION_COMPLETED: 'Folder cleanup completed',
  FOLDER_DELETION_FAILED: 'Folder cleanup failed',
  FOLDER_ACCESSED: 'Opened folder',
  MEMBER_ADDED: 'Added member',
  MEMBER_ROLE_CHANGED: 'Changed permission',
  MEMBER_REVOKED: 'Revoked access',
  KEY_REGISTERED: 'Key registered',
  KEY_ACTIVATED: 'Key activated',
  KEY_BACKUP_SAVED: 'Key backup saved',
  KEY_BACKUP_FETCHED: 'Key backup retrieved',
  KEY_COMPROMISE_REPORTED: 'Key compromise reported',
  KEY_RETIRED: 'Key retired',
  ROTATION_STARTED: 'DEK rotation started',
  ROTATION_CLAIMED: 'DEK rotation claimed',
  ROTATION_ITEM_STAGED: 'Document version re-encrypted (DEK)',
  ROTATION_READY_FOR_OWNER: 'DEK rotation awaiting Owner commit',
  ROTATION_COMMITTED: 'Key session transitioned (DEK rotated)',
  ROTATION_RETRIED: 'Key rotation retried',
  ROTATION_NOT_NEEDED: 'Key rotation not needed',
  DEVICE_REGISTERED: 'Registered workstation',
  DEVICE_REVOKED: 'Revoked workstation',
  ACCOUNT_PASSWORD_RESET: 'Password reset',
  ACCOUNT_PASSWORD_CHANGE: 'Changed own password',
  ACCOUNT_CREATED: 'Account created',
  ACCOUNT_UPDATED: 'Account updated',
  ACCOUNT_STATUS_CHANGED: 'Account status changed',
  ACCOUNT_REACTIVATED: 'Account reactivated',
  ADMIN_USER_CREATE: 'Created hospital account',
  ADMIN_USER_UPDATE: 'Updated hospital account',
  ADMIN_USER_STATUS_CHANGE: 'Changed account status',
};

export const ROTATION_REASONS = {
  ADD_MEMBER: 'Member added',
  MEMBER_ADDED: 'Member added',
  REVOKE_MEMBER: 'Member access revoked',
  MEMBER_REVOKED: 'Member access revoked',
  CHANGE_ROLE: 'Permission changed',
  ROLE_CHANGED: 'Permission changed',
  KEY_COMPROMISE: 'Key compromise',
  KEY_REPLACED: 'Key replaced',
};

// Shown when the server only knows the target's ID.
const TARGET_LABELS = {
  DOCUMENT: 'Document',
  DOCUMENT_NOTE: 'Clinical note',
  DOCUMENT_VERSION: 'Document version',
  FOLDER: 'Treatment folder',
  USER_SESSION: 'Sign-in session',
  USER_KEY: 'Security key',
  USER_DEVICE: 'Workstation',
};

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const nEvent = (e = {}) => {
  const type = pick(e, 'type', 'actionType', 'eventType', 'action');
  const detailsObj = e.details && typeof e.details === 'object' ? e.details : null;
  const detailSummary = e.detail ?? (detailsObj ? describeDetails(detailsObj) : undefined);
  const rawItem = pick(e, 'targetName', 'itemName', 'documentName', 'folderName', 'targetId');
  const safeItem = rawItem && !UUID_LIKE_RE.test(String(rawItem))
    ? rawItem
    : (e.documentName || e.folderName || TARGET_LABELS[String(e.targetType || '').toUpperCase()] || rawItem);
  return {
    id: pick(e, 'eventId', 'logId', 'id') ?? `${type}-${e.createdAt}`,
    at: pick(e, 'occurredAt', 'createdAt', 'timestamp'),
    type,
    label: EVENT_LABELS[type] ?? pick(e, 'description', 'label') ?? humanize(type),
    actor: pick(e, 'actorName', 'actor.name', 'actor.fullName'),
    actorId: pick(e, 'actorId', 'actorUserId') ?? null,
    item: safeItem,
    targetType: e.targetType ?? null,
    targetId: e.targetId ?? null,
    folderName: e.folderName ?? null,
    folderCode: e.folderCode ?? null,
    documentName: e.documentName ?? null,
    detail: detailSummary,
    detailsObj,
    folder: pick(e, 'folderName', 'folderCode', 'folderId'),
    staffId: pick(e, 'staffId', 'targetStaffId', 'targetId'),
    keyType: pick(e, 'keyType', 'purpose', 'details.purpose'),
    keyId: e.keyId ?? (String(e.targetType || '').toUpperCase() === 'USER_KEY' ? e.targetId : undefined),
    result: pick(e, 'result', 'outcome', 'status') ?? null,
  };
};

export const nRotation = (r = {}) => {
  const jobStatus = up(r.status);
  const status = r.awaitingOwner === true && jobStatus === 'IN_PROGRESS' ? 'WAITING_FOR_OWNER' : jobStatus;
  const reason = r.reason ?? r.action;
  const claimableByStatus = ['PENDING', 'WAITING_FOR_CLIENT', 'IN_PROGRESS'].includes(status);
  return {
    id: pick(r, 'rotationId', 'id'),
    folderId: r.folderId,
    policyVersion: r.policyVersion,
    keySessionId: r.keySessionId ?? r.rotationId,
    folderCode: r.folderCode ?? (r.folderId ? `FL-${shortId(r.folderId)}` : null),
    folder: [r.folderName, r.folderCode].filter(Boolean).join(' · ') || shortId(r.folderId),
    reason,
    reasonLabel: ROTATION_REASONS[reason] ?? humanize(reason),
    status,
    generation: r.generation,
    createdAt: r.createdAt,
    completedAt: r.completedAt ?? r.finishedAt,
    total: pick(r, 'total', 'progress.total') ?? r.items?.length ?? null,
    done: pick(r, 'done', 'progress.completed') ?? 0,
    failed: pick(r, 'failed', 'progress.failed') ?? 0,
    executor: r.claimedByName,
    committedBy: r.committedByName,
    waitingFor: r.waitingForNames ?? [],
    // A null list hint needs the detailed job response before the action is allowed.
    canClaim: claimableByStatus && r.canClaim === true,
    canCommit: r.canCommit === true,
    canRetry: r.canRetry === true,
    awaitingOwner: r.awaitingOwner === true || status === 'WAITING_FOR_OWNER',
    recipients: r.recipientNames ?? [],
    items: (r.items ?? []).map((i) => ({
      id: i.itemId,
      itemId: i.itemId,
      title: i.title,
      versionNumber: i.versionNumber,
      status: up(i.status),
      error: i.error,
      sample: !!i.sample,
    })),
  };
};

export const nSession = (s = {}) => ({
  state: up(pick(s, 'state', 'cryptoState', 'status')),
  id: pick(s, 'sessionId', 'id'),
  folderId: s.folderId,
  policyVersion: s.policyVersion,
  status: up(s.status),
  reason: ROTATION_REASONS[s.action] ?? humanize(s.action),
  rotationId: s.rotationId,
  updatedAt: s.updatedAt,
});

export const nOperation = (o) => ({
  operationId: o.operationId,
  folderId: o.folderId,
  status: up(o.status),
  createdAt: o.createdAt,
  updatedAt: o.updatedAt,
  attemptCount: o.attemptCount,
  nextRetryAt: o.nextRetryAt,
});

export const nNotification = (n = {}) => ({
  id: pick(n, 'notificationId', 'id'),
  eventType: n.eventType ?? n.type ?? '',
  title: n.title ?? 'Clinical update',
  detail: n.detail ?? null,
  folderId: n.folderId ?? null,
  documentId: n.documentId ?? null,
  actorName: n.actorName ?? null,
  isRead: Boolean(n.isRead),
  readAt: n.readAt ?? null,
  createdAt: n.createdAt ?? null,
});

export const nNote = (n = {}) => ({
  id: pick(n, 'noteId', 'id'),
  documentId: n.documentId,
  folderId: n.folderId,
  authorId: n.authorId != null ? String(n.authorId) : null,
  authorName: n.authorName ?? 'Clinical Staff',
  authorRole: n.authorRole ? up(n.authorRole) : null,
  body: n.body ?? '',
  createdAt: n.createdAt ?? null,
  canDelete: n.canDelete === true,
});

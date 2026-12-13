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

export const asList = (r) => {
  if (Array.isArray(r)) return r;
  if (!r || typeof r !== 'object') {
    throw new TypeError('Unexpected API list payload shape.');
  }
  const list = r.items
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
  return {
    id,
    name: f.name,
    code: pick(f, 'code', 'folderCode', 'displayId') ?? shortId(id),
    patientRef: pick(f, 'patientRef', 'patientReference'),
    treatmentRef: pick(f, 'treatmentReference', 'treatmentRef', 'treatmentCode'),
    description: f.description,
    ownerName: pick(f, 'ownerName', 'owner.name', 'owner.fullName'),
    role: up(f.role),
    permissions: f.permissions,
    policyVersion: f.policyVersion,
    updatedAt: pick(f, 'updatedAt', 'lastUpdatedAt'),
    status: up(f.status, 'ACTIVE'),
    cryptoState: pick(f, 'cryptoState', 'keySessionState') ?? 'READY',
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
    revokedAt: k.revokedAt,
  };
};

export const nDevice = (d = {}) => ({
  id: pick(d, 'deviceId', 'id'),
  name: pick(d, 'name', 'deviceName') ?? 'Unnamed device',
  lastActiveAt: pick(d, 'lastActiveAt', 'lastSeenAt'),
  status: up(d.status, 'ACTIVE'),
});

export const EVENT_LABELS = {
  AUTH_LOGIN: 'Signed in',
  AUTH_LOGOUT: 'Signed out',
  AUTH_REAUTHENTICATE: 'Re-authenticated session',
  DOCUMENT_UPLOADED: 'Uploaded document',
  DOCUMENT_VERSION_ADDED: 'Added document version',
  DOCUMENT_DOWNLOADED: 'Downloaded document',
  DOCUMENT_DELETED: 'Deleted document',
  FOLDER_CREATED: 'Created folder',
  FOLDER_RENAMED: 'Renamed folder',
  FOLDER_DELETED: 'Deleted folder',
  FOLDER_ACCESSED: 'Accessed folder',
  MEMBER_ADDED: 'Added member',
  MEMBER_ROLE_CHANGED: 'Changed member role',
  MEMBER_REVOKED: 'Revoked member access',
  KEY_REGISTERED: 'Registered key',
  KEY_BACKUP_SAVED: 'Saved key backup',
  KEY_COMPROMISE_REPORTED: 'Reported key compromise',
  KEY_RETIRED: 'Retired key',
  ROTATION_STARTED: 'Key update started',
  ROTATION_CLAIMED: 'Started re-encrypting documents',
  ROTATION_READY_FOR_OWNER: 'Re-encryption finished, waiting for Owner',
  ROTATION_COMMITTED: 'Owner committed key update',
  ROTATION_RETRIED: 'Owner retried key update',
  ROTATION_NOT_NEEDED: 'Key update not needed',
  DEVICE_REGISTERED: 'Registered device',
  DEVICE_REVOKED: 'Revoked device',
  ACCOUNT_CREATED: 'New account created',
  ACCOUNT_UPDATED: 'Account details updated',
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
  CHANGE_ROLE: 'Member role changed',
  ROLE_CHANGED: 'Member role changed',
  KEY_COMPROMISE: 'Key compromised — keys re-issued',
  KEY_REPLACED: 'Key replaced',
};

export const nEvent = (e = {}) => {
  const type = pick(e, 'type', 'actionType', 'eventType', 'action');
  const detailsObj = e.details && typeof e.details === 'object' ? e.details : null;
  const detailSummary = e.detail
    ?? (detailsObj
      ? Object.entries(detailsObj)
        .filter(([, v]) => v != null && v !== '')
        .map(([k, v]) => `${humanize(k)}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
        .join(' · ')
      : undefined);
  return {
    id: pick(e, 'eventId', 'logId', 'id') ?? `${type}-${e.createdAt}`,
    at: pick(e, 'occurredAt', 'createdAt', 'timestamp'),
    type,
    label: EVENT_LABELS[type] ?? pick(e, 'description', 'label') ?? humanize(type),
    actor: pick(e, 'actorName', 'actor.name', 'actor.fullName'),
    item: pick(e, 'targetName', 'itemName', 'documentName', 'folderName', 'targetId'),
    detail: detailSummary,
    folder: pick(e, 'folderCode', 'folderId'),
    staffId: pick(e, 'staffId', 'targetStaffId', 'targetId'),
    keyType: pick(e, 'keyType', 'purpose', 'details.purpose'),
    keyId: e.keyId ?? (String(e.targetType || '').toUpperCase() === 'USER_KEY' ? e.targetId : undefined),
    result: pick(e, 'result', 'outcome', 'status'),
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
    canClaim: claimableByStatus && (r.canClaim === null || !!r.canClaim),
    canCommit: !!r.canCommit,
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
  state: up(pick(s, 'state', 'cryptoState', 'status'), 'READY'),
  id: pick(s, 'sessionId', 'id'),
});

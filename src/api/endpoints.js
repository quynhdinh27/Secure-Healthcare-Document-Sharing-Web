// Mỗi hàm tương ứng 1 handler trong API_AND_FUNCTION_NAMES.md.
import { request as r, rootGet, USE_MOCK } from './client';
import { asList, asPage } from './normalize';
import { base64url } from '../crypto/encoding';
import { DEFAULT_DEPARTMENTS } from '../utils/constants';

const list = (p) => p.then(asList);
const page = (p, key) => p.then((res) => asPage(res, key));
const b64json = (o) => base64url(new TextEncoder().encode(JSON.stringify(o)));

export const api = {
  // 1. Auth & staff
  login: (email, password) => r('POST', '/auth/login', { body: { email, password } }),
  getCurrentUser: () => r('GET', '/auth/me'),
  logout: () => r('POST', '/auth/logout'),
  getCsrfToken: () => r('GET', '/auth/csrf'),
  reauthenticate: (password, opts = {}) => r('POST', '/auth/reauthenticate', {
    ...opts, body: { password },
  }),
  searchStaff: (query) => list(r('GET', '/users', { query: { query } })),
  listDepartments: () => (USE_MOCK ? Promise.resolve(DEFAULT_DEPARTMENTS) : list(r('GET', '/departments'))),

  // 2. Folders & members
  listFolders: () => list(r('GET', '/folders')),
  createFolder: (body) => r('POST', '/folders', { body }),
  getFolder: (id) => r('GET', `/folders/${id}`),
  updateFolder: (id, body) => r('PATCH', `/folders/${id}`, { body }),
  deleteFolder: (id, opts = {}) => r('DELETE', `/folders/${id}`, opts),
  listFolderMembers: (id) => list(r('GET', `/folders/${id}/members`)),
  createPolicyContext: (id, body) => r('POST', `/folders/${id}/policy-contexts`, { body }),
  addFolderMember: (id, body) => r('POST', `/folders/${id}/members`, { body }),
  changeFolderMemberRole: (id, mid, body) => r('PATCH', `/folders/${id}/members/${mid}`, { body }),
  revokeFolderMember: (id, mid, { policyContextId, contextId, ownerSignature, signedPolicy, signingKeyId }) => r('DELETE', `/folders/${id}/members/${mid}`, {
    headers: {
      'X-Policy-Context-Id': policyContextId ?? contextId,
      ...(signingKeyId ? { 'X-Signing-Key-Id': signingKeyId } : {}),
      'X-Policy-Signature': typeof ownerSignature === 'string' ? ownerSignature : b64json(signedPolicy),
    },
  }),

  // 3. Documents & versions
  listFolderDocuments: (id, query) => list(r('GET', `/folders/${id}/documents`, { query })),
  listFolderDocumentsPage: (id, query) => page(r('GET', `/folders/${id}/documents`, { query }), 'documents'),
  createUploadContext: (id, body, opts = {}) => r('POST', `/folders/${id}/upload-contexts`, { body, signal: opts.signal, authEpoch: opts.authEpoch }),
  uploadDocument: (id, form, opts = {}) => r('POST', `/folders/${id}/documents`, { body: form, signal: opts.signal, authEpoch: opts.authEpoch }),
  getDocument: (docId) => r('GET', `/documents/${docId}`),
  updateDocumentMetadata: (docId, body) => r('PATCH', `/documents/${docId}`, { body }),
  deleteDocument: (docId) => r('DELETE', `/documents/${docId}`),
  listDocumentVersions: (docId) => list(r('GET', `/documents/${docId}/versions`)),
  createDocumentVersion: (docId, form, opts = {}) => r('POST', `/documents/${docId}/versions`, { body: form, signal: opts.signal, authEpoch: opts.authEpoch }),
  getVersionManifest: (vId, opts = {}) => r('GET', `/versions/${vId}/manifest`, { signal: opts.signal, authEpoch: opts.authEpoch }),
  downloadVersionCiphertext: (vId, revisionId, opts = {}) => r('GET', `/versions/${vId}/content`, {
    query: USE_MOCK ? { cryptoRevisionId: revisionId } : { revisionId },
    raw: 'blob',
    signal: opts.signal,
    authEpoch: opts.authEpoch,
  }),

  // 4. Policy & key sessions
  getFolderPolicy: (id, v, opts = {}) => r('GET', `/folders/${id}/policies/${v}`, {
    query: USE_MOCK ? undefined : { includeKeys: '1' },
    signal: opts.signal,
    authEpoch: opts.authEpoch,
  }),
  getCurrentKeySession: (id) => r('GET', `/folders/${id}/key-sessions/current`),
  listKeySessions: (id) => list(r('GET', `/folders/${id}/key-sessions`)),

  // 5. Keys & backup
  listMyKeys: (opts = {}) => list(r('GET', '/users/me/keys', opts)),
  registerPublicKey: (body, opts = {}) => r('POST', '/users/me/keys', { ...opts, body }),
  activatePublicKey: (keyId, body, opts = {}) => r('POST', `/users/me/keys/${keyId}/activate`, { ...opts, body }),
  saveEncryptedKeyBackup: (keyId, body, opts = {}) => r('PUT', `/users/me/keys/${keyId}/backup`, { ...opts, body }),
  getEncryptedKeyBackup: (keyId, opts = {}) => r('GET', `/users/me/keys/${keyId}/backup`, opts),
  reportKeyCompromise: (keyId, body, opts = {}) => r('POST', `/users/me/keys/${keyId}/compromise`, { ...opts, body }),

  // 6. Devices
  listMyDevices: () => list(r('GET', '/users/me/devices')),
  registerDevice: (body, opts = {}) => r('POST', '/users/me/devices', { ...opts, body }),
  revokeDevice: (id, opts = {}) => r('DELETE', `/users/me/devices/${id}`, opts),

  // 7. Rotation
  listRotations: (pageNum, opts = {}) => list(r('GET', '/key-rotations', {
    ...(pageNum ? { query: { page: pageNum } } : {}),
    signal: opts.signal,
    authEpoch: opts.authEpoch,
  })),
  listRotationsPage: (pageNum, opts = {}) => page(r('GET', '/key-rotations', {
    ...(pageNum ? { query: { page: pageNum } } : {}),
    signal: opts.signal,
    authEpoch: opts.authEpoch,
  }), 'rotations'),
  getRotation: (id, opts = {}) => r('GET', `/key-rotations/${id}`, { signal: opts.signal, authEpoch: opts.authEpoch }),
  claimRotation: (id, opts = {}) => r('POST', `/key-rotations/${id}/claim`, { signal: opts.signal, authEpoch: opts.authEpoch }),
  renewRotationLease: (id, generation, opts = {}) => r('POST', `/key-rotations/${id}/lease/renew`, {
    ...(generation != null ? { body: { generation } } : {}),
    signal: opts.signal,
    authEpoch: opts.authEpoch,
  }),
  renewRotationReviewLease: (id, generation, opts = {}) => r('POST', `/key-rotations/${id}/review/renew`, {
    query: generation != null ? { generation } : undefined,
    signal: opts.signal,
    authEpoch: opts.authEpoch,
  }),
  listRotationItems: (id, generation, after, opts = {}) => (
    USE_MOCK
      ? list(r('GET', `/key-rotations/${id}/items`, { signal: opts.signal, authEpoch: opts.authEpoch }))
      : r('GET', `/key-rotations/${id}/items`, { query: { generation, after }, signal: opts.signal, authEpoch: opts.authEpoch })
  ),
  getRotationItemSource: (id, itemId, query, opts = {}) => (
    USE_MOCK
      ? r('GET', `/key-rotations/${id}/items/${itemId}/source`, { raw: 'response', signal: opts.signal, authEpoch: opts.authEpoch })
      : r('GET', `/key-rotations/${id}/items/${itemId}/source`, {
        query, raw: query?.content === '1' ? 'blob' : undefined, signal: opts.signal, authEpoch: opts.authEpoch,
      })
  ),
  submitRotationItemResult: (id, itemId, form, generation, opts = {}) => r('PUT', `/key-rotations/${id}/items/${itemId}/result`, {
    query: generation != null ? { generation } : undefined,
    body: form,
    signal: opts.signal,
    authEpoch: opts.authEpoch,
  }),
  getStagedRotationItemResult: (id, itemId, query, opts = {}) => (
    USE_MOCK
      ? r('GET', `/key-rotations/${id}/items/${itemId}/result`, { raw: 'response', signal: opts.signal, authEpoch: opts.authEpoch })
      : r('GET', `/key-rotations/${id}/items/${itemId}/result`, {
        query, raw: query?.content === '1' ? 'blob' : undefined, signal: opts.signal, authEpoch: opts.authEpoch,
      })
  ),
  commitRotation: (id, body, generation, opts = {}) => r('POST', `/key-rotations/${id}/commit`, {
    query: generation != null ? { generation } : undefined,
    body,
    signal: opts.signal,
    authEpoch: opts.authEpoch,
  }),
  retryRotation: (id, opts = {}) => r('POST', `/rotations/${id}/retry`, opts),

  // 8. Audit & operations
  listAuditEvents: (query) => list(r('GET', '/audit-events', { query })),
  listAuditEventsPage: (query) => page(r('GET', '/audit-events', { query }), 'events'),
  getOperation: (id) => r('GET', `/operations/${id}`),

  // 9. Health (root, không prefix)
  getLiveness: () => rootGet('/health/live'),
  getReadiness: () => rootGet('/health/ready'),

  // 10. Dashboard
  getDashboardSummary: () => r('GET', '/dashboard/summary'),

  // 11. Admin
  listAdminUsers: (query) => list(r('GET', '/admin/users', { query })),
  listAdminUsersPage: (query) => page(r('GET', '/admin/users', { query }), 'users'),
  createAdminUser: (body) => r('POST', '/admin/users', { body }),
  getAdminUser: (id) => r('GET', `/admin/users/${id}`),
  updateAdminUser: (id, body) => r('PATCH', `/admin/users/${id}`, { body }),
  updateAdminUserStatus: (id, body) => r('PATCH', `/admin/users/${id}/status`, { body }),
};

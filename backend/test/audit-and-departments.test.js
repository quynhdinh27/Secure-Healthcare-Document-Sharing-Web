const test = require('node:test');
const assert = require('node:assert/strict');
const { createAppFetch } = require('./helpers/app-fetch');
const { createApp } = require('../src/server');
const { createInMemoryAuditRepository } = require('../src/audit/in-memory-audit-repository');
const { createMysqlAuditRepository } = require('../src/audit/mysql-audit-repository');
const { createAuditService } = require('../src/audit/audit-service');
const {
  executeFolderDeletion,
  sweepPendingFolderDeletions,
  sweepPendingObjectDeletions,
} = require('../src/folders/folder-cleanup-worker');
const { createUploadBudget } = require('../src/upload-budget');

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

async function login(request, email, password) {
  const jar = new Map();
  const csrfRes = await request('/api/v1/auth/csrf');
  captureCookies(csrfRes, jar);
  const { csrfToken } = await csrfRes.json();
  const res = await request('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(jar), 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200);
  captureCookies(res, jar);
  return { jar, csrfToken };
}

test('GET /api/v1/audit-events enforces RBAC (self, folder Owner, and Admin scopes) and GET /api/v1/departments lists departments', async () => {
  const folderId = '11111111-1111-4111-8111-111111111111';
  const auditRepo = createInMemoryAuditRepository();
  const auditService = createAuditService({ auditRepository: auditRepo });

  const folderRepository = {
    async findForUser(userId, id) {
      if (id !== folderId) return null;
      if (String(userId) === '2') return { folder: { folderId }, membership: { role: 'OWNER', status: 'ACTIVE' } };
      if (String(userId) === '3') return { folder: { folderId }, membership: { role: 'VIEWER', status: 'ACTIVE' } };
      return null;
    },
  };

  const app = createApp({
    cookieSecure: false,
    auditService,
    folderRepository,
    seedUsers: [
      { userId: '1', email: 'admin@hospital.org', password: 'AdminPassword!1', fullName: 'Hospital Admin', accountType: 'ADMIN', accountStatus: 'ACTIVE', departmentId: null },
      { userId: '2', email: 'owner@hospital.org', password: 'OwnerPassword!1', fullName: 'Dr. Owner', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '3', email: 'viewer@hospital.org', password: 'ViewerPassword!1', fullName: 'Nurse Viewer', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '2' },
    ],
  });
  const request = createAppFetch(app);

  await auditService.record({ actorId: '2', actionType: 'DOCUMENT_UPLOADED', targetType: 'DOCUMENT', targetId: 'doc-1', folderId, result: 'SUCCESS', details: { password: 'secret', title: 'Report' } });
  await auditService.record({ actorId: '3', actionType: 'DOCUMENT_DOWNLOADED', targetType: 'DOCUMENT', targetId: 'doc-1', folderId, result: 'SUCCESS' });
  await auditService.record({ actorId: '1', actionType: 'ADMIN_USER_CREATE', targetType: 'USER', targetId: '3', result: 'SUCCESS' });
  await auditService.record({ actorId: '2', actionType: 'KEY_REGISTERED', targetType: 'USER_KEY', targetId: 'key-reg-1', result: 'SUCCESS' });
  await auditService.record({ actorId: '2', actionType: 'KEY_BACKUP_FETCHED', targetType: 'USER_KEY', targetId: 'key-reg-1', result: 'SUCCESS' });
  await auditService.record({ actorId: '2', actionType: 'KEY_COMPROMISE_REPORTED', targetType: 'USER_KEY', targetId: 'key-1', result: 'SUCCESS' });
  await auditService.record({ actorId: '2', actionType: 'ROTATION_COMMITTED', targetType: 'ROTATION', targetId: 'rot-1', folderId, result: 'SUCCESS' });

  // Unauthenticated blocked
  assert.equal((await request('/api/v1/audit-events')).status, 401);
  assert.equal((await request('/api/v1/departments')).status, 401);

  const admin = await login(request, 'admin@hospital.org', 'AdminPassword!1');
  const owner = await login(request, 'owner@hospital.org', 'OwnerPassword!1');
  const viewer = await login(request, 'viewer@hospital.org', 'ViewerPassword!1');

  // Departments returned for authenticated staff & admin
  const deptRes = await request('/api/v1/departments', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(deptRes.status, 200);
  const { departments } = await deptRes.json();
  assert.equal(departments.length, 5);
  assert.ok(departments.some((d) => d.departmentId === '1' && d.departmentName === 'Cardiology'));

  // STAFF cannot read admin scope
  const staffAdminAudit = await request('/api/v1/audit-events?scope=admin', { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(staffAdminAudit.status, 403);

  // ADMIN reads admin scope (default preserved), SYSTEM audit log, KEY security log, and admin key-rotations
  const adminAuditRes = await request('/api/v1/audit-events?scope=admin', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(adminAuditRes.status, 200);
  const adminAudit = await adminAuditRes.json();
  assert.ok(adminAudit.events.some((e) => e.actionType === 'ADMIN_USER_CREATE'));

  const adminSystemRes = await request('/api/v1/audit-events?scope=admin&category=SYSTEM', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(adminSystemRes.status, 200);
  const adminSystem = (await adminSystemRes.json()).events;
  assert.ok(adminSystem.some((e) => e.actionType === 'ADMIN_USER_CREATE'));
  assert.ok(adminSystem.some((e) => e.actionType === 'DOCUMENT_UPLOADED'));
  assert.ok(adminSystem.every((e) => !/^(KEY_|ROTATION_)/.test(e.actionType)));

  const adminSecurityRes = await request('/api/v1/audit-events?scope=admin&category=KEY', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(adminSecurityRes.status, 200);
  const adminSecurity = (await adminSecurityRes.json()).events;
  assert.ok(adminSecurity.some((e) => e.actionType === 'KEY_COMPROMISE_REPORTED'));
  assert.ok(adminSecurity.some((e) => e.actionType === 'ROTATION_COMMITTED'));
  assert.equal(adminSecurity.some((e) => e.actionType === 'KEY_REGISTERED' || e.actionType === 'KEY_BACKUP_FETCHED'), false);
  assert.ok(adminSecurity.every((e) => /^(KEY_(COMPROMISE_REPORTED|RETIRED|ROTATED)|ROTATION_)/.test(e.actionType)));

  const staffSecurityAudit = await request('/api/v1/audit-events?scope=admin&category=KEY', { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(staffSecurityAudit.status, 403);

  const staffAdminRotations = await request('/api/v1/admin/key-rotations', { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(staffAdminRotations.status, 403);
  const adminRotationsRes = await request('/api/v1/admin/key-rotations', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(adminRotationsRes.status, 200);
  assert.deepEqual(await adminRotationsRes.json(), { rotations: [], nextPage: null });

  // Staff scope=history returns only simple clinical actions for caller (no KEY/ROTATION/AUTH events)
  const ownerHistoryRes = await request('/api/v1/audit-events?scope=history', { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(ownerHistoryRes.status, 200);
  const ownerHistory = (await ownerHistoryRes.json()).events;
  assert.ok(ownerHistory.some((e) => e.actionType === 'DOCUMENT_UPLOADED'));
  assert.ok(ownerHistory.every((e) => e.actorId === '2' && !/^(KEY_|ROTATION_|AUTH_|ADMIN_)/.test(e.actionType)));
  const badHistoryCombo = await request('/api/v1/audit-events?scope=history&category=KEY', { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(badHistoryCombo.status, 400);
  const badSystemWithoutAdmin = await request('/api/v1/audit-events?category=SYSTEM', { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(badSystemWithoutAdmin.status, 400);

  // VIEWER cannot read folder audit events; OWNER can
  const viewerFolderAudit = await request(`/api/v1/audit-events?folderId=${folderId}`, { headers: { Cookie: cookieHeader(viewer.jar) } });
  assert.equal(viewerFolderAudit.status, 403);

  const ownerFolderAudit = await request(`/api/v1/audit-events?folderId=${folderId}`, { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(ownerFolderAudit.status, 200);
  const folderEvents = (await ownerFolderAudit.json()).events;
  assert.equal(folderEvents.length, 3);
  assert.ok(!JSON.stringify(folderEvents).includes('secret'));

  // Invalid folderId and conflicting/unsupported query params rejected 400
  const badFolderAudit = await request('/api/v1/audit-events?folderId=not-a-uuid', { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(badFolderAudit.status, 400);
  const badScopeAudit = await request('/api/v1/audit-events?scope=all', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(badScopeAudit.status, 400);
  const badCategoryAudit = await request('/api/v1/audit-events?category=UNKNOWN', { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(badCategoryAudit.status, 400);
  const conflictAudit = await request(`/api/v1/audit-events?scope=admin&folderId=${folderId}`, { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(conflictAudit.status, 400);

  // Default returns only caller's own activity
  const viewerSelfRes = await request('/api/v1/audit-events', { headers: { Cookie: cookieHeader(viewer.jar) } });
  assert.equal(viewerSelfRes.status, 200);
  const viewerSelf = (await viewerSelfRes.json()).events;
  assert.ok(viewerSelf.length >= 2);
  assert.ok(viewerSelf.every((e) => e.actorId === '3'));

  // Keyset cursor pagination on audit events
  const page1Res = await request('/api/v1/audit-events?limit=1', { headers: { Cookie: cookieHeader(viewer.jar) } });
  assert.equal(page1Res.status, 200);
  const page1 = await page1Res.json();
  assert.equal(page1.events.length, 1);
  assert.ok(typeof page1.nextCursor === 'string' && page1.nextCursor.length > 0);
  const page2Res = await request(`/api/v1/audit-events?limit=1&before=${encodeURIComponent(page1.nextCursor)}`, {
    headers: { Cookie: cookieHeader(viewer.jar) },
  });
  assert.equal(page2Res.status, 200);
  const page2 = await page2Res.json();
  assert.equal(page2.events.length, 1);
  assert.notEqual(page2.events[0].logId, page1.events[0].logId);

  // Invalid cursor rejected 400
  const badCursorRes = await request('/api/v1/audit-events?before=!!!invalid!!!', {
    headers: { Cookie: cookieHeader(viewer.jar) },
  });
  assert.equal(badCursorRes.status, 400);

  // Admin user list departmentId filter applied before COUNT & pagination
  const deptUsersRes = await request('/api/v1/admin/users?departmentId=1', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(deptUsersRes.status, 200);
  const deptUsers = await deptUsersRes.json();
  assert.equal(deptUsers.pagination.total, 1);
  assert.equal(deptUsers.users[0].email, 'owner@hospital.org');
  const badDeptFilterRes = await request('/api/v1/admin/users?departmentId=abc', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(badDeptFilterRes.status, 400);

  // Readiness endpoint works
  const readyRes = await request('/health/ready');
  assert.equal(readyRes.status, 200);
});

test('executeFolderDeletion persists undeleted object keys across storage failures, enforces base_version_id FK order (V3->V2->V1), and uses GET_LOCK', async () => {
  const events = [];
  let revisions = [
    { revisionId: 'rev-1', objectKey: 'rev-1/obj-1' },
    { revisionId: 'rev-2', objectKey: 'rev-2/obj-2' },
  ];
  let pendingFolderObjects = [
    { objectKey: 'prev-doc/obj-3', deferred: 0 },
    { objectKey: 'inflight-upload/obj-4', deferred: 1 },
  ];
  const versions = [
    { versionId: 'v1', documentId: 'doc-1', versionNumber: 1, baseVersionId: null },
    { versionId: 'v2', documentId: 'doc-1', versionNumber: 2, baseVersionId: 'v1' },
    { versionId: 'v3', documentId: 'doc-1', versionNumber: 3, baseVersionId: 'v2' },
  ];
  let currentVersionId = 'v3';
  let opStatus = 'PENDING';
  let failObj2Once = true;
  let failObj3Once = true;
  let lockAvailable = true;
  let checkedOut = 0;
  const deletedObjects = [];
  const auditInsertsOnLockConn = [];

  const fakeConnection = {
    async beginTransaction() { events.push('BEGIN'); },
    async commit() { events.push('COMMIT'); },
    async rollback() { events.push('ROLLBACK'); },
    release() {
      checkedOut -= 1;
      events.push('RELEASE');
    },
    async execute(sql, args) {
      if (sql.includes('INSERT INTO Audit_Log')) {
        auditInsertsOnLockConn.push(args[1]);
        return [{ insertId: auditInsertsOnLockConn.length }];
      }
      if (sql.includes('GET_LOCK')) {
        return [[{ acquired: lockAvailable ? 1 : 0 }]];
      }
      if (sql.includes('RELEASE_LOCK')) {
        events.push('RELEASE_LOCK');
        return [[{ released: 1 }]];
      }
      if (sql.includes("SET status = 'IN_PROGRESS'")) {
        if (opStatus === 'COMPLETED') return [{ affectedRows: 0 }];
        opStatus = 'IN_PROGRESS';
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT attempt_count AS attemptCount')) {
        return [[{ attemptCount: 0 }]];
      }
      if (sql.includes("SET status = 'COMPLETED'")) {
        opStatus = 'COMPLETED';
        events.push('MARK_COMPLETED');
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("SET status = 'FAILED'")) {
        opStatus = 'FAILED';
        events.push('MARK_FAILED');
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT r.revision_id AS revisionId, r.storage_object_key AS objectKey')) {
        return [revisions.map((r) => ({ ...r }))];
      }
      if (sql.includes('SELECT storage_object_key AS objectKey') && sql.includes('FROM Pending_Object_Deletion')) {
        return [pendingFolderObjects.map((p) => ({ ...p }))];
      }
      if (sql.includes('DELETE FROM Pending_Object_Deletion WHERE storage_object_key = ?')) {
        pendingFolderObjects = pendingFolderObjects.filter((p) => p.objectKey !== args[0]);
        events.push(`DEL_PENDING:${args[0]}`);
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT COUNT(*) AS count') && sql.includes('FROM Pending_Object_Deletion')) {
        return [[{ count: pendingFolderObjects.length }]];
      }
      if (sql.includes('SELECT COUNT(*) AS count')) {
        return [[{ count: revisions.length }]];
      }
      if (sql.includes('DELETE FROM Crypto_Revision WHERE revision_id = ?')) {
        revisions = revisions.filter((r) => r.revisionId !== args[0]);
        events.push(`DEL_REV:${args[0]}`);
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT document_id AS documentId FROM Document')) {
        return [[{ documentId: 'doc-1' }]];
      }
      if (sql.includes('UPDATE Document SET current_version_id = NULL')) {
        currentVersionId = null;
        events.push('CLEAR_CURRENT_VERSION');
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('DELETE FROM Document_Version')) {
        assert.equal(currentVersionId, null, 'current_version_id must be NULL before deleting versions');
        assert.match(sql, /WHERE document_id = \? ORDER BY version_number DESC$/);
        assert.equal(args[0], 'doc-1');
        const ordered = [...versions].sort((a, b) => b.versionNumber - a.versionNumber);
        const remaining = new Set(versions.map((v) => v.versionId));
        for (const row of ordered) {
          const referenced = [...versions].some((other) => remaining.has(other.versionId) && other.baseVersionId === row.versionId);
          assert.equal(referenced, false, `FK violation: cannot delete ${row.versionId} while child exists`);
          remaining.delete(row.versionId);
        }
        events.push('DELETE_VERSIONS_DESC');
        return [{ affectedRows: 3 }];
      }
      return [{ affectedRows: 1 }];
    },
  };

  // Strict 1-connection pool: any query against pool while lockConn is checked out throws POOL_DEADLOCK_DETECTED!
  const fakePool = {
    async execute(sql) {
      if (checkedOut > 0) {
        throw Object.assign(new Error('Pool deadlock: pool.execute called while lockConn is held'), { code: 'POOL_DEADLOCK_DETECTED' });
      }
      if (sql.includes('FROM Folder_Deletion_Operation')) {
        return [opStatus !== 'COMPLETED' ? [{ operationId: 'op-1', folderId: '11111111-1111-4111-8111-111111111111' }] : []];
      }
      return [{ affectedRows: 1 }];
    },
    async getConnection() {
      if (checkedOut >= 1) {
        throw Object.assign(new Error('Pool deadlock: second connection requested'), { code: 'POOL_DEADLOCK_DETECTED' });
      }
      checkedOut += 1;
      return fakeConnection;
    },
  };
  const auditService = createAuditService({ auditRepository: createMysqlAuditRepository(fakePool) });
  const fakeStorage = {
    async delete(key) {
      if (key === 'rev-2/obj-2' && failObj2Once) {
        throw Object.assign(new Error('transient disk I/O error'), { code: 'EIO' });
      }
      if (key === 'prev-doc/obj-3' && failObj3Once) {
        throw Object.assign(new Error('pending outbox disk I/O error'), { code: 'EIO' });
      }
      deletedObjects.push(key);
      events.push(`DEL_OBJ:${key}`);
    },
  };

  // Contended GET_LOCK returns ALREADY_LOCKED without touching anything
  lockAvailable = false;
  const skipped = await executeFolderDeletion({
    pool: fakePool,
    objectStorage: fakeStorage,
    operationId: 'op-1',
    folderId: '11111111-1111-4111-8111-111111111111',
    auditService,
  });
  assert.equal(skipped.status, 'ALREADY_LOCKED');
  lockAvailable = true;

  // Run 1: obj-1 deletes & rev-1 is removed from DB; obj-2 fails -> rev-2 STAYS in DB and op becomes FAILED!
  const run1 = await executeFolderDeletion({
    pool: fakePool,
    objectStorage: fakeStorage,
    operationId: 'op-1',
    folderId: '11111111-1111-4111-8111-111111111111',
    auditService,
  });
  assert.equal(run1.status, 'FAILED');
  assert.equal(opStatus, 'FAILED');
  assert.deepEqual(deletedObjects, ['rev-1/obj-1']);
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0].revisionId, 'rev-2');

  // Run 2: rev-2 recovers and is deleted, BUT prev-doc/obj-3 in Pending_Object_Deletion fails -> MUST NOT mark COMPLETED!
  failObj2Once = false;
  const swept2 = await sweepPendingFolderDeletions({ pool: fakePool, objectStorage: fakeStorage, auditService });
  assert.equal(swept2.length, 1);
  assert.equal(swept2[0].status, 'FAILED');
  assert.equal(opStatus, 'FAILED');
  assert.equal(revisions.length, 0);
  assert.equal(pendingFolderObjects.length, 2);

  // Run 3: outbox obj-3 recovers & is deleted, BUT inflight-upload/obj-4 is STILL deferred (in-flight upload reservation) -> MUST NOT delete it early or mark COMPLETED!
  failObj3Once = false;
  const swept3 = await sweepPendingFolderDeletions({ pool: fakePool, objectStorage: fakeStorage, auditService });
  assert.equal(swept3.length, 1);
  assert.equal(swept3[0].status, 'FAILED');
  assert.equal(swept3[0].deferredReservations, 1);
  assert.equal(opStatus, 'FAILED');
  assert.deepEqual(deletedObjects, ['rev-1/obj-1', 'rev-2/obj-2', 'prev-doc/obj-3']);
  assert.equal(pendingFolderObjects.length, 1);

  // Run 4: in-flight reservation finishes/expires (deferred=0) -> deletes obj-4, clears outbox, deletes FK-ordered versions, marks COMPLETED!
  pendingFolderObjects[0].deferred = 0;
  const swept4 = await sweepPendingFolderDeletions({ pool: fakePool, objectStorage: fakeStorage, auditService });
  assert.equal(swept4.length, 1);
  assert.equal(swept4[0].status, 'COMPLETED');
  assert.equal(opStatus, 'COMPLETED');
  assert.equal(revisions.length, 0);
  assert.equal(pendingFolderObjects.length, 0);
  assert.deepEqual(deletedObjects, ['rev-1/obj-1', 'rev-2/obj-2', 'prev-doc/obj-3', 'inflight-upload/obj-4']);
  assert.ok(events.indexOf('DEL_REV:rev-2') < events.indexOf('DEL_PENDING:prev-doc/obj-3'));
  assert.ok(events.indexOf('DEL_PENDING:inflight-upload/obj-4') < events.indexOf('CLEAR_CURRENT_VERSION'));
  assert.ok(events.indexOf('CLEAR_CURRENT_VERSION') < events.indexOf('DELETE_VERSIONS_DESC'));
  assert.ok(events.indexOf('DELETE_VERSIONS_DESC') < events.indexOf('MARK_COMPLETED'));
  assert.deepEqual(auditInsertsOnLockConn, ['FOLDER_DELETION_FAILED', 'FOLDER_DELETION_FAILED', 'FOLDER_DELETION_COMPLETED']);
  assert.equal(checkedOut, 0);
});

test('sweepPendingObjectDeletions retries failed document ciphertext deletions on a single pool connection and records completion audit on lockConn', async () => {
  let pending = [
    { objectKey: 'doc-rev/obj-a', folderId: '11111111-1111-4111-8111-111111111111', documentId: '22222222-2222-4222-8222-222222222222' },
    { objectKey: 'doc-rev/obj-b', folderId: '11111111-1111-4111-8111-111111111111', documentId: '22222222-2222-4222-8222-222222222222' },
  ];
  let failB = true;
  let checkedOut = 0;
  const deleted = [];
  const audits = [];

  const lockConn = {
    release() { checkedOut -= 1; },
    async execute(sql, args) {
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
      if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }]];
      if (sql.includes('SELECT 1 AS referenced FROM Crypto_Revision')) {
        return [[]];
      }
      if (sql.includes('SELECT storage_object_key AS objectKey')) {
        return [pending.map((row) => ({ ...row }))];
      }
      if (sql.includes('DELETE FROM Pending_Object_Deletion WHERE storage_object_key = ?')) {
        pending = pending.filter((row) => row.objectKey !== args[0]);
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT COUNT(*) AS remaining FROM Pending_Object_Deletion')) {
        return [[{ remaining: pending.filter((row) => row.documentId === args[0]).length }]];
      }
      if (sql.includes('INSERT INTO Audit_Log')) {
        audits.push({ actionType: args[1], documentId: args[5], result: args[7] });
        return [{ insertId: audits.length }];
      }
      return [{ affectedRows: 1 }];
    },
  };
  const strictPool = {
    async execute() {
      throw new Error('POOL_DEADLOCK_DETECTED: pool.execute must not be called while lockConn is held');
    },
    async getConnection() {
      assert.equal(checkedOut, 0, 'strict 1-connection pool');
      checkedOut += 1;
      return lockConn;
    },
  };
  const storage = {
    async delete(key) {
      if (key === 'doc-rev/obj-b' && failB) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      deleted.push(key);
    },
  };
  const auditService = createAuditService({ auditRepository: createMysqlAuditRepository(strictPool) });

  // Run 1: obj-a removed, obj-b fails -> stays in outbox, no premature completion audit!
  const first = await sweepPendingObjectDeletions({ pool: strictPool, objectStorage: storage, auditService });
  assert.equal(first.status, 'PARTIAL');
  assert.equal(first.removedObjects, 1);
  assert.equal(first.failedObjects, 1);
  assert.equal(pending.length, 1);
  assert.equal(audits.length, 0);
  assert.equal(checkedOut, 0);

  // Run 2: storage recovers -> obj-b removed, outbox empty, completion audit written on lockConn!
  failB = false;
  const second = await sweepPendingObjectDeletions({ pool: strictPool, objectStorage: storage, auditService });
  assert.equal(second.status, 'COMPLETED');
  assert.equal(second.removedObjects, 1);
  assert.equal(second.failedObjects, 0);
  assert.equal(pending.length, 0);
  assert.deepEqual(deleted, ['doc-rev/obj-a', 'doc-rev/obj-b']);
  assert.deepEqual(audits, [{
    actionType: 'DOCUMENT_OBJECT_CLEANUP_COMPLETED',
    documentId: '22222222-2222-4222-8222-222222222222',
    result: 'SUCCESS',
  }]);
  assert.equal(checkedOut, 0);
});

test('cleanup sweepers reschedule failing items with per-item backoff so healthy items behind them are never head-of-line blocked', async () => {
  // 1. Pending_Object_Deletion: limit=1, poison-1 fails -> deferred -> next sweep immediately drains healthy-2!
  const now = Date.now();
  const objRows = [
    { objectKey: 'live/committed', folderId: 'f0', documentId: null, attemptCount: 0, nextRetryAt: now - 2000 },
    { objectKey: 'poison/1', folderId: 'f1', documentId: 'd1', attemptCount: 0, nextRetryAt: now - 1000 },
    { objectKey: 'healthy/2', folderId: 'f2', documentId: 'd2', attemptCount: 0, nextRetryAt: now - 500 },
  ];
  const deletedObjs = [];
  const objConn = {
    release() {},
    async execute(sql, args) {
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
      if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }]];
      if (sql.includes('SELECT 1 AS referenced FROM Crypto_Revision')) {
        return [args[0] === 'live/committed' ? [{ referenced: 1 }] : []];
      }
      if (sql.includes('SELECT storage_object_key AS objectKey')) {
        assert.match(sql, /WHERE next_retry_at <= UTC_TIMESTAMP\(3\)/);
        const due = objRows
          .filter((r) => r.nextRetryAt <= now)
          .sort((a, b) => a.nextRetryAt - b.nextRetryAt)
          .slice(0, 1);
        return [due.map((r) => ({ ...r }))];
      }
      if (sql.includes('UPDATE Pending_Object_Deletion')) {
        const [delaySeconds, key] = args;
        assert.ok(delaySeconds >= 30);
        const target = objRows.find((r) => r.objectKey === key);
        target.attemptCount += 1;
        target.nextRetryAt = now + delaySeconds * 1000;
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('DELETE FROM Pending_Object_Deletion WHERE storage_object_key = ?')) {
        const idx = objRows.findIndex((r) => r.objectKey === args[0]);
        if (idx >= 0) objRows.splice(idx, 1);
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 1 }];
    },
  };
  const objPool = { async getConnection() { return objConn; } };
  const objStorage = {
    async delete(key) {
      if (key === 'live/committed') throw new Error('MUST NEVER DELETE LIVE REFERENCED OBJECT');
      if (key === 'poison/1') throw Object.assign(new Error('permanent EIO'), { code: 'EIO' });
      deletedObjs.push(key);
    },
  };
  // Sweep 0: live/committed is referenced in Crypto_Revision -> dropped from outbox WITHOUT deleting storage object!
  const s0 = await sweepPendingObjectDeletions({ pool: objPool, objectStorage: objStorage, limit: 1 });
  assert.equal(s0.removedObjects, 0);
  assert.equal(s0.failedObjects, 0);
  assert.deepEqual(deletedObjs, []);
  assert.equal(objRows.some((r) => r.objectKey === 'live/committed'), false);

  const s1 = await sweepPendingObjectDeletions({ pool: objPool, objectStorage: objStorage, limit: 1 });
  assert.equal(s1.failedObjects, 1);
  assert.equal(objRows[0].attemptCount, 1);
  assert.ok(objRows[0].nextRetryAt > now);

  // Second sweep with limit=1 must NOT stall on poison/1 — it immediately deletes healthy/2!
  const s2 = await sweepPendingObjectDeletions({ pool: objPool, objectStorage: objStorage, limit: 1 });
  assert.equal(s2.removedObjects, 1);
  assert.deepEqual(deletedObjs, ['healthy/2']);
  assert.deepEqual(objRows.map((r) => r.objectKey), ['poison/1']);

  // 2. Folder_Deletion_Operation: limit=1, poison folder op-1 fails -> deferred -> next sweep completes healthy op-2!
  const folderOps = [
    { operationId: 'op-poison', folderId: 'folder-poison', status: 'PENDING', attemptCount: 0, nextRetryAt: now - 1000 },
    { operationId: 'op-healthy', folderId: 'folder-healthy', status: 'PENDING', attemptCount: 0, nextRetryAt: now - 500 },
  ];
  const folderConn = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, args) {
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
      if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }]];
      if (sql.includes("SET status = 'IN_PROGRESS'")) return [{ affectedRows: 1 }];
      if (sql.includes('SELECT attempt_count AS attemptCount')) {
        const op = folderOps.find((o) => o.operationId === args[0]);
        return [[{ attemptCount: op?.attemptCount ?? 0 }]];
      }
      if (sql.includes('SELECT r.revision_id AS revisionId')) {
        return [args[0] === 'folder-poison' ? [{ revisionId: 'rev-p', objectKey: 'poison/1' }] : []];
      }
      if (sql.includes('SELECT storage_object_key AS objectKey') && sql.includes('FROM Pending_Object_Deletion')) {
        return [[]];
      }
      if (sql.includes('SELECT COUNT(*) AS count')) return [[{ count: 0 }]];
      if (sql.includes('SELECT document_id AS documentId FROM Document')) return [[]];
      if (sql.includes("SET status = 'FAILED'")) {
        const [delaySeconds, opId] = args;
        const op = folderOps.find((o) => o.operationId === opId);
        op.status = 'FAILED';
        op.attemptCount += 1;
        op.nextRetryAt = now + delaySeconds * 1000;
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("SET status = 'COMPLETED'")) {
        const op = folderOps.find((o) => o.operationId === args[0]);
        op.status = 'COMPLETED';
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 1 }];
    },
  };
  const folderPool = {
    async getConnection() { return folderConn; },
    async execute(sql) {
      assert.match(sql, /AND next_retry_at <= UTC_TIMESTAMP\(3\)/);
      const due = folderOps
        .filter((o) => o.status !== 'COMPLETED' && o.nextRetryAt <= now)
        .sort((a, b) => a.nextRetryAt - b.nextRetryAt)
        .slice(0, 1);
      return [due.map(({ operationId, folderId }) => ({ operationId, folderId }))];
    },
  };
  const f1 = await sweepPendingFolderDeletions({ pool: folderPool, objectStorage: objStorage, limit: 1 });
  assert.equal(f1[0].status, 'FAILED');
  assert.equal(folderOps[0].attemptCount, 1);
  const f2 = await sweepPendingFolderDeletions({ pool: folderPool, objectStorage: objStorage, limit: 1 });
  assert.equal(f2[0].status, 'COMPLETED');
  assert.equal(folderOps[1].status, 'COMPLETED');
});

test('rotation repository uses FOR SHARE probe on commit uncertainty and supports Owner review lease renewal', async () => {
  const express = require('express');
  const { createHash, randomUUID } = require('node:crypto');
  const { createMysqlRotationRepository } = require('../src/kmdm/rotations/mysql-rotation-repository');
  const { createRotationWorkRouter } = require('../src/kmdm/rotations/rotation-work-router');
  const { createFakeMysql } = require('./helpers/fake-mysql');

  // 1. MysqlRotationRepository.isObjectKeyReferenced uses transactional FOR SHARE
  let refFound = true;
  const { pool: probePool, events: probeEvents } = createFakeMysql((sql, args) => {
    assert.match(sql, /SELECT 1 AS referenced FROM Crypto_Revision WHERE storage_object_key = \? LIMIT 1 FOR SHARE$/);
    assert.deepEqual(args, ['rot-rev/obj-1']);
    return [refFound ? [{ referenced: 1 }] : []];
  });
  const rotRepoProbe = createMysqlRotationRepository(probePool, {});
  assert.equal(await rotRepoProbe.isObjectKeyReferenced('rot-rev/obj-1'), true);
  assert.deepEqual(probeEvents, ['begin', 'commit', 'release']);
  refFound = false;
  assert.equal(await rotRepoProbe.isObjectKeyReferenced('rot-rev/obj-1'), false);

  // 2. MysqlRotationRepository.renewReviewLease allows Owner to extend lease once all items are staged
  const rotationId = randomUUID();
  const folderId = randomUUID();
  let stagedCount = 1;
  const { pool: renewPool } = createFakeMysql((sql, args) => {
    if (sql.includes('SELECT folder_id AS folderId FROM Folder_Rotation_Job')) return [[{ folderId }]];
    if (sql.includes('FROM Treatment_Folder')) return [[{ folder_id: folderId }]];
    if (sql.includes('FROM Folder_Rotation_Job AS j INNER JOIN Folder_Membership')) {
      return [[{
        folderId, policyVersion: 2, status: 'IN_PROGRESS', generation: 3,
        executorId: '7', leaseActive: 1, role: args[1] === '5' ? 'OWNER' : 'EDITOR',
      }]];
    }
    if (sql.startsWith('SELECT rotation_id AS rotationId')) return [[{ rotationId }]];
    if (sql.includes('FROM Folder_Policy')) return [[{ version: 2 }]];
    if (sql.includes('FROM Folder_Deletion_Operation')) return [[]];
    if (sql.includes('COUNT(*) AS total')) return [[{ total: 2, done: stagedCount }]];
    if (sql.includes('AS obsoleteRevision')) return [[]];
    if (sql.includes('SELECT r.revision_id AS revisionId, k.key_id AS ownKeyId')) {
      return [[{ revisionId: 'r1', ownKeyId: 'k1' }]];
    }
    if (sql.startsWith('UPDATE Folder_Rotation_Job SET lease_expires_at')) return [{ affectedRows: 1 }];
    if (sql.includes('SELECT generation, DATE_FORMAT(lease_expires_at')) {
      return [[{ generation: 3, leaseExpiresAt: '2026-11-29T20:00:00.000000Z' }]];
    }
    return [{ affectedRows: 1 }];
  });
  const rotRepo = createMysqlRotationRepository(renewPool, {});
  assert.deepEqual(await rotRepo.renewReviewLease({ userId: '7', rotationId, generation: 3 }), { code: 'FORBIDDEN' });
  assert.deepEqual(await rotRepo.renewReviewLease({ userId: '5', rotationId, generation: 3 }), { code: 'ROTATION_INCOMPLETE' });
  stagedCount = 2;
  assert.deepEqual(await rotRepo.renewReviewLease({ userId: '5', rotationId, generation: 3 }), {
    rotationId,
    generation: 3,
    leaseExpiresAt: '2026-11-29T20:00:00.000000Z',
    status: 'IN_PROGRESS',
  });

  // 3. RotationWorkRouter: X-Max-Upload-Bytes, POST /review/renew, and lost-COMMIT preservation (REFERENCED / UNKNOWN / ABSENT)
  const objects = new Map();
  const storage = {
    async put(k, d) { objects.set(k, Buffer.from(d)); },
    async get(k) { return objects.get(k); },
    async delete(k) { objects.delete(k); },
  };
  let probeMode = 'REFERENCED';
  let lastKey = null;
  const app = express();
  app.use((req, _res, next) => { req.user = { id: '5' }; next(); });
  app.use('/api/v1/key-rotations/:rotationId', createRotationWorkRouter({
    objectStorage: storage,
    maxUploadBytes: 50 * 1024 * 1024,
    repository: {
      async listItems() { return { items: [], nextCursor: null }; },
      async renewReviewLease(input) { return { rotationId: input.rotationId, generation: input.generation, status: 'IN_PROGRESS' }; },
      async stageItem(input) {
        lastKey = input.objectKey;
        const err = new Error('Lost COMMIT ack');
        err.commitUncertain = true;
        throw err;
      },
      async isObjectKeyReferenced() {
        if (probeMode === 'REFERENCED') return true;
        if (probeMode === 'UNKNOWN') throw new Error('db unreachable');
        return false;
      },
    },
  }));
  const request = createAppFetch(app);

  const itemsRes = await request(`/api/v1/key-rotations/${rotationId}/items?generation=3`);
  assert.equal(itemsRes.status, 200);
  assert.equal(itemsRes.headers.get('x-max-upload-bytes'), String(50 * 1024 * 1024));

  const reviewRenewRes = await request(`/api/v1/key-rotations/${rotationId}/review/renew?generation=3`, { method: 'POST' });
  assert.equal(reviewRenewRes.status, 200);
  assert.deepEqual(await reviewRenewRes.json(), { rotationId, generation: 3, status: 'IN_PROGRESS' });

  const makeStageForm = () => {
    const ct = Buffer.alloc(32, 7);
    const form = new FormData();
    form.append('metadata', JSON.stringify({
      manifest: { revisionId: randomUUID(), ciphertextSha256: createHash('sha256').update(ct).digest('hex'), ciphertextSize: ct.length },
      signature: 'sig',
      envelopes: [],
    }));
    form.append('ciphertext', new Blob([ct]), 'ciphertext.bin');
    return form;
  };
  const itemId = randomUUID();

  probeMode = 'REFERENCED';
  assert.equal((await request(`/api/v1/key-rotations/${rotationId}/items/${itemId}/result?generation=3`, { method: 'PUT', body: makeStageForm() })).status, 500);
  assert.equal(objects.has(lastKey), true);

  probeMode = 'UNKNOWN';
  assert.equal((await request(`/api/v1/key-rotations/${rotationId}/items/${itemId}/result?generation=3`, { method: 'PUT', body: makeStageForm() })).status, 500);
  assert.equal(objects.has(lastKey), true);

  probeMode = 'ABSENT';
  assert.equal((await request(`/api/v1/key-rotations/${rotationId}/items/${itemId}/result?generation=3`, { method: 'PUT', body: makeStageForm() })).status, 500);
  assert.equal(objects.has(lastKey), false);

  // 4. RotationWorkRouter allows staging legacy ciphertext larger than lowered maxUploadBytes & blocks put when folder deleting
  const legacyObjects = new Map();
  let deletingLegacy = false;
  const legacyApp = express();
  legacyApp.use((req, _res, next) => { req.user = { id: '5' }; next(); });
  legacyApp.use('/api/v1/key-rotations/:rotationId', createRotationWorkRouter({
    objectStorage: {
      async put(k, d) { legacyObjects.set(k, Buffer.from(d)); },
      async delete(k) { legacyObjects.delete(k); },
    },
    maxUploadBytes: 32,
    repository: {
      async canStageItem() { return { ok: true, folderId, sourceCiphertextSize: 128 }; },
      async reserveObjectUpload() { return deletingLegacy ? { code: 'ROTATION_NOT_CURRENT' } : { ok: true, folderId }; },
      async stageItem() { return { revisionId: randomUUID() }; },
    },
  }));
  const legacyRequest = createAppFetch(legacyApp);
  const bigCt = Buffer.alloc(128, 9);
  const bigForm = new FormData();
  bigForm.append('metadata', JSON.stringify({
    manifest: { revisionId: randomUUID(), ciphertextSha256: createHash('sha256').update(bigCt).digest('hex'), ciphertextSize: bigCt.length },
    signature: 'sig',
    envelopes: [],
  }));
  bigForm.append('ciphertext', new Blob([bigCt]), 'ciphertext.bin');
  const legacyRes = await legacyRequest(`/api/v1/key-rotations/${rotationId}/items/${itemId}/result?generation=3`, { method: 'PUT', body: bigForm });
  assert.equal(legacyRes.status, 201);
  assert.equal(legacyObjects.size, 1);

  deletingLegacy = true;
  const blockedRes = await legacyRequest(`/api/v1/key-rotations/${rotationId}/items/${itemId}/result?generation=3`, { method: 'PUT', body: makeStageForm() });
  assert.equal(blockedRes.status, 409);
  assert.equal(legacyObjects.size, 1, 'must NOT call objectStorage.put when reserveObjectUpload rejects');
});

test('createUploadBudget releases slots and ignores already-disconnected requests without leaking quota', () => {
  const { EventEmitter } = require('node:events');
  const budget = createUploadBudget({ maxConcurrentPerUser: 1 });

  // Disconnected socket after preflight does NOT consume a slot
  const deadReq = Object.assign(new EventEmitter(), { destroyed: true, aborted: true });
  const deadRes = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: true });
  assert.deepEqual(budget.acquire('42', deadReq, deadRes), { ok: false, disconnected: true });
  assert.equal(budget.activeCount('42'), 0);

  // Live request consumes slot, blocks 2nd request, and releases on response close
  const req1 = Object.assign(new EventEmitter(), { destroyed: false, aborted: false });
  const res1 = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false });
  assert.equal(budget.acquire('42', req1, res1).ok, true);
  assert.equal(budget.activeCount('42'), 1);

  const req2 = Object.assign(new EventEmitter(), { destroyed: false, aborted: false });
  const res2 = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false });
  assert.deepEqual(budget.acquire('42', req2, res2), { ok: false, code: 'TOO_MANY_CONCURRENT_UPLOADS' });

  res1.emit('close');
  assert.equal(budget.activeCount('42'), 0);
});

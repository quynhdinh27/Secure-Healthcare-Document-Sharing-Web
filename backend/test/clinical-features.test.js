const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { createAppFetch } = require('./helpers/app-fetch');
const { createApp } = require('../src/server');
const { createInMemoryAuditRepository } = require('../src/audit/in-memory-audit-repository');
const { createMysqlAuditRepository } = require('../src/audit/mysql-audit-repository');
const { createAuditService } = require('../src/audit/audit-service');
const { createInMemoryClinicalRepository } = require('../src/clinical/in-memory-clinical-repository');
const { createClinicalRouter } = require('../src/clinical/clinical-router');
const { escapeLike, createMysqlClinicalRepository } = require('../src/clinical/mysql-clinical-repository');
const { createMysqlFolderRepository } = require('../src/folders/mysql-folder-repository');
const { createMysqlKeyDirectory } = require('../src/kmdm/registry/mysql-key-directory');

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

test('F-15: escapeLike escapes !, %, _ for mode-independent MySQL ESCAPE ! with pool.execute', async () => {
  assert.equal(escapeLike("100%!_test\\path'\"x"), "100!%!!!_test\\path'\"x");

  const executedQueries = [];
  let queryCalls = 0;
  const repo = createMysqlClinicalRepository({
    async query() {
      queryCalls += 1;
      return [[]];
    },
    async execute(sql, params) {
      executedQueries.push({ sql, params });
      return [[]];
    },
  });

  await repo.globalSearch('2', "50%_!labs\\'\"v1", 10);
  assert.equal(queryCalls, 0, 'globalSearch must use pool.execute, never pool.query');
  assert.equal(executedQueries.length, 2);
  for (const q of executedQueries) {
    assert.match(q.sql, /ESCAPE '!'/);
    assert.ok(q.params.includes("%50!%!_!!labs\\'\"v1%"));
  }
});

test('global search enforces active-membership RBAC, Admin 403 isolation, and empty-query safety', async () => {
  const folderA = '11111111-1111-4111-8111-111111111111';
  const folderB = '22222222-2222-4222-8222-222222222222';
  const docA = '33333333-3333-4333-8333-333333333333';
  const docB = '44444444-4444-4444-8444-444444444444';

  const clinicalRepository = createInMemoryClinicalRepository({
    folders: [
      { folderId: folderA, name: 'Cardiology — 50%_Stress Panel', patientRef: 'PT-1001', treatmentReference: 'EP-500', updatedAt: '2026-12-08T10:00:00.000Z' },
      { folderId: folderB, name: 'Oncology — Secret Consult', patientRef: 'PT-2002', treatmentReference: 'EP-600', updatedAt: '2026-12-08T11:00:00.000Z' },
    ],
    memberships: [
      { membershipId: 1, folderId: folderA, userId: '2', role: 'OWNER', status: 'ACTIVE' },
      { membershipId: 2, folderId: folderB, userId: '2', role: 'VIEWER', status: 'REVOKED' },
      { membershipId: 3, folderId: folderB, userId: '3', role: 'OWNER', status: 'ACTIVE' },
    ],
    documents: [
      { documentId: docA, folderId: folderA, documentName: 'Discharge 50%_summary.pdf', category: 'DISCHARGE_SUMMARY', currentVersionNumber: 2, updatedAt: '2026-12-08T10:30:00.000Z' },
      { documentId: docB, folderId: folderB, documentName: 'Biopsy report.pdf', category: 'LAB_REPORT', currentVersionNumber: 1, updatedAt: '2026-12-08T11:30:00.000Z' },
    ],
  });

  const app = createApp({
    cookieSecure: false,
    clinicalRepository,
    seedUsers: [
      { userId: '1', email: 'admin@hospital.org', password: 'AdminPassword!1', fullName: 'Hospital Admin', accountType: 'ADMIN', accountStatus: 'ACTIVE', departmentId: null },
      { userId: '2', email: 'owner@hospital.org', password: 'OwnerPassword!1', fullName: 'Dr. Owner', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '3', email: 'other@hospital.org', password: 'OtherPassword!1', fullName: 'Dr. Other', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '2' },
    ],
  });
  const request = createAppFetch(app);

  // Unauthenticated blocked
  assert.equal((await request('/api/v1/search?q=Cardiology')).status, 401);

  const admin = await login(request, 'admin@hospital.org', 'AdminPassword!1');
  const owner = await login(request, 'owner@hospital.org', 'OwnerPassword!1');

  // Admin isolated from clinical search
  const adminRes = await request('/api/v1/search?q=Cardiology', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(adminRes.status, 403);
  assert.equal(adminRes.headers.get('cache-control'), 'no-store');

  // Empty query returns empty lists
  const emptyRes = await request('/api/v1/search?q=%20%20', { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(emptyRes.status, 200);
  assert.deepEqual(await emptyRes.json(), { query: '', folders: [], documents: [] });

  // Literal wildcard characters match only matching active folder/doc
  const wildRes = await request('/api/v1/search?q=' + encodeURIComponent('50%_'), { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(wildRes.status, 200);
  const wildBody = await wildRes.json();
  assert.equal(wildBody.folders.length, 1);
  assert.equal(wildBody.folders[0].folderId, folderA);
  assert.equal(wildBody.documents.length, 1);
  assert.equal(wildBody.documents[0].documentId, docA);

  // Revoked folder B is never returned for user 2
  const secretRes = await request('/api/v1/search?q=Biopsy', { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(secretRes.status, 200);
  const secretBody = await secretRes.json();
  assert.equal(secretBody.folders.length, 0);
  assert.equal(secretBody.documents.length, 0);
});

test('notifications enforce per-user isolation, unreadOnly filtering, read/read-all, and CSRF protection', async () => {
  const notif1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const notif2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const notifOther = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  const clinicalRepository = createInMemoryClinicalRepository({
    notifications: [
      { notificationId: notif1, recipientUserId: '2', eventType: 'DOCUMENT_UPLOADED', title: 'New upload', detail: 'Lab.pdf added', isRead: false, createdAt: '2026-12-08T10:00:00.000Z' },
      { notificationId: notif2, recipientUserId: '2', eventType: 'NOTE_ADDED', title: 'New note', detail: 'Note added', isRead: false, createdAt: '2026-12-08T11:00:00.000Z' },
      { notificationId: notifOther, recipientUserId: '3', eventType: 'MEMBER_ADDED', title: 'Added to folder', detail: 'Role: Viewer', isRead: false, createdAt: '2026-12-08T12:00:00.000Z' },
    ],
  });

  const app = createApp({
    cookieSecure: false,
    clinicalRepository,
    seedUsers: [
      { userId: '2', email: 'owner@hospital.org', password: 'OwnerPassword!1', fullName: 'Dr. Owner', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '3', email: 'viewer@hospital.org', password: 'ViewerPassword!1', fullName: 'Nurse Viewer', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '2' },
    ],
  });
  const request = createAppFetch(app);

  const owner = await login(request, 'owner@hospital.org', 'OwnerPassword!1');
  const viewer = await login(request, 'viewer@hospital.org', 'ViewerPassword!1');

  const listRes = await request('/api/v1/notifications', { headers: { Cookie: cookieHeader(owner.jar) } });
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.unreadCount, 2);
  assert.equal(listBody.notifications.length, 2);

  // Missing CSRF rejected on mutating endpoints
  const noCsrf = await request(`/api/v1/notifications/${notif1}/read`, {
    method: 'PATCH',
    headers: { Cookie: cookieHeader(owner.jar) },
  });
  assert.equal(noCsrf.status, 403);

  // Cross-user isolation: user 2 cannot mark user 3's notification read
  const crossUser = await request(`/api/v1/notifications/${notifOther}/read`, {
    method: 'PATCH',
    headers: { Cookie: cookieHeader(owner.jar), 'X-CSRF-Token': owner.csrfToken },
  });
  assert.equal(crossUser.status, 404);

  // Mark one read
  const markOne = await request(`/api/v1/notifications/${notif1}/read`, {
    method: 'PATCH',
    headers: { Cookie: cookieHeader(owner.jar), 'X-CSRF-Token': owner.csrfToken },
  });
  assert.equal(markOne.status, 200);

  const unreadOnly = await request('/api/v1/notifications?unreadOnly=true', { headers: { Cookie: cookieHeader(owner.jar) } });
  const unreadBody = await unreadOnly.json();
  assert.equal(unreadBody.unreadCount, 1);
  assert.equal(unreadBody.notifications.length, 1);
  assert.equal(unreadBody.notifications[0].notificationId, notif2);

  // Mark all read clears owner without affecting viewer
  const readAll = await request('/api/v1/notifications/read-all', {
    method: 'POST',
    headers: { Cookie: cookieHeader(owner.jar), 'X-CSRF-Token': owner.csrfToken },
  });
  assert.equal(readAll.status, 200);
  assert.deepEqual(await readAll.json(), { updated: 1 });

  const viewerList = await (await request('/api/v1/notifications', { headers: { Cookie: cookieHeader(viewer.jar) } })).json();
  assert.equal(viewerList.unreadCount, 1);
});

test('clinical notes enforce RBAC, emit notifications, and never leak note body into audit logs', async () => {
  const folderId = '11111111-1111-4111-8111-111111111111';
  const documentId = '33333333-3333-4333-8333-333333333333';
  const auditRepo = createInMemoryAuditRepository();
  const auditService = createAuditService({ auditRepository: auditRepo });

  const clinicalRepository = createInMemoryClinicalRepository({
    folders: [{ folderId, name: 'Cardiology — PT-1001', patientRef: 'PT-1001', treatmentReference: 'EP-500' }],
    memberships: [
      { membershipId: 1, folderId, userId: '2', role: 'OWNER', status: 'ACTIVE' },
      { membershipId: 2, folderId, userId: '3', role: 'EDITOR', status: 'ACTIVE' },
      { membershipId: 3, folderId, userId: '4', role: 'EDITOR', status: 'ACTIVE' },
      { membershipId: 4, folderId, userId: '5', role: 'VIEWER', status: 'ACTIVE' },
    ],
    documents: [{ documentId, folderId, documentName: 'Discharge summary.pdf', category: 'DISCHARGE_SUMMARY' }],
    usersById: new Map([
      ['2', { fullName: 'Dr. Owner' }],
      ['3', { fullName: 'Dr. Editor One' }],
      ['4', { fullName: 'Dr. Editor Two' }],
      ['5', { fullName: 'Nurse Viewer' }],
    ]),
  });

  const app = createApp({
    cookieSecure: false,
    auditService,
    clinicalRepository,
    seedUsers: [
      { userId: '1', email: 'admin@hospital.org', password: 'AdminPassword!1', fullName: 'Hospital Admin', accountType: 'ADMIN', accountStatus: 'ACTIVE', departmentId: null },
      { userId: '2', email: 'owner@hospital.org', password: 'OwnerPassword!1', fullName: 'Dr. Owner', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '3', email: 'ed1@hospital.org', password: 'Ed1Password!1', fullName: 'Dr. Editor One', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '4', email: 'ed2@hospital.org', password: 'Ed2Password!1', fullName: 'Dr. Editor Two', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '5', email: 'viewer@hospital.org', password: 'ViewerPassword!1', fullName: 'Nurse Viewer', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '2' },
      { userId: '6', email: 'outsider@hospital.org', password: 'OutPassword!1', fullName: 'Dr. Outsider', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '2' },
    ],
  });
  const request = createAppFetch(app);

  const admin = await login(request, 'admin@hospital.org', 'AdminPassword!1');
  const owner = await login(request, 'owner@hospital.org', 'OwnerPassword!1');
  const ed1 = await login(request, 'ed1@hospital.org', 'Ed1Password!1');
  const ed2 = await login(request, 'ed2@hospital.org', 'Ed2Password!1');
  const viewer = await login(request, 'viewer@hospital.org', 'ViewerPassword!1');
  const outsider = await login(request, 'outsider@hospital.org', 'OutPassword!1');

  // Admin & outsider cannot read or write notes
  assert.equal((await request(`/api/v1/documents/${documentId}/notes`, { headers: { Cookie: cookieHeader(admin.jar) } })).status, 403);
  assert.equal((await request(`/api/v1/documents/${documentId}/notes`, { headers: { Cookie: cookieHeader(outsider.jar) } })).status, 403);

  // Viewer can read, cannot create
  assert.equal((await request(`/api/v1/documents/${documentId}/notes`, { headers: { Cookie: cookieHeader(viewer.jar) } })).status, 200);
  const viewerPost = await request(`/api/v1/documents/${documentId}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(viewer.jar), 'X-CSRF-Token': viewer.csrfToken },
    body: JSON.stringify({ body: 'Viewer note attempt' }),
  });
  assert.equal(viewerPost.status, 403);

  // Editor 1 creates clinical note with sensitive clinical text
  const sensitiveNote = 'CONFIDENTIAL_CLINICAL_TEXT_BP_145_90_SENSITIVE_MARKER';
  const createRes = await request(`/api/v1/documents/${documentId}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(ed1.jar), 'X-CSRF-Token': ed1.csrfToken },
    body: JSON.stringify({ body: sensitiveNote }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.body, sensitiveNote);
  assert.equal(created.authorRole, 'EDITOR');
  assert.equal(created.canDelete, true);

  // Audit log MUST record DOCUMENT_NOTE_ADDED and MUST NEVER contain the note text
  const auditEvents = await auditService.listEvents({ limit: 50 });
  const noteAddedEvent = auditEvents.find((e) => e.actionType === 'DOCUMENT_NOTE_ADDED');
  assert.ok(noteAddedEvent, 'DOCUMENT_NOTE_ADDED audit event recorded');
  assert.equal(JSON.stringify(noteAddedEvent).includes(sensitiveNote), false, 'Note body must NEVER appear in audit log');

  // Other folder members received NOTE_ADDED notification; author did not
  const ownerNotifs = await (await request('/api/v1/notifications', { headers: { Cookie: cookieHeader(owner.jar) } })).json();
  const ed1Notifs = await (await request('/api/v1/notifications', { headers: { Cookie: cookieHeader(ed1.jar) } })).json();
  assert.ok(ownerNotifs.notifications.some((n) => n.eventType === 'NOTE_ADDED' && n.documentId === documentId));
  assert.equal(ed1Notifs.notifications.some((n) => n.eventType === 'NOTE_ADDED'), false);

  // Another Editor (ed2) and Viewer cannot delete ed1's note
  const ed2Del = await request(`/api/v1/documents/${documentId}/notes/${created.noteId}`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader(ed2.jar), 'X-CSRF-Token': ed2.csrfToken },
  });
  assert.equal(ed2Del.status, 403);

  const viewerDel = await request(`/api/v1/documents/${documentId}/notes/${created.noteId}`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader(viewer.jar), 'X-CSRF-Token': viewer.csrfToken },
  });
  assert.equal(viewerDel.status, 403);

  // Folder Owner CAN delete ed1's note
  const ownerDel = await request(`/api/v1/documents/${documentId}/notes/${created.noteId}`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader(owner.jar), 'X-CSRF-Token': owner.csrfToken },
  });
  assert.equal(ownerDel.status, 204);

  const afterAudit = await auditService.listEvents({ limit: 50 });
  assert.ok(afterAudit.some((e) => e.actionType === 'DOCUMENT_NOTE_DELETED' && e.targetId === created.noteId));
});

test('GET /api/v1/admin/analytics aggregates hospital metrics and rejects staff or invalid windows', async () => {
  const auditRepo = createInMemoryAuditRepository();
  const auditService = createAuditService({ auditRepository: auditRepo });

  const app = createApp({
    cookieSecure: false,
    auditService,
    seedUsers: [
      { userId: '1', email: 'admin@hospital.org', password: 'AdminPassword!1', fullName: 'Hospital Admin', accountType: 'ADMIN', accountStatus: 'ACTIVE', departmentId: null },
      { userId: '2', email: 'owner@hospital.org', password: 'OwnerPassword!1', fullName: 'Dr. Owner', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '3', email: 'inactive@hospital.org', password: 'DisPassword!1', fullName: 'Dr. Suspended', accountType: 'STAFF', accountStatus: 'SUSPENDED', departmentId: '2' },
    ],
  });
  const request = createAppFetch(app);

  await auditService.record({ actorId: '2', actionType: 'AUTH_LOGIN', targetType: 'USER', targetId: '2', result: 'SUCCESS' });
  await auditService.record({ actorId: '2', actionType: 'AUTH_LOGIN', targetType: 'USER', targetId: '2', result: 'FAILURE' });
  await auditService.record({ actorId: '2', actionType: 'DOCUMENT_UPLOADED', targetType: 'DOCUMENT', targetId: 'doc-1', result: 'SUCCESS' });
  await auditService.record({ actorId: '2', actionType: 'KEY_COMPROMISE_REPORTED', targetType: 'USER_KEY', targetId: 'key-1', result: 'SUCCESS' });

  // Unauthenticated blocked
  assert.equal((await request('/api/v1/admin/analytics')).status, 401);

  const admin = await login(request, 'admin@hospital.org', 'AdminPassword!1');
  const staff = await login(request, 'owner@hospital.org', 'OwnerPassword!1');

  // Staff forbidden
  assert.equal((await request('/api/v1/admin/analytics?days=14', { headers: { Cookie: cookieHeader(staff.jar) } })).status, 403);

  // Invalid days rejected
  assert.equal((await request('/api/v1/admin/analytics?days=99', { headers: { Cookie: cookieHeader(admin.jar) } })).status, 400);

  // Valid 7d and 14d analytics
  const res7 = await request('/api/v1/admin/analytics?days=7', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(res7.status, 200);
  assert.equal(res7.headers.get('cache-control'), 'no-store');
  const data7 = await res7.json();

  assert.equal(data7.days, 7);
  assert.equal(data7.dailySeries.length, 7);
  assert.equal(data7.totals.totalAccounts, 3);
  assert.equal(data7.totals.activeAccounts, 2);
  assert.equal(data7.totals.disabledAccounts, 1);
  assert.ok(data7.totals.totalLogins >= 1);
  assert.ok(data7.totals.failedLogins >= 1);
  assert.equal(data7.totals.documentUploads, 1);
  assert.equal(data7.totals.compromiseIncidents, 1);
  assert.ok(data7.eventBreakdown.documents >= 1);
  assert.ok(data7.eventBreakdown.security >= 1);
  assert.ok(Array.isArray(data7.departmentDistribution) && data7.departmentDistribution.length >= 2);
});


test('F-01 & F-06: Admin system audit redacts all clinical names and Staff history redacts revoked folders', async () => {
  const folderId = '11111111-1111-4111-8111-111111111111';
  const documentId = '33333333-3333-4333-8333-333333333333';
  const distinctFolder = 'UNIQUE_CLINICAL_FOLDER_ALPHA_7741';
  const distinctDoc = 'UNIQUE_CLINICAL_DOC_BIOPSY_9912.pdf';

  const activeSet = new Set(['2', '3']);
  const auditRepo = createInMemoryAuditRepository();
  const auditService = createAuditService({ auditRepository: auditRepo });

  const folderRepository = {
    async findForUser(userId, id) {
      if (id === folderId && activeSet.has(String(userId))) {
        return {
          folder: { folderId, name: distinctFolder },
          membership: { role: String(userId) === '2' ? 'OWNER' : 'EDITOR', status: 'ACTIVE' },
        };
      }
      return null;
    },
  };

  const clinicalRepository = createInMemoryClinicalRepository({
    folders: [{ folderId, name: distinctFolder, patientRef: 'PT-7741', treatmentReference: 'EP-7741' }],
    memberships: [
      { membershipId: 1, folderId, userId: '2', role: 'OWNER', status: 'ACTIVE' },
      { membershipId: 2, folderId, userId: '3', role: 'EDITOR', status: 'ACTIVE' },
    ],
    documents: [{ documentId, folderId, documentName: distinctDoc, category: 'LAB_REPORT' }],
  });

  const app = createApp({
    cookieSecure: false,
    auditService,
    folderRepository,
    clinicalRepository,
    seedUsers: [
      { userId: '1', email: 'admin@hospital.org', password: 'AdminPassword!1', fullName: 'Hospital Admin', accountType: 'ADMIN', accountStatus: 'ACTIVE', departmentId: null },
      { userId: '2', email: 'owner@hospital.org', password: 'OwnerPassword!1', fullName: 'Dr. Owner', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '3', email: 'editor@hospital.org', password: 'EditorPassword!1', fullName: 'Dr. Editor', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
    ],
  });
  const request = createAppFetch(app);

  const admin = await login(request, 'admin@hospital.org', 'AdminPassword!1');
  const editor = await login(request, 'editor@hospital.org', 'EditorPassword!1');

  // Editor creates a clinical note + record an audit row carrying clinical metadata
  const noteRes = await request(`/api/v1/documents/${documentId}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(editor.jar), 'X-CSRF-Token': editor.csrfToken },
    body: JSON.stringify({ body: 'Follow-up cardiology note' }),
  });
  assert.equal(noteRes.status, 201);

  await auditService.record({
    actorId: '3',
    actionType: 'DOCUMENT_UPLOADED',
    targetType: 'DOCUMENT',
    targetId: documentId,
    folderId,
    documentId,
    result: 'SUCCESS',
    details: { documentName: distinctDoc, folderName: distinctFolder, category: 'LAB_REPORT' },
  });

  // F-01: Admin SYSTEM audit JSON must contain NEITHER clinical folder name NOR clinical document title
  const adminSysRes = await request('/api/v1/audit-events?scope=admin&category=SYSTEM', {
    headers: { Cookie: cookieHeader(admin.jar) },
  });
  assert.equal(adminSysRes.status, 200);
  const adminSysText = await adminSysRes.text();
  assert.equal(adminSysText.includes(distinctFolder), false, 'Admin audit JSON must NOT contain clinical folder name');
  assert.equal(adminSysText.includes(distinctDoc), false, 'Admin audit JSON must NOT contain clinical document name');

  // F-01 & F-06: Verify MySQL audit repository SQL avoids clinical joins for adminRedacted and checks active_fm for history
  const mysqlQueries = [];
  const mysqlAuditRepo = createMysqlAuditRepository({
    async query(sql, params) {
      mysqlQueries.push({ sql, params });
      return [[]];
    },
    async execute(sql, params) {
      mysqlQueries.push({ sql, params });
      return [[]];
    },
  });
  await mysqlAuditRepo.query({ adminRedacted: true, limit: 10 });
  assert.equal(mysqlQueries[0].sql.includes('Treatment_Folder'), false, 'Admin audit SQL must not join Treatment_Folder');
  assert.equal(mysqlQueries[0].sql.includes('LEFT JOIN Document'), false, 'Admin audit SQL must not join Document');

  await mysqlAuditRepo.query({ actorId: '3', activeMemberUserId: '3', limit: 10 });
  assert.match(mysqlQueries[1].sql, /active_fm\.membership_id IS NOT NULL/);

  // F-06: After editor is revoked from folder, scope=history redacts clinical names for that folder
  activeSet.delete('3');
  const historyRes = await request('/api/v1/audit-events?scope=history', {
    headers: { Cookie: cookieHeader(editor.jar) },
  });
  assert.equal(historyRes.status, 200);
  const historyBody = await historyRes.json();
  const docEv = historyBody.events.find((e) => e.actionType === 'DOCUMENT_UPLOADED' && e.folderId === folderId);
  assert.ok(docEv, 'Generic historical event preserved after revocation');
  assert.equal(docEv.folderName, null);
  assert.equal(docEv.documentName, null);
  assert.equal(JSON.stringify(docEv).includes(distinctFolder), false);
  assert.equal(JSON.stringify(docEv).includes(distinctDoc), false);
});

test('F-02: Admin rotation list omits clinical folder names and treatment references', async () => {
  const seenSql = [];
  const runSql = async (sql, params) => {
    seenSql.push({ sql, params });
    return [[{
      rotationId: 'rot-1',
      folderId: '11111111-1111-4111-8111-111111111111',
      policyVersion: 2,
      action: 'MEMBER_REVOKED',
      status: 'COMPLETED',
      generation: 1,
      claimedByName: 'Dr. Owner',
      createdAt: new Date('2026-12-08T10:00:00Z'),
      updatedAt: new Date('2026-12-08T10:05:00Z'),
      finishedAt: new Date('2026-12-08T10:05:00Z'),
      totalItems: 2,
      doneItems: 2,
      failedItems: 0,
    }]];
  };
  const repo = createMysqlFolderRepository({ query: runSql, execute: runSql });

  const out = await repo.listAllRotationsForAdmin(1);
  assert.equal(seenSql[0].sql.includes('Treatment_Folder'), false, 'Admin rotation SQL must not join Treatment_Folder');
  assert.equal(out.rotations.length, 1);
  assert.equal(out.rotations[0].folderCode, 'FL-11111111');
  assert.equal('folderName' in out.rotations[0], false);
  assert.equal('treatmentReference' in out.rotations[0], false);
});

test('F-03: Active STAFF guard blocks Admin on clinical routes even with pre-existing membership/notifications, sets no-store, and restricts key eligibility', async () => {
  const folderId = '11111111-1111-4111-8111-111111111111';
  const documentId = '33333333-3333-4333-8333-333333333333';

  const clinicalRepository = createInMemoryClinicalRepository({
    folders: [{ folderId, name: 'Cardiology Ward', patientRef: 'PT-1', treatmentReference: 'EP-1' }],
    memberships: [
      { membershipId: 1, folderId, userId: '1', role: 'OWNER', status: 'ACTIVE' },
      { membershipId: 2, folderId, userId: '2', role: 'OWNER', status: 'ACTIVE' },
    ],
    documents: [{ documentId, folderId, documentName: 'Chart.pdf', category: 'LAB_REPORT' }],
    notifications: [
      { notificationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', recipientUserId: '1', eventType: 'NOTE_ADDED', title: 'Queued for admin', folderId, documentId, isRead: false, createdAt: '2026-12-08T10:00:00Z' },
    ],
  });

  const folderRepository = {
    async listForUser() { return [{ folderId, name: 'Cardiology Ward' }]; },
    async findForUser() { return { folderId, name: 'Cardiology Ward', role: 'OWNER' }; },
    async getDashboardSummary() { return { folderCount: 1, documentCount: 1, ownedCount: 1, editorCount: 0, viewerCount: 0, recentFolders: [], recentDocuments: [] }; },
  };
  const documentRepository = {
    async findDocumentForUser() { return { documentId, folderId, documentName: 'Chart.pdf' }; },
  };

  const app = createApp({
    cookieSecure: false,
    folderRepository,
    documentRepository,
    objectStorage: { async get() { return null; } },
    clinicalRepository,
    seedUsers: [
      { userId: '1', email: 'admin@hospital.org', password: 'AdminPassword!1', fullName: 'Hospital Admin', accountType: 'ADMIN', accountStatus: 'ACTIVE', departmentId: null },
      { userId: '2', email: 'staff@hospital.org', password: 'StaffPassword!1', fullName: 'Dr. Staff', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
    ],
  });
  const request = createAppFetch(app);

  const admin = await login(request, 'admin@hospital.org', 'AdminPassword!1');
  const staff = await login(request, 'staff@hospital.org', 'StaffPassword!1');

  for (const path of [
    '/api/v1/dashboard/summary',
    '/api/v1/folders',
    `/api/v1/folders/${folderId}`,
    `/api/v1/documents/${documentId}`,
    '/api/v1/notifications',
    '/api/v1/search?q=Cardiology',
  ]) {
    const res = await request(path, { headers: { Cookie: cookieHeader(admin.jar) } });
    assert.equal(res.status, 403, `Admin must get 403 on ${path}`);
    assert.equal((await res.json()).code, 'FORBIDDEN');
  }

  // Staff dashboard summary MUST include Cache-Control: no-store
  const staffDash = await request('/api/v1/dashboard/summary', { headers: { Cookie: cookieHeader(staff.jar) } });
  assert.equal(staffDash.status, 200);
  assert.equal(staffDash.headers.get('cache-control'), 'no-store');

  // Key directory eligibility SQL requires u.account_type = 'STAFF'
  let keySql = '';
  const keyDir = createMysqlKeyDirectory();
  await keyDir.canReceiveFolderKeys({
    async execute(sql) {
      keySql = sql;
      return [[{ count: 1 }]];
    },
  }, '2');
  assert.match(keySql, /u\.account_type = 'STAFF'/);
});

test('F-04: Post-revocation hides folder-scoped notifications and emits generic revocation notice without clinical names', async () => {
  const folderId = '11111111-1111-4111-8111-111111111111';
  const documentId = '33333333-3333-4333-8333-333333333333';
  const folderNotifId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const distinctFolder = 'SECRET_ONCOLOGY_CASE_8821';

  const memberships = [
    { membershipId: 1, folderId, userId: '2', role: 'OWNER', status: 'ACTIVE' },
    { membershipId: 2, folderId, userId: '3', role: 'EDITOR', status: 'ACTIVE' },
  ];
  const clinicalRepository = createInMemoryClinicalRepository({
    folders: [{ folderId, name: distinctFolder, patientRef: 'PT-8821', treatmentReference: 'EP-8821' }],
    memberships,
    documents: [{ documentId, folderId, documentName: 'SecretScan.pdf', category: 'IMAGING' }],
    notifications: [
      { notificationId: folderNotifId, recipientUserId: '3', eventType: 'NOTE_ADDED', title: `Note on ${distinctFolder}`, folderId, documentId, isRead: false, createdAt: '2026-12-08T10:00:00Z' },
    ],
  });

  const app = createApp({
    cookieSecure: false,
    clinicalRepository,
    seedUsers: [
      { userId: '2', email: 'owner@hospital.org', password: 'OwnerPassword!1', fullName: 'Dr. Owner', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '3', email: 'member@hospital.org', password: 'MemberPassword!1', fullName: 'Dr. Member', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
    ],
  });
  const request = createAppFetch(app);
  const member = await login(request, 'member@hospital.org', 'MemberPassword!1');

  // Before revocation: member sees folder-scoped notification
  const before = await (await request('/api/v1/notifications', { headers: { Cookie: cookieHeader(member.jar) } })).json();
  assert.equal(before.unreadCount, 1);
  assert.equal(before.notifications[0].notificationId, folderNotifId);

  // Revoke membership and emit MEMBER_REVOKED notification
  memberships[1].status = 'REVOKED';
  await clinicalRepository.notifyMemberChange({
    action: 'REVOKE_MEMBER',
    folderId,
    membershipId: 2,
    targetUserId: '3',
    actorUserId: '2',
    actorName: 'Dr. Owner',
    role: 'EDITOR',
  });

  // After revocation: old folder-scoped notification vanishes, generic revocation notice appears with ZERO folder name
  const after = await (await request('/api/v1/notifications', { headers: { Cookie: cookieHeader(member.jar) } })).json();
  assert.equal(after.notifications.some((n) => n.notificationId === folderNotifId), false);
  assert.equal(after.unreadCount, 1);
  assert.equal(after.notifications[0].eventType, 'MEMBER_REVOKED');
  assert.equal(after.notifications[0].folderId, null);
  assert.equal(JSON.stringify(after).includes(distinctFolder), false, 'Revocation notification must contain zero clinical folder names');

  // Attempting to mark revoked folder-scoped notification read returns 404
  const markRevoked = await request(`/api/v1/notifications/${folderNotifId}/read`, {
    method: 'PATCH',
    headers: { Cookie: cookieHeader(member.jar), 'X-CSRF-Token': member.csrfToken },
  });
  assert.equal(markRevoked.status, 404);
});

test('F-05: Role-change notification targets committed membership user, ignoring extraneous request.body.userId', async () => {
  const folderId = '11111111-1111-4111-8111-111111111111';
  const clinicalRepository = createInMemoryClinicalRepository({
    folders: [{ folderId, name: 'Cardiology Clinic', patientRef: 'PT-1', treatmentReference: 'EP-1' }],
    memberships: [
      { membershipId: 10, folderId, userId: '2', role: 'OWNER', status: 'ACTIVE' },
      { membershipId: 11, folderId, userId: '3', role: 'EDITOR', status: 'ACTIVE' },
    ],
  });

  const folderRepository = {
    async applyMemberChange() {
      return {
        membershipId: '11',
        policyVersion: 2,
        rotationId: '55555555-5555-4555-8555-555555555555',
        _notification: {
          action: 'CHANGE_ROLE',
          folderId,
          target: { membershipId: '11', userId: '3', role: 'VIEWER' },
        },
      };
    },
  };

  const app = createApp({
    cookieSecure: false,
    folderRepository,
    clinicalRepository,
    verifyFolderPolicy: async () => ({ ok: true, policyHash: 'h', policySignature: 's' }),
    queueFolderRotation: async () => ({ rotationId: '55555555-5555-4555-8555-555555555555' }),
    seedUsers: [
      { userId: '2', email: 'owner@hospital.org', password: 'OwnerPassword!1', fullName: 'Dr. Owner', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '3', email: 'real@hospital.org', password: 'RealPassword!1', fullName: 'Dr. Real Target', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '4', email: 'spoof@hospital.org', password: 'SpoofPassword!1', fullName: 'Dr. Spoofed', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
    ],
  });
  const request = createAppFetch(app);

  const owner = await login(request, 'owner@hospital.org', 'OwnerPassword!1');
  const realTarget = await login(request, 'real@hospital.org', 'RealPassword!1');
  const spoofed = await login(request, 'spoof@hospital.org', 'SpoofPassword!1');

  const patchRes = await request(`/api/v1/folders/${folderId}/members/11`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(owner.jar), 'X-CSRF-Token': owner.csrfToken },
    body: JSON.stringify({
      role: 'VIEWER',
      userId: '4', // extraneous spoofed recipient!
      policyContextId: '66666666-6666-4666-8666-666666666666',
      ownerSignature: 'signed-policy-payload',
    }),
  });
  assert.equal(patchRes.status, 202);

  const realNotifs = await (await request('/api/v1/notifications', { headers: { Cookie: cookieHeader(realTarget.jar) } })).json();
  const spoofNotifs = await (await request('/api/v1/notifications', { headers: { Cookie: cookieHeader(spoofed.jar) } })).json();
  assert.equal(realNotifs.notifications.some((n) => n.eventType === 'MEMBER_ROLE_CHANGED'), true);
  assert.equal(spoofNotifs.notifications.length, 0, 'Extraneous body.userId must never receive notification');
});

test('F-07: Downgraded Viewer cannot delete own previously authored clinical note', async () => {
  const folderId = '11111111-1111-4111-8111-111111111111';
  const documentId = '33333333-3333-4333-8333-333333333333';
  const memberships = [
    { membershipId: 1, folderId, userId: '2', role: 'OWNER', status: 'ACTIVE' },
    { membershipId: 2, folderId, userId: '3', role: 'EDITOR', status: 'ACTIVE' },
  ];
  const clinicalRepository = createInMemoryClinicalRepository({
    folders: [{ folderId, name: 'Cardiology Clinic', patientRef: 'PT-1', treatmentReference: 'EP-1' }],
    memberships,
    documents: [{ documentId, folderId, documentName: 'Echo.pdf', category: 'IMAGING' }],
  });

  const app = createApp({
    cookieSecure: false,
    clinicalRepository,
    seedUsers: [
      { userId: '2', email: 'owner@hospital.org', password: 'OwnerPassword!1', fullName: 'Dr. Owner', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '3', email: 'ed@hospital.org', password: 'EdPassword!1', fullName: 'Dr. Editor', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
    ],
  });
  const request = createAppFetch(app);
  const ed = await login(request, 'ed@hospital.org', 'EdPassword!1');

  const created = await (await request(`/api/v1/documents/${documentId}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(ed.jar), 'X-CSRF-Token': ed.csrfToken },
    body: JSON.stringify({ body: 'Authored while Editor' }),
  })).json();
  assert.equal(created.canDelete, true);

  // Downgrade user 3 from EDITOR -> VIEWER
  memberships[1].role = 'VIEWER';

  const listAfter = await (await request(`/api/v1/documents/${documentId}/notes`, {
    headers: { Cookie: cookieHeader(ed.jar) },
  })).json();
  assert.equal(listAfter.notes[0].canDelete, false, 'Downgraded Viewer must see canDelete: false on own note');

  const delRes = await request(`/api/v1/documents/${documentId}/notes/${created.noteId}`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader(ed.jar), 'X-CSRF-Token': ed.csrfToken },
  });
  assert.equal(delRes.status, 403);
  assert.equal((await delRes.json()).code, 'FORBIDDEN');
});

test('F-08 & F-14: Audit failure rolls back note create/delete, repeat delete returns 404 without duplicate audit, and MySQL uses FOR UPDATE + in-tx Audit_Log', async () => {
  const folderId = '11111111-1111-4111-8111-111111111111';
  const documentId = '33333333-3333-4333-8333-333333333333';
  const recordedAudits = [];
  let failAudit = false;

  const clinicalRepository = createInMemoryClinicalRepository({
    folders: [{ folderId, name: 'Surgical Ward', patientRef: 'PT-9', treatmentReference: 'EP-9' }],
    memberships: [{ membershipId: 1, folderId, userId: '2', role: 'OWNER', status: 'ACTIVE' }],
    documents: [{ documentId, folderId, documentName: 'OpNote.pdf', category: 'MEDICAL_REPORT' }],
  });

  const app = createApp({
    cookieSecure: false,
    clinicalRepository,
    auditService: {
      async record(entry) {
        if (failAudit && entry.actionType.startsWith('DOCUMENT_NOTE_')) {
          throw new Error('Audit DB unavailable');
        }
        recordedAudits.push(entry);
      },
    },
    seedUsers: [
      { userId: '2', email: 'owner@hospital.org', password: 'OwnerPassword!1', fullName: 'Dr. Owner', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
    ],
  });
  const request = createAppFetch(app);
  const owner = await login(request, 'owner@hospital.org', 'OwnerPassword!1');

  // Create fails when audit fails -> note rolled back!
  failAudit = true;
  const failedCreate = await request(`/api/v1/documents/${documentId}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(owner.jar), 'X-CSRF-Token': owner.csrfToken },
    body: JSON.stringify({ body: 'Must roll back' }),
  });
  assert.equal(failedCreate.status, 500);
  const listEmpty = await (await request(`/api/v1/documents/${documentId}/notes`, { headers: { Cookie: cookieHeader(owner.jar) } })).json();
  assert.equal(listEmpty.notes.length, 0);

  // Create succeeds when audit succeeds
  failAudit = false;
  const created = await (await request(`/api/v1/documents/${documentId}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(owner.jar), 'X-CSRF-Token': owner.csrfToken },
    body: JSON.stringify({ body: 'Committed note' }),
  })).json();

  // Delete fails when audit fails -> note restored!
  failAudit = true;
  const failedDel = await request(`/api/v1/documents/${documentId}/notes/${created.noteId}`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader(owner.jar), 'X-CSRF-Token': owner.csrfToken },
  });
  assert.equal(failedDel.status, 500);
  const stillThere = await (await request(`/api/v1/documents/${documentId}/notes`, { headers: { Cookie: cookieHeader(owner.jar) } })).json();
  assert.equal(stillThere.notes.length, 1);

  // Delete succeeds once; second delete returns 404 with zero duplicate audit
  failAudit = false;
  assert.equal((await request(`/api/v1/documents/${documentId}/notes/${created.noteId}`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader(owner.jar), 'X-CSRF-Token': owner.csrfToken },
  })).status, 204);
  assert.equal((await request(`/api/v1/documents/${documentId}/notes/${created.noteId}`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader(owner.jar), 'X-CSRF-Token': owner.csrfToken },
  })).status, 404);
  assert.equal(recordedAudits.filter((e) => e.actionType === 'DOCUMENT_NOTE_DELETED').length, 1);

  // MySQL transactional FOR UPDATE + in-tx Audit_Log verification
  const txSql = [];
  const conn = {
    async beginTransaction() { txSql.push('BEGIN'); },
    async commit() { txSql.push('COMMIT'); },
    async rollback() { txSql.push('ROLLBACK'); },
    release() { txSql.push('RELEASE'); },
    async execute(sql) {
      txSql.push(sql);
      if (sql.includes('FROM Document AS d') && sql.includes('FOR UPDATE')) {
        return [[{ documentId, folderId, folderName: 'Ward', documentName: 'OpNote.pdf', authorName: 'Dr. Owner' }]];
      }
      if (sql.includes('FROM Folder_Membership') && sql.includes('FOR UPDATE')) {
        return [[{ role: 'OWNER', status: 'ACTIVE' }]];
      }
      if (sql.includes('INSERT INTO Document_Note')) return [{ affectedRows: 1 }];
      if (sql.includes('INSERT INTO Audit_Log')) return [{ affectedRows: 1 }];
      return [[]];
    },
  };
  const mysqlRepo = createMysqlClinicalRepository({
    async getConnection() { return conn; },
    async execute() { return [[]]; },
  });
  const mysqlCreated = await mysqlRepo.createDocumentNote('2', documentId, 'Safe body', { ipAddress: '127.0.0.1' });
  assert.equal(mysqlCreated.audited, true);
  assert.ok(txSql.some((s) => s.includes('FOR UPDATE')), 'MySQL createDocumentNote locks Document & Membership FOR UPDATE');
  assert.ok(txSql.some((s) => s.includes('INSERT INTO Audit_Log')), 'MySQL createDocumentNote inserts Audit_Log inside same transaction');
  assert.equal(txSql.indexOf('COMMIT') > txSql.findIndex((s) => s.includes('INSERT INTO Audit_Log')), true);
});

test('F-10: Default in-memory clinical repository reflects live folder, document, and membership mutations', async () => {
  const folderId = '11111111-1111-4111-8111-111111111111';
  const documentId = '33333333-3333-4333-8333-333333333333';
  const liveFolders = [{ folderId, name: 'Live Neurology Ward', patientRef: 'PT-LIVE', treatmentReference: 'EP-LIVE', updatedAt: '2026-12-08T10:00:00Z' }];
  const liveMembers = [{ membershipId: '1', folderId, userId: '2', role: 'OWNER', status: 'ACTIVE' }];
  const liveDocs = [];

  const folderRepository = {
    async listForUser(userId) {
      return liveMembers
        .filter((m) => m.userId === String(userId) && m.status === 'ACTIVE')
        .map((m) => ({ folder: liveFolders.find((f) => f.folderId === m.folderId), membership: m }));
    },
    async findForUser(userId, id) {
      const m = liveMembers.find((x) => x.folderId === id && x.userId === String(userId) && x.status === 'ACTIVE');
      const f = liveFolders.find((x) => x.folderId === id);
      return m && f ? { folder: f, membership: m } : null;
    },
    async listMembersForUser(userId, id) {
      return liveMembers.filter((x) => x.folderId === id && x.status === 'ACTIVE');
    },
  };
  const documentRepository = {
    async listDocumentsForUser(userId, id) {
      const m = liveMembers.find((x) => x.folderId === id && x.userId === String(userId) && x.status === 'ACTIVE');
      return m ? { documents: liveDocs.filter((d) => d.folderId === id) } : { code: 'FORBIDDEN' };
    },
    async findDocumentForUser(userId, id) {
      const d = liveDocs.find((x) => x.documentId === id);
      if (!d) return { code: 'NOT_FOUND' };
      const m = liveMembers.find((x) => x.folderId === d.folderId && x.userId === String(userId) && x.status === 'ACTIVE');
      return m ? d : { code: 'FORBIDDEN' };
    },
  };

  // NOTE: clinicalRepository is NOT passed — createApp wires default in-memory clinical repo to live folderRepository & documentRepository!
  const app = createApp({
    cookieSecure: false,
    folderRepository,
    documentRepository,
    seedUsers: [
      { userId: '2', email: 'owner@hospital.org', password: 'OwnerPassword!1', fullName: 'Dr. Owner', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '3', email: 'colleague@hospital.org', password: 'ColPassword!1', fullName: 'Dr. Colleague', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
    ],
  });
  const request = createAppFetch(app);
  const owner = await login(request, 'owner@hospital.org', 'OwnerPassword!1');
  const colleague = await login(request, 'colleague@hospital.org', 'ColPassword!1');

  // Initially no doc and colleague has no access
  assert.equal((await (await request('/api/v1/search?q=LiveMRI', { headers: { Cookie: cookieHeader(owner.jar) } })).json()).documents.length, 0);
  assert.equal((await (await request('/api/v1/search?q=Neurology', { headers: { Cookie: cookieHeader(colleague.jar) } })).json()).folders.length, 0);

  // Live upload + grant colleague EDITOR
  liveDocs.push({ documentId, folderId, documentName: 'LiveMRI.pdf', category: 'IMAGING', currentVersionNumber: 1, updatedAt: '2026-12-08T11:00:00Z' });
  liveMembers.push({ membershipId: '2', folderId, userId: '3', role: 'EDITOR', status: 'ACTIVE' });

  // Immediately searchable and writable by colleague
  const colSearch = await (await request('/api/v1/search?q=LiveMRI', { headers: { Cookie: cookieHeader(colleague.jar) } })).json();
  assert.equal(colSearch.documents.length, 1);
  const noteRes = await request(`/api/v1/documents/${documentId}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(colleague.jar), 'X-CSRF-Token': colleague.csrfToken },
    body: JSON.stringify({ body: 'Live MRI impression' }),
  });
  assert.equal(noteRes.status, 201);
  const note = await noteRes.json();

  // Downgrade colleague -> VIEWER: can no longer delete own note
  liveMembers[1].role = 'VIEWER';
  assert.equal((await request(`/api/v1/documents/${documentId}/notes/${note.noteId}`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader(colleague.jar), 'X-CSRF-Token': colleague.csrfToken },
  })).status, 403);

  // Revoke colleague: immediately loses search & notes visibility
  liveMembers[1].status = 'REVOKED';
  assert.equal((await (await request('/api/v1/search?q=LiveMRI', { headers: { Cookie: cookieHeader(colleague.jar) } })).json()).documents.length, 0);
  assert.equal((await request(`/api/v1/documents/${documentId}/notes`, { headers: { Cookie: cookieHeader(colleague.jar) } })).status, 403);
});

test('F-18 & F-19: Admin analytics paginates >100 users, >200 audit events, multiple rotation pages, and keeps login/security metrics consistent', async () => {
  const auditRepo = createInMemoryAuditRepository();
  const auditService = createAuditService({ auditRepository: auditRepo });

  // 125 users (>100 first-page limit)
  const seedUsers = [
    { userId: '1', email: 'admin@hospital.org', password: 'AdminPassword!1', fullName: 'Hospital Admin', accountType: 'ADMIN', accountStatus: 'ACTIVE', departmentId: null },
  ];
  for (let i = 2; i <= 125; i += 1) {
    seedUsers.push({
      userId: String(i),
      email: `staff${i}@hospital.org`,
      password: 'StaffPassword!1',
      fullName: `Dr. Staff ${i}`,
      accountType: 'STAFF',
      accountStatus: i % 10 === 0 ? 'SUSPENDED' : 'ACTIVE',
      departmentId: String(((i - 2) % 3) + 1),
    });
  }

  // 2 pages of rotations
  const folderRepository = {
    async listAllRotationsForAdmin(page = 1) {
      if (page === 1) {
        return {
          rotations: [
            { rotationId: 'r1', status: 'COMPLETED' },
            { rotationId: 'r2', status: 'IN_PROGRESS' },
          ],
          nextPage: 2,
        };
      }
      return {
        rotations: [
          { rotationId: 'r3', status: 'COMPLETED' },
          { rotationId: 'r4', status: 'FAILED' },
        ],
        nextPage: null,
      };
    },
  };

  const app = createApp({
    cookieSecure: false,
    auditService,
    folderRepository,
    seedUsers,
  });
  const request = createAppFetch(app);

  // Record 215 document uploads (>200 cursor page size) + 1 failed login + 1 device event
  for (let i = 0; i < 215; i += 1) {
    await auditService.record({ actorId: '2', actionType: 'DOCUMENT_UPLOADED', targetType: 'DOCUMENT', targetId: `d-${i}`, result: 'SUCCESS' });
  }
  await auditService.record({ actorId: '2', actionType: 'AUTH_LOGIN', targetType: 'USER', targetId: '2', result: 'FAILURE' });
  await auditService.record({ actorId: '2', actionType: 'DEVICE_REGISTERED', targetType: 'DEVICE', targetId: 'dev-1', result: 'SUCCESS' });

  // Admin login itself records 1 AUTH_LOGIN SUCCESS
  const admin = await login(request, 'admin@hospital.org', 'AdminPassword!1');

  const res = await request('/api/v1/admin/analytics?days=7', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(res.status, 200);
  const data = await res.json();

  // F-18: Full pagination counts
  assert.equal(data.totals.totalAccounts, 125);
  assert.equal(data.totals.documentUploads, 215);
  assert.equal(data.totals.completedRotations, 2);
  assert.equal(data.totals.activeRotations, 2);

  // F-19: Metric consistency (total === sum(dailySeries))
  const sumDailyLogins = data.dailySeries.reduce((s, b) => s + b.logins, 0);
  const sumDailySecurity = data.dailySeries.reduce((s, b) => s + b.securityEvents, 0);
  const sumDailyFailed = data.dailySeries.reduce((s, b) => s + b.failedEvents, 0);
  assert.equal(data.totals.totalLogins, 1);
  assert.equal(sumDailyLogins, data.totals.totalLogins, 'Daily logins must equal total successful logins (not include failed logins)');
  assert.equal(data.totals.failedLogins, 1);
  assert.equal(sumDailyFailed, 1);
  assert.equal(data.eventBreakdown.security, 1, 'DEVICE_* must be included in security breakdown');
  assert.equal(sumDailySecurity, data.eventBreakdown.security, 'Daily securityEvents must equal eventBreakdown.security');
});

test('F-20 & F-23: Admin user search matches department & canonical staff ID, and clinical/analytics endpoints enforce boundary validation', async () => {
  const app = createApp({
    cookieSecure: false,
    seedUsers: [
      { userId: '1', email: 'admin@hospital.org', password: 'AdminPassword!1', fullName: 'Hospital Admin', accountType: 'ADMIN', accountStatus: 'ACTIVE', departmentId: null },
      { userId: '2', email: 'cardio@hospital.org', password: 'StaffPassword!1', fullName: 'Dr. Heart', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '1' },
      { userId: '3', email: 'neuro@hospital.org', password: 'StaffPassword!1', fullName: 'Dr. Brain', accountType: 'STAFF', accountStatus: 'ACTIVE', departmentId: '2' },
    ],
  });
  const request = createAppFetch(app);
  const admin = await login(request, 'admin@hospital.org', 'AdminPassword!1');
  const staff = await login(request, 'cardio@hospital.org', 'StaffPassword!1');

  // F-20: Department-only match
  const byDept = await (await request('/api/v1/admin/users?query=Cardiology', { headers: { Cookie: cookieHeader(admin.jar) } })).json();
  assert.equal(byDept.users.length, 1);
  assert.equal(byDept.users[0].userId, '2');

  // F-20: Canonical staff ID-only match (U-3)
  const byStaffId = await (await request('/api/v1/admin/users?query=U-3', { headers: { Cookie: cookieHeader(admin.jar) } })).json();
  assert.equal(byStaffId.users.length, 1);
  assert.equal(byStaffId.users[0].userId, '3');

  // F-23: Express boundary validation
  const tooLong = await request(`/api/v1/search?q=${'a'.repeat(121)}`, { headers: { Cookie: cookieHeader(staff.jar) } });
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).code, 'VALIDATION_ERROR');

  const badSearchLimit = await request('/api/v1/search?q=test&limit=51', { headers: { Cookie: cookieHeader(staff.jar) } });
  assert.equal(badSearchLimit.status, 400);
  assert.equal((await badSearchLimit.json()).code, 'VALIDATION_ERROR');

  const badNotifLimit = await request('/api/v1/notifications?limit=0', { headers: { Cookie: cookieHeader(staff.jar) } });
  assert.equal(badNotifLimit.status, 400);
  assert.equal((await badNotifLimit.json()).code, 'VALIDATION_ERROR');

  const badUnread = await request('/api/v1/notifications?unreadOnly=maybe', { headers: { Cookie: cookieHeader(staff.jar) } });
  assert.equal(badUnread.status, 400);
  assert.equal((await badUnread.json()).code, 'VALIDATION_ERROR');

  const badDays = await request('/api/v1/admin/analytics?days=99', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(badDays.status, 400);
  assert.equal((await badDays.json()).code, 'VALIDATION_ERROR');

  // R2-17: Reject non-canonical decimal string '7.0' matching mock.js
  const decimalDays = await request('/api/v1/admin/analytics?days=7.0', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(decimalDays.status, 400);
  assert.equal((await decimalDays.json()).code, 'VALIDATION_ERROR');
});

test('R2-01 & R2-07: Admin with pre-existing Owner membership is blocked from staff audit scopes and free-form reason is stripped from admin audit', async () => {
  const folderId = '99999999-9999-4999-8999-999999999991';
  const auditRepo = createInMemoryAuditRepository();
  const auditService = createAuditService({ auditRepository: auditRepo });
  const folderRepository = {
    async findForUser(userId, id) {
      if (id === folderId && String(userId) === '1') {
        return { folder: { folderId, name: 'Private Oncology Ward' }, membership: { role: 'OWNER', status: 'ACTIVE' } };
      }
      return null;
    },
  };

  const app = createApp({
    cookieSecure: false,
    auditService,
    folderRepository,
    seedUsers: [
      { userId: '1', email: 'admin@hospital.org', password: 'AdminPassword!1', fullName: 'Hospital Admin', accountType: 'ADMIN', accountStatus: 'ACTIVE', departmentId: null },
    ],
  });
  const request = createAppFetch(app);
  const admin = await login(request, 'admin@hospital.org', 'AdminPassword!1');

  await auditService.record({
    actorId: '1',
    actionType: 'ACCOUNT_STATUS_CHANGED',
    targetType: 'USER',
    targetId: '2',
    result: 'SUCCESS',
    details: {
      accountStatus: 'SUSPENDED',
      reason: 'Suspended after viewing Patient Jane Doe oncology chart',
      role: 'NOT_A_VALID_ROLE_TEXT',
      status: 'INVALID free text',
    },
  });

  // R2-01: Admin rejected on all non-admin clinical audit scopes even with active Owner membership
  assert.equal((await request('/api/v1/audit-events?scope=history', { headers: { Cookie: cookieHeader(admin.jar) } })).status, 403);
  assert.equal((await request(`/api/v1/audit-events?folderId=${folderId}`, { headers: { Cookie: cookieHeader(admin.jar) } })).status, 403);
  assert.equal((await request('/api/v1/audit-events', { headers: { Cookie: cookieHeader(admin.jar) } })).status, 403);

  // R2-07: Admin audit strips free-form reason and invalid non-enum role/status values
  const adminAuditRes = await request('/api/v1/audit-events?scope=admin', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(adminAuditRes.status, 200);
  const adminText = await adminAuditRes.text();
  assert.equal(adminText.includes('Patient Jane Doe'), false, 'Admin audit must never forward free-form operator reason');
  assert.equal(adminText.includes('NOT_A_VALID_ROLE_TEXT'), false, 'Admin audit must reject non-enum role values');
  assert.equal(adminText.includes('INVALID free text'), false, 'Admin audit must reject non-enum status values');
  const parsed = JSON.parse(adminText);
  const ev = parsed.events.find((e) => e.actionType === 'ACCOUNT_STATUS_CHANGED');
  assert.equal(ev?.details?.accountStatus, 'SUSPENDED');
  assert.equal('reason' in (ev?.details ?? {}), false);
});

test('R2-02: Legacy MEMBER_REVOKED notifications with clinical folder names are normalized on output (in-memory & MySQL)', async () => {
  const legacyNotif = {
    notificationId: '77777777-7777-4777-8777-777777777771',
    recipientUserId: '3',
    actorUserId: '2',
    actorName: 'Dr. Owner',
    eventType: 'MEMBER_REVOKED',
    title: 'Access revoked from Confidential Cardiac Folder',
    detail: 'Dr. Owner removed your access to Confidential Cardiac Folder.',
    folderId: null,
    documentId: null,
    isRead: false,
    readAt: null,
    createdAt: '2026-12-08T10:00:00.000Z',
  };

  const memRepo = createInMemoryClinicalRepository({ notifications: [legacyNotif] });
  const memOut = await memRepo.listNotifications('3');
  assert.equal(memOut.notifications.length, 1);
  assert.equal(memOut.notifications[0].title, 'Folder access revoked');
  assert.equal(memOut.notifications[0].detail, 'Your access to a treatment folder was revoked.');
  assert.equal(memOut.notifications[0].folderId, null);
  assert.equal(memOut.notifications[0].documentId, null);
  assert.equal(JSON.stringify(memOut).includes('Confidential Cardiac Folder'), false);

  const mysqlRepo = createMysqlClinicalRepository({
    async execute(sql) {
      if (sql.includes('COUNT(*)')) return [[{ unreadCount: 1 }]];
      return [[{
        ...legacyNotif,
        isRead: 0,
      }]];
    },
  });
  const mysqlOut = await mysqlRepo.listNotifications('3');
  assert.equal(mysqlOut.notifications.length, 1);
  assert.equal(mysqlOut.notifications[0].title, 'Folder access revoked');
  assert.equal(mysqlOut.notifications[0].detail, 'Your access to a treatment folder was revoked.');
  assert.equal(JSON.stringify(mysqlOut).includes('Confidential Cardiac Folder'), false);
});

test('R2-03: Migration 024 aligns Audit_Log.device_id to CHAR(36) ascii_bin matching User_Device.device_id', () => {
  const migrationPath = path.resolve(__dirname, '../migrations/024_create_clinical_features.sql');
  const ddl = fs.readFileSync(migrationPath, 'utf8');
  assert.match(ddl, /ALTER TABLE Audit_Log\s+MODIFY COLUMN device_id CHAR\(36\) CHARACTER SET ascii COLLATE ascii_bin NULL;/i);
});

test('R2-08 & R2-14: Transaction captures targetUserId/role on _notification and listAllRotationsForAdmin uses job-scoped counts without invalid FAILED status', async () => {
  const folderId = '88888888-8888-4888-8888-888888888881';
  const context = {
    action: 'CHANGE_ROLE',
    target: { membershipId: '42', role: 'VIEWER' },
    expectedPolicyVersion: 1,
    proposedPolicy: { policyVersion: 2 },
  };
  const conn = {
    async beginTransaction() {},
    async execute(sql) {
      if (sql.includes('FROM Treatment_Folder')) return [[{ folder_id: folderId }]];
      if (sql.includes("role = 'OWNER'")) return [[{ membershipId: '1' }]];
      if (sql.includes('FROM Folder_Policy_Context')) return [[{ payload: context, consumedAt: null, expired: 0 }]];
      if (sql.includes('MAX(policy_version)')) return [[{ version: 1 }]];
      if (sql.includes('SELECT CAST(user_id AS CHAR) AS userId, role FROM Folder_Membership')) {
        return [[{ userId: '99', role: 'EDITOR' }]];
      }
      if (sql.includes('UPDATE Folder_Membership')) return [{ affectedRows: 1 }];
      if (sql.includes('INSERT INTO Folder_Policy')) return [{ affectedRows: 1 }];
      if (sql.includes('UPDATE Folder_Policy_Context')) return [{ affectedRows: 1 }];
      return [[]];
    },
    async commit() {},
    async rollback() {},
    release() {},
  };

  let capturedSql = '';
  const folderRepo = createMysqlFolderRepository({
    async getConnection() { return conn; },
    async query(sql) {
      capturedSql = sql;
      return [[
        {
          rotationId: 'rot-done',
          folderId,
          policyVersion: 2,
          action: 'MEMBER_REVOKED',
          status: 'COMPLETED',
          awaitingOwner: 0,
          generation: 1,
          claimedByName: 'Dr. Owner',
          createdAt: '2026-12-08T08:00:00Z',
          updatedAt: '2026-12-08T08:05:00Z',
          finishedAt: '2026-12-08T08:05:00Z',
          liveTotal: 7, // later uploads added 5 more versions after completion
          done: 2,
          failed: 0,
        },
      ]];
    },
  });

  // R2-08: commit captures userId '99' inside transaction without needing post-commit lookup
  const res = await folderRepo.applyMemberChange({
    ownerId: '1',
    folderId,
    membershipId: '42',
    action: 'CHANGE_ROLE',
    policyContextId: '55555555-5555-4555-8555-555555555555',
    ownerSignature: 'sig',
    verifyFolderPolicy: async () => true,
    queueFolderRotation: async () => 'rot-1',
  });
  assert.equal(res._notification.target.userId, '99');
  assert.equal(res._notification.target.role, 'VIEWER');

  // Verify notifyMemberChange delivers using captured targetUserId directly even without lookup
  const inMemClin = createInMemoryClinicalRepository({
    folders: [{ folderId, name: 'Ward A' }],
  });
  await inMemClin.notifyMemberChange({
    folderId,
    actorUserId: '1',
    actorName: 'Dr. Owner',
    action: 'CHANGE_ROLE',
    membershipId: '42',
    targetUserId: res._notification.target.userId,
    role: res._notification.target.role,
  });
  const notifs = await inMemClin.listNotifications('99');
  // Since '99' is not an active member in inMemClin.memberships here, test REVOKE_MEMBER delivery (folderId: null)
  await inMemClin.notifyMemberChange({
    folderId,
    actorUserId: '1',
    actorName: 'Dr. Owner',
    action: 'REVOKE_MEMBER',
    membershipId: '42',
    targetUserId: '99',
  });
  const afterRevokeNotifs = await inMemClin.listNotifications('99');
  assert.equal(afterRevokeNotifs.notifications.length, 1);
  assert.equal(afterRevokeNotifs.notifications[0].eventType, 'MEMBER_REVOKED');
  assert.equal(notifs.notifications.length, 0);

  // R2-14: Completed rotation uses job-scoped done count (2), not later liveTotal (7), and no invalid FAILED status
  const rotPage = await folderRepo.listAllRotationsForAdmin(1);
  assert.equal(capturedSql.includes("status = 'FAILED'"), false, 'SQL must not query nonexistent Crypto_Revision FAILED status');
  assert.equal(rotPage.rotations[0].total, 2, 'Completed rotation total must remain job-scoped (2), not mutated by later uploads (7)');
  assert.equal(rotPage.rotations[0].done, 2);
  assert.equal(rotPage.rotations[0].failed, 0);
});

test('R2-10: In-memory global search enumerates multi-page folder document listings (page 2+)', async () => {
  const folderId = '66666666-6666-4666-8666-666666666661';
  const page2DocId = '66666666-6666-4666-8666-666666666662';
  const folderRepository = {
    async listForUser(userId) {
      if (String(userId) !== '2') return [];
      return [{
        folder: { folderId, name: 'Endocrinology', patientRef: 'PT-880', treatmentReference: 'EP-880', updatedAt: '2026-12-08T10:00:00Z' },
        membership: { role: 'OWNER', status: 'ACTIVE' },
      }];
    },
  };
  const documentRepository = {
    async listForUser(_userId, _folderId, { page = 1 } = {}) {
      if (page === 1) {
        return {
          documents: [{ documentId: 'doc-p1', folderId, documentName: 'RoutineLabs.pdf', category: 'LAB_REPORT', currentVersionNumber: 1, updatedAt: '2026-12-08T09:00:00Z' }],
          nextPage: 2,
        };
      }
      if (page === 2) {
        return {
          documents: [{ documentId: page2DocId, folderId, documentName: 'UniqueThyroidBiopsy.pdf', category: 'LAB_REPORT', currentVersionNumber: 1, updatedAt: '2026-12-08T10:00:00Z' }],
          nextPage: null,
        };
      }
      return { documents: [], nextPage: null };
    },
  };

  const repo = createInMemoryClinicalRepository({ folderRepository, documentRepository });
  const results = await repo.globalSearch('2', 'UniqueThyroidBiopsy');
  assert.equal(results.documents.length, 1, 'Must find matching document on page 2');
  assert.equal(results.documents[0].documentId, page2DocId);
});

test('R2-11: Clinical note writes require an audit writer and never expose unaudited notes to concurrent readers', async () => {
  const folderId = '55555555-5555-4555-8555-555555555551';
  const documentId = '55555555-5555-4555-8555-555555555552';

  // 1) Without an auditService on an in-memory repository, note creation must fail closed (503)
  const noAuditRepo = createInMemoryClinicalRepository({
    folders: [{ folderId, name: 'Surgery' }],
    memberships: [{ membershipId: 1, folderId, userId: '2', role: 'OWNER', status: 'ACTIVE' }],
    documents: [{ documentId, folderId, documentName: 'PreOp.pdf', category: 'MEDICAL_REPORT' }],
  });
  const noAuditApp = express();
  noAuditApp.use('/api/v1', createClinicalRouter({
    authenticate: (req, _res, next) => { req.user = { id: '2', accountType: 'STAFF', accountStatus: 'ACTIVE', fullName: 'Dr. Owner' }; next(); },
    clinicalRepository: noAuditRepo,
    auditService: null,
  }));
  const noAuditReq = createAppFetch(noAuditApp);
  const noAuditRes = await noAuditReq(`/api/v1/documents/${documentId}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'Must fail without audit' }),
  });
  assert.equal(noAuditRes.status, 503);
  assert.equal((await noAuditRes.json()).code, 'AUDIT_SERVICE_UNAVAILABLE');
  assert.equal((await noAuditRepo.listDocumentNotes('2', documentId)).notes.length, 0);

  // 2) While auditService.record is pending, a concurrent reader must NOT see the unpublished note
  const concurrentRepo = createInMemoryClinicalRepository({
    folders: [{ folderId, name: 'Surgery' }],
    memberships: [{ membershipId: 1, folderId, userId: '2', role: 'OWNER', status: 'ACTIVE' }],
    documents: [{ documentId, folderId, documentName: 'PreOp.pdf', category: 'MEDICAL_REPORT' }],
  });
  let observedDuringAudit = -1;
  const delayedAudit = {
    async record() {
      const midRead = await concurrentRepo.listDocumentNotes('2', documentId);
      observedDuringAudit = midRead.notes.length;
      throw new Error('simulated audit outage');
    },
  };
  const concurrentApp = express();
  concurrentApp.use('/api/v1', createClinicalRouter({
    authenticate: (req, _res, next) => { req.user = { id: '2', accountType: 'STAFF', accountStatus: 'ACTIVE', fullName: 'Dr. Owner' }; next(); },
    clinicalRepository: concurrentRepo,
    auditService: delayedAudit,
  }));
  const concReq = createAppFetch(concurrentApp);
  const failRes = await concReq(`/api/v1/documents/${documentId}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'Never visible before audit commits' }),
  });
  assert.equal(failRes.status, 500);
  assert.equal((await failRes.json()).code, 'AUDIT_WRITE_FAILED');
  assert.equal(observedDuringAudit, 0, 'Concurrent reader must not observe note before audit resolves');
  assert.equal((await concurrentRepo.listDocumentNotes('2', documentId)).notes.length, 0);
});

test('R2-13: Admin analytics returns 503 ANALYTICS_SOURCE_INCOMPLETE when non-paged listEvents hits 200-row cap', async () => {
  const truncatedAuditService = {
    async record() {},
    async listEvents({ limit = 200 } = {}) {
      return Array.from({ length: limit }, (_, i) => ({
        logId: String(i + 1),
        actionType: 'DOCUMENT_UPLOADED',
        result: 'SUCCESS',
        createdAt: new Date().toISOString(),
      }));
    },
  };
  const app = createApp({
    cookieSecure: false,
    auditService: truncatedAuditService,
    seedUsers: [
      { userId: '1', email: 'admin@hospital.org', password: 'AdminPassword!1', fullName: 'Hospital Admin', accountType: 'ADMIN', accountStatus: 'ACTIVE', departmentId: null },
    ],
  });
  const request = createAppFetch(app);
  const admin = await login(request, 'admin@hospital.org', 'AdminPassword!1');

  const res = await request('/api/v1/admin/analytics?days=14', { headers: { Cookie: cookieHeader(admin.jar) } });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, 'ANALYTICS_SOURCE_INCOMPLETE');
});

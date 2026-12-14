import assert from 'node:assert/strict';
import { request } from '../src/api/client.js';
import { api } from '../src/api/endpoints.js';

// Exercise the mock HTTP contract without any UI guards or client-side role helpers.
export async function checkKmdmMock(ok) {
  const forbidden = (promise) => assert.rejects(promise, { status: 403, code: 'FORBIDDEN' });
  const { user } = await api.login('riley@hospital.org', 'x');
  const plain = await request('GET', '/folders');
  const folders = await api.listFolders();
  for (const [folderId, role, write, own] of [
    ['f-481', 'OWNER', true, true],
    ['f-472', 'EDITOR', true, false],
    ['f-439', 'VIEWER', false, false],
  ]) {
    const { capabilities, ...folder } = await api.getFolder(folderId);
    assert.equal(folder.role, role);
    assert.deepEqual(folder, await request('GET', '/folders/' + folderId));
    assert.deepEqual(capabilities, folders.find((f) => f.folderId === folderId).capabilities);
    assert.deepEqual(capabilities, {
      canOpenDocument: true, canUpload: write, canUploadVersion: write,
      canEditDocument: write, canEditFolder: write, canAddNote: write,
      canDeleteDocument: own, canDeleteFolder: own, canAddMember: own,
      canManageMembers: own, canViewFolderActivity: own,
      canPrepareRotation: write, canCommitRotation: own,
    });
    const current = await api.getCurrentKeySession(folderId);
    assert.equal(current.folderId, folderId);
    if (own) assert.deepEqual((await api.listKeySessions(folderId))[0], current);
    else await forbidden(api.listKeySessions(folderId));
  }
  assert.deepEqual(folders.map(({ capabilities, ...folder }) => folder), plain);
  ok(plain.every((folder) => !Object.hasOwn(folder, 'capabilities')),
    'KMDM mock returns role capabilities and current sessions to members, history only to Owner');

  const [lab] = await api.listFolderDocuments('f-439');
  const { notes: [labNote] } = await api.listDocumentNotes(lab.documentId);
  await forbidden(api.deleteDocumentNote(lab.documentId, labNote.noteId));
  await forbidden(api.createUploadContext('f-439', {
    purpose: 'NEW_DOCUMENT', role: 'OWNER', capabilities: { canUpload: true },
  }));
  await forbidden(api.uploadDocument('f-439', new FormData()));
  await forbidden(api.createDocumentVersion(lab.documentId, new FormData()));
  await forbidden(api.updateFolder('f-439', { name: 'Blocked change' }));
  await forbidden(api.listAuditEvents({ folderId: 'f-439' }));
  ok(labNote.canDelete === false && (await api.getFolder('f-439')).name !== 'Blocked change',
    'Viewer can read but direct API calls cannot upload, edit, delete notes or read folder activity');

  const [{ documentId }] = await api.listFolderDocuments('f-472');
  await forbidden(api.deleteDocument(documentId));
  await forbidden(api.deleteFolder('f-472'));
  await forbidden(api.createPolicyContext('f-472', { action: 'ADD_MEMBER', targetUserId: 'u-sam', role: 'VIEWER' }));
  await forbidden(api.listAuditEvents({ folderId: 'f-472' }));
  const job = await api.getRotation('rot-seed-398'); // Riley is also an Editor in this folder.
  await forbidden(api.commitRotation(job.rotationId, {}));
  await forbidden(api.retryRotation(job.rotationId));
  const ownNote = await api.createDocumentNote(documentId, 'Editor draft');
  await api.deleteDocumentNote(documentId, ownNote.noteId);
  const otherNote = await api.createDocumentNote(documentId, 'Editor follow-up');
  ok(ownNote.canDelete === true && otherNote.canDelete === true,
    'Editor controls own notes but cannot delete documents or folders, manage members, audit or commit rotations');

  await api.logout();
  const { user: owner } = await api.login('alex@hospital.org', 'x');
  const { notes } = await api.listDocumentNotes(documentId);
  assert.equal(notes.some((note) => note.noteId === ownNote.noteId), false);
  assert.equal(notes.find((note) => note.noteId === otherNote.noteId)?.canDelete, true);
  await api.deleteDocumentNote(documentId, otherNote.noteId);
  const activity = await api.listAuditEvents({ folderId: 'f-472' });
  assert.ok(activity.every((e) => e.folderId === 'f-472'));
  assert.ok(activity.some((e) => e.actorUserId === user.userId && e.targetId === otherNote.noteId));
  assert.ok(activity.some((e) => e.type === 'DOCUMENT_NOTE_DELETED' && e.targetId === otherNote.noteId));
  const personal = await api.listAuditEvents({});
  await api.logout();
  ok(personal.length > 0 && personal.every((e) => e.actorUserId === owner.userId),
    'Owner can delete an Editor note and see its folder activity while personal audit stays separate');
}

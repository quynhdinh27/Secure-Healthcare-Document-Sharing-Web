import assert from 'node:assert/strict';
import { api } from '../src/api/endpoints.js';
import { demoNames } from '../src/utils/demoNames.js';

function snapshot(edit) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('medshare-mock', 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('s', edit ? 'readwrite' : 'readonly');
      const store = tx.objectStore('s');
      const request = store.get('state');
      if (edit) request.onsuccess = () => {
        edit(request.result);
        store.put(request.result, 'state');
      };
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

// Exercise an existing browser profile after uploads, rotations and password resets.
export async function checkDemoNamesMigration(ok) {
  const user = (s, alias) => s.users.find((u) => u.userId === 'u-' + alias);
  const previous = 'Dr. Riley Morgan';
  const custom = 'Đỗ Kim Anh';
  const before = await snapshot((s) => {
    delete s.demoNamesVersion;
    user(s, 'riley').name = previous;
    user(s, 'jamie').name = custom;
    user(s, 'admin').name = 'Hospital Administrator';
    const doc = s.docs.find((d) => d.title === 'Discharge summary.pdf');
    doc.uploadedByName = previous;
    s.versions.find((v) => v.versionId === doc.currentVersionId).createdByName = previous;
    s.notes.push({ authorId: 'u-riley', authorName: previous, body: previous });
    s.notifications.push({ actorUserId: 'u-riley', actorName: previous, detail: previous + ' granted Editor access.' });
    s.events.push({ actorUserId: 'u-riley', actorName: previous, type: 'FOLDER_CREATED', itemName: previous });
    s.adminEvents.push({ actorName: 'Hospital Administrator', targetId: 'u-riley', targetName: previous });
    s.rotations.find((r) => r.rotationId === 'rot-seed-481').committedByName = previous;
  });
  const signedIn = await api.getCurrentUser();
  const after = await snapshot();
  const doc = after.docs.find((d) => d.title === 'Discharge summary.pdf');
  const name = demoNames.riley;
  ok(signedIn.user.userId === 'u-alex' && before.v === 8 && after.epoch === before.epoch
    && user(after, 'riley').name === name && user(after, 'admin').name === demoNames.admin
    && user(after, 'jamie').name === custom && user(after, 'jamie').status === 'INACTIVE',
    'Existing v8 profiles adopt shared names without resetting sessions, account status or edited names');
  ok(doc.uploadedByName === name && after.versions.find((v) => v.versionId === doc.currentVersionId).createdByName === name
    && after.notes.at(-1).authorName === name && after.notes.at(-1).body === previous
    && after.notifications.at(-1).detail === name + ' granted Editor access.'
    && after.events.at(-1).actorName === name && after.events.at(-1).itemName === previous
    && after.adminEvents.at(-1).actorName === demoNames.admin && after.adminEvents.at(-1).targetName === name
    && after.rotations.find((r) => r.rotationId === 'rot-seed-481').committedByName === name,
    'Display snapshots migrate across mock records while user-entered folder names and note bodies stay intact');
  for (const field of ['keys', 'backups', 'members', 'folders', 'passwordResets']) {
    assert.deepEqual(after[field], before[field], field + ' changed during the mock display-name migration');
  }
  const search = await api.searchStaff('do kim anh');
  ok(search.length === 0, 'The directory still excludes inactive staff after renaming');
}

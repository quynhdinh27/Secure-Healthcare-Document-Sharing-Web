import 'fake-indexeddb/auto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server.browser';
import { EditMeta } from '../src/pages/DocumentDetails.jsx';
import { resolveHisHandoffView } from '../src/pages/Folders.jsx';
import { ConfirmUnverifiedDownload, FileVerification } from '../src/components/FileVerification.jsx';
import { formatSizeDelta, resolveCompareViewerOutcome } from '../src/pages/CompareVersions.jsx';
const store = new Map();
globalThis.sessionStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
import { api } from '../src/api/endpoints.js';
import { nFolder, nRotation, nUser } from '../src/api/normalize.js';
import { canRemoveNote, getFolderCapabilities } from '../src/utils/permissions.js';
import { UploadButton } from '../src/pages/FolderDetail.jsx';
import { checkDocumentBinding, checkEnvelopeRejection } from './recipient-contract.mjs';
import { checkKmdmMock } from './kmdm-mock.mjs';
import { checkRejectedRotation } from './reject-rotation.mjs';
import * as V from '../src/services/vault.js';
import * as D from '../src/services/documents.js';
import * as ROT from '../src/services/rotation.js';
import { signFolderPolicy, signInitialFolderPolicy, loadLocalKey, removeLocalKey } from '../src/crypto/index.js';
import { LEGACY_BACKUP } from '../src/crypto/keys/backup.js';
import { ROTATION_SOURCE_KEY } from '../src/crypto/keys/storage.js';
import { rememberDeletion } from '../src/components/FolderDeletionProgress.jsx';
import { checkDemoNamesMigration } from './demo-names.mjs';
import { demoNames } from '../src/utils/demoNames.js';
import { checkSessionKeys } from './session-keys.mjs';
import { checkPasswordRecovery } from './password-recovery.mjs';
import { checkReadableText } from './readable-text.mjs';
const { openVersion } = D;

let n = 0; const ok = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } console.log(`ok ${String(++n).padStart(2)}  ${m}`); };
const rejects = async (p, re, m) => { try { await p; } catch (e) { ok(re.test(`${e.code} ${e.message}`), `${m} → ${e.code ?? e.message}`); return; } ok(false, m + ' (did not throw)'); };
const login = async (email, password = 'x') => {
  await api.logout().catch(() => {});
  const { user } = await api.login(email, password);
  // Stand in for the two actors explicitly unlocking their test backups.
  if (['u-riley', 'u-alex'].includes(user.userId)) {
    for (const key of (await V.loadKeys()).filter(k => k.status === 'ACTIVE')) {
      await V.restoreKey(user.userId, key, PASS);
    }
  }
  return user;
};
const mkFile = (txt, name) => new File([new TextEncoder().encode(txt)], name, { type: 'application/pdf' });
const text = async (o) => new TextDecoder().decode(await o.blob.arrayBuffer());
const PASS = 'correct horse battery';

const edit = renderToStaticMarkup(createElement(EditMeta, {
  doc: { id: 'example', title: 'Referral letter', category: 'OTHER' },
  onClose() {},
  onDone() {},
}));
ok(edit.includes('role="dialog"') && edit.includes('Edit title and category')
  && edit.includes('value="Referral letter"') && edit.includes('<select'), 'Edit title & category renders its dialog with the current document fields');
const invalidTitle = renderToStaticMarkup(createElement(EditMeta, {
  doc: { id: 'example', title: 'a'.repeat(256), category: 'OTHER' },
  onClose() {},
  onDone() {},
}));
ok(invalidTitle.includes('role="alert">Use 255 characters or fewer') && invalidTitle.includes('aria-invalid="true"'),
  'Edit title & category flags an overlong title inside the dialog');

for (const [state, warning] of [
  ['partial', 'Verification incomplete'],
  ['legacy', 'Older file · limited verification'],
]) {
  let saved = false;
  const dialog = renderToStaticMarkup(createElement(ConfirmUnverifiedDownload, {
    result: { [state]: true, confirmSave() { saved = true; } },
    onClose() {},
  }));
  ok(dialog.includes('role="dialog"') && dialog.includes(warning) && dialog.includes('Save anyway') && !saved,
    `${state} verification renders an explicit save confirmation`);
}

await checkKmdmMock(ok);

/* --- riley: keys + folder + uploads --- */
let riley = await login('riley@hospital.org');
const staffMatches = await api.searchStaff('NGUYEN MINH ANH');
ok(staffMatches.length === 1 && staffMatches[0].userId === riley.userId
  && staffMatches[0].name === demoNames.riley && riley.name === demoNames.riley,
  'Staff lookup matches Vietnamese display names without accents and preserves login IDs');
let setupActive = true;
await V.setupKeys(riley.userId, PASS, (step) => {
  if (step === 'Creating encryption key…') setupActive = false;
}, () => setupActive);
const interrupted = await V.keyOverview(riley.userId);
ok(interrupted.SIGN?.status === 'ACTIVE' && !interrupted.ENC, 'setup interrupted after activation of the signing key');
await rejects(V.setupKeys(riley.userId, 'a different recovery passphrase'), /passphrase you chose for your first key/,
  'resuming setup requires the passphrase for the active signing key');
ok(!(await V.keyOverview(riley.userId)).ENC, 'mismatched recovery passphrase does not enroll the missing key');
await V.setupKeys(riley.userId, PASS);
let ov = await V.keyOverview(riley.userId);
ok(ov.ENC?.status === 'ACTIVE' && ov.SIGN?.status === 'ACTIVE' && ov.ENC.onDevice, 'riley: 2 key pairs ACTIVE, private keys on device');
await Promise.all([ov.SIGN, ov.ENC].map((key) => removeLocalKey(riley.userId, key.id)));
ok((await V.deviceKeyReadiness(riley.userId)).status === 'MISSING_LOCAL', 'simulated new browser requires key recovery');
await V.restoreKey(riley.userId, ov.SIGN, PASS);
await V.restoreKey(riley.userId, ov.ENC, PASS);
ok((await V.deviceKeyReadiness(riley.userId)).status === 'READY', 'the same first passphrase restores both keys after resumed setup');
const oldEncId = ov.ENC.id;

const folderId = crypto.randomUUID();
{
  const keys = await V.loadKeys(); const signer = await V.loadSigner(riley.userId, keys);
  const policy = { policyVersion: '1', members: [{ userId: riley.userId, role: 'OWNER', encryptionKeyId: V.activeKey(keys, 'ENC').id }] };
  await api.createFolder({ folderId, name: 'E2E folder', signedInitialPolicy: await signInitialFolderPolicy({ folderId, policy, signer }) });
}
ok((await api.getFolder(folderId)).role === 'OWNER', 'folder created with signed initial policy');
const a = await D.uploadNewDocument({ folderId, title: 'A', category: 'Other', file: mkFile('alpha v1', 'a.pdf'), userId: riley.userId });
const b = await D.uploadNewDocument({ folderId, title: 'B', category: 'Other', file: mkFile('bravo v1', 'b.pdf'), userId: riley.userId });
let da = await api.getDocument(a.documentId);
await D.uploadNewVersion({ folderId, documentId: a.documentId, baseVersionId: da.currentVersionId, file: mkFile('alpha v2', 'a.pdf'), userId: riley.userId });
da = await api.getDocument(a.documentId);
let opened = await openVersion({ versionId: da.currentVersionId, userId: riley.userId });
ok(await text(opened) === 'alpha v2' && opened.metadata.fileName === 'a.pdf' && opened.integrity.ok, 'riley opens A v2 (signature + policy proof + hash verified; metadata decrypted)');
const srvDocs = await api.listFolderDocuments(folderId);
ok(!JSON.stringify(srvDocs).includes('a.pdf'), 'server-visible metadata does not contain the file name');

/* --- alex joins: keys → add member → rotation --- */
const alex = await login('alex@hospital.org');
await V.setupKeys(alex.userId, PASS);
riley = await login('riley@hospital.org');
{
  const signer = await V.loadSigner(riley.userId);
  const ctx = await api.createPolicyContext(folderId, { action: 'ADD_MEMBER', targetUserId: alex.userId, role: 'EDITOR' });
  const signedPolicy = await signFolderPolicy({ context: ctx, signer });
  const r = await api.addFolderMember(folderId, { contextId: ctx.contextId, signedPolicy, userId: alex.userId, role: 'EDITOR' });
  ok(!!r.rotationId, 'riley adds alex (signed policy) → rotation job created');
}
ok((await api.getCurrentKeySession(folderId)).state === 'WAITING_FOR_CLIENT', 'folder key session is WAITING_FOR_CLIENT');
await rejects(openVersion({ versionId: da.currentVersionId, userId: riley.userId }), /KEY_SESSION_ROTATING/, 'opening documents is blocked while keys are changing');
let job = (await api.listRotations()).find((j) => j.folderId === folderId);
ok(job.total === 3 && job.canClaim, 'job covers 3 document versions; riley can claim');
await rejects(ROT.commitRotationAsOwner({ rotationId: job.rotationId, userId: riley.userId }),
  /not available for confirmation|no longer available for confirmation/, 'An Owner cannot sign the rotation before KMDM permits commit');
await checkEnvelopeRejection({
  ok, route: 'submitRotationItemResult',
  execute: () => ROT.runRotation({ rotationId: job.rotationId, userId: riley.userId }),
});
job = (await api.listRotations()).find((j) => j.rotationId === job.rotationId);
ok(job.status === 'WAITING_FOR_OWNER' && job.done === 3, 'executor staged 3/3 → WAITING_FOR_OWNER');
await checkRejectedRotation({ ok, rotationId: job.rotationId, userId: riley.userId, login });
await ROT.commitRotationAsOwner({ rotationId: job.rotationId, userId: riley.userId });
ok((await api.getRotation(job.rotationId)).status === 'COMPLETED', 'Owner verified staged items + signed commit → COMPLETED');
const alex2 = await login('alex@hospital.org');
ok(await text(await openVersion({ versionId: da.currentVersionId, userId: alex2.userId })) === 'alpha v2', 'alex (new member) can now open A v2');
riley = await login('riley@hospital.org');
ok(await text(await openVersion({ versionId: da.currentVersionId, userId: riley.userId })) === 'alpha v2', 'riley still opens A v2 on the rotated revision');

/* --- compromise --- */
const soleFolder = crypto.randomUUID();
const soleSigner = await V.loadSigner(riley.userId);
const solePolicy = { policyVersion: '1', members: [{ userId: riley.userId, role: 'OWNER', encryptionKeyId: oldEncId }] };
await api.createFolder({ folderId: soleFolder, name: 'Sole owner record', signedInitialPolicy: await signInitialFolderPolicy({ folderId: soleFolder, policy: solePolicy, signer: soleSigner }) });
const soleDoc = await D.uploadNewDocument({ folderId: soleFolder, title: 'Owner consult', category: 'Other', file: mkFile('sole owner report', 'consult.pdf'), userId: riley.userId });
await checkDocumentBinding({ folderId, otherFolder: soleFolder, document: da, otherDocumentId: b.documentId, userId: riley.userId, ok });
await checkEnvelopeRejection({
  ok, route: 'uploadDocument',
  execute: async () => {
    const uploaded = await D.uploadNewDocument({ folderId, title: 'Recipient check', category: 'Other', file: mkFile('payload', 'check.pdf'), userId: riley.userId });
    await api.deleteDocument(uploaded.documentId);
  },
});
const initialSoleSession = await api.getCurrentKeySession(soleFolder);
await api.reportKeyCompromise(oldEncId, { reason: 'USER_REPORTED' });
await rejects(api.getCurrentUser(), /UNAUTHENTICATED/, 'reporting a compromise closes the Demo session');
await removeLocalKey(riley.userId, oldEncId);
riley = await login('riley@hospital.org');
await rejects(openVersion({ versionId: da.currentVersionId, userId: riley.userId }), /KEY_SESSION_ROTATING/, 'after re-login: STILL cannot open documents with the old key');
const soleWaiting = await api.listKeySessions(soleFolder);
ok(soleWaiting[0].status === 'WAITING_FOR_KEY' && soleWaiting.at(-1).sessionId === initialSoleSession.sessionId,
  'policy 1 keeps its initial key session while a compromise rotation is waiting');
ov = await V.keyOverview(riley.userId);
const oldSource = ov.history.find((key) => key.id === oldEncId);
ok(!ov.ENC && oldSource?.status === 'COMPROMISED' && oldSource.neededForRotation && !oldSource.onDevice,
  'the compromised source key is recoverable on a browser that lacks it');
job = (await api.listRotations()).find((j) => j.reason === 'KEY_COMPROMISE' && j.folderId === folderId);
ok(job.status === 'WAITING_FOR_KEY', 'compromise rotation job WAITING_FOR_KEY (until new key)');
ok(!job.canClaim, 'cannot run rotation before a new key exists');
await V.setupKeys(riley.userId, PASS);
ov = await V.keyOverview(riley.userId);
ok(ov.ENC.status === 'ACTIVE' && ov.ENC.id !== oldEncId, 'new key pair created after compromise');
await V.restoreKey(riley.userId, oldSource, PASS);
ok(!(await loadLocalKey(riley.userId, oldEncId)) && !!(await loadLocalKey(riley.userId, oldEncId, ROTATION_SOURCE_KEY)),
  'the restored historical key is available only as a rotation source');
job = (await api.listRotations()).find((j) => j.rotationId === job.rotationId);
ok(job.status === 'WAITING_FOR_CLIENT' && job.canClaim, 'job unlocks → WAITING_FOR_CLIENT after new key activation');
await ROT.runRotation({ rotationId: job.rotationId, userId: riley.userId });
await ROT.commitRotationAsOwner({ rotationId: job.rotationId, userId: riley.userId });
const done = await api.getRotation(job.rotationId);
ok(done.status === 'COMPLETED' && done.items.length === 3 && done.items.every((i) => i.status === 'COMMITTED'), 'compromise rotation: 3/3 items COMMITTED');
ok(!!(await loadLocalKey(riley.userId, oldEncId, ROTATION_SOURCE_KEY)), 'source key remains while a second folder still needs it');
const soleJob = (await api.listRotations()).find((rotation) => rotation.folderId === soleFolder);
await ROT.runRotation({ rotationId: soleJob.rotationId, userId: riley.userId });
await ROT.commitRotationAsOwner({ rotationId: soleJob.rotationId, userId: riley.userId });
ok(await text(await openVersion({ versionId: soleDoc.versionId, userId: riley.userId })) === 'sole owner report',
  'the sole owner decrypts the document with the replacement key after rotating from backup');
ok((await api.listKeySessions(soleFolder)).at(-1).sessionId === initialSoleSession.sessionId,
  'policy 1 preserves the initial session after rotation completes');
ok(await text(await openVersion({ versionId: da.currentVersionId, userId: riley.userId })) === 'alpha v2', 'riley opens A v2 again with the NEW key');
const alex3 = await login('alex@hospital.org');
ok(await text(await openVersion({ versionId: da.currentVersionId, userId: alex3.userId })) === 'alpha v2', 'alex unaffected');
riley = await login('riley@hospital.org');
ok(!(await loadLocalKey(riley.userId, oldEncId)) && !(await loadLocalKey(riley.userId, oldEncId, ROTATION_SOURCE_KEY)),
  'compromised private key purged from this device after all jobs finished');

/* --- audit log: chỉ hoạt động của CHÍNH user, chỉ tài liệu/folder/quyền --- */
const mine = await api.listAuditEvents();
ok(mine.length > 0 && mine.every((e) => e.actorUserId === riley.userId), 'audit log returns only the signed-in user’s own activity');
ok(mine.every((e) => /^(DOCUMENT_|FOLDER_|MEMBER_)/.test(e.type)), 'audit log has NO key or rotation events');
const types = (await api.listAuditEvents({ folderId })).map((e) => e.type);
for (const t of ['MEMBER_ADDED', 'DOCUMENT_UPLOADED', 'DOCUMENT_VERSION_ADDED', 'DOCUMENT_DOWNLOADED']) ok(types.includes(t), `audit log has ${t}`);
const alexAudit = await login('alex@hospital.org').then(() => api.listAuditEvents());
ok(alexAudit.length > 0 && alexAudit.every((e) => e.actorName === demoNames.alex), 'alex’s audit log does not show riley’s activity (and vice-versa)');
riley = await login('riley@hospital.org');

/* --- key rotation log --- */
const keyEv = (await api.listAuditEvents({ category: 'KEY' })).map((e) => e.type);
ok(keyEv.includes('KEY_COMPROMISE_REPORTED') && keyEv.includes('KEY_REGISTERED'), 'key log has KEY_COMPROMISE_REPORTED + KEY_REGISTERED');
ok((await api.listRotations()).filter((j) => j.folderId === folderId && j.status === 'COMPLETED').length === 2, 'rotation log: 2 completed jobs (member added, key compromise)');

/* --- revoke: LUÔN đổi DEK của tất cả document + cấp lại envelope cho người còn lại --- */
const revoke = async (fid, userId) => {
  const signer = await V.loadSigner((await api.getCurrentUser()).user.userId);
  const m = (await api.listFolderMembers(fid)).find((x) => x.userId === userId);
  const ctx = await api.createPolicyContext(fid, { action: 'REVOKE_MEMBER', membershipId: m.membershipId });
  await api.revokeFolderMember(fid, m.membershipId, { contextId: ctx.contextId, signedPolicy: await signFolderPolicy({ context: ctx, signer }) });
};
await revoke(folderId, alex.userId);
let rj = (await api.listRotations()).find((j) => j.folderId === folderId && j.reason === 'MEMBER_REVOKED');
ok(rj.total === 3 && rj.canClaim && rj.status === 'WAITING_FOR_CLIENT', 'revoke → rotation job covers ALL 3 document versions');
await ROT.runRotation({ rotationId: rj.rotationId, userId: riley.userId });
await ROT.commitRotationAsOwner({ rotationId: rj.rotationId, userId: riley.userId });
const rd = await api.getRotation(rj.rotationId);
ok(rd.status === 'COMPLETED' && rd.items.length === 3 && rd.items.every((i) => i.status === 'COMMITTED'), 'revoke rotation: 3/3 versions re-encrypted with new DEKs');
ok(rd.recipientNames.length === 1 && rd.recipientNames[0] === demoNames.riley, 'new envelopes issued only to remaining members (revoked member excluded)');
ok(await text(await openVersion({ versionId: da.currentVersionId, userId: riley.userId })) === 'alpha v2', 'riley still opens A v2 after revoke-rotation');
await login('alex@hospital.org');
await rejects(openVersion({ versionId: da.currentVersionId, userId: alex.userId }), /NOT_FOUND|FORBIDDEN|NO_ENVELOPE/, 'revoked alex can no longer open the document');

/* --- folder chỉ có dữ liệu mẫu chưa mã hoá: vẫn có job, server tự hoàn tất --- */
await revoke('f-472', 'u-riley'); // alex là Owner của f-472
let sj = (await api.listRotations()).find((j) => j.folderId === 'f-472' && j.reason === 'MEMBER_REVOKED');
ok(sj.status === 'COMPLETED' && sj.total === 1 && sj.done === 1, 'sample-only folder: revoke still creates a job (1/1), completed by System');
ok((await api.getRotation(sj.rotationId)).items[0].sample === true && (await api.getCurrentKeySession('f-472')).state === 'READY', 'sample item flagged; folder session READY');

/* --- folder rỗng: add/revoke vẫn tạo job (0/0) --- */
riley = await login('riley@hospital.org');
const f2 = crypto.randomUUID();
{
  const keys = await V.loadKeys(); const signer = await V.loadSigner(riley.userId, keys);
  await api.createFolder({ folderId: f2, name: 'Empty', signedInitialPolicy: await signInitialFolderPolicy({ folderId: f2, policy: { policyVersion: '1', members: [{ userId: riley.userId, role: 'OWNER', encryptionKeyId: V.activeKey(keys, 'ENC').id }] }, signer }) });
  const ctx = await api.createPolicyContext(f2, { action: 'ADD_MEMBER', targetUserId: alex.userId, role: 'VIEWER' });
  await api.addFolderMember(f2, { contextId: ctx.contextId, signedPolicy: await signFolderPolicy({ context: ctx, signer }), userId: alex.userId, role: 'VIEWER' });
}
await revoke(f2, alex.userId);
const ej = (await api.listRotations()).filter((j) => j.folderId === f2);
ok(ej.length === 2 && ej.every((j) => j.status === 'COMPLETED' && j.total === 0), 'empty folder: member added + revoked → 2 completed jobs (0/0), nothing "not needed"');

let sameRoute = true;
const guardedDeletion = api.deleteFolder(f2, { isActive: () => sameRoute });
sameRoute = false;
await rejects(guardedDeletion, /aborted/, 'folder deletion is cancelled before dispatch when the route changes');
ok((await api.getFolder(f2)).folderId === f2, 'cancelled deletion leaves the folder intact');

const deletes = await Promise.all([api.deleteFolder(f2), api.deleteFolder(soleFolder)]);
rememberDeletion(riley.userId, { operationId: deletes[0].operationId, folderName: 'Empty' });
rememberDeletion(riley.userId, { operationId: deletes[1].operationId, folderName: 'Sole owner record' });
ok(JSON.parse(sessionStorage.getItem(`medshare.folderDeletion.${riley.userId}`)).length === 2,
  'the browser tracks both folder deletion operations');
await new Promise((resolve) => setTimeout(resolve, 2600));
const persisted = await new Promise((resolve, reject) => {
  const connection = indexedDB.open('medshare-mock', 1);
  connection.onerror = () => reject(connection.error);
  connection.onsuccess = () => {
    const db = connection.result;
    const query = db.transaction('s').objectStore('s').get('state');
    query.onerror = () => { db.close(); reject(query.error); };
    query.onsuccess = () => { db.close(); resolve(query.result); };
  };
});
ok(deletes.every(({ operationId }) => persisted.operations[operationId].status === 'COMPLETED')
  && !persisted.docs.some(({ documentId }) => documentId === soleDoc.documentId),
  'Demo deletes both folders and their stored ciphertext without polling either operation');

const demoAdmin = await login('admin@hospital.org');
const adminResults = await api.listAdminUsers({ query: 'vo thi bich ngoc' });
const seededUsers = await api.listAdminUsers();
ok(adminResults.length === 1 && adminResults[0].name === demoNames.sam && demoAdmin.name === demoNames.admin
  && ['riley', 'alex', 'jamie', 'sam'].every((alias) =>
    seededUsers.some((u) => u.userId === `u-${alias}` && u.email === `${alias}@hospital.org` && u.name === demoNames[alias])),
  'Admin lookup uses the shared names, including inactive staff, and accepts unaccented input');
const newAdmin = await api.createAdminUser({ name: 'Demo Administrator', email: 'new-admin@hospital.org', accountType: 'ADMIN' });
ok((await api.listAdminUsersPage()).items.some((user) => user.userId === newAdmin.userId && nUser(user).isAdmin),
  'mock account creation persists the Hospital Administrator account type');
ok(nUser(await login(newAdmin.email)).isAdmin && (await api.listAdminUsersPage()).items.length > 0,
  'a newly created mock Hospital Administrator can sign in and use the admin API');

{
  const handoff = { hisPatient: 'PT-88412', hisEpisode: 'EP-2048', hisName: 'Coronary angiography consult', hisSource: 'EMR' };
  const otherPatient = { id: 'f-other', name: 'Other patient', patientRef: 'PT-99999', treatmentRef: 'EP-2048' };
  const nameMention = { id: 'f-note', name: 'Follow-up note for EP-2048', patientRef: 'PT-11111', treatmentRef: 'EP-3000' };
  const exactOne = { id: 'f-exact-1', name: 'Exact 1', patientRef: 'PT-88412', treatmentRef: 'EP-2048' };
  const exactTwo = { id: 'f-exact-2', name: 'Exact 2', patientRef: 'PT-88412', treatmentRef: 'EP-2048' };
  const legacyBlank = { id: 'f-legacy', name: 'Legacy episode', patientRef: '', treatmentRef: 'EP-2048' };

  const uniqueView = resolveHisHandoffView([otherPatient, nameMention, exactOne], handoff);
  ok(uniqueView.matchedFolder?.id === 'f-exact-1' && !uniqueView.ambiguous && !uniqueView.canCreate,
    'HIS handoff auto-opens unique exact (patientRef, treatmentRef) match even when other patients share the episode code');

  const ambigExact = resolveHisHandoffView([otherPatient, nameMention, legacyBlank, exactOne, exactTwo], handoff);
  ok(ambigExact.ambiguous && !ambigExact.matchedFolder
    && ambigExact.candidates.map((f) => f.id).join(',') === 'f-exact-1,f-exact-2',
    'ambiguous HIS handoff scopes candidates strictly to the patient episode and excludes other patients and name-substring matches');

  const ambigLegacy = resolveHisHandoffView([otherPatient, nameMention, legacyBlank, exactOne], handoff);
  ok(ambigLegacy.ambiguous && !ambigLegacy.matchedFolder
    && ambigLegacy.candidates.map((f) => f.id).join(',') === 'f-legacy,f-exact-1',
    'HIS handoff pauses for clinician choice when an unattributed legacy folder shares the episode code, still excluding other patients');

  const createOnly = resolveHisHandoffView([otherPatient, nameMention], handoff);
  ok(createOnly.canCreate && !createOnly.ambiguous && createOnly.candidates.length === 0,
    'HIS handoff opens create-folder flow when only another patient has a folder with the same episode code');
}

{
  // Verify state-backed HIS handoff (from SecurityKeys "Continue HIS episode handoff") preserves handoffScoped across role-filter updates
  const { createMemoryRouter } = await import('react-router-dom');
  const handoff = { hisPatient: 'PT-88412', hisEpisode: 'EP-2048', hisName: 'Coronary angiography consult', hisSource: 'EMR' };
  const router = createMemoryRouter([{ path: '/folders', element: null }], {
    initialEntries: [{ pathname: '/folders', state: { hisHandoff: handoff } }],
  });
  const initialKey = router.state.location.key;
  const initialParams = new URLSearchParams(router.state.location.search);
  const { readHisHandoff } = await import('../src/components/HospitalSuite.jsx');
  const initialHandoff = readHisHandoff(initialParams, router.state.location.state);
  const handoffKey = initialHandoff ? (router.state.location.state?.handoffSessionKey ?? initialKey) : null;
  await router.navigate(
    { pathname: '/folders', search: '?role=OWNER' },
    { replace: true, state: { ...(router.state.location.state || {}), handoffSessionKey: handoffKey } },
  );
  const afterRoleParams = new URLSearchParams(router.state.location.search);
  const afterRoleHandoff = readHisHandoff(afterRoleParams, router.state.location.state);
  const afterRoleKey = afterRoleHandoff ? (router.state.location.state?.handoffSessionKey ?? router.state.location.key) : null;
  ok(Boolean(afterRoleHandoff) && afterRoleKey === handoffKey && afterRoleParams.get('role') === 'OWNER',
    'post-SecurityKeys state-backed HIS handoff retains handoff scope and session key when filtering by role');

  const { HOSPITAL_EPISODES, episodePath, toHandoffPayload } = await import('../src/components/HospitalSuite.jsx');
  const allFourMatched = HOSPITAL_EPISODES.every((ep) => {
    const urlParams = new URLSearchParams(episodePath(ep).split('?')[1]);
    const fromUrl = readHisHandoff(urlParams, null);
    const fromState = readHisHandoff(new URLSearchParams(), { hisHandoff: toHandoffPayload(ep) });
    return fromUrl?.hisEpisode === ep.hisEpisode && fromUrl?.hisPatient === ep.hisPatient
      && fromState?.hisEpisode === ep.hisEpisode && fromState?.hisPatient === ep.hisPatient;
  });
  ok(HOSPITAL_EPISODES.length === 4 && allFourMatched,
    'MedCore HIS allowlist preserves all 4 clinical handoff sources (EMR, LIS, PACS, OPD) via both URL query and router state');

  const { safeRedirectTarget } = await import('../src/pages/Login.jsx');
  globalThis.window = { location: { origin: 'http://127.0.0.1:5173' } };
  ok(safeRedirectTarget(undefined, false) === '/folders'
    && safeRedirectTarget(undefined, true) === '/admin/accounts'
    && safeRedirectTarget('/folders/f-481', false) === '/folders/f-481'
    && safeRedirectTarget('/admin/accounts', false) === '/folders'
    && safeRedirectTarget('/folders', true) === '/admin/accounts'
    && safeRedirectTarget('//evil.example/phish', false) === '/folders',
    'Hospital Portal redirect sends STAFF to /folders, ADMIN to /admin/accounts, isolates cross-role links, and blocks open redirects');

  const ownerCaps = getFolderCapabilities({ role: 'OWNER', status: 'ACTIVE', cryptoState: 'READY' });
  const editorCaps = getFolderCapabilities({ role: 'EDITOR', status: 'ACTIVE', cryptoState: 'READY' });
  const viewerCaps = getFolderCapabilities({ role: 'VIEWER', status: 'ACTIVE', cryptoState: 'READY' });
  ok(ownerCaps.canUpload && ownerCaps.canEditFolder && ownerCaps.canDeleteFolder && ownerCaps.canAddMember && ownerCaps.canDeleteDocument && ownerCaps.canViewFolderActivity,
    'Owner role enables all folder, document, member, and activity capabilities');
  ok(editorCaps.canUpload && editorCaps.canEditFolder && editorCaps.canEditDocument && editorCaps.canUploadVersion
    && !editorCaps.canDeleteFolder && !editorCaps.canAddMember && !editorCaps.canDeleteDocument && !editorCaps.canViewFolderActivity,
    'Editor role enables uploads/edits while restricting Owner-only actions');
  ok(!viewerCaps.canUpload && !viewerCaps.canEditFolder && !viewerCaps.canDeleteFolder && !viewerCaps.canAddMember && !viewerCaps.canUploadVersion && !viewerCaps.canEditDocument && !viewerCaps.canDeleteDocument
    && viewerCaps.canOpenDocument && viewerCaps.uploadReason === 'Requires Editor or Owner access' && viewerCaps.addMemberReason === 'Owner only',
    'Viewer role keeps open/download active while muting write and Owner-only actions with clear reasons');

  const oldServer = getFolderCapabilities(nFolder({
    role: 'EDITOR', permissions: { upload: false, updateDocument: true, manageMembers: false },
  }));
  ok(!oldServer.canUpload && !oldServer.canUploadVersion && oldServer.canEditDocument,
    'Clients keep earlier permissions restrictions when the server has no capabilities field');
  const legacy = getFolderCapabilities(nFolder({ role: 'EDITOR' }));
  ok(legacy.canUpload && legacy.canPrepareRotation && !legacy.canCommitRotation,
    'KMDM UI falls back to shared role policy for older folder payloads');
  const override = getFolderCapabilities(nFolder({
    role: 'OWNER',
    capabilities: { canOpenDocument: false, canUpload: false, canUploadVersion: true, canManageMembers: false },
  }));
  const disabledUpload = renderToStaticMarkup(createElement(UploadButton, { caps: override }));
  ok(!override.canUpload && override.canUploadVersion && !override.canOpenDocument
    && !override.canManageMembers && !override.canCommitRotation && override.documentBlock === 'FORBIDDEN'
    && disabledUpload.includes('aria-disabled="true"') && disabledUpload.includes(override.uploadReason),
    'KMDM server denial overrides Owner controls and treats version uploads independently');
  const grant = { canUpload: true, canOpenDocument: true, canManageMembers: true, canCommitRotation: true };
  const suspended = getFolderCapabilities(nFolder({ role: 'OWNER', cryptoState: 'PENDING', capabilities: grant }));
  const viewer = getFolderCapabilities(nFolder({ role: 'VIEWER', capabilities: grant }));
  const admin = getFolderCapabilities(nFolder({ role: 'OWNER', capabilities: grant }), { isAdmin: true });
  const revoked = getFolderCapabilities(nFolder({ role: 'OWNER', membershipStatus: 'REVOKED', capabilities: grant }));
  ok(!viewer.canUpload && !viewer.canManageMembers && !viewer.canCommitRotation && viewer.canOpenDocument
    && !admin.canOpenDocument && !admin.canUpload && !revoked.canUpload && !revoked.canOpenDocument
    && !suspended.canUpload && !suspended.canOpenDocument && suspended.documentBlock === 'ROTATING',
    'KMDM UI never widens role, membership, admin or key-session restrictions on conflicting server grants');
  ok([undefined, null, [], {}, 'true', { canUpload: 'true' }, Object.create({ canUpload: true })]
    .every((capabilities) => !getFolderCapabilities(nFolder({ role: 'OWNER', capabilities })).canUpload)
    && !getFolderCapabilities(nFolder({ role: ['OWNER'], capabilities: grant })).canOpenDocument
    && !getFolderCapabilities(nFolder({ role: 'UNKNOWN', capabilities: grant })).canOpenDocument,
    'Missing or malformed KMDM decisions and invalid roles do not authorize the action');
  const ownNote = { authorId: 'u-alex', canDelete: true };
  ok(canRemoveNote({ role: 'EDITOR' }, { id: 'u-alex' }, ownNote)
    && !canRemoveNote({ role: 'EDITOR' }, { id: 'someone-else' }, ownNote)
    && !canRemoveNote({ role: 'VIEWER' }, { id: 'u-alex' }, ownNote)
    && !canRemoveNote({ role: 'OWNER' }, { id: 'u-riley' }, { ...ownNote, canDelete: false }),
    'Note controls require both per-note approval and shared role/author authorization');
  ok(!nRotation({ status: 'PENDING', canClaim: null }).canClaim
    && !nRotation({ status: 'WAITING_FOR_OWNER', canCommit: 'false' }).canCommit
    && nRotation({ status: 'PENDING', canClaim: true }).canClaim,
    'Key update controls require a confirmed job decision before enabling the action');

  const { RestrictedButton } = await import('../src/components/ui.jsx');
  const restrictedHtml = renderToStaticMarkup(createElement(RestrictedButton, {
    allowed: false,
    reason: 'Requires Editor or Owner access',
    children: 'Upload document',
  }));
  ok(restrictedHtml.includes('aria-disabled="true"')
    && restrictedHtml.includes('data-tooltip="Requires Editor or Owner access"')
    && restrictedHtml.includes('btn--restricted')
    && !restrictedHtml.includes('restricted-lock')
    && !restrictedHtml.includes('title="'),
    'RestrictedButton renders lock-free muted button with aria-disabled and single custom tooltip');

  const { StaticRouter } = await import('react-router-dom');
  const { AuthProvider } = await import('../src/auth/AuthContext.jsx');
  const { default: Login } = await import('../src/pages/Login.jsx');
  const { unauthenticatedLoginRedirect } = await import('../src/auth/AuthContext.jsx');
  const emrPath = episodePath(HOSPITAL_EPISODES[0]);
  const emrSearch = `?${emrPath.split('?')[1]}`;
  const resolveAfterLogin = (redirect) => {
    const fromParam = new URL(redirect.to, window.location.origin).searchParams.get('from');
    return {
      sameTab: safeRedirectTarget(redirect.state?.from ?? fromParam, false),
      newTab: safeRedirectTarget(fromParam, false),
    };
  };
  const stateHandoffRedirect = unauthenticatedLoginRedirect({ pathname: '/folders', search: '', hash: '', state: { hisHandoff: toHandoffPayload(HOSPITAL_EPISODES[0]) } }, false);
  const queryHandoffRedirect = unauthenticatedLoginRedirect({ pathname: '/folders', search: emrSearch, hash: '', state: null }, false);
  const privateRedirect = unauthenticatedLoginRedirect({ pathname: '/folders/f-private', search: '', hash: '', state: null }, false);
  const logoutRedirect = unauthenticatedLoginRedirect({ pathname: '/folders', search: emrSearch, hash: '', state: null }, true);
  ok(stateHandoffRedirect.to === `/login?from=${encodeURIComponent(emrPath)}`
    && resolveAfterLogin(stateHandoffRedirect).sameTab === emrPath
    && resolveAfterLogin(stateHandoffRedirect).newTab === emrPath
    && queryHandoffRedirect.to === `/login?from=${encodeURIComponent(emrPath)}`
    && resolveAfterLogin(queryHandoffRedirect).sameTab === emrPath
    && privateRedirect.to === '/login' && resolveAfterLogin(privateRedirect).sameTab === '/folders/f-private'
    && logoutRedirect.to === '/login' && resolveAfterLogin(logoutRedirect).sameTab === '/folders',
    'RequireAuth + Login preserve safe deep links while sending explicit logout to /folders');

  // Verify mock memberCount, Staff History, Admin System Audit, Admin Security Key Log & Rotations
  await login('riley@hospital.org');
  const rileyFolders = await api.listFolders();
  const f481 = rileyFolders.find((f) => f.folderId === 'f-481');
  ok(f481 && f481.memberCount === 4, 'Treatment folders include accurate active memberCount');
  const ownerFolder = nFolder(await api.getFolder('f-481'));
  ok(nFolder(f481).capabilities?.canUpload && ownerFolder.capabilities?.canUpload
    && !renderToStaticMarkup(createElement(UploadButton, { caps: getFolderCapabilities(ownerFolder) })).includes('aria-disabled'),
    'Folder list and detail both request KMDM decisions and enable the Owner upload control');
  const rileyHistory = await api.listAuditEvents({ scope: 'history' });
  ok(rileyHistory.length > 0 && rileyHistory.every((e) => !/^(KEY_|ROTATION_|AUTH_|DEVICE_)/.test(e.type)),
    'Staff History returns simple clinical events without key or rotation noise');

  await login('admin@hospital.org');
  const adminSys = await api.listAuditEvents({ scope: 'admin', category: 'SYSTEM' });
  const adminKey = await api.listAuditEvents({ scope: 'admin', category: 'KEY' });
  const adminRot = await api.listAdminRotationsPage();
  ok(adminSys.length > 0 && adminSys.every((e) => !/^(KEY_|ROTATION_)/.test(e.type)),
    'Admin Audit Log returns hospital system events without key events');
  ok(adminKey.length > 0
    && adminKey.every((e) => /^(KEY_(COMPROMISE_REPORTED|RETIRED|ROTATED)|ROTATION_)/.test(e.type))
    && !adminKey.some((e) => e.type === 'KEY_REGISTERED' || e.type === 'KEY_ACTIVATED' || e.type === 'KEY_BACKUP_FETCHED'),
    'Admin Security Log returns strictly key compromise and DEK/session rotation events without routine enrollment noise');
  ok(adminRot.items.length > 0 && adminRot.items.some((r) => r.keySessionId),
    'Admin Security Log lists hospital-wide key session and DEK rotations');

  // Verify HKDF silent backup derivation + transparent auth-time bootstrapSessionKeys
  const p1 = await V.deriveSilentBackupPassphrase('u-100', 'Mật khẩu bệnh viện 2026!');
  const p1Repeat = await V.deriveSilentBackupPassphrase('u-100', 'Mật khẩu bệnh viện 2026!');
  const pOtherUser = await V.deriveSilentBackupPassphrase('u-101', 'Mật khẩu bệnh viện 2026!');
  const pOtherPw = await V.deriveSilentBackupPassphrase('u-100', 'DifferentPassword2026!');
  ok(typeof p1 === 'string' && p1.length >= 43 && p1 === p1Repeat && p1 !== pOtherUser && p1 !== pOtherPw,
    'deriveSilentBackupPassphrase is deterministic, Unicode-safe, and domain-separated by userId and password');

  const freshStaff = await api.createAdminUser({
    staffId: 'ST-90901',
    name: 'Dr. Linh Tran',
    email: 'linh.tran@hospital.org',
    accountType: 'STAFF',
    department: 'Cardiology',
  });
  const originalPassword = 'HospitalLogin!2026';
  const linhUser = await login('linh.tran@hospital.org', originalPassword);
  await V.setupKeys(linhUser.userId, await V.deriveSilentBackupPassphrase(linhUser.userId, originalPassword), undefined, undefined, LEGACY_BACKUP);
  const afterEnroll = await V.keyOverview(linhUser.userId);
  ok(afterEnroll.SIGN?.onDevice && afterEnroll.ENC?.onDevice,
    'Legacy v1 fixture has both SIGN and ENC before upgrading');

  await removeLocalKey(linhUser.userId, afterEnroll.SIGN.id);
  await removeLocalKey(linhUser.userId, afterEnroll.ENC.id);
  ok((await V.deviceKeyReadiness(linhUser.userId)).status === 'MISSING_LOCAL',
    'clearing session handles simulates logging in from a fresh hospital workstation');

  const restoreBoot = await V.bootstrapSessionKeys({ userId: linhUser.userId, password: originalPassword });
  const fastBoot = await V.bootstrapSessionKeys({ userId: linhUser.userId, password: originalPassword });
  ok(restoreBoot.status === 'READY' && restoreBoot.fastPath === false
    && fastBoot.status === 'READY' && fastBoot.fastPath === true
    && (await V.deviceKeyReadiness(linhUser.userId)).status === 'READY'
    && Boolean(freshStaff),
    'bootstrapSessionKeys silently restores private keys on a fresh workstation and fast-paths subsequent logins');

  await checkPasswordRecovery({ user: linhUser, originalPassword, login, ok });

  const loginHtml = renderToStaticMarkup(
    createElement(StaticRouter, { location: '/' }, createElement(AuthProvider, null, createElement(Login))),
  );
  ok(!loginHtml.includes('RSA-OAEP') && !loginHtml.includes('Argon2id') && !loginHtml.includes('thesis demo'),
    'Hospital Portal entry renders cleanly with zero technical crypto jargon or demo disclaimers');

  // --- 6 Clinical & Administrative Features E2E checks (Mock Mode) ---
  await login('riley@hospital.org');

  // 1. Staff Overview (/home) extended summary
  const dashSummary = await api.getDashboardSummary();
  ok(typeof dashSummary.ownedCount === 'number'
    && typeof dashSummary.editorCount === 'number'
    && typeof dashSummary.viewerCount === 'number'
    && Array.isArray(dashSummary.recentDocuments)
    && dashSummary.recentDocuments.length > 0,
    'Dashboard summary returns role counts and recentDocuments for Staff Overview');

  // 2. Global Search (Staff + Admin isolation)
  const searchRes = await api.globalSearch('Discharge');
  ok(searchRes.documents.some((d) => /Discharge/i.test(d.documentName))
    && Array.isArray(searchRes.folders),
    'Global search returns matching clinical documents and folders for Staff');

  // 3. Notifications (list, unreadCount, mark read, mark all read)
  const initialNotifs = await api.listNotifications();
  ok(Array.isArray(initialNotifs.notifications)
    && initialNotifs.notifications.length > 0
    && initialNotifs.unreadCount >= 1,
    'Notifications endpoint returns seeded updates with accurate unreadCount');
  const firstUnread = initialNotifs.notifications.find((n) => !n.isRead);
  await api.markNotificationRead(firstUnread.notificationId);
  const afterOneRead = await api.listNotifications();
  ok(afterOneRead.unreadCount === initialNotifs.unreadCount - 1,
    'Marking a notification read decrements unreadCount');
  await api.markAllNotificationsRead();
  const afterAllRead = await api.listNotifications();
  ok(afterAllRead.unreadCount === 0,
    'Marking all notifications read clears unreadCount');

  // 4. Clinical Notes (RBAC, audit hygiene, notification emission, delete)
  ok(ownerCaps.canAddNote && editorCaps.canAddNote && !viewerCaps.canAddNote
    && viewerCaps.addNoteReason === 'Requires Editor or Owner access',
    'Folder capabilities gate clinical note creation to Owner/Editor and mute Viewers');

  const seededDocs = await api.listFolderDocuments('f-481');
  const dischargeDoc = seededDocs.find((d) => /Discharge/i.test(d.title)) ?? seededDocs[0];
  const initialNotes = await api.listDocumentNotes(dischargeDoc.documentId);
  ok(Array.isArray(initialNotes.notes) && initialNotes.notes.length >= 1,
    'Seeded clinical document loads existing clinical notes');

  const secretBody = 'SENSITIVE_MOCK_CLINICAL_NOTE_TEXT_9981';
  const createdNote = await api.createDocumentNote(dischargeDoc.documentId, secretBody);
  ok(createdNote?.noteId && createdNote.body === secretBody && createdNote.canDelete === true,
    'Owner can add a clinical note to a document');

  const rileyEventsAfterNote = await api.listAuditEvents({ scope: 'history' });
  const noteAudit = rileyEventsAfterNote.find((e) => e.type === 'DOCUMENT_NOTE_ADDED');
  ok(Boolean(noteAudit) && !JSON.stringify(noteAudit).includes(secretBody),
    'DOCUMENT_NOTE_ADDED is audited in Staff History without leaking clinical note text');

  // Check Alex (Editor on f-481) received NOTE_ADDED notification & cannot delete Riley's note
  await login('alex@hospital.org');
  const alexNotifs = await api.listNotifications();
  ok(alexNotifs.notifications.some((n) => n.eventType === 'NOTE_ADDED' && n.documentId === dischargeDoc.documentId),
    'Adding a clinical note notifies other active folder members');
  await rejects(api.deleteDocumentNote(dischargeDoc.documentId, createdNote.noteId), /FORBIDDEN|cannot delete|author/i,
    'Non-author Editor cannot delete another clinician note');

  // Check Viewer role (Riley on f-439) cannot create notes
  await login('riley@hospital.org');
  const f439Docs = await api.listFolderDocuments('f-439');
  const labPanelDoc = f439Docs[0];
  await rejects(api.createDocumentNote(labPanelDoc.documentId, 'Viewer blocked note'), /FORBIDDEN|Editor or Owner/i,
    'Viewer is forbidden from creating clinical notes');

  // Owner deletes the created note
  await api.deleteDocumentNote(dischargeDoc.documentId, createdNote.noteId);
  const afterDelNotes = await api.listDocumentNotes(dischargeDoc.documentId);
  ok(!afterDelNotes.notes.some((n) => n.noteId === createdNote.noteId),
    'Owner can delete a clinical note cleanly');

  // 5. Compare versions data availability (multi-version document)
  const docVersions = await api.listDocumentVersions(dischargeDoc.documentId);
  ok(Array.isArray(docVersions) && docVersions.length >= 2,
    'Seeded clinical document provides multiple versions for side-by-side comparison');

  // 6. Admin Analytics Dashboard & Staff/Admin isolation
  await rejects(api.getAdminAnalytics(14), /FORBIDDEN|Hospital Administrator/i,
    'Staff is forbidden from reading Admin Analytics');
  await login('admin@hospital.org');
  await rejects(api.globalSearch('Discharge'), /FORBIDDEN|Hospital Administrator/i,
    'Hospital Administrator is isolated from clinical global search');
  await rejects(api.listDocumentNotes(dischargeDoc.documentId), /FORBIDDEN|Hospital Administrator/i,
    'Hospital Administrator is isolated from clinical document notes');
  const analytics7 = await api.getAdminAnalytics(7);
  const analytics14 = await api.getAdminAnalytics(14);
  const sumDailyLogins14 = analytics14.dailySeries.reduce((s, b) => s + b.logins, 0);
  const sumDailySecurity14 = analytics14.dailySeries.reduce((s, b) => s + b.securityEvents, 0);
  ok(analytics7.days === 7 && analytics7.dailySeries.length === 7
    && analytics14.days === 14 && analytics14.dailySeries.length === 14
    && analytics14.totals.totalAccounts >= 4
    && analytics14.totals.totalLogins >= 1
    && sumDailyLogins14 === analytics14.totals.totalLogins
    && sumDailySecurity14 === analytics14.eventBreakdown.security
    && Array.isArray(analytics14.departmentDistribution) && analytics14.departmentDistribution.length >= 2,
    'Admin Analytics returns consistent 7d/14d totals, daily series, event breakdown, and department distribution (F-19)');

  // --- Codex Acceptance Remediation Regression Checks (Mock + UI) ---
  // F-01 & F-02: Admin system audit and rotation lists contain ZERO clinical document/folder names
  const adminSysEvents = await api.listAuditEvents({ scope: 'admin', category: 'SYSTEM' });
  const adminKeyEvents = await api.listAuditEvents({ scope: 'admin', category: 'KEY' });
  const adminRotationsPage = await api.listAdminRotationsPage(1);
  const serializedAdminPayloads = JSON.stringify({ adminSysEvents, adminKeyEvents, adminRotationsPage });
  ok(!serializedAdminPayloads.includes('Discharge summary.pdf')
    && !serializedAdminPayloads.includes('Cardiology follow-up')
    && !serializedAdminPayloads.includes('Respiratory treatment')
    && adminRotationsPage.items.every((r) => !('folderName' in r) && Boolean(r.folderCode)),
    'F-01 & F-02: Admin audit logs and key rotation list contain zero clinical document or folder names');

  // F-03: Admin blocked with 403 FORBIDDEN on all clinical endpoints
  await rejects(api.getDashboardSummary(), /FORBIDDEN/i, 'F-03: Admin blocked from /dashboard/summary');
  await rejects(api.listFolders(), /FORBIDDEN/i, 'F-03: Admin blocked from /folders');
  await rejects(api.listNotifications(), /FORBIDDEN/i, 'F-03: Admin blocked from /notifications');

  // F-23 & R2-17: Mock validation parity with Express
  await rejects(api.getAdminAnalytics(99), /VALIDATION_ERROR/i, 'F-23: Mock /admin/analytics rejects invalid days');
  await rejects(api.getAdminAnalytics('7.0'), /VALIDATION_ERROR/i, 'R2-17: Mock /admin/analytics rejects decimal string days=7.0');

  // R2-01: Admin rejected on clinical staff audit branches in mock mode
  await rejects(api.listAuditEvents({ scope: 'history' }), /FORBIDDEN/i, 'R2-01: Admin blocked from /audit-events?scope=history');
  await rejects(api.listAuditEvents({}), /FORBIDDEN/i, 'R2-01: Admin blocked from default staff /audit-events');

  // F-07, F-11, F-04, F-06: Downgraded Viewer note delete, cross-folder guard, post-revocation notification & history redaction
  await login('alex@hospital.org');
  const alexNote = await api.createDocumentNote(dischargeDoc.documentId, 'Alex editor note before downgrade');
  ok(alexNote.canDelete === true, 'Editor can delete own note before downgrade');

  await login('riley@hospital.org');
  // F-23 staff validation parity
  await rejects(api.globalSearch('a'.repeat(121)), /VALIDATION_ERROR/i, 'F-23: Mock /search rejects >120 char query');
  await rejects(api.globalSearch('test', { limit: 51 }), /VALIDATION_ERROR/i, 'F-23: Mock /search rejects limit > 50');
  await rejects(api.listNotifications({ limit: 0 }), /VALIDATION_ERROR/i, 'F-23: Mock /notifications rejects limit 0');
  await rejects(api.listNotifications({ unreadOnly: 'maybe' }), /VALIDATION_ERROR/i, 'F-23: Mock /notifications rejects invalid unreadOnly');

  // F-03: Cannot add Admin account to a treatment folder
  await rejects(
    api.createPolicyContext('f-481', { action: 'ADD_MEMBER', targetUserId: 'u-admin', role: 'VIEWER' }),
    /INVALID_TARGET_USER|clinical staff/i,
    'F-03: Hospital Administrator cannot be added to a clinical folder',
  );

  // F-11: Cross-folder membership modification rejected without consuming context or mutating other folder
  const f398Members = await api.listFolderMembers('f-398');
  const f398Riley = f398Members.find((m) => m.userId === 'u-riley');
  const rileySigner = await V.loadSigner('u-riley');
  const crossCtx = await api.createPolicyContext('f-481', { action: 'CHANGE_ROLE', membershipId: f398Riley.membershipId, role: 'VIEWER' });
  const crossSigned = await signFolderPolicy({ context: crossCtx, signer: rileySigner });
  await rejects(
    api.changeFolderMemberRole('f-481', f398Riley.membershipId, { contextId: crossCtx.contextId, signedPolicy: crossSigned }),
    /NOT_FOUND|INVALID_POLICY/i,
    'F-11: Cross-folder member role change is rejected cleanly',
  );
  const f398MembersAfter = await api.listFolderMembers('f-398');
  ok(f398MembersAfter.find((m) => m.membershipId === f398Riley.membershipId)?.role === 'EDITOR',
    'F-11: Other folder membership remains completely untouched after cross-folder attempt');

  // R2-05: Signed policy context with tampered role/target is rejected BEFORE consuming context
  const f481MembersInit = await api.listFolderMembers('f-481');
  const alexMInit = f481MembersInit.find((m) => m.userId === 'u-alex');
  const tamperCtx = await api.createPolicyContext('f-481', { action: 'CHANGE_ROLE', membershipId: alexMInit.membershipId, role: 'VIEWER' });
  const tamperedSigned = await signFolderPolicy({
    context: { ...tamperCtx, role: 'OWNER' },
    signer: rileySigner,
  });
  await rejects(
    api.changeFolderMemberRole('f-481', alexMInit.membershipId, { contextId: tamperCtx.contextId, signedPolicy: tamperedSigned }),
    /INVALID_POLICY/i,
    'R2-05: Signed policy with tampered role is rejected before consuming context',
  );
  // Context was NOT consumed, so signing the real context still succeeds cleanly below (we verify Alex is still EDITOR)
  const alexStillEditor = (await api.listFolderMembers('f-481')).find((m) => m.membershipId === alexMInit.membershipId);
  ok(alexStillEditor?.role === 'EDITOR', 'R2-05: Failed tampered policy leaves membership unchanged');

  // F-07: Owner downgrades Alex (Editor -> Viewer) on f-481
  const f481Members = await api.listFolderMembers('f-481');
  const alexMembership = f481Members.find((m) => m.userId === 'u-alex');
  const downCtx = await api.createPolicyContext('f-481', { action: 'CHANGE_ROLE', membershipId: alexMembership.membershipId, role: 'VIEWER' });
  const downSigned = await signFolderPolicy({ context: downCtx, signer: rileySigner });
  await api.changeFolderMemberRole('f-481', alexMembership.membershipId, { contextId: downCtx.contextId, signedPolicy: downSigned });

  await login('alex@hospital.org');
  const viewerFolder = nFolder(await api.getFolder('f-481'));
  const viewerAccess = getFolderCapabilities(viewerFolder);
  const uploadHtml = renderToStaticMarkup(createElement(UploadButton, { caps: viewerAccess }));
  ok(viewerFolder.role === 'VIEWER' && viewerFolder.capabilities?.canUpload === false
    && !viewerAccess.canUploadVersion && uploadHtml.includes('Upload document')
    && uploadHtml.includes('aria-disabled="true"') && uploadHtml.includes('Requires Editor or Owner access'),
    'After a downgrade, Viewer still sees the Upload button disabled by the KMDM response');
  const alexNotesAfterDowngrade = await api.listDocumentNotes(dischargeDoc.documentId);
  const downgradedOwn = alexNotesAfterDowngrade.notes.find((x) => x.noteId === alexNote.noteId);
  ok(downgradedOwn && downgradedOwn.canDelete === false,
    'F-07: Downgraded Viewer sees canDelete: false on own previously authored note');
  await rejects(
    api.deleteDocumentNote(dischargeDoc.documentId, alexNote.noteId),
    /FORBIDDEN/i,
    'F-07: Downgraded Viewer is blocked from deleting own note',
  );

  // F-04 & F-06: Owner revokes Alex from f-481 -> folder-scoped notifs vanish, revocation notice has zero folder name, history redacted
  await login('riley@hospital.org');
  const revCtx = await api.createPolicyContext('f-481', { action: 'REVOKE_MEMBER', membershipId: alexMembership.membershipId });
  const revSigned = await signFolderPolicy({ context: revCtx, signer: rileySigner });
  await api.revokeFolderMember('f-481', alexMembership.membershipId, { contextId: revCtx.contextId, signedPolicy: revSigned });

  await login('alex@hospital.org');
  const alexNotifsAfterRevoke = await api.listNotifications();
  ok(!alexNotifsAfterRevoke.notifications.some((x) => x.folderId === 'f-481')
    && alexNotifsAfterRevoke.notifications.some((x) => x.eventType === 'MEMBER_REVOKED' && x.folderId === null)
    && !JSON.stringify(alexNotifsAfterRevoke).includes('Cardiology follow-up'),
    'F-04: Post-revocation hides folder-scoped notifications and emits generic notice without clinical folder name');

  const alexHistoryAfterRevoke = await api.listAuditEvents({ scope: 'history' });
  const f481HistEvents = alexHistoryAfterRevoke.filter((e) => e.folderId === 'f-481');
  ok(f481HistEvents.length > 0 && f481HistEvents.every((e) => e.folderName === null && e.itemName === null),
    'F-06: Staff history redacts clinical folder and document names after membership revocation');

  // F-16, F-24, F-25: Pure UI & utility checks
  ok(formatSizeDelta(1024, 2048)?.changed === true
    && formatSizeDelta(0, 1024)?.changed === true
    && formatSizeDelta(null, 1024) === null,
    'F-16: formatSizeDelta handles normalized size numbers, preserves 0, and returns null for missing sizes');

  const restrictedBtnF24Html = renderToStaticMarkup(createElement(RestrictedButton, {
    allowed: false,
    reason: 'Requires Editor or Owner access',
    disabled: true,
    type: 'submit',
  }, 'Add note'));
  ok(restrictedBtnF24Html.includes('aria-disabled="true"')
    && restrictedBtnF24Html.includes('type="button"')
    && !restrictedBtnF24Html.includes(' disabled=""')
    && !restrictedBtnF24Html.includes(' disabled '),
    'F-24: RestrictedButton stays keyboard-focusable without native disabled or submit type');

  const fvHtml = renderToStaticMarkup(createElement(FileVerification, {
    result: { ok: false, kind: 'INTEGRITY_ERROR', error: 'Ciphertext hash mismatch DEK Manifest HMAC' },
  }));
  ok(!/Ciphertext|DEK|Manifest|HMAC/i.test(fvHtml) && fvHtml.includes('File verification failed'),
    'F-25: FileVerification never exposes raw cryptographic jargon on clinical staff screens');

  // R2-12: Real partial and legacy getFileVerification outcomes (both ok: false) route to 'hold' ("Review & download")
  const partialRes = D.getFileVerification({ integrity: { ok: false, partial: true, legacy: false, checks: [] }, metadata: { fileName: 'scan.pdf' } });
  const legacyRes = D.getFileVerification({ integrity: { ok: false, partial: false, legacy: true, checks: [] }, metadata: { fileName: 'old.pdf' } });
  const tamperedRes = D.getFileVerification({ integrity: { ok: false, partial: false, legacy: false, checks: [] }, metadata: {} });
  const validRes = D.getFileVerification({ integrity: { ok: true, partial: false, legacy: false, checks: [] }, metadata: {} });
  ok(partialRes.ok === false && partialRes.partial === true && resolveCompareViewerOutcome(partialRes) === 'hold'
    && legacyRes.ok === false && legacyRes.legacy === true && resolveCompareViewerOutcome(legacyRes) === 'hold'
    && resolveCompareViewerOutcome(tamperedRes) === 'blocked'
    && resolveCompareViewerOutcome(validRes) === 'ready',
    'R2-12: CompareVersions routes real partial and legacy verification results to hold (Review & download)');

  await checkDemoNamesMigration(ok);

  // R2-02 & R2-07 & F-13: Upgrading persisted v5 DB preserves custom data, normalizes legacy revocation notice, and redacts free-form admin event detail
  await new Promise((resolve, reject) => {
    const req = indexedDB.open('medshare-mock', 1);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('s', 'readwrite');
      const st = tx.objectStore('s');
      const getReq = st.get('state');
      getReq.onsuccess = () => {
        const snap = { ...getReq.result, v: 5, epoch: 'v5-preserved-epoch' };
        delete snap.notifications;
        delete snap.notes;
        snap.events = [
          ...snap.events,
          {
            eventId: 'ev-r2-07-member',
            occurredAt: '2026-12-08T09:00:00Z',
            type: 'MEMBER_ROLE_CHANGED',
            actorName: 'Dr. Riley',
            itemName: 'Dr. Alex',
            detail: 'Role: EDITOR — Patient Oncology Note',
            result: 'SUCCESS',
          },
          {
            eventId: 'ev-r2-07-key',
            occurredAt: '2026-12-08T09:01:00Z',
            type: 'KEY_COMPROMISE_REPORTED',
            actorName: 'Dr. Riley',
            keyId: 'k-99',
            detail: 'Free form leaked patient name John Doe',
            result: 'SUCCESS',
          },
        ];
        snap.folders = [
          ...snap.folders,
          {
            folderId: 'f-custom-v5',
            code: 'TF-2026-99999',
            name: 'Custom V5 Preserved Folder',
            treatmentRef: 'EP-99999',
            patientRef: 'PT-99999',
            ownerId: 'u-riley',
            createdAt: '2026-11-01T00:00:00Z',
            updatedAt: '2026-11-01T00:00:00Z',
            policies: [],
            policyVersion: 1,
            policyHash: 'v5-hash',
            keySessionId: 'ks-v5-1',
            initialKeySessionId: 'ks-v5-1',
          },
        ];
        snap.members = [
          ...snap.members,
          { membershipId: 'm-custom-v5', folderId: 'f-custom-v5', userId: 'u-riley', role: 'OWNER', status: 'ACTIVE' },
        ];
        st.put(snap, 'state');
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });

  await login('riley@hospital.org');
  const upgradedFolders = await api.listFolders();
  const upgradedNotifs = await api.listNotifications();
  ok(upgradedFolders.some((f) => f.folderId === 'f-custom-v5' && f.name === 'Custom V5 Preserved Folder')
    && Array.isArray(upgradedNotifs.notifications),
    'F-13: Upgrading persisted v5 mock database to v8 preserves existing folders/members and backfills notifications/notes');

  // R2-02 (mock): Inject a legacy Round 1 MEMBER_REVOKED notification with clinical folder name and confirm output normalization
  await new Promise((resolve, reject) => {
    const req = indexedDB.open('medshare-mock', 1);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('s', 'readwrite');
      const st = tx.objectStore('s');
      const getReq = st.get('state');
      getReq.onsuccess = () => {
        const snap = getReq.result;
        snap.notifications = [
          {
            notificationId: 'notif-legacy-r2-02',
            recipientUserId: 'u-riley',
            actorUserId: 'u-sam',
            actorName: 'Dr. Sam',
            eventType: 'MEMBER_REVOKED',
            title: 'Access revoked from Secret Legacy Ward',
            detail: 'Dr. Sam revoked your access to Secret Legacy Ward.',
            folderId: null,
            documentId: null,
            isRead: false,
            createdAt: '2026-12-08T12:00:00Z',
          },
          ...(snap.notifications ?? []),
        ];
        st.put(snap, 'state');
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
  await login('riley@hospital.org');
  const legacyNormOut = await api.listNotifications();
  const legacyRev = legacyNormOut.notifications.find((x) => x.notificationId === 'notif-legacy-r2-02');
  ok(legacyRev && legacyRev.title === 'Folder access revoked'
    && legacyRev.detail === 'Your access to a treatment folder was revoked.'
    && !JSON.stringify(legacyNormOut).includes('Secret Legacy Ward'),
    'R2-02: Legacy MEMBER_REVOKED notification is normalized on output without clinical folder name');

  // R2-07 (mock): Verify Admin audit projection strips free-form member/key details
  await login('admin@hospital.org');
  const r207Sys = await api.listAuditEvents({ scope: 'admin', category: 'SYSTEM' });
  const r207Key = await api.listAuditEvents({ scope: 'admin', category: 'KEY' });
  const r207Text = JSON.stringify({ r207Sys, r207Key });
  ok(!r207Text.includes('Patient Oncology Note') && !r207Text.includes('John Doe'),
    'R2-07: Mock admin audit projection strips free-form detail suffixes and non-enum key details');
}

await checkSessionKeys({ login, ok });
checkReadableText({ ok });
console.log('\nALL PASSED');

// Backend giả để chạy/xem UI khi chưa có API thật (VITE_USE_MOCK=true).
// IndexedDB lưu dữ liệu mẫu, tài liệu và bản sao đã mã hóa.
// Khóa riêng chỉ được mở trong tab hiện tại. Tài khoản đồng nghiệp tạo tự động
// dùng bản sao của dữ liệu thử. Định dạng ký riêng của mock được mô tả trong
// docs/medkey/KMDM-CONTRACT.md.
// Đăng nhập: riley@ (Owner f-481) · alex@ (Editor f-481, Owner f-472) · sam@ · admin@hospital.org — mật khẩu bất kỳ.
import { canDeleteNote, folderCapabilities, hasFolderPermission } from '../../shared/kmdm/folder-role-permissions.mjs';
import { parseRotationRetry } from '../../shared/kmdm/rotation-retry.mjs';
import { DEFAULT_DEPARTMENTS } from '../utils/constants';
import { demoNames } from '../utils/demoNames';
import { normalizeSearch } from '../utils/search';
import { ApiError } from './errors';
import { base64url, canonicalBytes, fromBase64url } from '../crypto/encoding';
import { beginKeyEnrollment, finalizeLocalKey } from '../crypto';
import { deriveArgon2id } from '../crypto/argon2';
import { deriveSilentBackupPassphrase } from '../crypto/keys/legacy-passphrase';
import { backupProfile, LEGACY_BACKUP, PASSPHRASE_BACKUP } from '../crypto/keys/backup';
import { importEncryptionKey } from '../crypto/primitives/rsa-oaep';
import { importSigningKey, verifyRecord } from '../crypto/primitives/ecdsa';
import { verifyEnvelopeSet } from '../crypto/mock/envelope';
import { hashBytes, hashRecord, sha256, sha256Hex } from '../crypto/primitives/sha256.js';

const SCHEMA = 8;
const DEMO_NAMES_VERSION = 1;
const SEEDED_DEMO_STAFF = new Set(['u-riley', 'u-alex', 'u-jamie', 'u-sam']);
const ROT_PURPOSE = 'rotation-item/v1';
const BLOCKING = ['PENDING', 'WAITING_FOR_KEY', 'WAITING_FOR_CLIENT', 'IN_PROGRESS', 'WAITING_FOR_OWNER', 'FAILED'];
const DELETION_DELAY = 2400;
const iso = (d) => new Date(d).toISOString();
const uid = () => crypto.randomUUID();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (status, message, code) => { throw new ApiError(status, { message, code }); };
const json = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

/* ---------------- persistence ---------------- */
const idb = () => new Promise((res, rej) => { const r = indexedDB.open('medshare-mock', 1); r.onupgradeneeded = () => r.result.createObjectStore('s'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const withMockLock = (fn) => (typeof navigator !== 'undefined' && navigator.locks?.request
  ? navigator.locks.request('medshare:mock-db', fn)
  : fn());
// Keep schema 8 readable by older tabs. Only update display snapshots, never
// rewrite note bodies, document titles, signed data, or user-edited profiles.
function migrateDemoNames(s) {
  const previous = {
    riley: 'Dr. Riley Morgan', alex: 'Dr. Alex Chen', jamie: 'Dr. Jamie Lee',
    sam: 'Dr. Sam Patel', admin: 'Hospital Administrator',
  };
  const changed = new Map();
  for (const [alias, name] of Object.entries(previous)) {
    const user = s.users.find((u) => u.userId === `u-${alias}` && u.email === `${alias}@hospital.org`);
    if (user?.name !== name) continue;
    user.name = demoNames[alias];
    changed.set(name, user);
  }
  function rename(row, field, userId) {
    const user = changed.get(row[field]);
    if (!user) return;
    // Some old snapshots have no ID. Leave ambiguous names alone.
    if (userId ? user.userId !== userId : s.users.some((u) => u.name === row[field])) return;
    row[field] = user.name;
  }
  for (const doc of s.docs) rename(doc, 'uploadedByName');
  for (const version of s.versions) rename(version, 'createdByName');
  for (const note of s.notes) rename(note, 'authorName', note.authorId);
  for (const job of s.rotations) {
    rename(job, 'createdByName');
    rename(job, 'committedByName');
  }
  for (const event of s.adminEvents) {
    rename(event, 'actorName', event.actorUserId);
    rename(event, 'targetName', event.targetId);
  }
  for (const event of s.events) {
    const before = event.actorName;
    rename(event, 'actorName', event.actorUserId);
    if (event.type?.startsWith('MEMBER_')) rename(event, 'itemName');
    if (event.type === 'KEY_REGISTERED' && event.detail === `Key activated for ${before}`) {
      event.detail = `Key activated for ${event.actorName}`;
    }
  }
  for (const notice of s.notifications) {
    const before = notice.actorName;
    rename(notice, 'actorName', notice.actorUserId);
    if (before !== notice.actorName && notice.detail?.startsWith(`${before} `)) {
      notice.detail = notice.actorName + notice.detail.slice(before.length);
    }
  }
}

function migrate(s) {
  if (!s || typeof s !== 'object' || typeof s.v !== 'number') return null;
  if (s.v < 4 || s.v > SCHEMA) return null;
  let upgraded = false;
  if (s.v === 4) { // v4 → v5: event có actorUserId
    (s.events ?? []).forEach((e) => { e.actorUserId ??= (s.users ?? []).find((u) => u.name === e.actorName)?.userId; });
    upgraded = true;
  }
  if (s.v < SCHEMA) {
    s.v = SCHEMA;
    upgraded = true;
  }
  s.epoch ??= 'legacy-epoch';
  s.krr ??= 1;
  s.users ??= [];
  s.folders ??= [];
  s.members ??= [];
  s.docs ??= [];
  s.versions ??= [];
  s.notifications ??= [];
  s.notes ??= [];
  s.keys ??= {};
  s.devices ??= {};
  s.ctxs ??= {};
  s.challenges ??= {};
  s.backups ??= {};
  s.rotations ??= [];
  s.events ??= [];
  s.adminEvents ??= [];
  s.operations ??= {};
  if ((s.demoNamesVersion ?? 0) < DEMO_NAMES_VERSION) {
    migrateDemoNames(s);
    s.demoNamesVersion = DEMO_NAMES_VERSION;
    upgraded = true;
  }
  return { state: s, upgraded };
}
const dbLoadOrSeed = async () => {
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction('s', 'readwrite');
    const store = t.objectStore('s');
    const q = store.get('state');
    let out;
    q.onsuccess = () => {
      const migrated = migrate(q.result);
      if (migrated) {
        out = migrated.state;
        if (migrated.upgraded) store.put(out, 'state');
      } else {
        out = seed();
        store.put(out, 'state');
      }
    };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
  });
};
const dbSaveIfEpoch = async (v) => {
  if (!v) return;
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction('s', 'readwrite');
    const store = t.objectStore('s');
    const q = store.get('state');
    q.onsuccess = () => {
      const cur = migrate(q.result)?.state;
      if (cur && cur.epoch === v.epoch) store.put(v, 'state');
    };
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
  });
};
export function resetMock() {
  const doReset = async () => {
    const db = await idb();
    const fresh = seed();
    await new Promise((res, rej) => {
      const t = db.transaction('s', 'readwrite');
      t.objectStore('s').put(fresh, 'state');
      t.oncomplete = res;
      t.onerror = () => rej(t.error);
    });
    S = fresh;
    clearMockSession();
  };
  const next = queue.then(() => withMockLock(doReset), () => withMockLock(doReset));
  queue = next.catch(() => {});
  return next;
}

/* ---------------- seed ---------------- */
function seed() {
  const users = [
    { userId: 'u-riley', name: demoNames.riley, email: 'riley@hospital.org', staffId: 'ST-00142', department: 'Cardiology', status: 'ACTIVE', createdAt: '2025-02-12', lastLoginAt: '2026-11-16T10:42:00Z' },
    { userId: 'u-alex', name: demoNames.alex, email: 'alex@hospital.org', staffId: 'ST-00157', department: 'Surgery', status: 'ACTIVE', createdAt: '2025-03-02', lastLoginAt: '2026-11-15T08:00:00Z' },
    { userId: 'u-jamie', name: demoNames.jamie, email: 'jamie@hospital.org', staffId: 'ST-00163', department: 'Laboratory', status: 'INACTIVE', createdAt: '2025-03-20', lastLoginAt: '2026-11-09T08:00:00Z' },
    { userId: 'u-sam', name: demoNames.sam, email: 'sam@hospital.org', staffId: 'ST-00181', department: 'Respiratory', status: 'ACTIVE', createdAt: '2025-06-01', lastLoginAt: '2026-11-15T08:00:00Z' },
    { userId: 'u-admin', name: demoNames.admin, email: 'admin@hospital.org', staffId: 'ST-00001', department: 'IT', status: 'ACTIVE', isHospitalAdmin: true, createdAt: '2025-01-01', lastLoginAt: '2026-11-16T09:00:00Z' },
  ];
  const mkFolder = (n, code, name, ownerId, createdAt) => ({ folderId: `f-${n}`, code, name, treatmentRef: `EP-${n.padStart(5, '0')}`, patientRef: `PT-88${n}`, ownerId, createdAt, updatedAt: createdAt, policies: [], policyVersion: 1, policyHash: `seed-policy-${n}`, keySessionId: `ks-${n}-1`, initialKeySessionId: `ks-${n}-1` });
  const folders = [
    mkFolder('481', 'TF-2026-00481', 'Cardiology follow-up', 'u-riley', '2026-11-14T10:00:00Z'),
    mkFolder('472', 'TF-2026-00472', 'Post-operative care', 'u-alex', '2026-11-13T10:00:00Z'),
    mkFolder('439', 'TF-2026-00439', 'Laboratory review', 'u-jamie', '2026-11-10T10:00:00Z'),
    mkFolder('398', 'TF-2026-00398', 'Respiratory treatment', 'u-sam', '2026-11-08T10:00:00Z'),
  ];
  const members = [['481', 'u-riley', 'OWNER'], ['481', 'u-alex', 'EDITOR'], ['481', 'u-jamie', 'VIEWER'], ['481', 'u-sam', 'EDITOR'],
    ['472', 'u-alex', 'OWNER'], ['472', 'u-riley', 'EDITOR'], ['439', 'u-jamie', 'OWNER'], ['439', 'u-riley', 'VIEWER'],
    ['398', 'u-sam', 'OWNER'], ['398', 'u-riley', 'EDITOR']]
    .map(([n, userId, role], i) => ({ membershipId: `m-${i}`, folderId: `f-${n}`, userId, role, status: 'ACTIVE' }));
  const docs = []; const versions = [];
  const seedDoc = (folderId, title, category, by, history) => {
    const documentId = uid();
    const vs = history.map(([n, who, date], i) => ({ versionId: uid(), documentId, versionNumber: n, createdByName: who, createdAt: iso(date), size: 2516582 - i * 1000, demo: true, revisions: [] }));
    versions.push(...vs);
    docs.push({ documentId, folderId, title, category, uploadedByName: by, createdAt: iso(history.at(-1)[2]), currentVersionId: vs[0].versionId });
  };
  seedDoc('f-481', 'Discharge summary.pdf', 'Medical report', demoNames.riley, [[3, demoNames.riley, '2026-11-14'], [2, demoNames.alex, '2026-11-10'], [1, demoNames.riley, '2026-11-02']]);
  seedDoc('f-481', 'Blood test results.pdf', 'Laboratory result', demoNames.alex, [[2, demoNames.alex, '2026-11-13'], [1, demoNames.alex, '2026-11-12']]);
  seedDoc('f-481', 'Chest X-ray.png', 'Medical image', demoNames.jamie, [[1, demoNames.jamie, '2026-11-11']]);
  seedDoc('f-481', 'Prescription.pdf', 'Prescription', demoNames.sam, [[1, demoNames.sam, '2026-11-09']]);
  seedDoc('f-472', 'Referral letter.pdf', 'Medical report', demoNames.alex, [[1, demoNames.alex, '2026-11-13']]);
  seedDoc('f-439', 'Lab panel.pdf', 'Laboratory result', demoNames.jamie, [[1, demoNames.jamie, '2026-11-10']]);
  const ev = (eventId, at, type, actorName, itemName, folderCode, folderId, extra = {}) => ({
    eventId,
    occurredAt: at,
    type,
    actorName,
    actorUserId: users.find((u) => u.name === actorName)?.userId,
    itemName,
    folderName: folders.find((f) => f.folderId === folderId)?.name ?? null,
    folderCode,
    folderId,
    result: 'SUCCESS',
    ...extra,
  });
  const seedRotations = [
    {
      rotationId: 'rot-seed-481',
      folderId: 'f-481',
      reason: 'MEMBER_ADDED',
      status: 'COMPLETED',
      waitingFor: [],
      generation: '1',
      createdAt: '2026-11-14T09:50:00Z',
      policyVersion: 2,
      completedAt: '2026-11-14T09:52:00Z',
      createdByName: demoNames.riley,
      claimedBy: 'u-riley',
      committedByName: demoNames.riley,
      leaseExpiresAt: null,
      target: { keySessionId: 'ks-481-2' },
      recipients: [],
      items: [
        { itemId: 'rot-item-1', documentId: docs[0].documentId, versionId: docs[0].currentVersionId, status: 'COMMITTED', sample: true, error: null },
        { itemId: 'rot-item-2', documentId: docs[1].documentId, versionId: docs[1].currentVersionId, status: 'COMMITTED', sample: true, error: null },
      ],
    },
    {
      rotationId: 'rot-seed-398',
      folderId: 'f-398',
      reason: 'KEY_COMPROMISE',
      status: 'COMPLETED',
      waitingFor: [],
      generation: '1',
      createdAt: '2026-11-12T14:20:00Z',
      policyVersion: 2,
      completedAt: '2026-11-12T14:25:00Z',
      createdByName: demoNames.sam,
      claimedBy: 'u-sam',
      committedByName: demoNames.sam,
      leaseExpiresAt: null,
      target: { keySessionId: 'ks-398-2' },
      recipients: [],
      items: [],
    },
  ];
  const nowMs = Date.now();
  const daysAgo = (d, hourOffset = 0) => iso(nowMs - d * 86400000 - hourOffset * 3600000);
  const seedNotifications = [
    {
      notificationId: 'notif-riley-1',
      recipientUserId: 'u-riley',
      actorUserId: 'u-alex',
      actorName: demoNames.alex,
      eventType: 'NOTE_ADDED',
      title: 'New clinical note on Discharge summary.pdf',
      detail: `${demoNames.alex} added a note in Cardiology follow-up.`,
      folderId: 'f-481',
      documentId: docs[0].documentId,
      isRead: false,
      readAt: null,
      createdAt: daysAgo(0, 2),
    },
    {
      notificationId: 'notif-riley-2',
      recipientUserId: 'u-riley',
      actorUserId: 'u-alex',
      actorName: demoNames.alex,
      eventType: 'DOCUMENT_VERSION_ADDED',
      title: 'New version uploaded: Blood test results.pdf',
      detail: `${demoNames.alex} uploaded version 2 in Cardiology follow-up.`,
      folderId: 'f-481',
      documentId: docs[1].documentId,
      isRead: false,
      readAt: null,
      createdAt: daysAgo(0, 5),
    },
    {
      notificationId: 'notif-riley-3',
      recipientUserId: 'u-riley',
      actorUserId: 'u-sam',
      actorName: demoNames.sam,
      eventType: 'DOCUMENT_UPLOADED',
      title: 'New document uploaded: Prescription.pdf',
      detail: `${demoNames.sam} uploaded a clinical record in Cardiology follow-up.`,
      folderId: 'f-481',
      documentId: docs[3].documentId,
      isRead: true,
      readAt: daysAgo(1, 2),
      createdAt: daysAgo(1, 4),
    },
    {
      notificationId: 'notif-riley-4',
      recipientUserId: 'u-riley',
      actorUserId: 'u-alex',
      actorName: demoNames.alex,
      eventType: 'MEMBER_ADDED',
      title: 'Added to Post-operative care',
      detail: `${demoNames.alex} granted Editor access.`,
      folderId: 'f-472',
      documentId: null,
      isRead: true,
      readAt: daysAgo(2, 1),
      createdAt: daysAgo(2, 3),
    },
    {
      notificationId: 'notif-alex-1',
      recipientUserId: 'u-alex',
      actorUserId: 'u-riley',
      actorName: demoNames.riley,
      eventType: 'NOTE_ADDED',
      title: 'New clinical note on Discharge summary.pdf',
      detail: `${demoNames.riley} added a note in Cardiology follow-up.`,
      folderId: 'f-481',
      documentId: docs[0].documentId,
      isRead: false,
      readAt: null,
      createdAt: daysAgo(0, 3),
    },
    {
      notificationId: 'notif-alex-2',
      recipientUserId: 'u-alex',
      actorUserId: 'u-riley',
      actorName: demoNames.riley,
      eventType: 'MEMBER_ADDED',
      title: 'Added to Cardiology follow-up',
      detail: `${demoNames.riley} granted Editor access.`,
      folderId: 'f-481',
      documentId: null,
      isRead: true,
      readAt: daysAgo(3, 1),
      createdAt: daysAgo(3, 4),
    },
    {
      notificationId: 'notif-sam-1',
      recipientUserId: 'u-sam',
      actorUserId: 'u-riley',
      actorName: demoNames.riley,
      eventType: 'MEMBER_ROLE_CHANGED',
      title: 'Permission updated in Cardiology follow-up',
      detail: `${demoNames.riley} changed your role to Editor.`,
      folderId: 'f-481',
      documentId: null,
      isRead: false,
      readAt: null,
      createdAt: daysAgo(1, 1),
    },
    {
      notificationId: 'notif-sam-2',
      recipientUserId: 'u-sam',
      actorUserId: 'u-riley',
      actorName: demoNames.riley,
      eventType: 'DOCUMENT_UPLOADED',
      title: 'New document uploaded: Discharge summary.pdf',
      detail: `${demoNames.riley} uploaded a clinical record in Cardiology follow-up.`,
      folderId: 'f-481',
      documentId: docs[0].documentId,
      isRead: true,
      readAt: daysAgo(2, 4),
      createdAt: daysAgo(2, 6),
    },
  ];
  const seedNotes = [
    {
      noteId: 'note-seed-1',
      documentId: docs[0].documentId,
      folderId: 'f-481',
      authorId: 'u-riley',
      authorName: demoNames.riley,
      authorRole: 'OWNER',
      body: 'Echocardiogram stable at EF 55%. Continue beta-blocker therapy and schedule 30-day cardiology clinic follow-up.',
      createdAt: daysAgo(2, 3),
    },
    {
      noteId: 'note-seed-2',
      documentId: docs[0].documentId,
      folderId: 'f-481',
      authorId: 'u-alex',
      authorName: demoNames.alex,
      authorRole: 'EDITOR',
      body: 'Reviewed discharge medications with surgical team; anticoagulation hold cleared post-procedure.',
      createdAt: daysAgo(0, 2),
    },
    {
      noteId: 'note-seed-3',
      documentId: docs[5].documentId,
      folderId: 'f-439',
      authorId: 'u-jamie',
      authorName: demoNames.jamie,
      authorRole: 'OWNER',
      body: 'CBC and metabolic panel verified. Potassium within normal range; no repeat draw required today.',
      createdAt: daysAgo(1, 5),
    },
  ];
  const trendEvents = [
    ev('t1', daysAgo(0, 1), 'AUTH_LOGIN', demoNames.riley, 'Workstation login', null, null),
    ev('t2', daysAgo(0, 3), 'AUTH_LOGIN', demoNames.alex, 'Workstation login', null, null),
    ev('t3', daysAgo(0, 4), 'AUTH_LOGIN', demoNames.sam, 'Workstation login', null, null),
    ev('t4', daysAgo(1, 2), 'AUTH_LOGIN', demoNames.riley, 'Workstation login', null, null),
    ev('t5', daysAgo(1, 5), 'AUTH_LOGIN', demoNames.alex, 'Workstation login', null, null),
    ev('t6', daysAgo(1, 6), 'AUTH_LOGIN', demoNames.jamie, 'Workstation login', null, null, { result: 'FAILURE' }),
    ev('t7', daysAgo(2, 2), 'AUTH_LOGIN', demoNames.riley, 'Workstation login', null, null),
    ev('t8', daysAgo(2, 5), 'AUTH_LOGIN', demoNames.sam, 'Workstation login', null, null),
    ev('t9', daysAgo(3, 1), 'AUTH_LOGIN', demoNames.alex, 'Workstation login', null, null),
    ev('t10', daysAgo(4, 2), 'AUTH_LOGIN', demoNames.riley, 'Workstation login', null, null),
    ev('t11', daysAgo(4, 4), 'AUTH_LOGIN', demoNames.sam, 'Workstation login', null, null),
    ev('t12', daysAgo(5, 3), 'AUTH_LOGIN', demoNames.alex, 'Workstation login', null, null),
    ev('t13', daysAgo(6, 2), 'AUTH_LOGIN', demoNames.riley, 'Workstation login', null, null),
    ev('t14', daysAgo(8, 3), 'AUTH_LOGIN', demoNames.alex, 'Workstation login', null, null),
    ev('t15', daysAgo(9, 2), 'AUTH_LOGIN', demoNames.riley, 'Workstation login', null, null),
    ev('t16', daysAgo(11, 3), 'AUTH_LOGIN', demoNames.sam, 'Workstation login', null, null),
  ];
  return {
    v: SCHEMA, demoNamesVersion: DEMO_NAMES_VERSION, epoch: uid(), krr: 1, users, folders, members, docs, versions, notifications: seedNotifications, notes: seedNotes, keys: {}, devices: {}, ctxs: {}, challenges: {}, backups: {}, rotations: seedRotations,
    events: [
      ev('e1', daysAgo(0, 2), 'DOCUMENT_UPLOADED', demoNames.riley, 'Discharge summary.pdf', 'TF-2026-00481', 'f-481'),
      ev('e2', daysAgo(0, 3), 'DOCUMENT_DOWNLOADED', demoNames.riley, 'Blood test results.pdf', 'TF-2026-00481', 'f-481'),
      ev('e5', daysAgo(1, 2), 'MEMBER_ROLE_CHANGED', demoNames.riley, demoNames.sam, 'TF-2026-00481', 'f-481', { detail: 'Role: Editor' }),
      ev('e3', daysAgo(1, 5), 'DOCUMENT_VERSION_ADDED', demoNames.alex, 'Referral letter.pdf', 'TF-2026-00472', 'f-472'),
      ev('e6', daysAgo(2, 4), 'MEMBER_ADDED', demoNames.riley, demoNames.alex, 'TF-2026-00481', 'f-481', { detail: 'Role: Editor' }),
      ev('e4', daysAgo(3, 3), 'FOLDER_ACCESSED', demoNames.riley, 'Respiratory treatment', 'TF-2026-00398', 'f-398'),
      ev('k1', daysAgo(2, 3), 'ROTATION_COMMITTED', demoNames.riley, 'Cardiology follow-up', 'TF-2026-00481', 'f-481', { keyType: 'ENC', keyId: 'ks-481-2', detail: 'Key session transitioned to ks-481-2 · DEK rotated (2 versions)' }),
      ev('k2', daysAgo(5, 2), 'ROTATION_COMMITTED', demoNames.sam, 'Respiratory treatment', 'TF-2026-00398', 'f-398', { keyType: 'ENC', keyId: 'ks-398-2', detail: 'Key session transitioned to ks-398-2 · DEK rotated after key compromise' }),
      ev('k3', daysAgo(5, 3), 'KEY_COMPROMISE_REPORTED', demoNames.sam, 'enc_key_00181_old', 'TF-2026-00398', 'f-398', { keyType: 'ENC', keyId: 'enc_key_00181_old', detail: 'Compromised key revoked and folder DEK rotation queued' }),
      ev('k4', daysAgo(2, 4), 'ROTATION_STARTED', demoNames.riley, 'Cardiology follow-up', 'TF-2026-00481', 'f-481', { keyType: 'ENC', keyId: 'ks-481-2', detail: 'Member added · queued DEK rotation for 2 versions' }),
      ...trendEvents,
    ],
    adminEvents: [
      { eventId: 'a1', occurredAt: daysAgo(0, 4), type: 'ACCOUNT_STATUS_CHANGED', actorName: demoNames.admin, targetName: demoNames.jamie, staffId: 'ST-00163', result: 'Deactivated' },
      { eventId: 'a2', occurredAt: daysAgo(1, 3), type: 'ACCOUNT_CREATED', actorName: demoNames.admin, targetName: demoNames.sam, staffId: 'ST-00181', result: 'Created' },
      { eventId: 'a3', occurredAt: daysAgo(3, 2), type: 'ACCOUNT_UPDATED', actorName: demoNames.admin, targetName: demoNames.alex, staffId: 'ST-00157', result: 'Updated' },
      { eventId: 'a4', occurredAt: daysAgo(6, 4), type: 'ACCOUNT_REACTIVATED', actorName: demoNames.admin, targetName: demoNames.riley, staffId: 'ST-00142', result: 'Reactivated' },
    ],
  };
}

let S; // state
let dirty = false;
let queue = Promise.resolve();
const deletionTimers = new Map();
function enqueueMockWork(work) {
  const run = () => withMockLock(work);
  const next = queue.then(run, run);
  queue = next.catch(() => {});
  return next;
}

async function load() {
  S = await dbLoadOrSeed();
  for (const op of Object.values(S.operations ?? {})) {
    if (['PENDING', 'IN_PROGRESS'].includes(op.status)) scheduleDeletion(op);
  }
}
const save = () => dbSaveIfEpoch(S);

function scheduleDeletion(op) {
  if (deletionTimers.has(op.operationId)) return;
  const epoch = S.epoch;
  const delay = Math.max(0, Date.parse(op.createdAt) + DELETION_DELAY - Date.now());
  deletionTimers.set(op.operationId, setTimeout(() => {
    enqueueMockWork(async () => {
      try {
        await load();
        const current = S.operations?.[op.operationId];
        if (S.epoch !== epoch || !current || current.status === 'COMPLETED') return;
        const ids = new Set(S.docs.filter((doc) => doc.folderId === current.folderId).map((doc) => doc.documentId));
        S.docs = S.docs.filter((doc) => !ids.has(doc.documentId));
        S.versions = S.versions.filter((version) => !ids.has(version.documentId));
        Object.assign(current, { status: 'COMPLETED', updatedAt: iso(Date.now()), attemptCount: 1 });
        await save();
      } finally {
        deletionTimers.delete(op.operationId);
      }
    }).catch(() => {});
  }, delay));
}

/* ---------------- helpers ---------------- */
const passwordReset = (userId) => S.passwordResets?.[userId];
const validPassword = (value) => typeof value === 'string' && value.length >= 8 && value.length <= 128;
async function setPassword(userId, password) {
  const salt = uid();
  const hash = await hashRecord([salt, password]);
  (S.passwordResets ??= {})[userId] = { salt, hash };
  return salt;
}
const sessionDevice = () => sessionStorage.getItem('mock.device');
const browserDeviceKey = (userId) => `medshare.mock.device.${userId}`;
const browserDevice = (userId) => globalThis.localStorage?.getItem(browserDeviceKey(userId))
  ?? (sessionStorage.getItem('mock.uid') === userId ? sessionDevice() : null);
function clearMockSession() {
  for (const key of ['mock.uid', 'mock.passwordVersion', 'mock.sessionRevision', 'mock.device', 'mock.reauthenticatedAt']) sessionStorage.removeItem(key);
}
const me = () => {
  const userId = sessionStorage.getItem('mock.uid');
  const user = S.users.find((u) => u.userId === userId);
  const deviceId = sessionDevice();
  if (user?.status !== 'ACTIVE' || sessionStorage.getItem('mock.passwordVersion') !== (passwordReset(userId)?.salt ?? null)
    || sessionStorage.getItem('mock.sessionRevision') !== (S.sessionRevisions?.[userId] ?? null)
    || (deviceId && !S.devices[userId]?.some((d) => d.deviceId === deviceId))) return undefined;
  return user;
};
const isHospitalAdmin = (user) => Boolean(user?.isHospitalAdmin || user?.accountType === 'ADMIN');
const need = () => me() ?? fail(401, 'Not signed in.', 'UNAUTHENTICATED');
const needStaff = () => {
  const u = need();
  if (isHospitalAdmin(u) || u.status !== 'ACTIVE') {
    fail(403, 'Active clinical staff access is required.', 'FORBIDDEN');
  }
  return u;
};
const userOf = (id) => S.users.find((u) => u.userId === id);
const folderOf = (id) => S.folders.find((f) => f.folderId === id) ?? fail(404, 'Folder not found.', 'NOT_FOUND');
const mship = (folderId, userId) => S.members.find((m) => m.folderId === folderId && m.userId === userId && m.status === 'ACTIVE');
const must = (folderId, action = 'read') => {
  const m = mship(folderId, needStaff().userId);
  if (!m) fail(404, 'Folder not found.', 'NOT_FOUND');
  if (!hasFolderPermission(m, action)) fail(403, 'Your folder role does not allow this action.', 'FORBIDDEN');
  return m;
};
const isNotifVisible = (userId, n) => n.recipientUserId === userId && (!n.folderId || hasFolderPermission(mship(n.folderId, userId), 'read'));
const myKeys = (uidv = need().userId) => (S.keys[uidv] ??= []);
const activeKey = (uidv, purpose) => myKeys(uidv).find((k) => k.purpose === purpose && k.status === 'ACTIVE');

async function ensureDemoPeerKeys(targetUserId) {
  if (!SEEDED_DEMO_STAFF.has(targetUserId) || targetUserId === me()?.userId) return;
  const target = userOf(targetUserId);
  if (!target || target.status !== 'ACTIVE' || target.isHospitalAdmin) return;
  if (myKeys(targetUserId).length > 0) return;
  // Synthetic recipients use the existing quick-fill demo login for v1
  // fixtures. Do not put another user's handles in the active tab's vault.
  const passphrase = await deriveSilentBackupPassphrase(targetUserId, 'demo-password');
  const generated = [];
  for (const purpose of ['SIGN', 'ENC']) {
    const enrollment = await beginKeyEnrollment({ userId: targetUserId, purpose });
    const keyId = `${purpose === 'ENC' ? 'enc' : 'sig'}_key_${uid()}`;
    const { backup } = await finalizeLocalKey(enrollment, { keyId, passphrase, deriveArgon2id });
    generated.push({ keyId, purpose, backup, registration: enrollment.registration });
  }
  for (const { keyId, purpose, backup, registration } of generated) {
    S.backups[keyId] = backup;
    myKeys(targetUserId).push({
      keyId,
      purpose,
      status: 'ACTIVE',
      publicKey: registration.publicKey,
      publicKeyFingerprint: registration.publicKeyFingerprint,
      createdAt: iso(Date.now()),
    });
    S.krr += 1;
    dirty = true;
  }
}
const keyById = (keyId) => Object.values(S.keys).flat().find((k) => k.keyId === keyId);
const jobOf = (id) => S.rotations.find((r) => r.rotationId === id) ?? fail(404, 'Rotation not found.', 'NOT_FOUND');
const latestJob = (folderId) => S.rotations.find((r) => r.folderId === folderId) ?? null;
const isCurrentJob = (j) => latestJob(j.folderId)?.rotationId === j.rotationId;
const liveJob = (folderId) => {
  const j = latestJob(folderId);
  return j && BLOCKING.includes(j.status) ? j : null;
};
const SESSION_STATE = { PENDING: 'ROTATING', WAITING_FOR_KEY: 'WAITING_FOR_KEY', WAITING_FOR_CLIENT: 'WAITING_FOR_CLIENT', IN_PROGRESS: 'ROTATING', WAITING_FOR_OWNER: 'WAITING_FOR_OWNER', FAILED: 'FAILED' };
const stateOf = (folderId) => SESSION_STATE[liveJob(folderId)?.status] ?? 'READY';
const gate = (folderId) => { if (stateOf(folderId) !== 'READY') fail(409, 'Keys for this folder are being updated. Try again when the update finishes.', 'KEY_SESSION_ROTATING'); };
const eligibleMembers = (folderId) => S.members.filter((m) => {
  if (m.folderId !== folderId || !hasFolderPermission(m, 'read')) return false;
  const u = userOf(m.userId);
  return u?.status === 'ACTIVE' && !isHospitalAdmin(u);
});
const missingRecipients = (folderId) => eligibleMembers(folderId).filter((m) => !activeKey(m.userId, 'ENC')).map((m) => m.userId);
const recipientsFor = (folderId) => eligibleMembers(folderId).flatMap((m) => {
  const k = activeKey(m.userId, 'ENC');
  return k ? [{ membershipId: m.membershipId, recipientEncryptionKeyId: k.keyId, publicKey: k.publicKey }] : [];
});
const recipientsCurrent = (folderId, snapshot) => JSON.stringify(recipientsFor(folderId)) === JSON.stringify(snapshot);
const proofOf = (f) => f.policies.at(-1)?.signedPolicy ?? null;
const log = (type, extra = {}) => {
  dirty = true;
  const actor = me();
  const f = extra.folderId ? S.folders.find((x) => x.folderId === extra.folderId) : null;
  S.events.unshift({ eventId: uid(), occurredAt: iso(Date.now()), type, actorUserId: actor?.userId, actorName: actor?.name, folderName: f?.name ?? null, folderCode: f?.code, result: 'SUCCESS', ...extra });
};
const pushNotification = ({ recipientUserId, actorUserId, actorName, eventType, title, detail = null, folderId = null, documentId = null }) => {
  if (!recipientUserId) return;
  dirty = true;
  (S.notifications ??= []).unshift({
    notificationId: uid(),
    recipientUserId,
    actorUserId: actorUserId ?? null,
    actorName: actorName ?? null,
    eventType,
    title,
    detail,
    folderId,
    documentId,
    isRead: false,
    readAt: null,
    createdAt: iso(Date.now()),
  });
};
const notifyFolderMembers = ({ folderId, excludeUserId, eventType, title, detail = null, documentId = null }) => {
  const actor = me();
  const active = eligibleMembers(folderId);
  for (const m of active) {
    if (excludeUserId && m.userId === excludeUserId) continue;
    pushNotification({
      recipientUserId: m.userId,
      actorUserId: actor?.userId ?? null,
      actorName: actor?.name ?? null,
      eventType,
      title,
      detail,
      folderId,
      documentId,
    });
  }
};
const touch = (folderId) => { const f = S.folders.find((x) => x.folderId === folderId); if (f) f.updatedAt = iso(Date.now()); };
const activeRev = (v) => v.revisions.find((r) => r.cryptoRevisionId === v.activeRevisionId);
const realVersions = (folderId) => S.versions.filter((v) => !v.demo && S.docs.find((d) => d.documentId === v.documentId)?.folderId === folderId);

async function verifySigned(signed, userId, purposeCheck) {
  const key = activeKey(userId, 'SIGN') ?? fail(409, 'You need an active signing key.', 'KEY_NOT_READY');
  try { await verifyRecord(signed, await importSigningKey('spki', fromBase64url(key.publicKey))); } catch { fail(400, 'Invalid signature.', 'INVALID_SIGNATURE'); }
  if (purposeCheck && signed.record.purpose !== purposeCheck) fail(400, 'Unexpected signed record.', 'INVALID_SIGNATURE');
  if (signed.record.actorUserId !== userId || signed.record.actorSigningKeyId !== key.keyId) fail(400, 'Signer mismatch.', 'INVALID_SIGNATURE');
}

/* ---- rotation job lifecycle ---- */
const realItems = (j) => j.items.filter((i) => !i.sample);
const finishJob = (j, by) => {
  const f = folderOf(j.folderId);
  j.items.forEach((i) => { i.status = 'COMMITTED'; });
  f.initialKeySessionId ??= f.keySessionId;
  f.keySessionId = j.target.keySessionId; j.status = 'COMPLETED'; j.completedAt = iso(Date.now()); j.committedByName = by;
};
// Mọi thay đổi membership / khóa bị lộ đều thay DEK của TẤT CẢ version trong folder và cấp lại envelope cho người còn lại.
async function startRotation(folderId, reason) {
  const f = folderOf(folderId);
  const vs = S.versions.filter((v) => S.docs.find((d) => d.documentId === v.documentId)?.folderId === folderId);
  const items = [];
  for (const v of vs) {
    const rev = activeRev(v);
    items.push(rev ? {
      itemId: uid(), versionId: v.versionId, documentId: v.documentId, status: 'PENDING', error: null, staged: null,
      sourceCryptoRevisionId: rev.cryptoRevisionId, sourceCryptoManifestHash: await hashRecord(rev.signedManifest),
      authorRecordHash: rev.signedManifest.record.authorRecordHash, targetCryptoRevisionId: uid(),
    } : { itemId: uid(), versionId: v.versionId, documentId: v.documentId, status: 'PENDING', sample: true, error: null });
  }
  for (const m of eligibleMembers(folderId)) {
    await ensureDemoPeerKeys(m.userId);
  }
  const waitingFor = items.some((item) => !item.sample) ? missingRecipients(folderId) : [];
  const job = {
    rotationId: uid(), folderId, reason, status: waitingFor.length ? 'WAITING_FOR_KEY' : 'WAITING_FOR_CLIENT', waitingFor, generation: '0',
    createdAt: iso(Date.now()), policyVersion: f.policyVersion, completedAt: null, createdByName: need().name, claimedBy: null, committedByName: null, leaseExpiresAt: null,
    target: { keySessionId: `ks-${uid().slice(0, 8)}` }, recipients: [], items,
  };
  S.rotations.forEach((old) => {
    if (old.folderId === folderId && BLOCKING.includes(old.status)) {
      old.status = 'SUPERSEDED';
      old.claimedBy = null;
      old.leaseExpiresAt = null;
    }
  });
  // Không có gì để mã hoá lại phía client (folder rỗng hoặc chỉ có dữ liệu mẫu chưa mã hoá) → server hoàn tất ngay.
  if (!waitingFor.length && realItems(job).length === 0) finishJob(job, 'System');
  S.rotations.unshift(job);
  return job;
}
const refreshWaiting = () => S.rotations.forEach((j) => {
  if (j.status !== 'WAITING_FOR_KEY') return;
  j.waitingFor = missingRecipients(j.folderId);
  if (!j.waitingFor.length) j.status = 'WAITING_FOR_CLIENT';
});
const summary = (j) => {
  const f = S.folders.find((x) => x.folderId === j.folderId);
  const m = mship(j.folderId, me()?.userId);
  return {
    rotationId: j.rotationId, folderId: j.folderId, policyVersion: j.policyVersion, folderCode: f?.code, folderName: f?.name, reason: j.reason, status: j.status, generation: j.generation,
    createdAt: j.createdAt, completedAt: j.completedAt, total: j.items.length,
    done: j.status === 'COMPLETED' ? j.items.length : j.items.filter((i) => ['STAGED', 'COMMITTED'].includes(i.status)).length, failed: j.items.filter((i) => i.status === 'FAILED').length,
    claimedByName: j.claimedBy ? userOf(j.claimedBy)?.name : null, committedByName: j.committedByName,
    canClaim: isCurrentJob(j) && hasFolderPermission(m, 'prepareRotation') && ['PENDING', 'WAITING_FOR_CLIENT', 'IN_PROGRESS'].includes(j.status) && realItems(j).every((i) => hasEnvelope(j, i, m)),
    canCommit: isCurrentJob(j) && hasFolderPermission(m, 'commitRotation') && j.status === 'WAITING_FOR_OWNER',
    canRetry: isCurrentJob(j) && hasFolderPermission(m, 'retryRotation') && j.status === 'FAILED',
    waitingForNames: (j.waitingFor ?? []).map((u) => userOf(u)?.name),
  };
};
const itemDetail = (j, i) => {
  const v = S.versions.find((x) => x.versionId === i.versionId); const d = S.docs.find((x) => x.documentId === i.documentId);
  return { itemId: i.itemId, documentId: i.documentId, versionId: i.versionId, title: d?.title, versionNumber: v?.versionNumber, status: i.status, error: i.error, sample: !!i.sample,
    sourceCryptoRevisionId: i.sourceCryptoRevisionId, sourceCryptoManifestHash: i.sourceCryptoManifestHash, authorRecordHash: i.authorRecordHash, targetCryptoRevisionId: i.targetCryptoRevisionId };
};
const sourceRev = (i) => S.versions.find((v) => v.versionId === i.versionId).revisions.find((r) => r.cryptoRevisionId === i.sourceCryptoRevisionId);
// Nguồn hợp lệ cho rotation: người có envelope trên revision nguồn (kể cả key đã bị thu hồi/retired).
const hasEnvelope = (j, i, m) => !!sourceRev(i)?.envelopes.some((e) => e.membershipId === m.membershipId);
const multipart = (rev, extra, env, orig) => {
  const f = new FormData();
  f.append('ciphertext', new Blob([rev.ciphertext]), 'ciphertext.bin');
  f.append('signedManifest', JSON.stringify(rev.signedManifest));
  f.append('envelope', JSON.stringify(env));
  f.append('policyProof', JSON.stringify(rev.policyProof ?? null));
  if (rev.purpose === ROT_PURPOSE) { f.append('originalManifest', JSON.stringify(orig.signedManifest)); f.append('originalPolicyProof', JSON.stringify(orig.policyProof ?? null)); }
  return new Response(f);
};

/* ---------------- routes ---------------- */
const routes = [];
const on = (method, path, h) => routes.push([method, new RegExp('^' + path.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), h]);
const folderOut = (f, userId, include) => {
  const membership = mship(f.folderId, userId);
  const folder = {
    folderId: f.folderId, code: f.code, name: f.name, patientRef: f.patientRef, treatmentRef: f.treatmentRef, description: f.description, ownerName: userOf(f.ownerId)?.name,
    role: membership?.role,
    memberCount: new Set(S.members.filter((m) => m.folderId === f.folderId && m.status === 'ACTIVE').map((m) => m.userId)).size,
    updatedAt: f.updatedAt, status: f.status ?? 'ACTIVE', policyVersion: f.policyVersion, cryptoState: stateOf(f.folderId),
  };
  if (include === 'capabilities') folder.capabilities = folderCapabilities({ membership, folder });
  return folder;
};
const docOut = (d) => {
  const v = S.versions.find((x) => x.versionId === d.currentVersionId);
  return { ...d, currentVersionNumber: v?.versionNumber, size: v?.size, updatedAt: v?.createdAt, status: 'AVAILABLE' };
};
const myFolders = () => {
  const { userId } = needStaff();
  return S.folders.filter((f) => hasFolderPermission(mship(f.folderId, userId), 'read'));
};

/* auth */
on('POST', '/auth/login', async ({ b }) => {
  const u = S.users.find((x) => x.email === b.email);
  const reset = u && passwordReset(u.userId);
  if (!u || !b.password || (reset && await hashRecord([reset.salt, b.password]) !== reset.hash)) {
    fail(401, 'Email or password is incorrect.', 'INVALID_CREDENTIALS');
  }
  if (u.status !== 'ACTIVE') fail(403, 'This account is inactive.', 'ACCOUNT_INACTIVE');
  const previousDevice = browserDevice(u.userId);
  clearMockSession();
  sessionStorage.setItem('mock.uid', u.userId);
  if (reset) sessionStorage.setItem('mock.passwordVersion', reset.salt);
  if (S.sessionRevisions?.[u.userId]) sessionStorage.setItem('mock.sessionRevision', S.sessionRevisions[u.userId]);
  const device = S.devices[u.userId]?.find((d) => d.deviceId === previousDevice);
  if (device) {
    sessionStorage.setItem('mock.device', device.deviceId);
    device.lastActiveAt = iso(Date.now());
  }
  return { user: { ...u } };
});
on('GET', '/auth/me', () => ({ user: { ...need() } }));
on('POST', '/auth/logout', () => { clearMockSession(); return null; });
on('GET', '/auth/csrf', () => ({ csrfToken: 'mock' }));
on('POST', '/auth/reauthenticate', async ({ b }) => {
  const reset = passwordReset(need().userId);
  if (!b.password || (reset && await hashRecord([reset.salt, b.password]) !== reset.hash)) {
    fail(401, 'Password is incorrect.', 'INVALID_CREDENTIALS');
  }
  sessionStorage.setItem('mock.reauthenticatedAt', String(Date.now()));
  return { ok: true };
});
on('POST', '/auth/change-password', async ({ b }) => {
  const u = need();
  const previous = passwordReset(u.userId);
  if (!validPassword(b?.newPassword)) fail(400, 'Use 8–128 characters for the new password.', 'VALIDATION_ERROR');
  if (b.newPassword === b.currentPassword) fail(400, 'Choose a password you are not using now.', 'VALIDATION_ERROR');
  if (!b.currentPassword || (previous && await hashRecord([previous.salt, b.currentPassword]) !== previous.hash)) {
    fail(401, 'Password is incorrect.', 'INVALID_CREDENTIALS');
  }
  // Other tabs still hold the previous version, so only this tab stays signed in.
  sessionStorage.setItem('mock.passwordVersion', await setPassword(u.userId, b.newPassword));
  log('ACCOUNT_PASSWORD_CHANGE', { result: 'SUCCESS' });
  return { changed: true };
});
on('GET', '/departments', () => { need(); return DEFAULT_DEPARTMENTS; });
on('GET', '/users', async ({ q }) => {
  const actorId = need().userId;
  const needle = normalizeSearch(q.query).trim();
  const matches = S.users.filter((u) => u.status === 'ACTIVE' && !isHospitalAdmin(u)
    && normalizeSearch(`${u.name} ${u.email}`).includes(needle));
  for (const u of matches) {
    if (u.userId !== actorId) await ensureDemoPeerKeys(u.userId);
  }
  return matches.map(({ userId, name, email, staffId }) => ({ userId, name, email, staffId, hasKeys: !!activeKey(userId, 'ENC') && !!activeKey(userId, 'SIGN') }));
});

on('GET', '/dashboard/summary', () => {
  const u = needStaff();
  const fs = myFolders();
  const folderById = new Map(fs.map((f) => [f.folderId, f]));
  const roles = fs.map((f) => mship(f.folderId, u.userId)?.role);
  const myDocs = S.docs.filter((d) => folderById.has(d.folderId)).map((d) => {
    const out = docOut(d);
    const f = folderById.get(d.folderId);
    return {
      documentId: d.documentId,
      folderId: d.folderId,
      folderName: f?.name ?? null,
      folderCode: f?.code ?? null,
      patientRef: f?.patientRef ?? null,
      treatmentReference: f?.treatmentRef ?? null,
      documentName: d.title,
      category: d.category,
      currentVersionNumber: out.currentVersionNumber ?? 1,
      uploadedByName: d.uploadedByName ?? null,
      updatedAt: out.updatedAt ?? d.createdAt,
    };
  });
  myDocs.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  return {
    folderCount: fs.length,
    documentCount: myDocs.length,
    ownedCount: roles.filter((r) => r === 'OWNER').length,
    editorCount: roles.filter((r) => r === 'EDITOR').length,
    viewerCount: roles.filter((r) => r === 'VIEWER').length,
    recentFolders: [...fs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 5).map((f) => folderOut(f, u.userId)),
    recentDocuments: myDocs.slice(0, 6),
  };
});

on('GET', '/search', ({ q }) => {
  const u = needStaff();
  if (q.q !== undefined && typeof q.q !== 'string') {
    fail(400, 'Query must be a string.', 'VALIDATION_ERROR');
  }
  const trimmed = String(q.q ?? '').trim();
  if (Array.from(trimmed).length > 120) {
    fail(400, 'Query must be at most 120 characters.', 'VALIDATION_ERROR');
  }
  let limit = 20;
  if (q.limit !== undefined && q.limit !== '') {
    const rawLimit = String(q.limit);
    if (!/^[1-9][0-9]?$/.test(rawLimit) || Number(rawLimit) > 50) {
      fail(400, 'Limit must be between 1 and 50.', 'VALIDATION_ERROR');
    }
    limit = Number(rawLimit);
  }
  if (!trimmed) return { query: '', folders: [], documents: [] };
  const needle = trimmed.toLowerCase();
  const fs = myFolders();
  const folderById = new Map(fs.map((f) => [f.folderId, f]));

  const folders = fs
    .filter((f) => [f.name, f.patientRef, f.treatmentRef, f.code, f.folderId].some((v) => String(v ?? '').toLowerCase().includes(needle)))
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    .slice(0, limit)
    .map((f) => ({
      folderId: f.folderId,
      name: f.name,
      patientRef: f.patientRef,
      treatmentReference: f.treatmentRef,
      role: mship(f.folderId, u.userId)?.role,
      updatedAt: f.updatedAt,
    }));

  const documents = S.docs
    .filter((d) => folderById.has(d.folderId))
    .filter((d) => {
      const f = folderById.get(d.folderId);
      return [d.title, d.category, f?.patientRef, f?.treatmentRef, f?.name, f?.code]
        .some((v) => String(v ?? '').toLowerCase().includes(needle));
    })
    .map((d) => {
      const out = docOut(d);
      const f = folderById.get(d.folderId);
      return {
        documentId: d.documentId,
        folderId: d.folderId,
        folderName: f?.name ?? null,
        patientRef: f?.patientRef ?? null,
        treatmentReference: f?.treatmentRef ?? null,
        documentName: d.title,
        category: d.category,
        currentVersionNumber: out.currentVersionNumber ?? 1,
        updatedAt: out.updatedAt ?? d.createdAt,
      };
    })
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    .slice(0, limit);

  return { query: trimmed, folders, documents };
});

function normalizeMockNotification(n) {
  if (n?.eventType === 'MEMBER_REVOKED') {
    return {
      ...n,
      title: 'Folder access revoked',
      detail: 'Your access to a treatment folder was revoked.',
      folderId: null,
      documentId: null,
    };
  }
  return n;
}

on('GET', '/notifications', ({ q }) => {
  const u = needStaff();
  let limit = 30;
  if (q.limit !== undefined && q.limit !== '') {
    const rawLimit = String(q.limit);
    if (!/^[1-9][0-9]?$/.test(rawLimit) || Number(rawLimit) > 50) {
      fail(400, 'Limit must be between 1 and 50.', 'VALIDATION_ERROR');
    }
    limit = Number(rawLimit);
  }
  let unreadOnly = false;
  if (q.unreadOnly !== undefined && q.unreadOnly !== '') {
    const rawUnread = String(q.unreadOnly);
    if (!['1', 'true', '0', 'false'].includes(rawUnread)) {
      fail(400, 'unreadOnly must be true or false.', 'VALIDATION_ERROR');
    }
    unreadOnly = rawUnread === '1' || rawUnread === 'true';
  }
  const mine = (S.notifications ?? []).filter((n) => isNotifVisible(u.userId, n));
  const unreadCount = mine.filter((n) => !n.isRead).length;
  const rows = (unreadOnly ? mine.filter((n) => !n.isRead) : mine)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, limit)
    .map(normalizeMockNotification);
  return { notifications: rows, unreadCount };
});

on('PATCH', '/notifications/:id/read', ({ p }) => {
  const u = needStaff();
  const item = (S.notifications ?? []).find((n) => n.notificationId === p.id && isNotifVisible(u.userId, n));
  if (!item) fail(404, 'Notification not found.', 'NOTIFICATION_NOT_FOUND');
  item.isRead = true;
  item.readAt ??= iso(Date.now());
  return { notificationId: item.notificationId, isRead: true };
});

on('POST', '/notifications/read-all', () => {
  const u = needStaff();
  let updated = 0;
  const now = iso(Date.now());
  for (const n of S.notifications ?? []) {
    if (isNotifVisible(u.userId, n) && !n.isRead) {
      n.isRead = true;
      n.readAt = now;
      updated += 1;
    }
  }
  return { updated };
});

/* folders & members */
on('GET', '/folders', ({ q }) => myFolders().map((f) => folderOut(f, needStaff().userId, q.include)));
on('POST', '/folders', async ({ b }) => {
  const u = needStaff(); const sp = json(b.signedInitialPolicy);
  await verifySigned(sp, u.userId, 'initial-folder-policy/v1');
  if (sp.record.folderId !== b.folderId) fail(400, 'Policy folder mismatch.', 'INVALID_POLICY');
  if (b.description != null && (typeof b.description !== 'string' || Array.from(b.description).length > 1000)) {
    fail(400, 'Description must be at most 1,000 characters.', 'INVALID_FOLDER_INPUT');
  }
  const n = String(Math.floor(Math.random() * 90000) + 10000);
  const keySessionId = `ks-${uid().slice(0, 8)}`;
  const f = { folderId: b.folderId, code: `TF-2026-${n}`, name: b.name, patientRef: b.patientRef, treatmentRef: b.treatmentReference ?? b.treatmentRef ?? `TR-${n}`, description: b.description?.trim() || null, ownerId: u.userId, createdAt: iso(Date.now()), updatedAt: iso(Date.now()),
    policies: [{ version: 1, signedPolicy: sp }], policyVersion: 1, policyHash: await hashRecord(sp), keySessionId, initialKeySessionId: keySessionId };
  S.folders.unshift(f);
  S.members.push({ membershipId: uid(), folderId: f.folderId, userId: u.userId, role: 'OWNER', status: 'ACTIVE' });
  log('FOLDER_CREATED', { folderId: f.folderId, itemName: f.name });
  return folderOut(f, u.userId);
});
on('GET', '/folders/:id', ({ p, q }) => { const m = must(p.id); return folderOut(folderOf(p.id), m.userId, q.include); });
on('PATCH', '/folders/:id', ({ p, b }) => { must(p.id, 'renameFolder'); const f = folderOf(p.id); log('FOLDER_RENAMED', { folderId: p.id, itemName: b.name, detail: `Was “${f.name}”` }); Object.assign(f, { name: b.name, description: b.description, updatedAt: iso(Date.now()) }); return null; });
on('DELETE', '/folders/:id', ({ p }) => {
  const userId = needStaff().userId;
  const operations = S.operations ??= {};
  const existing = Object.values(operations).find((o) => o.folderId === p.id && o.requestedBy === userId);
  if (existing) return { operationId: existing.operationId, status: existing.status };
  must(p.id, 'deleteFolder');
  const folder = folderOf(p.id);
  const operationId = uid();
  const now = iso(Date.now());
  operations[operationId] = { operationId, folderId: p.id, requestedBy: userId, status: 'PENDING', createdAt: now, updatedAt: now, attemptCount: 0, nextRetryAt: null };
  log('FOLDER_DELETED', { folderId: p.id, itemName: folder.name });
  S.folders = S.folders.filter((f) => f.folderId !== p.id);
  S.members = S.members.filter((m) => m.folderId !== p.id);
  S.rotations = S.rotations.filter((r) => r.folderId !== p.id);
  scheduleDeletion(operations[operationId]);
  return { operationId, status: 'PENDING' };
});
on('GET', '/operations/:id', ({ p }) => {
  const userId = needStaff().userId;
  const op = S.operations?.[p.id];
  if (!op || op.requestedBy !== userId) fail(404, 'Operation not found.', 'OPERATION_NOT_FOUND');
  const { requestedBy, ...result } = op;
  return result;
});
on('GET', '/folders/:id/members', ({ p }) => { must(p.id); return S.members.filter((m) => m.folderId === p.id && m.status === 'ACTIVE').map((m) => { const u = userOf(m.userId); return { membershipId: m.membershipId, userId: u.userId, name: u.name, email: u.email, role: m.role, status: 'ACTIVE' }; }); });
on('POST', '/folders/:id/policy-contexts', ({ p, b }) => {
  must(p.id, 'manageMembers');
  if (b.action === 'ADD_MEMBER' && b.targetUserId) {
    const target = userOf(b.targetUserId);
    if (!target || target.status !== 'ACTIVE' || isHospitalAdmin(target)) {
      fail(409, 'Only active clinical staff members can be added to treatment folders.', 'INVALID_TARGET_USER');
    }
  }
  const c = { contextId: uid(), folderId: p.id, action: b.action, nonce: base64url(crypto.getRandomValues(new Uint8Array(16))), expiresAt: iso(Date.now() + 300000), expectedPolicyVersion: String(folderOf(p.id).policyVersion), targetUserId: b.targetUserId, membershipId: b.membershipId, role: b.role };
  Object.keys(c).forEach((k) => c[k] === undefined && delete c[k]);
  S.ctxs[c.contextId] = { ...c, used: false };
  return c;
});
async function applyPolicy(folderId, contextId, signedPolicy, action, validateTarget) {
  const c = S.ctxs[contextId];
  if (!c || c.used || c.action !== action || c.folderId !== folderId || Date.parse(c.expiresAt) < Date.now()) fail(400, 'Policy context is invalid or expired.', 'INVALID_POLICY');
  await verifySigned(signedPolicy, needStaff().userId, 'folder-policy/v1');
  const sc = signedPolicy?.record?.context;
  const sameOpt = (a, b) => (a ?? null) === (b ?? null);
  // R2-05: Bind the full canonical signed context (folder, action, target, role, nonce, expiry, policy version)
  // against the stored context BEFORE consuming it.
  if (!sc
      || sc.contextId !== contextId
      || sc.folderId !== c.folderId
      || sc.action !== c.action
      || sc.nonce !== c.nonce
      || sc.expiresAt !== c.expiresAt
      || String(sc.expectedPolicyVersion ?? '') !== String(c.expectedPolicyVersion ?? '')
      || !sameOpt(sc.targetUserId, c.targetUserId)
      || !sameOpt(sc.membershipId, c.membershipId)
      || !sameOpt(sc.role, c.role)) {
    fail(400, 'Policy context mismatch.', 'INVALID_POLICY');
  }
  validateTarget?.(c, sc);
  const f = folderOf(folderId);
  if (String(f.policyVersion) !== String(c.expectedPolicyVersion)) {
    fail(409, 'Policy context is stale.', 'POLICY_CONTEXT_STALE');
  }
  c.used = true; f.policyVersion += 1; f.policies.push({ version: f.policyVersion, signedPolicy }); f.policyHash = await hashRecord(signedPolicy);
  return c;
}
on('POST', '/folders/:id/members', async ({ p, b }) => {
  const u = needStaff();
  must(p.id, 'manageMembers');
  await ensureDemoPeerKeys(b.userId);
  const c = await applyPolicy(p.id, b.contextId, b.signedPolicy, 'ADD_MEMBER', (context) => {
    if (context.targetUserId !== b.userId) fail(400, 'Policy target mismatch.', 'INVALID_POLICY');
    if (b.role !== undefined && context.role !== b.role) fail(400, 'Policy role mismatch.', 'INVALID_POLICY');
    if (!['EDITOR', 'VIEWER'].includes(context.role)) fail(400, 'Invalid member role.', 'INVALID_POLICY');
    const target = userOf(b.userId);
    if (!target || target.status !== 'ACTIVE' || isHospitalAdmin(target)) {
      fail(409, 'Only active clinical staff members can be added to treatment folders.', 'INVALID_TARGET_USER');
    }
    if (!activeKey(b.userId, 'ENC') || !activeKey(b.userId, 'SIGN')) {
      fail(409, 'This colleague must sign in to the hospital portal at least once before being added.', 'MEMBER_KEYS_UNAVAILABLE');
    }
  });
  const m = { membershipId: uid(), folderId: p.id, userId: b.userId, role: c.role, status: 'ACTIVE' };
  S.members.push(m); touch(p.id);
  log('MEMBER_ADDED', { folderId: p.id, itemName: userOf(b.userId).name, detail: `Role: ${c.role}` });
  const folder = folderOf(p.id);
  const roleLabel = c.role ? c.role[0] + c.role.slice(1).toLowerCase() : 'Member';
  pushNotification({
    recipientUserId: b.userId,
    actorUserId: u.userId,
    actorName: u.name,
    eventType: 'MEMBER_ADDED',
    title: `Added to ${folder.name}`,
    detail: `${u.name} granted ${roleLabel} access.`,
    folderId: p.id,
  });
  const job = await startRotation(p.id, 'MEMBER_ADDED');
  return { rotationId: job?.rotationId ?? null };
});
on('PATCH', '/folders/:id/members/:mid', async ({ p, b }) => {
  const u = needStaff();
  must(p.id, 'manageMembers');
  let m;
  const c = await applyPolicy(p.id, b.contextId, b.signedPolicy, 'CHANGE_ROLE', (context) => {
    if (context.membershipId !== p.mid) fail(400, 'Policy target mismatch.', 'INVALID_POLICY');
    if (b.role !== undefined && context.role !== b.role) fail(400, 'Policy role mismatch.', 'INVALID_POLICY');
    if (!['EDITOR', 'VIEWER'].includes(context.role)) fail(400, 'Invalid member role.', 'INVALID_POLICY');
    m = S.members.find((x) => x.membershipId === p.mid && x.folderId === p.id && x.status === 'ACTIVE');
    if (!m) fail(404, 'Member not found.', 'NOT_FOUND');
    if (m.role === 'OWNER') fail(409, 'Folder Owner role cannot be changed.', 'CANNOT_MODIFY_OWNER');
  });
  m.role = c.role;
  log('MEMBER_ROLE_CHANGED', { folderId: p.id, itemName: userOf(m.userId).name, detail: `New role: ${c.role}` });
  const folder = folderOf(p.id);
  const roleLabel = c.role ? c.role[0] + c.role.slice(1).toLowerCase() : 'Member';
  pushNotification({
    recipientUserId: m.userId,
    actorUserId: u.userId,
    actorName: u.name,
    eventType: 'MEMBER_ROLE_CHANGED',
    title: `Permission updated in ${folder.name}`,
    detail: `${u.name} changed your role to ${roleLabel}.`,
    folderId: p.id,
  });
  const job = await startRotation(p.id, 'ROLE_CHANGED');
  return { rotationId: job?.rotationId ?? null };
});
on('DELETE', '/folders/:id/members/:mid', async ({ p, headers = {} }) => {
  const u = needStaff();
  must(p.id, 'manageMembers');
  const contextId = headers['X-Policy-Context-Id'];
  const signedPolicy = JSON.parse(new TextDecoder().decode(fromBase64url(headers['X-Policy-Signature'] ?? '')));
  let m;
  await applyPolicy(p.id, contextId, signedPolicy, 'REVOKE_MEMBER', (context) => {
    if (context.membershipId !== p.mid) fail(400, 'Policy target mismatch.', 'INVALID_POLICY');
    m = S.members.find((x) => x.membershipId === p.mid && x.folderId === p.id && x.status === 'ACTIVE');
    if (!m) fail(404, 'Member not found.', 'NOT_FOUND');
    if (m.role === 'OWNER') fail(409, 'Folder Owner cannot be removed.', 'CANNOT_MODIFY_OWNER');
  });
  m.status = 'REVOKED'; S.krr += 1;
  log('MEMBER_REVOKED', { folderId: p.id, itemName: userOf(m.userId).name });
  pushNotification({
    recipientUserId: m.userId,
    actorUserId: u.userId,
    actorName: u.name,
    eventType: 'MEMBER_REVOKED',
    title: 'Folder access revoked',
    detail: 'Your access to a treatment folder was revoked.',
    folderId: null,
    documentId: null,
  });
  const job = await startRotation(p.id, 'MEMBER_REVOKED');
  return { rotationId: job?.rotationId ?? null };
});
on('GET', '/folders/:id/policies/:v', ({ p }) => {
  must(p.id); const f = folderOf(p.id);
  const ids = new Set(S.members.filter((m) => m.folderId === p.id).map((m) => m.userId));
  return {
    policyVersion: Number(p.v), ownerUserId: f.ownerId, signedPolicy: f.policies.find((x) => x.version === Number(p.v))?.signedPolicy ?? null,
    bindings: [...ids].flatMap((u) => myKeys(u).map((k) => ({ userId: u, keyId: k.keyId, purpose: k.purpose, publicKey: k.publicKey, status: k.status }))),
  };
});
function folderSessions(folderId, { current = false } = {}) {
  must(folderId, current ? 'read' : 'viewKeySessionHistory');
  const f = folderOf(folderId);
  const jobs = S.rotations.filter((j) => j.folderId === folderId);
  const records = jobs.map((j) => ({
    sessionId: j.target.keySessionId, folderId, policyVersion: j.policyVersion ?? f.policyVersion,
    state: SESSION_STATE[j.status] ?? (j.status === 'COMPLETED' ? 'READY' : j.status),
    status: j.status, rotationId: j.rotationId, action: j.reason, updatedAt: j.completedAt ?? j.createdAt,
  }));
  const usedIds = new Set(records.map((r) => r.sessionId));
  const initialId = f.initialKeySessionId && !usedIds.has(f.initialKeySessionId)
    ? f.initialKeySessionId
    : !usedIds.has(f.keySessionId)
      ? f.keySessionId
      : `ks-init-${f.folderId}`;
  const initial = {
    sessionId: initialId,
    folderId, policyVersion: 1, state: 'READY', status: 'COMPLETED', rotationId: null, action: null, updatedAt: f.createdAt,
  };
  return current ? (records[0] ?? initial) : [...records, initial];
}
on('GET', '/folders/:id/key-sessions/current', ({ p }) => folderSessions(p.id, { current: true }));
on('GET', '/folders/:id/key-sessions', ({ p }) => ({ keySessions: folderSessions(p.id) }));

/* documents */
on('GET', '/folders/:id/documents', ({ p }) => { must(p.id); return S.docs.filter((d) => d.folderId === p.id).map(docOut); });
on('POST', '/folders/:id/upload-contexts', async ({ p, b }) => {
  const version = b?.purpose === 'NEW_VERSION';
  must(p.id, version ? 'uploadVersion' : 'upload'); gate(p.id);
  if (version ? Object.keys(b).length !== 3 || !b.documentId || !b.baseVersionId
    : b?.purpose !== 'NEW_DOCUMENT' || Object.keys(b).length !== 1) {
    fail(400, 'Invalid upload request.', 'INVALID_UPLOAD_CONTEXT_INPUT');
  }
  if (version) {
    const doc = S.docs.find((x) => x.documentId === b.documentId && x.folderId === p.id);
    if (!doc) fail(404, 'Document not found.', 'DOCUMENT_NOT_FOUND');
    if (doc.currentVersionId !== b.baseVersionId) fail(409, 'A newer version exists. Reload and try again.', 'VERSION_CONFLICT');
  }
  const u = need();
  if (!activeKey(u.userId, 'ENC') || !activeKey(u.userId, 'SIGN')) fail(409, 'Document access is unavailable on this workstation. Sign in again or contact Hospital IT.', 'KEY_NOT_READY');
  for (const m of eligibleMembers(p.id)) {
    if (m.userId !== u.userId) await ensureDemoPeerKeys(m.userId);
  }
  if (missingRecipients(p.id).length) fail(409, 'All active folder members must sign in to the hospital portal at least once before documents can be shared.', 'RECIPIENT_KEY_MISSING');
  const f = folderOf(p.id);
  const ctx = {
    contextId: uid(), purpose: b.purpose, expiresAt: iso(Date.now() + 600000), folderId: p.id, documentId: b.documentId ?? uid(), versionId: uid(), cryptoRevisionId: uid(),
    keySessionId: f.keySessionId, policyHash: f.policyHash, keyRegistryRevision: String(S.krr), recipients: recipientsFor(p.id),
  };
  if (version) ctx.baseVersionId = b.baseVersionId;
  S.ctxs[ctx.contextId] = { ...ctx, userId: u.userId, used: false };
  return ctx;
});
async function checkedEnvelopes(form, record, recipients) {
  try {
    const envelopes = json(form.get('envelopes'));
    await verifyEnvelopeSet(record, envelopes, recipients);
    return envelopes;
  } catch {
    fail(422, 'Envelopes must match each signed recipient and key exactly once.', 'RECIPIENTS_MISMATCH');
  }
}

async function acceptUpload(form, folderId, expectPurpose, documentId) {
  const u = need(); const ctx = S.ctxs[form.get('contextId')];
  const purpose = documentId ? 'NEW_VERSION' : 'NEW_DOCUMENT';
  if (!ctx || ctx.userId !== u.userId || ctx.folderId !== folderId || ctx.purpose !== purpose
      || (documentId && ctx.documentId !== documentId)) fail(409, 'Upload context not found.', 'CONTEXT_NOT_FOUND');
  if (ctx.used) fail(409, 'Upload context already used.', 'CONTEXT_USED');
  if (Date.parse(ctx.expiresAt) <= Date.now()) fail(409, 'Upload context expired.', 'CONTEXT_EXPIRED');
  if (!recipientsCurrent(folderId, ctx.recipients) || folderOf(folderId).policyHash !== ctx.policyHash) {
    fail(409, 'Folder recipients changed. Request a new upload context.', 'CONTEXT_STALE');
  }
  const sm = json(form.get('signedManifest')); const r = sm.record;
  await verifySigned(sm, u.userId);
  const fields = ['contextId', 'folderId', 'documentId', 'versionId', 'cryptoRevisionId', 'keySessionId', 'policyHash', 'keyRegistryRevision'];
  if (r.purpose !== expectPurpose || fields.some((k) => r[k] !== ctx[k]) || r.baseVersionId !== (ctx.baseVersionId ?? null)) {
    fail(422, 'Manifest does not match the upload context.', 'MANIFEST_MISMATCH');
  }
  const envelopes = await checkedEnvelopes(form, r, ctx.recipients);
  const buf = await form.get('ciphertext').arrayBuffer();
  if (await hashBytes(buf) !== r.ciphertextHash) fail(400, 'Ciphertext hash mismatch.', 'INVALID_MANIFEST');
  if (ctx.used) fail(409, 'Upload context already used.', 'CONTEXT_USED');
  if (documentId && ctx.baseVersionId !== docOr404(documentId).currentVersionId) {
    fail(409, 'A newer version exists. Reload and try again.', 'VERSION_CONFLICT');
  }
  ctx.used = true;
  const f = folderOf(folderId);
  return { ctx, version: { versionId: ctx.versionId, documentId: ctx.documentId, createdByName: u.name, createdAt: iso(Date.now()), size: buf.byteLength, activeRevisionId: ctx.cryptoRevisionId,
    revisions: [{ cryptoRevisionId: ctx.cryptoRevisionId, keySessionId: ctx.keySessionId, policyHash: ctx.policyHash, keyRegistryRevision: ctx.keyRegistryRevision, purpose: r.purpose, ciphertext: buf, signedManifest: sm, envelopes, policyProof: proofOf(f), createdAt: iso(Date.now()) }] } };
}
on('POST', '/folders/:id/documents', async ({ p, b }) => {
  must(p.id, 'upload'); gate(p.id);
  const { ctx, version } = await acceptUpload(b, p.id, 'document-upload/v1');
  version.versionNumber = 1; S.versions.push(version);
  const d = { documentId: ctx.documentId, folderId: p.id, title: b.get('title'), category: b.get('category'), uploadedByName: need().name, createdAt: iso(Date.now()), currentVersionId: version.versionId };
  S.docs.push(d); touch(p.id); log('DOCUMENT_UPLOADED', { folderId: p.id, itemName: d.title });
  notifyFolderMembers({
    folderId: p.id,
    excludeUserId: need().userId,
    eventType: 'DOCUMENT_UPLOADED',
    title: `New document uploaded: ${d.title}`,
    detail: `${need().name} uploaded a clinical record in ${folderOf(p.id).name}.`,
    documentId: d.documentId,
  });
  return { documentId: d.documentId, versionId: version.versionId };
});
const docOr404 = (id) => S.docs.find((d) => d.documentId === id) ?? fail(404, 'Document not found.', 'NOT_FOUND');
on('GET', '/documents/:id', ({ p }) => { const d = docOr404(p.id); must(d.folderId); return docOut(d); });
on('PATCH', '/documents/:id', ({ p, b }) => { const d = docOr404(p.id); must(d.folderId, 'updateDocument'); Object.assign(d, { title: b.title, category: b.category }); return null; });
on('DELETE', '/documents/:id', ({ p }) => {
  const d = docOr404(p.id); must(d.folderId, 'deleteDocument'); gate(d.folderId);
  S.versions = S.versions.filter((v) => v.documentId !== p.id);
  S.notes = (S.notes ?? []).filter((n) => n.documentId !== p.id);
  S.docs.splice(S.docs.indexOf(d), 1); log('DOCUMENT_DELETED', { folderId: d.folderId, itemName: d.title }); return null;
});
on('GET', '/documents/:id/notes', ({ p }) => {
  const u = needStaff();
  const d = docOr404(p.id);
  const membership = must(d.folderId);
  const notes = (S.notes ?? [])
    .filter((n) => n.documentId === d.documentId && n.folderId === d.folderId)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .map((n) => ({
      ...n,
      canDelete: canDeleteNote(membership, u.userId, n.authorId),
    }));
  return { notes };
});
on('POST', '/documents/:id/notes', ({ p, b }) => {
  const u = needStaff();
  const d = docOr404(p.id);
  const membership = must(d.folderId, 'addNote');
  const body = typeof b?.body === 'string' ? b.body.trim() : '';
  if (!body || Array.from(body).length > 2000) {
    fail(400, 'Clinical note must be between 1 and 2,000 characters.', 'INVALID_NOTE_BODY');
  }
  const note = {
    noteId: uid(),
    documentId: d.documentId,
    folderId: d.folderId,
    authorId: u.userId,
    authorName: u.name,
    authorRole: membership.role,
    body,
    createdAt: iso(Date.now()),
  };
  (S.notes ??= []).push(note);
  log('DOCUMENT_NOTE_ADDED', { folderId: d.folderId, itemName: d.title, targetId: note.noteId });
  notifyFolderMembers({
    folderId: d.folderId,
    excludeUserId: u.userId,
    eventType: 'NOTE_ADDED',
    title: `New clinical note on ${d.title}`,
    detail: `${u.name} added a note in ${folderOf(d.folderId).name}.`,
    documentId: d.documentId,
  });
  return { ...note, canDelete: canDeleteNote(membership, u.userId, note.authorId) };
});
on('DELETE', '/documents/:id/notes/:noteId', ({ p }) => {
  const u = needStaff();
  const d = docOr404(p.id);
  const membership = must(d.folderId);
  const notes = S.notes ??= [];
  const idx = notes.findIndex((n) => n.noteId === p.noteId && n.documentId === d.documentId && n.folderId === d.folderId);
  if (idx < 0) fail(404, 'Note not found.', 'NOTE_NOT_FOUND');
  const note = notes[idx];
  if (!canDeleteNote(membership, u.userId, note.authorId)) {
    fail(403, 'Only the folder Owner or an Editor who authored this note can delete it.', 'FORBIDDEN');
  }
  notes.splice(idx, 1);
  log('DOCUMENT_NOTE_DELETED', { folderId: d.folderId, itemName: d.title, targetId: p.noteId });
  return null;
});
on('GET', '/documents/:id/versions', ({ p }) => { const d = docOr404(p.id); must(d.folderId); return S.versions.filter((v) => v.documentId === p.id).sort((a, b) => b.versionNumber - a.versionNumber)
  .map((v) => ({ versionId: v.versionId, versionNumber: v.versionNumber, createdByName: v.createdByName, createdAt: v.createdAt, size: v.size, isCurrent: v.versionId === d.currentVersionId })); });
on('POST', '/documents/:id/versions', async ({ p, b }) => {
  const d = docOr404(p.id); must(d.folderId, 'uploadVersion'); gate(d.folderId);
  const { ctx, version } = await acceptUpload(b, d.folderId, 'document-version/v1', d.documentId);
  version.versionNumber = Math.max(...S.versions.filter((v) => v.documentId === p.id).map((v) => v.versionNumber)) + 1;
  S.versions.push(version); d.currentVersionId = version.versionId; touch(d.folderId); log('DOCUMENT_VERSION_ADDED', { folderId: d.folderId, itemName: d.title, detail: `v${version.versionNumber}` });
  notifyFolderMembers({
    folderId: d.folderId,
    excludeUserId: need().userId,
    eventType: 'DOCUMENT_VERSION_ADDED',
    title: `New version uploaded: ${d.title}`,
    detail: `${need().name} uploaded version ${version.versionNumber} in ${folderOf(d.folderId).name}.`,
    documentId: d.documentId,
  });
  return { versionId: version.versionId };
});
const verOr404 = (id) => S.versions.find((v) => v.versionId === id) ?? fail(404, 'Version not found.', 'NOT_FOUND');
on('GET', '/versions/:id/manifest', ({ p }) => {
  const v = verOr404(p.id); const d = docOr404(v.documentId); const m = must(d.folderId, 'openDocument'); gate(d.folderId);
  if (v.demo) return { versionId: v.versionId, documentId: d.documentId, folderId: d.folderId, demo: true };
  const rev = activeRev(v);
  // Envelope chỉ hợp lệ nếu gắn với key ĐANG ACTIVE của người đọc → key bị lộ không mở được bản mới.
  const env = rev.envelopes.find((e) => e.membershipId === m.membershipId && keyById(e.recipientEncryptionKeyId)?.status === 'ACTIVE')
    ?? fail(403, 'No key envelope for your current key on this version.', 'NO_ENVELOPE');
  const orig = v.revisions[0]; const rot = rev.signedManifest.record;
  return {
    versionId: v.versionId, documentId: d.documentId, folderId: d.folderId,
    activeRevision: { cryptoRevisionId: rev.cryptoRevisionId, keySessionId: rev.keySessionId, policyHash: rev.policyHash, keyRegistryRevision: rev.keyRegistryRevision, purpose: rev.purpose,
      ...(rev.purpose === ROT_PURPOSE ? { rotationId: rot.rotationId, itemId: rot.itemId, generation: rot.generation } : {}) },
    signedManifest: rev.signedManifest, envelope: env, policyProof: rev.policyProof,
    ...(rev.purpose === ROT_PURPOSE ? { originalManifest: orig.signedManifest, originalPolicyProof: orig.policyProof } : {}),
  };
});
on('GET', '/versions/:id/content', ({ p, q }) => {
  const v = verOr404(p.id); const d = docOr404(v.documentId); must(d.folderId, 'openDocument'); gate(d.folderId);
  if (v.demo) return new Blob(['demo']);
  if (q.cryptoRevisionId && q.cryptoRevisionId !== v.activeRevisionId) fail(409, 'The version was re-encrypted. Fetch a fresh manifest.', 'REVISION_CONFLICT');
  log('DOCUMENT_DOWNLOADED', { folderId: d.folderId, itemName: d.title, detail: `v${v.versionNumber}` });
  return new Blob([activeRev(v).ciphertext]);
});

/* keys */
const isBackupFormat = (format) => format === LEGACY_BACKUP || format === PASSPHRASE_BACKUP;
on('GET', '/users/me/keys', () => {
  const { userId } = need();
  return myKeys(userId).map((k) => {
    const backupFormat = S.backups[k.keyId]?.format;
    const sourceFolders = k.purpose === 'ENC' && ['COMPROMISED', 'REVOKED', 'RETIRED'].includes(k.status)
      ? myFolders().filter((folder) => {
        const membership = mship(folder.folderId, userId);
        return realVersions(folder.folderId).some((version) => activeRev(version)?.envelopes.some((envelope) => (
          envelope.membershipId === membership.membershipId && envelope.recipientEncryptionKeyId === k.keyId
        )));
      }) : [];
    return { keyId: k.keyId, purpose: k.purpose, status: k.status, publicKey: k.publicKey,
      publicKeyFingerprint: k.publicKeyFingerprint, createdAt: k.createdAt, revokedAt: k.revokedAt,
      backupFormat: isBackupFormat(backupFormat) ? backupFormat : null,
      hasActiveEnvelope: sourceFolders.length > 0,
      neededForRotation: sourceFolders.some(({ folderId }) => hasFolderPermission(mship(folderId, userId), 'prepareRotation') && Boolean(liveJob(folderId))),
    };
  });
});
on('POST', '/users/me/keys', async ({ b }) => {
  const u = need();
  if (!['ENC', 'SIGN'].includes(b.purpose)) fail(400, 'Unknown key purpose.');
  const spki = fromBase64url(b.publicKey);
  if (base64url(await sha256(spki)) !== b.publicKeyFingerprint) fail(400, 'Fingerprint mismatch.');
  const keyId = `${b.purpose === 'ENC' ? 'enc' : 'sig'}_key_${uid()}`;
  const record = { purpose: 'key-proof/v1', keyPurpose: b.purpose, userId: u.userId, keyId, nonce: base64url(crypto.getRandomValues(new Uint8Array(16))), expiresAt: iso(Date.now() + 300000) };
  const challenge = { userId: u.userId, keyId, purpose: b.purpose, nonce: record.nonce, expiresAt: record.expiresAt };
  let secret = null;
  if (b.purpose === 'ENC') {
    secret = crypto.getRandomValues(new Uint8Array(32));
    const label = await sha256(canonicalBytes(record));
    challenge.ciphertext = base64url(await crypto.subtle.encrypt({ name: 'RSA-OAEP', label }, await importEncryptionKey('spki', spki), secret));
  } else await importSigningKey('spki', spki);
  myKeys().push({ keyId, purpose: b.purpose, status: 'PENDING_VERIFICATION', publicKey: b.publicKey, publicKeyFingerprint: b.publicKeyFingerprint, createdAt: iso(Date.now()) });
  S.challenges[keyId] = { record, secret: secret && base64url(secret) };
  return { keyId, challenge };
});
on('POST', '/users/me/keys/:id/activate', async ({ p, b }) => {
  const u = need(); const k = myKeys().find((x) => x.keyId === p.id) ?? fail(404, 'Key not found.', 'NOT_FOUND'); const ch = S.challenges[p.id];
  if (!ch || k.status !== 'PENDING_VERIFICATION') fail(409, 'Key is not waiting for verification.', 'INVALID_STATE');
  if (!S.backups[p.id]) fail(409, 'Save the encrypted key backup before activating this key.', 'BACKUP_REQUIRED');
  if (k.purpose === 'ENC') { if (b.response !== ch.secret) fail(400, 'Challenge answer is wrong.', 'INVALID_PROOF'); }
  else { try { await verifyRecord({ record: ch.record, signature: b.response }, await importSigningKey('spki', fromBase64url(k.publicKey))); } catch { fail(400, 'Challenge signature is wrong.', 'INVALID_PROOF'); } }
  myKeys().filter((x) => x.purpose === k.purpose && x.status === 'ACTIVE').forEach((x) => { x.status = 'RETIRED'; });
  k.status = 'ACTIVE'; delete S.challenges[p.id]; S.krr += 1; refreshWaiting();
  log('KEY_REGISTERED', { keyType: k.purpose, keyId: k.keyId, result: 'SUCCESS', detail: `Key activated for ${u.name}` });
  return { keyId: k.keyId, status: k.status };
});
const invalidBackup = () => fail(400, 'Invalid encrypted key backup.', 'INVALID_KEY_BACKUP');
const backupConflict = () => fail(409, 'The active keys or backups changed. Try again.', 'KEY_BACKUP_CONFLICT');

function checkBackup(backup, userId, { keyId, purpose, publicKeyFingerprint }) {
  try {
    const { ciphertext, ...header } = backup;
    const { format, salt, nonce } = header;
    const expected = { format, userId, keyId, purpose, publicKeyFingerprint, kdf: backupProfile, salt, nonce };
    if (isBackupFormat(format)
      && salt.length === 22 && fromBase64url(salt).length === 16
      && nonce.length === 16 && fromBase64url(nonce).length === 12
      && ciphertext.length <= 8192 && fromBase64url(ciphertext).length > 16
      && base64url(canonicalBytes(header)) === base64url(canonicalBytes(expected))) return;
  } catch { /* malformed JSON fields or non-canonical base64url */ }
  invalidBackup();
}

on('PUT', '/users/me/keys/:id/backup', ({ p, b }) => {
  const { userId } = need();
  const key = myKeys(userId).find((k) => k.keyId === p.id) ?? fail(404, 'Key not found.', 'KEY_NOT_FOUND');
  if (key.status !== 'PENDING_VERIFICATION') fail(409, 'Key is not waiting for verification.', 'KEY_NOT_PENDING');
  checkBackup(b?.backup, String(userId), key);
  S.backups[p.id] = structuredClone(b.backup);
  log('KEY_BACKUP_SAVED', { keyType: key.purpose, keyId: key.keyId, result: 'SUCCESS' });
  return { saved: true };
});
function requireRecentReauthentication() {
  const reauthenticatedAt = Number(sessionStorage.getItem('mock.reauthenticatedAt'));
  const age = Date.now() - reauthenticatedAt;
  if (!Number.isFinite(age) || age < 0 || age > 5 * 60 * 1000) {
    fail(403, 'Confirm your current password.', 'REAUTHENTICATION_REQUIRED');
  }
}
on('POST', '/users/me/keys/reprotect-backups', async ({ b, isActive }) => {
  const userId = String(needStaff().userId);
  requireRecentReauthentication();
  const input = structuredClone(b ?? {});
  const { entries, signature } = input;
  if (!Array.isArray(entries) || entries.length !== 2
    || Object.keys(input).some((k) => !['entries', 'signature'].includes(k))
    || entries.some((e) => typeof e?.keyId !== 'string' || typeof e.previousSha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(e.previousSha256) || e.backup?.format !== PASSPHRASE_BACKUP
      || Object.keys(e).some((k) => !['keyId', 'previousSha256', 'backup'].includes(k)))
    || entries[0].keyId === entries[1].keyId) invalidBackup();

  const active = myKeys(userId).filter((key) => key.status === 'ACTIVE');
  const signing = active.find((key) => key.purpose === 'SIGN');
  if (active.length !== 2 || !signing || !active.some((key) => key.purpose === 'ENC')) backupConflict();
  const digests = [];
  for (const { keyId, previousSha256, backup } of entries) {
    const key = active.find((k) => k.keyId === keyId);
    if (!key) backupConflict();
    const previous = S.backups[keyId] ?? fail(409, 'No backup saved for this key.', 'KEY_BACKUP_REQUIRED');
    checkBackup(previous, userId, key);
    checkBackup(backup, userId, key);
    if (await sha256Hex(canonicalBytes(previous)) !== previousSha256) backupConflict();
    if (backup.ciphertext === previous.ciphertext) invalidBackup();
    digests.push({ keyId, previousSha256, nextSha256: await sha256Hex(canonicalBytes(backup)) });
  }
  digests.sort((a, b) => a.keyId < b.keyId ? -1 : 1);
  const record = { purpose: 'medkey/reprotect-backups/v1', userId, entries: digests };
  try {
    await verifyRecord({ record, signature }, await importSigningKey('spki', fromBase64url(signing.publicKey)));
  } catch {
    fail(400, 'Invalid backup replacement signature.', 'INVALID_KEY_PROOF');
  }
  // mockHandle persists the whole state even on errors. Do not mutate either backup before all checks pass.
  if (!isActive()) throw new DOMException('The operation was aborted.', 'AbortError');
  for (const { keyId, backup } of entries) S.backups[keyId] = backup;
  log('KEY_BACKUPS_REPROTECTED', { keyIds: digests.map(({ keyId }) => keyId) });
  return { saved: true };
});
on('GET', '/users/me/keys/:id/backup', ({ p }) => {
  const k = myKeys().find((x) => x.keyId === p.id) ?? fail(404, 'Key not found.', 'NOT_FOUND');
  if (!['ACTIVE', 'RETIRED', 'COMPROMISED', 'REVOKED'].includes(k.status)) fail(404, 'No backup saved for this key.', 'NOT_FOUND');
  return { backup: S.backups[p.id] ?? fail(404, 'No backup saved for this key.', 'NOT_FOUND'), publicKey: k.publicKey, binding: { userId: need().userId, keyId: k.keyId, purpose: k.purpose, publicKeyFingerprint: k.publicKeyFingerprint } };
});
on('POST', '/users/me/keys/:id/compromise', async ({ p }) => {
  const u = need(); const k = myKeys().find((x) => x.keyId === p.id) ?? fail(404, 'Key not found.', 'NOT_FOUND');
  if (['COMPROMISED', 'REVOKED'].includes(k.status)) return { keyId: k.keyId, status: k.status, rotationIds: k.compromiseRotationIds ?? [] };
  if (!['ACTIVE', 'RETIRED'].includes(k.status)) fail(409, 'This key cannot be reported.', 'INVALID_STATE');
  k.status = 'COMPROMISED'; k.revokedAt = iso(Date.now()); S.krr += 1;
  log('KEY_COMPROMISE_REPORTED', { keyType: k.purpose, keyId: k.keyId, result: 'SUCCESS', detail: 'Key revoked. Sessions closed. Document keys will be replaced.' });
  const affected = [];
  if (k.purpose === 'ENC') {
    for (const f of S.folders.filter((x) => mship(x.folderId, u.userId))) {
      const touched = realVersions(f.folderId).some((v) => activeRev(v)?.envelopes.some((e) => e.recipientEncryptionKeyId === k.keyId));
      if (!touched) continue;
      const job = await startRotation(f.folderId, 'KEY_COMPROMISE');
      if (job) affected.push(job.rotationId);
    }
  }
  k.compromiseRotationIds = affected;
  (S.sessionRevisions ??= {})[u.userId] = uid();
  clearMockSession();
  return { keyId: k.keyId, status: k.status, rotationIds: affected };
});
on('GET', '/users/me/devices', () => ({
  devices: (S.devices[need().userId] ?? []).map((d) => ({ ...d, isCurrent: d.deviceId === sessionDevice() })),
}));
on('POST', '/users/me/devices', ({ b }) => {
  const userId = need().userId;
  const name = typeof b?.name === 'string' ? b.name.trim() : '';
  if (!name || Array.from(name).length > 120) fail(400, 'Use 1–120 characters for the browser name.', 'VALIDATION_ERROR');
  const now = iso(Date.now());
  const devices = S.devices[userId] ??= [];
  let d = devices.find((item) => item.deviceId === browserDevice(userId));
  if (d) Object.assign(d, { name, lastActiveAt: now });
  else {
    d = { deviceId: uid(), name, createdAt: now, lastActiveAt: now, status: 'ACTIVE' };
    devices.push(d);
  }
  sessionStorage.setItem('mock.device', d.deviceId);
  globalThis.localStorage?.setItem(browserDeviceKey(userId), d.deviceId);
  log('DEVICE_REGISTERED', { itemName: name });
  return { ...d, isCurrent: true };
});
on('DELETE', '/users/me/devices/:id', ({ p }) => {
  const userId = need().userId;
  const devices = S.devices[userId] ?? [];
  const index = devices.findIndex((d) => d.deviceId === p.id);
  if (index < 0) fail(404, 'Device not found.', 'DEVICE_NOT_FOUND');
  const currentSessionRevoked = sessionDevice() === p.id;
  devices.splice(index, 1);
  log('DEVICE_REVOKED', { targetId: p.id });
  if (currentSessionRevoked) clearMockSession();
  return { revoked: true, currentSessionRevoked };
});

/* rotation */
on('GET', '/key-rotations', () => {
  const { userId } = needStaff();
  return S.rotations.filter((j) => hasFolderPermission(mship(j.folderId, userId), 'prepareRotation')).map(summary);
});
on('GET', '/key-rotations/:id', ({ p }) => {
  const j = jobOf(p.id); const m = mship(j.folderId, needStaff().userId); if (!hasFolderPermission(m, 'prepareRotation')) fail(403, 'Not allowed.', 'FORBIDDEN');
  return { ...summary(j), keySessionId: j.target.keySessionId, policyHash: j.target.policyHash, keyRegistryRevision: j.target.keyRegistryRevision, itemIds: realItems(j).map((i) => i.itemId), items: j.items.map((i) => itemDetail(j, i)),
    recipientNames: (j.status === 'COMPLETED' || j.generation !== '0' ? j.recipients : recipientsFor(j.folderId)).map((r) => userOf(S.members.find((m) => m.membershipId === r.membershipId)?.userId)?.name) };
});
on('POST', '/key-rotations/:id/claim', ({ p }) => {
  const j = jobOf(p.id); const m = mship(j.folderId, needStaff().userId);
  if (!hasFolderPermission(m, 'prepareRotation')) fail(403, 'Only Owners and Editors can run a key update.', 'FORBIDDEN');
  if (!isCurrentJob(j)) fail(409, 'This key update is no longer current.', 'ROTATION_NOT_CURRENT');
  if (j.status === 'IN_PROGRESS' && j.claimedBy !== need().userId && Date.parse(j.leaseExpiresAt) > Date.now()) fail(409, 'Another member is already running this key update.', 'LEASE_HELD');
  if (!['PENDING', 'WAITING_FOR_CLIENT', 'IN_PROGRESS'].includes(j.status)) fail(409, j.status === 'WAITING_FOR_KEY' ? 'Waiting for a member to register new keys.' : 'This key update cannot be claimed now.', 'INVALID_STATE');
  if (missingRecipients(j.folderId).length) fail(409, 'An active folder member needs an encryption key.', 'RECIPIENT_KEY_MISSING');
  if (!realItems(j).every((i) => hasEnvelope(j, i, m))) fail(403, 'You do not hold a valid source key for these documents.', 'NO_VALID_SOURCE');
  const f = folderOf(j.folderId);
  j.generation = String(Number(j.generation) + 1); j.claimedBy = need().userId; j.status = 'IN_PROGRESS'; j.leaseExpiresAt = iso(Date.now() + 300000);
  j.target = { ...j.target, policyHash: f.policyHash, keyRegistryRevision: String(S.krr) }; j.recipients = recipientsFor(j.folderId);
  j.items.forEach((i) => { i.status = i.sample ? 'STAGED' : 'PENDING'; i.staged = null; i.error = null; });
  return { generation: j.generation, leaseExpiresAt: j.leaseExpiresAt };
});
const lease = (j) => {
  const membership = must(j.folderId, 'prepareRotation');
  if (!isCurrentJob(j)) fail(409, 'This key update is no longer current.', 'ROTATION_NOT_CURRENT');
  if (j.claimedBy !== need().userId || j.status !== 'IN_PROGRESS' || Date.parse(j.leaseExpiresAt) < Date.now()) fail(409, 'You no longer hold the lease for this key update.', 'LEASE_LOST');
  return membership;
};
on('POST', '/key-rotations/:id/lease/renew', ({ p }) => { const j = jobOf(p.id); lease(j); j.leaseExpiresAt = iso(Date.now() + 300000); return { leaseExpiresAt: j.leaseExpiresAt }; });
on('POST', '/key-rotations/:id/review/renew', ({ p, q }) => {
  const j = jobOf(p.id);
  must(j.folderId, 'commitRotation');
  if (!isCurrentJob(j) || j.status !== 'WAITING_FOR_OWNER' || String(q.generation) !== String(j.generation)) {
    fail(409, 'This rotation is no longer ready for review.', 'ROTATION_NOT_READY');
  }
  j.reviewLeaseExpiresAt = iso(Date.now() + 300000);
  return { generation: j.generation, leaseExpiresAt: j.reviewLeaseExpiresAt };
});
on('GET', '/key-rotations/:id/items', ({ p }) => {
  const j = jobOf(p.id); lease(j);
  return realItems(j).map((i) => { const r = sourceRev(i); const rec = r.signedManifest.record;
    return { ...itemDetail(j, i), recipients: j.recipients,
      source: { cryptoRevisionId: r.cryptoRevisionId, keySessionId: r.keySessionId, policyHash: r.policyHash, keyRegistryRevision: r.keyRegistryRevision, purpose: r.purpose,
        ...(r.purpose === ROT_PURPOSE ? { rotationId: rec.rotationId, itemId: rec.itemId, generation: rec.generation } : {}) } }; });
});
on('GET', '/key-rotations/:id/items/:itemId/source', ({ p }) => {
  const j = jobOf(p.id); const m = lease(j); const i = j.items.find((x) => x.itemId === p.itemId) ?? fail(404, 'Item not found.', 'NOT_FOUND');
  const rev = sourceRev(i); const env = rev.envelopes.find((e) => e.membershipId === m.membershipId) ?? fail(403, 'No source envelope for you.', 'NO_VALID_SOURCE');
  return multipart(rev, null, env, S.versions.find((v) => v.versionId === i.versionId).revisions[0]);
});
on('PUT', '/key-rotations/:id/items/:itemId/result', async ({ p, b }) => {
  const j = jobOf(p.id); lease(j); const i = j.items.find((x) => x.itemId === p.itemId) ?? fail(404, 'Item not found.', 'NOT_FOUND');
  if (!recipientsCurrent(j.folderId, j.recipients)) fail(409, 'Folder recipients changed. Prepare the rotation again.', 'ROTATION_RESULT_STALE');
  const sm = json(b.get('signedManifest')); const r = sm.record;
  await verifySigned(sm, need().userId, ROT_PURPOSE);
  if (r.rotationId !== j.rotationId || r.itemId !== i.itemId || r.generation !== j.generation || r.cryptoRevisionId !== i.targetCryptoRevisionId || r.keySessionId !== j.target.keySessionId || r.sourceCryptoRevisionId !== i.sourceCryptoRevisionId) fail(400, 'Rotation manifest does not match the job.', 'INVALID_MANIFEST');
  if (r.authorRecordHash !== i.authorRecordHash) fail(400, 'Author record must not change during rotation.', 'INVALID_MANIFEST');
  if (r.folderId !== j.folderId || r.documentId !== i.documentId || r.versionId !== i.versionId
      || r.policyHash !== j.target.policyHash || r.keyRegistryRevision !== j.target.keyRegistryRevision
      || r.sourceCryptoManifestHash !== i.sourceCryptoManifestHash) fail(422, 'Rotation context changed.', 'MANIFEST_MISMATCH');
  const envelopes = await checkedEnvelopes(b, r, j.recipients);
  const buf = await b.get('ciphertext').arrayBuffer();
  if (await hashBytes(buf) !== r.ciphertextHash) fail(400, 'Ciphertext hash mismatch.', 'INVALID_MANIFEST');
  i.staged = { ciphertext: buf, signedManifest: sm, envelopes }; i.status = 'STAGED';
  if (j.items.every((x) => x.status === 'STAGED')) j.status = 'WAITING_FOR_OWNER';
  return null;
});
on('GET', '/key-rotations/:id/items/:itemId/result', ({ p }) => {
  const j = jobOf(p.id); const m = must(j.folderId, 'commitRotation'); const i = j.items.find((x) => x.itemId === p.itemId) ?? fail(404, 'Item not found.', 'NOT_FOUND');
  if (!i.staged) fail(409, 'Nothing staged for this item.', 'INVALID_STATE');
  const env = i.staged.envelopes.find((e) => e.membershipId === m.membershipId) ?? fail(403, 'No staged envelope for you. Set up your keys first.', 'NO_ENVELOPE');
  const v = S.versions.find((x) => x.versionId === i.versionId);
  return multipart({ ciphertext: i.staged.ciphertext, signedManifest: i.staged.signedManifest, policyProof: proofOf(folderOf(j.folderId)), purpose: ROT_PURPOSE }, null, env, v.revisions[0]);
});
on('POST', '/key-rotations/:id/commit', async ({ p, b }) => {
  const j = jobOf(p.id); must(j.folderId, 'commitRotation');
  if (!isCurrentJob(j)) fail(409, 'This key update is no longer current.', 'ROTATION_NOT_CURRENT');
  if (j.status !== 'WAITING_FOR_OWNER') fail(409, 'This key update is not ready to be activated.', 'INVALID_STATE');
  if (!recipientsCurrent(j.folderId, j.recipients)) fail(409, 'Folder recipients changed. Prepare the rotation again.', 'ROTATION_RESULT_STALE');
  const sc = json(b.signedCommit); await verifySigned(sc, need().userId, 'rotation-commit/v1');
  const r = sc.record;
  if (r.rotationId !== j.rotationId || r.generation !== j.generation || r.keySessionId !== j.target.keySessionId || r.policyHash !== j.target.policyHash || r.results.length !== realItems(j).length) fail(400, 'Commit does not match the key update.', 'INVALID_COMMIT');
  for (const i of realItems(j)) {
    const res = r.results.find((x) => x.itemId === i.itemId);
    if (!res || res.cryptoRevisionId !== i.targetCryptoRevisionId || res.manifestHash !== await hashRecord(i.staged.signedManifest)) fail(400, 'Commit result mismatch.', 'INVALID_COMMIT');
  }
  const f = folderOf(j.folderId); const rec = (i) => i.staged.signedManifest.record;
  for (const i of realItems(j)) {
    const v = S.versions.find((x) => x.versionId === i.versionId);
    v.revisions.push({ cryptoRevisionId: i.targetCryptoRevisionId, keySessionId: j.target.keySessionId, policyHash: j.target.policyHash, keyRegistryRevision: j.target.keyRegistryRevision, purpose: ROT_PURPOSE,
      ciphertext: i.staged.ciphertext, signedManifest: i.staged.signedManifest, envelopes: i.staged.envelopes, policyProof: proofOf(f), rotation: { rotationId: j.rotationId, itemId: i.itemId, generation: rec(i).generation }, createdAt: iso(Date.now()) });
    v.activeRevisionId = i.targetCryptoRevisionId;
    // Retain original signed evidence for verification, without old ciphertext or wrapped DEKs.
    for (const prior of v.revisions.slice(0, -1)) {
      prior.ciphertext = null;
      prior.envelopes = [];
    }
    i.staged = null;
  }
  finishJob(j, need().name);
  log('ROTATION_COMMITTED', {
    folderId: j.folderId,
    itemName: folderOf(j.folderId)?.name,
    keyType: 'ENC',
    keyId: j.target.keySessionId,
    detail: `Key session transitioned to ${j.target.keySessionId} · DEK rotated (${j.items.length} versions)`,
  });
  return { status: 'COMPLETED' };
});
function retryRotation({ p, b }) {
  const j = jobOf(p.id); must(j.folderId, 'retryRotation');
  requireRecentReauthentication();
  if (!isCurrentJob(j)) fail(409, 'This key update is no longer current.', 'ROTATION_NOT_CURRENT');
  const input = parseRotationRetry(b);
  if (!input) fail(400, 'Invalid rejection details.', 'INVALID_ROTATION_REJECTION');
  const { generation, rejectedItemIds } = input;
  if (rejectedItemIds) {
    if (generation !== Number(j.generation)) fail(409, 'Access update changed.', 'LEASE_EXPIRED');
    if (j.status !== 'WAITING_FOR_OWNER') fail(409, 'No update is pending review.', 'ROTATION_NOT_RETRYABLE');
    if (!recipientsCurrent(j.folderId, j.recipients)) fail(409, 'Recipients changed.', 'ROTATION_RESULT_STALE');
    const stagedIds = new Set(realItems(j).filter((i) => i.staged).map((i) => i.itemId));
    if (rejectedItemIds.some((id) => !stagedIds.has(id))) fail(404, 'Item not staged.', 'ROTATION_ITEM_NOT_FOUND');
  } else if (j.status !== 'FAILED') {
    fail(409, 'Only failed key updates can be retried.', 'ROTATION_NOT_RETRYABLE');
  }
  j.items.forEach((i) => {
    i.status = 'PENDING'; i.staged = null; i.error = null;
    if (!i.sample) i.targetCryptoRevisionId = uid();
  });
  j.status = 'PENDING'; j.claimedBy = null; j.leaseExpiresAt = null; j.reviewLeaseExpiresAt = null; j.completedAt = null;
  log('ROTATION_RETRIED', { folderId: j.folderId, result: 'SUCCESS' });
  return { rotationId: j.rotationId, folderId: j.folderId, status: j.status };
}
on('POST', '/rotations/:id/retry', retryRotation);
on('POST', '/key-rotations/:id/retry', retryRotation);

/* audit */
// Mặc định chỉ hiện hoạt động cá nhân. Chủ thư mục có thể xem hoạt động trong thư mục đó.
// Sự kiện khóa & rotation nằm ở /key-rotations và category=KEY, không có trong audit.
const AUDIT_TYPES = /^(DOCUMENT_|FOLDER_|MEMBER_)/;
const HISTORY_TYPES = /^(DOCUMENT_|FOLDER_(CREATED|UPDATED|RENAMED|DELETED|DELETION_REQUESTED)|MEMBER_)/;
const KEY_SECURITY_TYPES = /^(KEY_|ROTATION_)/;
const ADMIN_SECURITY_KEY_SET = new Set([
  'KEY_COMPROMISE_REPORTED',
  'KEY_RETIRED',
  'KEY_ROTATED',
  'ROTATION_STARTED',
  'ROTATION_CLAIMED',
  'ROTATION_ITEM_STAGED',
  'ROTATION_READY_FOR_OWNER',
  'ROTATION_COMMITTED',
  'ROTATION_RETRIED',
  'ROTATION_NOT_NEEDED',
]);
const MOCK_ALLOWED_ADMIN_ROLES = new Set(['OWNER', 'EDITOR', 'VIEWER']);
const MOCK_OPERATIONAL_ENUM_RE = /^[A-Z][A-Z0-9_]{0,47}$/;

function redactAdminEvent(e) {
  const t = String(e.type ?? '').toUpperCase();
  if (t.startsWith('ADMIN_') || t.startsWith('ACCOUNT_')) {
    return {
      eventId: e.eventId,
      occurredAt: e.occurredAt,
      type: e.type,
      actorName: e.actorName ?? null,
      targetId: e.targetId ?? null,
      targetName: e.targetName ?? null,
      staffId: e.staffId ?? null,
      result: e.result ?? 'SUCCESS',
    };
  }
  let safeItemName = null;
  let safeDetail = null;
  if (t.startsWith('MEMBER_')) {
    safeItemName = e.itemName ?? null;
    // R2-07: Strictly validate member role values (never forward free-form detail suffixes).
    const roleMatch = typeof e.detail === 'string'
      ? /^(New role|Role):\s*(OWNER|EDITOR|VIEWER)$/i.exec(e.detail.trim())
      : null;
    if (roleMatch && MOCK_ALLOWED_ADMIN_ROLES.has(roleMatch[2].toUpperCase())) {
      const prefix = roleMatch[1][0].toUpperCase() + roleMatch[1].slice(1).toLowerCase();
      safeDetail = `${prefix}: ${roleMatch[2].toUpperCase()}`;
    }
  } else if (t.startsWith('KEY_') || t.startsWith('ROTATION_')) {
    safeItemName = e.keyId ?? e.folderCode ?? (t.startsWith('ROTATION_') ? 'Key rotation' : 'Key event');
    // R2-07: Map key/rotation details strictly to operational enum codes only.
    if (typeof e.detail === 'string' && MOCK_OPERATIONAL_ENUM_RE.test(e.detail.trim())) {
      safeDetail = e.detail.trim();
    } else if (typeof e.reason === 'string' && MOCK_OPERATIONAL_ENUM_RE.test(e.reason.trim())) {
      safeDetail = e.reason.trim();
    }
  } else if (t.startsWith('AUTH_')) {
    safeItemName = 'Workstation login';
  } else if (t.startsWith('DEVICE_')) {
    safeItemName = 'Device';
  } else if (t.startsWith('FOLDER_')) {
    safeItemName = 'Treatment folder';
  } else if (t.startsWith('DOCUMENT_') || t.startsWith('CIPHERTEXT_')) {
    safeItemName = 'Document';
  }
  return {
    eventId: e.eventId,
    occurredAt: e.occurredAt,
    type: e.type,
    actorUserId: e.actorUserId ?? null,
    actorName: e.actorName ?? null,
    itemName: safeItemName,
    folderName: null,
    folderCode: e.folderId ? (e.folderCode ?? null) : null,
    folderId: e.folderId ?? null,
    targetId: e.targetId ?? null,
    keyType: e.keyType ?? null,
    keyId: e.keyId ?? null,
    result: e.result ?? 'SUCCESS',
    ...(safeDetail ? { detail: safeDetail } : {}),
  };
}

function redactForCaller(u, e) {
  if (e.folderId && !hasFolderPermission(mship(e.folderId, u.userId), 'read')) {
    return {
      ...e,
      folderName: null,
      folderCode: null,
      itemName: null,
      detail: null,
    };
  }
  return e;
}

on('GET', '/audit-events', ({ q }) => {
  const u = need();
  if (q.scope === 'admin') {
    adminOnly();
    if (q.category === 'KEY') {
      return S.events.filter((e) => ADMIN_SECURITY_KEY_SET.has(e.type)).map(redactAdminEvent);
    }
    if (q.category === 'SYSTEM') {
      const systemEvents = S.events.filter((e) => !KEY_SECURITY_TYPES.test(e.type) && !/^DEVICE_/.test(e.type));
      return [...S.adminEvents, ...systemEvents]
        .map(redactAdminEvent)
        .sort((a, b) => String(b.occurredAt).localeCompare(String(a.occurredAt)));
    }
    return S.adminEvents.map(redactAdminEvent);
  }
  // R2-01: Hospital Administrators are isolated from clinical staff audit branches.
  needStaff();
  if (q.scope === 'history') {
    return S.events
      .filter((e) => HISTORY_TYPES.test(e.type) && e.actorUserId === u.userId)
      .map((e) => redactForCaller(u, e));
  }
  if (q.category === 'KEY') return S.events.filter((e) => /^KEY_/.test(e.type) && e.actorUserId === u.userId).map((e) => redactForCaller(u, e));
  if (q.folderId) {
    if (!hasFolderPermission(mship(q.folderId, u.userId), 'viewFolderActivity')) {
      fail(403, 'Only the folder Owner can view folder audit events.', 'FORBIDDEN');
    }
    return S.events.filter((e) => AUDIT_TYPES.test(e.type) && e.folderId === q.folderId);
  }
  return S.events
    .filter((e) => AUDIT_TYPES.test(e.type) && e.actorUserId === u.userId)
    .map((e) => redactForCaller(u, e));
});

on('GET', '/admin/key-rotations', () => {
  adminOnly();
  return {
    rotations: S.rotations.map((j) => {
      const f = S.folders.find((x) => x.folderId === j.folderId);
      return {
        rotationId: j.rotationId,
        folderId: j.folderId,
        folderCode: f?.code ?? `FL-${String(j.folderId ?? '').slice(0, 8)}`,
        policyVersion: j.policyVersion,
        keySessionId: j.target?.keySessionId ?? j.rotationId,
        reason: j.reason,
        status: j.status,
        generation: j.generation,
        createdAt: j.createdAt,
        completedAt: j.completedAt,
        total: j.items.length,
        done: j.status === 'COMPLETED' ? j.items.length : j.items.filter((i) => ['STAGED', 'COMMITTED'].includes(i.status)).length,
        failed: j.items.filter((i) => i.status === 'FAILED').length,
        claimedByName: j.claimedBy ? userOf(j.claimedBy)?.name : null,
        committedByName: j.committedByName,
      };
    }),
    nextPage: null,
  };
});

/* admin */
const adminOnly = () => (isHospitalAdmin(need()) ? true : fail(403, 'Hospital Administrator only.', 'FORBIDDEN'));
const adminLog = (type, u, result) => S.adminEvents.unshift({
  eventId: uid(), occurredAt: iso(Date.now()), type, actorName: need().name,
  targetId: u.userId, targetName: u.name, staffId: u.staffId, result,
});
on('GET', '/admin/analytics', ({ q }) => {
  adminOnly();
  let days = 14;
  if (q.days !== undefined && q.days !== '') {
    const rawDays = String(q.days);
    if (!/^(7|14|30)$/.test(rawDays)) {
      fail(400, 'days must be 7, 14, or 30.', 'VALIDATION_ERROR');
    }
    days = Number(rawDays);
  }
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const buckets = [];
  const byDate = new Map();
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const dt = new Date(todayUtc - offset * 86400000);
    const key = dt.toISOString().slice(0, 10);
    const entry = {
      date: key,
      label: dt.toLocaleDateString('en-US', { month: 'short', day: '2-digit', timeZone: 'UTC' }),
      logins: 0,
      uploads: 0,
      securityEvents: 0,
      failedEvents: 0,
    };
    buckets.push(entry);
    byDate.set(key, entry);
  }
  const cutoffMs = Date.parse(`${buckets[0].date}T00:00:00.000Z`);
  const eventBreakdown = { accounts: 0, signIns: 0, documents: 0, permissions: 0, security: 0 };
  let totalLogins = 0;
  let failedLogins = 0;
  let documentUploads = 0;
  let compromiseIncidents = 0;

  const allEvents = [...S.events, ...S.adminEvents];
  for (const e of allEvents) {
    const ts = Date.parse(e.occurredAt ?? '');
    if (Number.isFinite(ts) && ts < cutoffMs) continue;
    const dayKey = Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : null;
    const bucket = dayKey ? byDate.get(dayKey) : null;
    const t = String(e.type ?? '').toUpperCase();
    const res = String(e.result ?? '').toUpperCase();

    let isSecurity = false;
    if (t.startsWith('ADMIN_') || t.startsWith('ACCOUNT_')) eventBreakdown.accounts += 1;
    else if (t.startsWith('AUTH_')) eventBreakdown.signIns += 1;
    else if (t.startsWith('DOCUMENT_') || t.startsWith('FOLDER_') || t.startsWith('CIPHERTEXT_')) eventBreakdown.documents += 1;
    else if (t.startsWith('MEMBER_')) eventBreakdown.permissions += 1;
    else if (t.startsWith('KEY_') || t.startsWith('ROTATION_') || t.startsWith('DEVICE_')) {
      eventBreakdown.security += 1;
      isSecurity = true;
    }

    if (t === 'AUTH_LOGIN') {
      if (res === 'FAILURE') {
        failedLogins += 1;
      } else if (res === 'SUCCESS') {
        totalLogins += 1;
        if (bucket) bucket.logins += 1;
      }
    }
    if (t === 'DOCUMENT_UPLOADED' || t === 'DOCUMENT_VERSION_ADDED') {
      documentUploads += 1;
      if (bucket) bucket.uploads += 1;
    }
    if (t === 'KEY_COMPROMISE_REPORTED') compromiseIncidents += 1;
    if (isSecurity && bucket) bucket.securityEvents += 1;
    if (res === 'FAILURE' && bucket) bucket.failedEvents += 1;
  }

  const deptMap = new Map();
  for (const u of S.users) {
    const dept = u.department || (isHospitalAdmin(u) ? 'IT' : 'Unassigned');
    deptMap.set(dept, (deptMap.get(dept) ?? 0) + 1);
  }
  const activeRotations = S.rotations.filter((r) => BLOCKING.includes(r.status)).length;
  const completedRotations = S.rotations.filter((r) => r.status === 'COMPLETED').length;

  return {
    days,
    totals: {
      totalAccounts: S.users.length,
      activeAccounts: S.users.filter((u) => u.status === 'ACTIVE').length,
      disabledAccounts: S.users.filter((u) => u.status !== 'ACTIVE').length,
      staffAccounts: S.users.filter((u) => !isHospitalAdmin(u)).length,
      adminAccounts: S.users.filter((u) => isHospitalAdmin(u)).length,
      totalLogins,
      failedLogins,
      documentUploads,
      activeRotations,
      completedRotations,
      compromiseIncidents,
    },
    dailySeries: buckets,
    eventBreakdown,
    departmentDistribution: [...deptMap.entries()]
      .map(([department, count]) => ({ department, count }))
      .sort((a, b) => b.count - a.count || a.department.localeCompare(b.department)),
  };
});

on('GET', '/admin/users', ({ q }) => {
  adminOnly();
  const needle = normalizeSearch(q?.query).trim();
  return S.users.filter((u) => {
    if (u.userId === need().userId) return false;
    if (!needle) return true;
    return [u.name, u.email, u.staffId, u.department].some((v) => normalizeSearch(v ?? '').includes(needle));
  });
});
on('POST', '/admin/users', ({ b }) => { adminOnly(); const u = { userId: uid(), status: 'ACTIVE', createdAt: iso(Date.now()), ...b }; S.users.push(u); adminLog('ACCOUNT_CREATED', u, 'Created'); return u; });
on('GET', '/admin/users/:id', ({ p }) => { adminOnly(); return userOf(p.id) ?? fail(404, 'Account not found.', 'NOT_FOUND'); });
on('POST', '/admin/users/:id/reset-password', async ({ p, b }) => {
  adminOnly();
  const u = userOf(p.id) ?? fail(404, 'Account not found.', 'USER_NOT_FOUND');
  if (!validPassword(b?.newPassword)) fail(400, 'Use 8–128 characters for the new password.', 'VALIDATION_ERROR');
  await setPassword(u.userId, b.newPassword);
  adminLog('ACCOUNT_PASSWORD_RESET', u, 'SUCCESS');
  return { reset: true, user: { ...u } };
});
on('PATCH', '/admin/users/:id', ({ p, b }) => { adminOnly(); const u = userOf(p.id); Object.assign(u, b); adminLog('ACCOUNT_UPDATED', u, 'Updated'); return u; });
on('PATCH', '/admin/users/:id/status', ({ p, b }) => {
  adminOnly();
  const u = userOf(p.id);
  u.status = b.status;
  refreshWaiting();
  for (const job of S.rotations.filter((j) => ['IN_PROGRESS', 'WAITING_FOR_OWNER'].includes(j.status))) {
    if (!recipientsCurrent(job.folderId, job.recipients)) {
      job.waitingFor = missingRecipients(job.folderId);
      job.status = job.waitingFor.length ? 'WAITING_FOR_KEY' : 'WAITING_FOR_CLIENT';
      job.claimedBy = null;
      job.leaseExpiresAt = null;
    }
  }
  adminLog('ACCOUNT_STATUS_CHANGED', u, b.status === 'ACTIVE' ? 'Reactivated' : 'Deactivated');
  return u;
});

export function mockHandle(method, path, { query = {}, body, headers, isActive = () => true } = {}) {
  const run = async () => {
    await load(); await sleep(80);
    if (!isActive()) throw new DOMException('The operation was aborted.', 'AbortError');
    for (const [m, re, h] of routes) {
      if (m !== method) continue;
      const x = re.exec(path);
      if (!x) continue;
      try { dirty = false; return await h({ p: x.groups ?? {}, q: query, b: body, headers, isActive }); }
      finally { if (method !== 'GET' || dirty) { dirty = false; await save(); } }
    }
    throw new ApiError(404, { message: `Mock: ${method} ${path} is not implemented.` });
  };
  return enqueueMockWork(run);
}

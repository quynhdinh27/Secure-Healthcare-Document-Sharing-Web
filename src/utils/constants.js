export const CATEGORY_OPTIONS = [
  { value: 'MEDICAL_REPORT', label: 'Medical report' },
  { value: 'LABORATORY_RESULT', label: 'Laboratory result' },
  { value: 'PRESCRIPTION', label: 'Prescription' },
  { value: 'MEDICAL_IMAGE', label: 'Medical image' },
  { value: 'OTHER', label: 'Other' },
];

export const CATEGORIES = CATEGORY_OPTIONS.map((c) => c.label);

const LABEL_BY_VALUE = Object.fromEntries(CATEGORY_OPTIONS.map((c) => [c.value, c.label]));
const VALUE_BY_LABEL = Object.fromEntries(CATEGORY_OPTIONS.map((c) => [c.label.toLowerCase(), c.value]));

export function categoryLabel(value) {
  if (!value) return '—';
  const upper = String(value).trim().toUpperCase();
  return LABEL_BY_VALUE[upper] ?? value;
}

export function normalizeCategoryValue(input) {
  if (!input) return 'OTHER';
  const upper = String(input).trim().toUpperCase();
  if (LABEL_BY_VALUE[upper]) return upper;
  return VALUE_BY_LABEL[String(input).trim().toLowerCase()] ?? 'OTHER';
}

export const ACCEPT = '.pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png';
export const MAX_CIPHERTEXT_BYTES = 25 * 1024 * 1024; // Matches backend MAX_UPLOAD_MB=25 default
export const MAX_FILE_BYTES = 24 * 1024 * 1024; // Leaves 1 MiB headroom for container header, AuthorRecord & GCM tag
export const SAFE_PREVIEW_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'text/plain']);

export const KEY_PURPOSE = {
  ENC: 'Encryption / decryption key pair',
  SIGN: 'Digital-signature key pair',
};

export const SESSION_LABEL = {
  READY: 'Keys are up to date.',
  ROTATING: 'Keys are being updated for this folder.',
  WAITING_FOR_CLIENT: 'Waiting for a folder Owner or Editor to continue re-encrypting documents.',
  WAITING_FOR_KEY: 'Waiting for a member to register a valid key.',
  WAITING_FOR_OWNER: 'Waiting for the folder Owner to review and activate the new keys.',
  FAILED: 'Key update failed. The folder Owner can retry it.',
};

export const DEFAULT_DEPARTMENTS = [
  { departmentId: '1', departmentCode: 'CARDIOLOGY', departmentName: 'Cardiology' },
  { departmentId: '2', departmentCode: 'ONCOLOGY', departmentName: 'Oncology' },
  { departmentId: '3', departmentCode: 'RADIOLOGY', departmentName: 'Radiology' },
  { departmentId: '4', departmentCode: 'PEDIATRICS', departmentName: 'Pediatrics' },
  { departmentId: '5', departmentCode: 'GENERAL_MEDICINE', departmentName: 'General Medicine' },
];

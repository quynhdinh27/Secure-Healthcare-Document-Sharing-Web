import { Button, Modal } from './ui';
import { Icon } from './Icons';

export function ConfirmUnverifiedDownload({ result, onClose, returnFocusTo }) {
  return (
    <Modal
      title="Save with limited verification?"
      lead="Review the status below before saving this file."
      onClose={onClose}
      returnFocusTo={returnFocusTo}
    >
      <FileVerification result={result} />
      <div className="form-actions">
        <Button onClick={onClose} data-initial-focus>Cancel</Button>
        <Button variant="primary" onClick={() => { result.confirmSave(); onClose(); }}>Save anyway</Button>
      </div>
    </Modal>
  );
}

const rotationCodes = new Set(['KEY_SESSION_ROTATING', 'FOLDER_NOT_READY']);
const integrityCodes = new Set(['CIPHERTEXT_HASH_MISMATCH', 'INVALID_SIGNATURE', 'MANIFEST_MISMATCH']);
const integrityMessage = /^(?:Invalid signature|(?:Ciphertext|Encrypted file integrity|Author record|Document content or metadata) hash mismatch|(?:Manifest resource|Author record) binding mismatch|(?:Manifest|Encrypted AuthorRecord|Rotated document AuthorRecord) digital signature verification failed|Device key envelope digest does not match the signed manifest|Decrypted content or metadata integrity check failed|Envelope commitment mismatch|Invalid (?:original )?policy proof|Invalid manifest AAD|Manifest does not match the requested folder, document, or version|AuthorRecord identity does not match the (?:uploading signer|recorded document author key))\.?$/i;

export function classifyError(err) {
  const code = String(err?.code || '').toUpperCase();
  const message = String(err?.message || '');
  if (rotationCodes.has(code)) return 'ROTATING';
  if (err?.status === 403 || code === 'FORBIDDEN') return 'FORBIDDEN';
  if (err?.status === 404) return 'UNAVAILABLE';
  if (integrityCodes.has(code)) return 'INTEGRITY_ERROR';
  if (/^(?:This version is encrypted for a key that (?:isn’t|isn't) on this device|Document access (?:is not active|is locked) on this browser|This document (?:version )?(?:cannot be opened|is unavailable) on this (?:browser|workstation))/i.test(message)) return 'MISSING_KEY';
  if (!err?.status && integrityMessage.test(message)) return 'INTEGRITY_ERROR';
  return 'OPEN_ERROR';
}

export function verificationLabel(result) {
  if (!result) return '';
  if (result.demo) return 'Sample record';
  if (result.ok && !result.partial && !result.legacy) return 'Verified';
  if (result.partial) return 'Verification incomplete';
  if (result.legacy) return 'Older file · limited verification';
  return {
    MISSING_KEY: 'Unavailable on this workstation',
    ROTATING: 'Folder access update in progress',
    INTEGRITY_ERROR: 'File verification failed — access blocked',
    FORBIDDEN: 'Access denied',
    UNAVAILABLE: 'File unavailable',
  }[result.kind] ?? 'Could not open file';
}

const STAFF_ERROR_NOTES = {
  MISSING_KEY: 'This document is unavailable on this workstation. Restore document access in Account & workstations or use a previous workstation.',
  ROTATING: 'Try again shortly once the folder access update finishes.',
  INTEGRITY_ERROR: 'This file could not be verified and was blocked. Contact Hospital IT if this persists.',
  FORBIDDEN: 'You do not have permission to open this file.',
  UNAVAILABLE: 'This file is no longer available.',
  OPEN_ERROR: 'Could not open this file right now. Please try again.',
};

export function staffFileErrorMessage(err, fallback = STAFF_ERROR_NOTES.OPEN_ERROR) {
  const kind = classifyError(err);
  return STAFF_ERROR_NOTES[kind] ?? fallback;
}

export function FileVerification({ result }) {
  if (!result) return null;
  const note = result.partial
    ? 'Original author signature could not be checked.'
    : result.legacy
      ? 'This older file has limited verification metadata.'
      : STAFF_ERROR_NOTES[result.kind] ?? STAFF_ERROR_NOTES.OPEN_ERROR;
  const isError = (!result.ok || result.partial || result.legacy) && !result.demo;
  const toneClass = result.ok && !result.partial && !result.legacy
    ? 'file-status--ok'
    : result.demo
      ? 'file-status--info'
      : result.kind === 'INTEGRITY_ERROR'
        ? 'file-status--danger'
        : 'file-status--warn';

  return (
    <div className={`file-verification ${toneClass}`} aria-live="polite">
      <div className="file-verification__row">
        <Icon name={result.ok && !result.partial && !result.legacy ? 'check' : result.kind === 'INTEGRITY_ERROR' ? 'x-circle' : result.demo ? 'file' : 'warn'} size={15} />
        <strong>{verificationLabel(result)}</strong>
      </div>
      {isError && note && <p className="file-verification__note">{note}</p>}
    </div>
  );
}

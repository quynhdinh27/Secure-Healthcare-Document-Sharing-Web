import { Button, Modal } from './ui';

export function ConfirmUnverifiedDownload({ result, onClose, returnFocusTo }) {
  return (
    <Modal title="Save with limited verification?" lead="Review the verification result before saving this file to your device."
      onClose={onClose} returnFocusTo={returnFocusTo}>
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
  if (/^This version is encrypted for a key that (?:isn’t|isn't) on this device\./i.test(message)) return 'MISSING_KEY';
  if (!err?.status && integrityMessage.test(message)) return 'INTEGRITY_ERROR';
  return 'OPEN_ERROR';
}

function verificationLabel(result) {
  if (!result) return 'Not checked yet';
  if (result.demo) return 'Demo file';
  if (result.ok) return 'Verified on this device';
  if (result.partial) return 'Verification incomplete';
  if (result.legacy) return 'Older file · limited verification';
  return {
    MISSING_KEY: 'Restore access on this device',
    ROTATING: 'Folder key update in progress',
    INTEGRITY_ERROR: 'Integrity check failed',
    FORBIDDEN: 'Access denied',
    UNAVAILABLE: 'This file is unavailable',
  }[result.kind] ?? 'Couldn’t open this file';
}

export function FileVerification({ result, returnTo, technical = false }) {
  const note = result?.partial
    ? 'The original author’s signing key was unavailable.'
    : result?.legacy
      ? 'This older file has no signed author record.'
      : result?.error;
  const needsAttention = result && !result.ok && !result.demo;
  const securityState = { returnTo };
  return (
    <div className="file-verification">
      <div aria-live="polite">
        <strong className={needsAttention ? (result.kind === 'INTEGRITY_ERROR' ? 'text-danger' : 'text-warn') : undefined}>{verificationLabel(result)}</strong>
        {note && <p className="muted-note">{note}</p>}
      </div>
      {result?.kind === 'MISSING_KEY' && (
        <Button size="sm" to="/security" state={securityState}>Open Security & keys</Button>
      )}
      {technical && (
        <details className="technical">
          <summary>Technical details</summary>
          {result?.checks?.length ? (
            <ul className="check-list">
              {result.checks.map((check) => <li key={check.id}>{check.label} · {check.ok ? 'Passed' : 'Incomplete'}</li>)}
            </ul>
          ) : (
            <p>MedShare checks the manifest signature, key envelope, and ciphertext hash when you open the file. It also checks the signed author record when that evidence is available.</p>
          )}
        </details>
      )}
    </div>
  );
}

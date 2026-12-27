// Many API responses carry only a code. Give staff a sentence they can act on.
const MESSAGE_BY_CODE = {
  CONTEXT_EXPIRED: 'This request expired. Try again.',
  CONTEXT_STALE: 'The folder changed while you were working. Try again.',
  POLICY_CONTEXT_STALE: 'The folder changed while you were working. Try again.',
  DOCUMENT_NOT_FOUND: 'This document does not exist or was deleted.',
  EMAIL_ALREADY_EXISTS: 'Another account already uses this email.',
  FOLDER_NOT_READY: 'Folder access is being updated. Try again shortly.',
  LAST_ADMIN_REQUIRED: 'At least one active administrator is required.',
  MEMBER_ALREADY_ACTIVE: 'This colleague is already a member of the folder.',
  PAYLOAD_TOO_LARGE: 'This file is larger than the upload limit.',
  REAUTHENTICATION_REQUIRED: 'Your verification expired. Confirm your password and try again.',
  RECIPIENT_KEY_MISSING: 'A folder member has not set up document access yet.',
  SIGNING_CA_UNAVAILABLE: 'The hospital signing certificate authority is unavailable.',
  SIGNING_CERTIFICATE_INVALID: 'Ask your hospital operator to verify that your signing key has a valid certificate.',
  SIGNING_CERTIFICATE_REQUIRED: 'Ask your hospital operator to verify that your signing key has a valid certificate.',
  TOO_MANY_CONCURRENT_UPLOADS: 'Too many uploads are running. Wait for one to finish and try again.',
  TOO_MANY_CONCURRENT_TRANSFERS: 'Too many files are loading. Wait for one to finish and try again.',
  TRANSFERS_BUSY: 'Many files are being transferred right now. Try again in a few seconds.',
  VERSION_CONFLICT: 'A newer version was uploaded. Reload the page and try again.',
};

const MESSAGE_BY_STATUS = {
  400: 'The request was not valid. Check what you entered and try again.',
  401: 'Your session ended. Sign in again.',
  403: 'You do not have permission to do this.',
  404: 'This item does not exist or was removed.',
  409: 'This changed while you were working. Reload the page and try again.',
  413: 'This file is larger than the upload limit.',
  422: 'The server could not verify this request. Reload the page and try again.',
  429: 'Too many requests. Wait a minute and try again.',
};

function defaultMessage(status, code) {
  return MESSAGE_BY_CODE[code] ?? MESSAGE_BY_STATUS[status]
    ?? (status >= 500 ? 'MedKey is temporarily unavailable. Try again shortly.' : `Request failed (${status})`);
}

export class ApiError extends Error {
  constructor(status, body) {
    const msg = body?.message ?? body?.error?.message ?? (typeof body?.error === 'string' ? body.error : null);
    const code = body?.code ?? body?.error?.code ?? null; // CONTRACT: mã lỗi chưa chốt
    super(msg || defaultMessage(status, code));
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

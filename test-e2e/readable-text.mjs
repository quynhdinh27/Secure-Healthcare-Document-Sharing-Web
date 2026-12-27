import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server.browser';
import { StaticRouter } from 'react-router-dom';
import { ApiError } from '../src/api/errors.js';
import { describeDetails, nEvent } from '../src/api/normalize.js';
import { Async } from '../src/components/ui.jsx';
import { pageTitle } from '../src/utils/pageTitle.js';

export function checkReadableText({ ok }) {
  const message = (status, body) => new ApiError(status, body).message;
  ok(message(403, { code: 'FORBIDDEN' }) === 'You do not have permission to do this.'
    && message(429, {}).startsWith('Too many requests')
    && message(502, {}).startsWith('MedKey is temporarily unavailable')
    && message(409, { code: 'VERSION_CONFLICT' }).startsWith('A newer version')
    && message(400, { message: 'Server wording' }) === 'Server wording',
  'API errors without a message get readable text and server wording still wins');

  const details = { versionNumber: 2, revisionId: 'r-1', rotationIds: ['a'], policyVersion: 3, objectKey: '' };
  ok(describeDetails(details) === 'Version number: 2 · Revision ID: r-1 · Rotation ids: a · Policy version: 3'
    && describeDetails(details, { staff: true }) === 'Version number: 2'
    && nEvent({ actionType: 'AUTH_LOGIN', details: { accountType: 'STAFF' } }).detail === 'Account type: STAFF'
    && nEvent({ targetType: 'USER_SESSION', targetId: '120e902d-7532-42b9-8ca7-947d2af2261e' }).item === 'Sign-in session',
  'Audit details use readable labels and staff history hides internal IDs');

  ok(pageTitle('/folders/9f1c/documents/77ab') === 'Document · MedKey'
    && pageTitle('/admin/accounts/12/') === 'Account details · MedKey'
    && pageTitle('/unknown') === 'MedKey · Clinical workspace',
  'Page titles name the screen without folder or document identifiers');

  const page = { what: 'folder', backTo: '/folders', backLabel: 'Treatment folders' };
  const render = (error) => renderToStaticMarkup(createElement(StaticRouter, { location: '/' },
    createElement(Async, { state: { error, reload() {} }, page }, () => null)));
  ok(/<h1>Folder unavailable<\/h1>/.test(render(new ApiError(403, {}))) && !render(new ApiError(403, {})).includes('Try again')
    && render(new ApiError(503, {})).includes('Try again'),
  'A page that cannot load keeps its heading and only offers retry when it can help');
}

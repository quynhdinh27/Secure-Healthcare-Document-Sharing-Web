// Titles stay generic on purpose: browser history must not keep patient, folder or document names.
const TITLES = [
  [/^\/login$/, 'Sign in'],
  [/^\/home$/, 'Overview'],
  [/^\/folders$/, 'Treatment folders'],
  [/^\/folders\/[^/]+\/upload$/, 'Upload document'],
  [/^\/folders\/[^/]+\/documents\/[^/]+\/versions$/, 'Version history'],
  [/^\/folders\/[^/]+\/documents\/[^/]+\/compare$/, 'Compare versions'],
  [/^\/folders\/[^/]+\/documents\/[^/]+$/, 'Document'],
  [/^\/folders\/[^/]+(\/members)?$/, 'Treatment folder'],
  [/^\/history$/, 'History'],
  [/^\/account$/, 'Account & workstations'],
  [/^\/admin\/overview$/, 'Administration'],
  [/^\/admin\/accounts$/, 'Accounts'],
  [/^\/admin\/accounts\/[^/]+$/, 'Account details'],
  [/^\/admin\/audit$/, 'Audit log'],
  [/^\/admin\/security$/, 'Security log'],
];

export const DEFAULT_TITLE = 'MedKey · Clinical workspace';

export function pageTitle(pathname) {
  const path = pathname.replace(/\/+$/, '') || '/';
  const label = TITLES.find(([pattern]) => pattern.test(path))?.[1];
  return label ? `${label} · MedKey` : DEFAULT_TITLE;
}

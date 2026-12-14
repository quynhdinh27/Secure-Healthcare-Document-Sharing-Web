import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/endpoints';
import { nFolder } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { useAsync } from '../utils/hooks';
import { fmtDate } from '../utils/format';
import { normalizeSearch } from '../utils/search';
import { Async, Button, SearchInput } from './ui';
import { Icon } from './Icons';
import { FolderIcon, Initials } from './MedKey';

const ROLES = { ALL: 'All', OWNER: 'Owner', EDITOR: 'Editor', VIEWER: 'Viewer' };

export function filterFolders(rows, query, role) {
  const q = normalizeSearch(query.trim());
  return rows.filter((f) => {
    if (role !== 'ALL' && f.role !== role) return false;
    return (
      !q ||
      [f.name, f.code, f.treatmentRef, f.patientRef, f.ownerName].some((v) => normalizeSearch(v).includes(q))
    );
  });
}

export function FolderFilters({ rows, query, onQuery, role, onRole, onClear, children }) {
  return (
    <div className="mk-filters">
      <SearchInput
        value={query}
        onChange={onQuery}
        placeholder="Search folders or codes"
        ariaLabel="Search treatment folders"
      />
      {onClear && (
        <Button size="sm" onClick={onClear}>
          Clear
        </Button>
      )}
      <div className="mk-roles" role="group" aria-label="Filter by role">
        {Object.entries(ROLES).map(([key, label]) => (
          <button type="button" key={key} aria-pressed={role === key} onClick={() => onRole(key)}>
            {label} <span>{key === 'ALL' ? rows.length : rows.filter((f) => f.role === key).length}</span>
          </button>
        ))}
      </div>
      {children}
    </div>
  );
}

function identifiers(folder) {
  return [folder.patientRef, folder.treatmentRef].filter(Boolean).join(' · ') || folder.code;
}

export function FolderCards({ rows, colors }) {
  return (
    <div className="mk-grid">
      {rows.map((f) => (
        <Link key={f.id} className={`mk-cabinet mk-c${colors.get(f.id)}`} to={`/folders/${f.id}`}>
          <span className="mk-cover">
            <span className="mk-text">
              <b>{f.name}</b>
              <code>{identifiers(f)}</code>
            </span>
            <span className="mk-line">
              <Icon name="users" size={16} />
              {f.memberCount != null && `${f.memberCount} member${f.memberCount === 1 ? '' : 's'} · `}
              {ROLES[f.role] || f.role}
              {f.ownerName && (
                <span className="mk-owner" title={`Owner · ${f.ownerName}`}>
                  <Initials name={f.ownerName} />
                </span>
              )}
            </span>
          </span>
        </Link>
      ))}
    </div>
  );
}

export function FolderRow({ folder, current, recent = false }) {
  const info = [identifiers(folder), ROLES[folder.role] || folder.role];
  return (
    <Link to={`/folders/${folder.id}`} className="mk-folder-row" aria-current={current ? 'page' : undefined}>
      <FolderIcon />
      <span className="mk-text">
        <b>{folder.name}</b>
        <small>{info.filter(Boolean).join(' · ')}</small>
        {recent && (
          <small>
            {folder.memberCount != null && `${folder.memberCount} member${folder.memberCount === 1 ? '' : 's'} · `}
            {fmtDate(folder.updatedAt)}
          </small>
        )}
      </span>
      <Icon name="chevron-right" size={16} />
    </Link>
  );
}

export function FolderRail({ folderId, revision }) {
  const { user } = useAuth();
  const [query, setQuery] = useState('');
  const [role, setRole] = useState('ALL');
  const state = useAsync(() => api.listFolders().then((rows) => rows.map(nFolder)), [user.id, folderId, revision]);
  const rows = state.data ?? [];
  const filtered = filterFolders(rows, query, role);
  return (
    <aside className="mk-rail" aria-label="Browse treatment folders">
      <div className="mk-rail-heading">
        <h2>
          <Link to="/folders">Treatment folders</Link>
        </h2>
        <Button variant="primary" to="/folders" state={{ create: true }} aria-label="New folder" title="New folder">
          <Icon name="plus" />
        </Button>
      </div>
      <FolderFilters rows={rows} query={query} role={role} onQuery={setQuery} onRole={setRole} />
      <Async state={state}>
        {() =>
          filtered.length ? (
            <div className="mk-rail-list">
              {filtered.map((f) => (
                <FolderRow key={f.id} folder={f} current={String(f.id) === folderId} />
              ))}
            </div>
          ) : (
            <p className="muted-note">
              No matching folders.{' '}
              <button
                type="button"
                className="linkbtn"
                onClick={() => {
                  setRole('ALL');
                  setQuery('');
                }}
              >
                Clear filters
              </button>
            </p>
          )
        }
      </Async>
    </aside>
  );
}

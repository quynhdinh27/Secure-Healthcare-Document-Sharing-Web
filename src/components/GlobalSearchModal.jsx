import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/endpoints';
import { nUser } from '../api/normalize';
import { categoryLabel } from '../utils/constants';
import { normalizeSearch } from '../utils/search';
import { Icon } from './Icons';
import { RoleBadge, StatusBadge } from './ui';

const EMPTY_RESULTS = { query: '', folders: [], documents: [], users: [] };
const FOCUSABLE_SELECTOR = 'input:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

export default function GlobalSearchModal({ open, onClose, isAdmin }) {
  const nav = useNavigate();
  const listboxId = useId();
  const dialogRef = useRef(null);
  const inputRef = useRef(null);
  const previousFocusRef = useRef(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState(EMPTY_RESULTS);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setError('');
      setLoading(false);
      setResults(EMPTY_RESULTS);
      setActiveIndex(0);
      return undefined;
    }
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      cancelAnimationFrame(raf);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => prev.focus());
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const trimmed = query.trim();
    setActiveIndex(0);
    if (!trimmed) {
      setLoading(false);
      setError('');
      setResults(EMPTY_RESULTS);
      return undefined;
    }

    const ctrl = new AbortController();
    setLoading(true);
    setError('');
    setResults(EMPTY_RESULTS);

    const timer = setTimeout(async () => {
      try {
        if (isAdmin) {
          const list = await api.listAdminUsers({ query: trimmed, pageSize: 20 }, { signal: ctrl.signal });
          if (ctrl.signal.aborted) return;
          const needle = normalizeSearch(trimmed);
          const users = (Array.isArray(list) ? list : [])
            .map(nUser)
            .filter((u) => [u.name, u.email, u.staffId, u.department]
              .some((v) => normalizeSearch(v).includes(needle)))
            .slice(0, 12);
          setResults({ query: trimmed, folders: [], documents: [], users });
        } else {
          const res = await api.globalSearch(trimmed, { limit: 10, signal: ctrl.signal });
          if (ctrl.signal.aborted) return;
          setResults({
            query: trimmed,
            folders: res?.folders ?? [],
            documents: res?.documents ?? [],
            users: [],
          });
        }
        setActiveIndex(0);
      } catch (e) {
        if (e?.name === 'AbortError' || ctrl.signal.aborted) return;
        setResults(EMPTY_RESULTS);
        setError(e?.message || 'Search could not be completed.');
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, query, isAdmin]);

  const trimmed = query.trim();
  const isFresh = !loading && !error && trimmed.length > 0 && results.query === trimmed;

  const flatItems = useMemo(() => {
    if (!isFresh) return [];
    if (isAdmin) {
      return results.users.map((u) => ({
        key: `u:${u.id}`,
        to: `/admin/accounts/${u.id}`,
        kind: 'user',
        item: u,
      }));
    }
    return [
      ...results.folders.map((f) => ({
        key: `f:${f.folderId}`,
        to: `/folders/${f.folderId}`,
        kind: 'folder',
        item: f,
      })),
      ...results.documents.map((d) => ({
        key: `d:${d.documentId}`,
        to: `/folders/${d.folderId}/documents/${d.documentId}`,
        kind: 'document',
        item: d,
      })),
    ];
  }, [isAdmin, isFresh, results]);

  useEffect(() => {
    if (activeIndex >= flatItems.length) {
      setActiveIndex(0);
    }
  }, [activeIndex, flatItems.length]);

  if (!open) return null;

  function selectItem(entry) {
    if (!entry) return;
    onClose();
    nav(entry.to);
  }

  function handleDialogKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'Tab' && dialogRef.current) {
      const focusable = [...dialogRef.current.querySelectorAll(FOCUSABLE_SELECTOR)]
        .filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !dialogRef.current.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !dialogRef.current.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  function handleInputKeyDown(e) {
    if (!flatItems.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % flatItems.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + flatItems.length) % flatItems.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      selectItem(flatItems[activeIndex]);
    }
  }

  const hasResults = flatItems.length > 0;
  const activeOptionId = hasResults && flatItems[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined;
  let runningIdx = 0;

  return (
    <div
      className="overlay overlay--top"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        ref={dialogRef}
        className="search-modal"
        role="dialog"
        aria-modal="true"
        aria-label={isAdmin ? 'Search hospital accounts' : 'Search clinical records'}
        onKeyDown={handleDialogKeyDown}
      >
        <div className="search-modal__bar">
          <Icon name="search" size={17} />
          <input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={hasResults}
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            className="search-modal__input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={isAdmin ? 'Search name, staff ID, email, or department…' : 'Search patient code, episode, folder, or document…'}
            aria-label={isAdmin ? 'Search hospital accounts' : 'Search clinical records'}
            autoComplete="off"
          />
          {query && (
            <button
              type="button"
              className="search-modal__clear"
              aria-label="Clear search"
              onClick={() => { setQuery(''); inputRef.current?.focus(); }}
            >
              <Icon name="x" size={15} />
            </button>
          )}
          <button type="button" className="search-modal__esc" onClick={onClose}>Esc</button>
        </div>

        <div id={listboxId} className="search-modal__body" role="listbox" aria-label="Search results">
          {!trimmed && (
            <div className="search-modal__empty">
              {isAdmin
                ? 'Type a staff name, email, staff ID, or department.'
                : 'Type a patient code, episode code, folder name, or document title.'}
            </div>
          )}

          {trimmed && loading && (
            <div className="search-modal__empty" role="status">Searching…</div>
          )}

          {trimmed && !loading && error && (
            <div className="search-modal__empty search-modal__empty--err" role="alert">{error}</div>
          )}

          {isFresh && !hasResults && (
            <div className="search-modal__empty">No matches for “{trimmed}”.</div>
          )}

          {isFresh && !isAdmin && results.folders.length > 0 && (
            <div className="search-group">
              <div className="search-group__label">Treatment folders</div>
              {results.folders.map((f) => {
                const idx = runningIdx++;
                const selected = idx === activeIndex;
                return (
                  <button
                    key={f.folderId}
                    id={`${listboxId}-opt-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`search-row${selected ? ' is-active' : ''}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => selectItem(flatItems[idx])}
                  >
                    <span className="search-row__icon"><Icon name="folder" size={16} /></span>
                    <span className="search-row__main">
                      <strong>{f.name}</strong>
                      <span className="search-row__sub mono">
                        {[f.patientRef, f.treatmentReference].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    {f.role && <RoleBadge role={f.role} />}
                  </button>
                );
              })}
            </div>
          )}

          {isFresh && !isAdmin && results.documents.length > 0 && (
            <div className="search-group">
              <div className="search-group__label">Documents</div>
              {results.documents.map((d) => {
                const idx = runningIdx++;
                const selected = idx === activeIndex;
                return (
                  <button
                    key={d.documentId}
                    id={`${listboxId}-opt-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`search-row${selected ? ' is-active' : ''}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => selectItem(flatItems[idx])}
                  >
                    <span className="search-row__icon"><Icon name="file" size={16} /></span>
                    <span className="search-row__main">
                      <strong>{d.documentName}</strong>
                      <span className="search-row__sub">
                        <span>{categoryLabel(d.category)}</span>
                        {d.folderName && <span>· {d.folderName}</span>}
                        {d.patientRef && <span className="mono">· {d.patientRef}</span>}
                      </span>
                    </span>
                    <span className="search-row__ver mono">v{d.currentVersionNumber ?? 1}</span>
                  </button>
                );
              })}
            </div>
          )}

          {isFresh && isAdmin && results.users.length > 0 && (
            <div className="search-group">
              <div className="search-group__label">Hospital accounts</div>
              {results.users.map((u) => {
                const idx = runningIdx++;
                const selected = idx === activeIndex;
                return (
                  <button
                    key={u.id}
                    id={`${listboxId}-opt-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`search-row${selected ? ' is-active' : ''}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => selectItem(flatItems[idx])}
                  >
                    <span className="search-row__icon"><Icon name="users" size={16} /></span>
                    <span className="search-row__main">
                      <strong>{u.name}</strong>
                      <span className="search-row__sub">
                        <span>{u.email}</span>
                        {u.department && <span>· {u.department}</span>}
                      </span>
                    </span>
                    <StatusBadge status={u.status} />
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <footer className="search-modal__foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
          <span><kbd>↵</kbd> Open</span>
          <span><kbd>Esc</kbd> Close</span>
        </footer>
      </div>
    </div>
  );
}

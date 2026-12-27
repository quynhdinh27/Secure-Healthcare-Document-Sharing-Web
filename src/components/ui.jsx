import { Children, cloneElement, createContext, isValidElement, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { fmtDate } from '../utils/format';
import { Icon } from './Icons';

export const cx = (...a) => a.filter(Boolean).join(' ');
export const ToastInertContext = createContext(() => () => {});
export const useSuspendToasts = () => useContext(ToastInertContext);

export function Badge({ tone, children }) {
  return <span className={cx('badge', tone)}>{children}</span>;
}

export function RoleBadge({ role }) {
  const r = String(role || '').toUpperCase();
  const mod = r === 'OWNER' ? 'owner' : r === 'EDITOR' ? 'editor' : r === 'VIEWER' ? 'viewer' : r === 'ADMIN' ? 'admin' : 'neutral';
  const label = r === 'ADMIN' ? 'Admin' : r ? r[0] + r.slice(1).toLowerCase() : '—';
  return <span className={cx('role-badge', `role-badge--${mod}`)}>{label}</span>;
}

export function StatusBadge({ status }) {
  const s = String(status || '').toUpperCase();
  const map = {
    ACTIVE: ['ok', 'Active'],
    AVAILABLE: ['ok', 'Available'],
    CURRENT: ['ok', 'Current'],
    SUCCESS: ['ok', 'Success'],
    READY: ['ok', 'Ready'],
    CREATED: ['ok', 'Created'],
    UPDATED: ['info', 'Updated'],
    REACTIVATED: ['ok', 'Reactivated'],
    DEACTIVATED: ['danger', 'Disabled'],
    DISABLED: ['danger', 'Disabled'],
    INACTIVE: ['danger', 'Inactive'],
    FAILED: ['danger', 'Failed'],
    FAILURE: ['danger', 'Failed'],
    REVOKED: ['danger', 'Revoked'],
    COMPROMISED: ['danger', 'Compromised'],
    SUPERSEDED: ['', 'Superseded'],
    RETIRED: ['', 'Retired'],
    PENDING_VERIFICATION: ['warn', 'Pending'],
    COMPLETED: ['ok', 'Completed'],
    COMMITTED: ['ok', 'Committed'],
    IN_PROGRESS: ['info', 'In progress'],
    ROTATING: ['warn', 'Updating'],
    STAGED: ['info', 'Staged'],
    PENDING: ['warn', 'Pending'],
    WAITING_FOR_CLIENT: ['warn', 'Awaiting sync'],
    WAITING_FOR_OWNER: ['warn', 'Awaiting owner'],
    WAITING_FOR_KEY: ['warn', 'Awaiting key'],
    VIEWING: ['info', 'Viewing'],
    UNIDENTIFIED: ['', 'Unidentified'],
    NOT_RECORDED: ['', 'Not recorded'],
  };
  const [tone, label] = map[s] ?? ['', s ? s[0] + s.slice(1).toLowerCase() : '—'];
  return <Badge tone={tone}>{label}</Badge>;
}

export function PageHeader({ title, sub, children }) {
  return (
    <header className="page-head">
      <div className="page-head__copy">
        <h1>{title}</h1>
        {sub && <div className="sub">{sub}</div>}
      </div>
      {children && <div className="head-actions">{children}</div>}
    </header>
  );
}

export function Button({ variant, size, block, to, className, children, ...p }) {
  const c = cx('btn', variant, size, block && 'block', className);
  return to && !p.disabled
    ? <Link className={c} to={to} {...p}>{children}</Link>
    : <button type="button" className={c} {...p}>{children}</button>;
}

/**
 * Role-aware action button: when `allowed` is false, renders a muted, focusable,
 * non-activatable button with a clear hover/focus reason (aria-disabled + tooltip).
 */
export function RestrictedButton({
  allowed,
  reason,
  variant,
  size,
  block,
  to,
  onClick,
  children,
  className,
  disabled,
  type,
  ...rest
}) {
  const tipId = useId();
  if (allowed) {
    return (
      <Button
        variant={variant}
        size={size}
        block={block}
        to={to}
        onClick={onClick}
        className={className}
        disabled={disabled}
        type={type}
        {...rest}
      >
        {children}
      </Button>
    );
  }
  const c = cx('btn', size, block && 'block', 'btn--restricted', className);
  const blockActivation = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };
  const blockKey = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  return (
    <span className="restricted-wrap" data-tooltip={reason || undefined}>
      <button
        type="button"
        className={c}
        aria-disabled="true"
        aria-describedby={reason ? tipId : undefined}
        onClick={blockActivation}
        onKeyDown={blockKey}
        {...rest}
      >
        {children}
      </button>
      {reason && <span id={tipId} className="sr-only">{reason}</span>}
    </span>
  );
}

export function LoadOlderEvents({ hasMore, loading, error, onLoad, unavailableMessage }) {
  const buttonRef = useRef(null);
  const statusRef = useRef(null);
  const [phase, setPhase] = useState(hasMore ? 'available' : 'idle');

  useLayoutEffect(() => {
    if (hasMore && !unavailableMessage && phase !== 'available') {
      setPhase('available');
    } else if ((!hasMore || unavailableMessage) && phase === 'available') {
      // Move focus before removing the button, only if the user is still on it.
      if (document.activeElement === buttonRef.current) statusRef.current?.focus();
      setPhase('complete');
    }
  }, [hasMore, unavailableMessage, phase]);

  const showButton = (!unavailableMessage && hasMore) || phase === 'available';
  const showEnd = !hasMore && phase !== 'idle' && !unavailableMessage;
  return (
    <>
      {error && !unavailableMessage && (
        <div className="gap-t-sm">
          <Notice tone="danger">{error?.message || 'Something went wrong.'}</Notice>
        </div>
      )}
      {(showButton || showEnd) && (
        <div className="load-more-row">
          {showButton && (
            <button type="button" className="btn sm" ref={buttonRef} aria-disabled={loading || !hasMore || !!unavailableMessage} onClick={() => {
              if (hasMore && !loading && !unavailableMessage) onLoad();
            }}>
              {loading ? 'Loading older events…' : error ? 'Try again' : 'Load older events'}
            </button>
          )}
          {showEnd && <p className="muted-note" ref={statusRef} tabIndex={-1} role="status">All events loaded.</p>}
        </div>
      )}
      {unavailableMessage && <div ref={statusRef} tabIndex={-1}><Notice>{unavailableMessage}</Notice></div>}
    </>
  );
}

export function Notice({ tone, children, action }) {
  const iconName = tone === 'danger' ? 'x-circle' : tone === 'warn' ? 'warn' : tone === 'ok' ? 'check' : 'shield';
  return (
    <div className={cx('notice', tone)} role={tone === 'danger' ? 'alert' : 'status'}>
      <Icon name={iconName} size={18} />
      <div className="grow">{children}</div>
      {action}
    </div>
  );
}

export function Loading({ label = 'Loading…' }) {
  return (
    <div className="skel-stack" role="status" aria-busy="true" aria-label={label}>
      <div className="skel skel--title" />
      <div className="skel skel--banner" />
      <div className="skel skel--table" />
    </div>
  );
}

export function ErrorState({ error, onRetry }) {
  return (
    <Notice tone="danger" action={onRetry && <Button size="sm" onClick={onRetry}>Try again</Button>}>
      {error?.message || 'Something went wrong.'}
    </Notice>
  );
}

function PageError({ error, onRetry, what, backTo, backLabel }) {
  const unavailable = [400, 403, 404].includes(error?.status);
  return (
    <div className="page-error">
      <nav className="breadcrumbs" aria-label="Breadcrumb">
        <Link to={backTo}><Icon name="arrow-left" size={15} /> {backLabel}</Link>
      </nav>
      <PageHeader title={`${what[0].toUpperCase()}${what.slice(1)} unavailable`} />
      <ErrorState
        error={unavailable ? { message: `You do not have access to this ${what}, or it no longer exists.` } : error}
        onRetry={unavailable ? undefined : onRetry}
      />
    </div>
  );
}

/** Pass `page` when this state decides the whole page, so a failure still has a heading and a way back. */
export function Async({ state, page, children }) {
  if (state.loading && !state.data) return <Loading />;
  if (state.error) {
    return page
      ? <PageError {...page} error={state.error} onRetry={state.reload} />
      : <ErrorState error={state.error} onRetry={state.reload} />;
  }
  return children(state.data);
}

export function Pagination({ page, nextPage, busy, onPageChange, label }) {
  const wasUsed = useRef(false);
  if (page <= 1 && !nextPage && !wasUsed.current) return null;
  const previous = page > 1 ? page - 1 : null;
  const change = (target) => {
    if (busy || !target) return;
    wasUsed.current = true;
    onPageChange(target);
  };
  return (
    <nav className="pager-row" aria-label={label}>
      <Button size="sm" aria-disabled={busy || !previous} onClick={() => change(previous)}>Previous</Button>
      <span className="muted-note" role="status">{busy ? `Loading page ${page}…` : `Page ${page}`}</span>
      <Button size="sm" aria-disabled={busy || !nextPage} onClick={() => change(nextPage)}>Next page</Button>
    </nav>
  );
}

export function Empty({ title, description, action }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {description && <p>{description}</p>}
      {action}
    </div>
  );
}

const rowControls = 'a, button, input, select, textarea, summary, [role="button"], [tabindex]';

export function Table({ columns, rows, onRowClick, empty = 'Nothing here yet.', rowKey = (r) => r.id, caption, compact = false }) {
  const wrapper = useRef(null);
  const [scrollable, setScrollable] = useState(false);

  useEffect(() => {
    const region = wrapper.current;
    if (!region) return;
    const measure = () => setScrollable(region.scrollWidth > region.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(region);
    observer.observe(region.firstElementChild);
    return () => observer.disconnect();
  }, [rows.length]);

  if (!rows.length) {
    const content = typeof empty === 'string' ? { title: empty } : empty;
    return <Empty title={content.title} description={content.description} action={content.action} />;
  }

  return (
    <div ref={wrapper} className="tbl-wrap" tabIndex={scrollable ? 0 : undefined} role="region" aria-label={caption || 'Data table'}>
      <table className={cx('tbl', compact && 'tbl--compact')}>
        <colgroup>{columns.map((c) => <col key={c.key} style={{ width: c.width }} />)}</colgroup>
        <thead>
          <tr>{columns.map((c) => <th key={c.key} scope="col" className={c.secondary ? 'tbl-secondary' : undefined}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr
              key={rowKey(r)}
              className={onRowClick ? 'click' : undefined}
              onClick={onRowClick ? (e) => {
                if (!e.target.closest(rowControls) && !window.getSelection()?.toString()) onRowClick(r);
              } : undefined}
            >
              {columns.map((c) => (
                <td
                  key={c.key}
                  className={cx(c.wrap && 'wrap', c.secondary && 'tbl-secondary')}
                  title={typeof c.render === 'undefined' && typeof r[c.key] === 'string' ? r[c.key] : undefined}
                  onClick={c.stop ? (e) => e.stopPropagation() : undefined}
                >
                  {c.render ? c.render(r) : r[c.key] ?? '—'}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const modalStack = [];

const modalFocusables = 'button:not(:disabled), a[href], input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';
const visibleControls = (root) => Array.from(root.querySelectorAll(modalFocusables))
  .filter((element) => element.tabIndex >= 0 && element.getClientRects().length);

export function Modal({ title, lead, onClose, wide, busy = false, returnFocusTo, children }) {
  const suspendToasts = useSuspendToasts();
  const modalRef = useRef(null);
  // Capture the opener element synchronously BEFORE child <input autoFocus> runs during commit!
  const previousFocusRef = useRef(returnFocusTo ?? (typeof document !== 'undefined' ? document.activeElement : null));
  const onCloseRef = useRef(onClose);
  onCloseRef.current = () => { if (!busy) onClose(); };
  const leadId = useId();
  const lastFocusRef = useRef(null);

  useEffect(() => {
    const root = modalRef.current;
    const token = { root, overlay: root.parentElement };
    const parent = modalStack.at(-1);
    if (parent && !parent.root.contains(root)) parent.overlay.inert = true;
    modalStack.push(token);
    const resumeToasts = suspendToasts();

    const focusInitial = () => {
      const root = modalRef.current;
      if (!root) return;
      if (root.contains(document.activeElement)) return;
      const auto = lastFocusRef.current?.isConnected ? lastFocusRef.current : root.querySelector('[autofocus], [data-initial-focus]');
      if (auto && !auto.matches(':disabled') && typeof auto.focus === 'function') {
        auto.focus();
        if (root.contains(document.activeElement)) return;
      }
      const focusable = visibleControls(root);
      if (focusable.length) focusable[0].focus();
      else root.focus();
    };
    const raf = requestAnimationFrame(focusInitial);

    const onKeyDown = (e) => {
      if (modalStack[modalStack.length - 1] !== token) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && modalRef.current) {
        const focusable = visibleControls(modalRef.current);
        if (!focusable.length) {
          e.preventDefault();
          modalRef.current.focus();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && (document.activeElement === first || !modalRef.current.contains(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (document.activeElement === last || !modalRef.current.contains(document.activeElement))) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    const keepFocusInside = (e) => {
      if (modalStack.at(-1) === token && !root.contains(e.target)) focusInitial();
    };
    document.addEventListener('focusin', keepFocusInside);
    return () => {
      resumeToasts();
      cancelAnimationFrame(raf);
      const idx = modalStack.lastIndexOf(token);
      if (idx !== -1) modalStack.splice(idx, 1);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', keepFocusInside);
      if (root.contains(document.activeElement)) lastFocusRef.current = document.activeElement;
      const nextModal = modalStack.at(-1);
      const next = nextModal?.root;
      if (nextModal) nextModal.overlay.inert = false;
      const previous = previousFocusRef.current;
      if (previous?.isConnected && !previous.matches(':disabled') && (!next || next.contains(previous))) {
        previous.focus({ preventScroll: true });
      } else if (next && !next.contains(document.activeElement)) {
        next.focus({ preventScroll: true });
        if (next.contains(previous)) {
          requestAnimationFrame(() => {
            if (document.activeElement === next && previous.isConnected && !previous.matches(':disabled')) {
              previous.focus({ preventScroll: true });
            }
          });
        }
      }
    };
  }, [suspendToasts]);

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onCloseRef.current()}>
      <div ref={modalRef} tabIndex={-1} className={cx('modal', wide && 'wide')} role="dialog" aria-modal="true" aria-label={title} aria-describedby={lead ? leadId : undefined}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button type="button" className="modal-close" aria-label="Close dialog" disabled={busy} onClick={() => onCloseRef.current()}>
            <Icon name="x" size={18} />
          </button>
        </div>
        {lead && <p className="lead" id={leadId}>{lead}</p>}
        {children}
      </div>
    </div>
  );
}

export function Field({ label, help, error, children, htmlFor, errorId, helpId }) {
  const id = useId();
  const descriptionId = help && (helpId || `${id}-help`);
  const validationId = error && (errorId || `${id}-error`);

  function connect(nodes) {
    return Children.map(nodes, (node) => {
      if (!isValidElement(node)) return node;
      if (htmlFor && node.props.id === htmlFor) {
        const descriptors = new Set([...(node.props['aria-describedby'] || '').split(/\s+/), descriptionId, validationId].filter(Boolean));
        return cloneElement(node, {
          'aria-describedby': [...descriptors].join(' ') || undefined,
          'aria-invalid': error ? true : node.props['aria-invalid'],
        });
      }
      return node.props.children ? cloneElement(node, undefined, connect(node.props.children)) : node;
    });
  }

  return (
    <div className="field">
      {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : <span className="field-label">{label}</span>}
      {connect(children)}
      {help && <div id={descriptionId} className="help">{help}</div>}
      {error && <div id={validationId} className="field-err" role="alert">{error}</div>}
    </div>
  );
}

export function SearchInput({ value, onChange, placeholder = 'Search…', ariaLabel = 'Search' }) {
  return (
    <div className="search-box">
      <Icon name="search" size={16} />
      <input
        className="input"
        type="search"
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

export const dateCell = (v) => fmtDate(v);

export function Progress({ done, total, label = 'Key rotation progress' }) {
  if (total == null) return <span className="muted-note">Count unavailable</span>;
  if (!total) return <span className="muted-note">No versions</span>;
  const completed = Math.min(total, Math.max(0, done));
  const pct = Math.round((completed / total) * 100);
  return (
    <span className="progress" title={`${completed} of ${total} document versions`}>
      <span className="bar" role="progressbar" aria-label={label} aria-valuenow={completed} aria-valuemin={0} aria-valuemax={total}>
        <i style={{ width: `${pct}%` }} />
      </span>
      <b>{completed}/{total}</b>
    </span>
  );
}

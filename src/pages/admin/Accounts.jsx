import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../../api/endpoints';
import { USE_MOCK } from '../../api/client';
import { nUser } from '../../api/normalize';
import { Async, Button, Field, Modal, Notice, PageHeader, Pagination, RoleBadge, SearchInput, StatusBadge, Table } from '../../components/ui';
import { Icon } from '../../components/Icons';
import { useToast } from '../../components/Providers';
import { fmtDate } from '../../utils/format';
import { useAsync } from '../../utils/hooks';
import { demoNames } from '../../utils/demoNames';
import { normalizeSearch } from '../../utils/search';

export default function Accounts() {
  const nav = useNavigate();
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [deptFilter, setDeptFilter] = useState('');
  const [page, setPage] = useState(1);

  const st = useAsync(
    () => api.listAdminUsersPage({
      query: query.trim() || undefined,
      status: statusFilter || undefined,
      accountType: typeFilter || undefined,
      departmentId: (!USE_MOCK && deptFilter) ? deptFilter : undefined,
      page,
      pageSize: 25,
    }).then((p) => ({ rows: p.items.map(nUser), pagination: p.pagination })),
    [query, statusFilter, typeFilter, deptFilter, page],
  );
  const depts = useAsync(api.listDepartments, []);

  const deptList = depts.data ?? [];
  const rows = useMemo(() => (st.data?.rows ?? []).filter((u) => {
    if (!USE_MOCK) return true;
    if (deptFilter) {
      const matchDept = String(u.departmentId || '') === String(deptFilter)
        || String(u.department || '').toLowerCase() === String(deptFilter).toLowerCase();
      if (!matchDept) return false;
    }
    const q = normalizeSearch(query.trim());
    if (statusFilter && u.status !== statusFilter && !(statusFilter === 'DISABLED' && u.status === 'INACTIVE')) return false;
    if (typeFilter && u.accountType !== typeFilter) return false;
    if (q && ![u.name, u.email, u.staffId, u.department].some((v) => normalizeSearch(v).includes(q))) return false;
    return true;
  }), [st.data, query, statusFilter, typeFilter, deptFilter]);

  const counts = useMemo(() => {
    const all = st.data?.rows ?? [];
    return {
      total: st.data?.pagination?.total ?? all.length,
      active: all.filter((u) => u.status === 'ACTIVE').length,
      staff: all.filter((u) => !u.isAdmin).length,
      admins: all.filter((u) => u.isAdmin).length,
    };
  }, [st.data]);

  const totalPages = st.data?.pagination?.totalPages ?? 1;
  const hasFilters = Boolean(query.trim() || statusFilter || typeFilter || deptFilter);

  return (
    <>
      <PageHeader title="Accounts">
        <Button variant="primary" onClick={() => setCreating(true)}>
          <Icon name="plus" size={16} />
          <span>Create account</span>
        </Button>
      </PageHeader>

      {st.data && (
        <section className="metric-strip" aria-label="Accounts summary">
          <div className="metric-cell metric-cell--static">
            <span className="metric-cell__label">Total accounts</span>
            <strong className="metric-cell__val tabular">{counts.total}</strong>
          </div>
          <div className="metric-cell metric-cell--static">
            <span className="metric-cell__label">Active</span>
            <strong className="metric-cell__val tabular">{counts.active}</strong>
          </div>
          <div className="metric-cell metric-cell--static">
            <span className="metric-cell__label">Clinical staff</span>
            <strong className="metric-cell__val tabular">{counts.staff}</strong>
          </div>
          <div className="metric-cell metric-cell--static">
            <span className="metric-cell__label">Administrators</span>
            <strong className="metric-cell__val tabular">{counts.admins}</strong>
          </div>
        </section>
      )}

      <section className="worklist-panel" aria-label="Hospital accounts directory">
        <div className="worklist-bar">
          <SearchInput
            value={query}
            onChange={(v) => { setQuery(v); setPage(1); }}
            placeholder="Search name, staff ID, or email…"
            ariaLabel="Search hospital accounts"
          />
          <select className="select" aria-label="Filter by status" value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}>
            <option value="">All statuses</option>
            <option value="ACTIVE">Active</option>
            <option value="DISABLED">Disabled</option>
          </select>
          <select className="select" aria-label="Filter by role" value={typeFilter} onChange={(e) => { setTypeFilter(e.target.value); setPage(1); }}>
            <option value="">All account types</option>
            <option value="STAFF">Clinical Staff</option>
            <option value="ADMIN">Administrator</option>
          </select>
          {deptList.length > 0 && (
            <select className="select" aria-label="Filter by department" value={deptFilter} onChange={(e) => { setDeptFilter(e.target.value); setPage(1); }}>
              <option value="">All departments</option>
              {deptList.map((d) => (
                <option key={d.departmentId} value={USE_MOCK ? d.departmentName : d.departmentId}>{d.departmentName}</option>
              ))}
            </select>
          )}
          {hasFilters && (
            <Button size="sm" onClick={() => { setQuery(''); setStatusFilter(''); setTypeFilter(''); setDeptFilter(''); setPage(1); }}>Clear</Button>
          )}
        </div>

        <Async state={st}>
          {(pageData) => {
            const total = pageData.pagination?.total ?? pageData.rows.length;
            return (
              <>
                <Table
                  caption="Hospital accounts"
                  compact
                  rows={rows}
                  onRowClick={(u) => nav(`/admin/accounts/${u.id}`)}
                  empty={hasFilters ? 'No matching accounts.' : 'No accounts yet.'}
                  columns={[
                    {
                      key: 'name',
                      label: 'Staff member',
                      width: '36%',
                      wrap: true,
                      stop: true,
                      render: (u) => (
                        <>
                          <Link className="tbl-link" to={`/admin/accounts/${u.id}`}>{u.name}</Link>
                          <span className="tbl-subline">{u.email}{u.staffId ? ` · ${u.staffId}` : ''}</span>
                        </>
                      ),
                    },
                    { key: 'department', label: 'Department', width: '22%', wrap: true, render: (u) => u.department || (u.isAdmin ? 'Hospital-wide' : '—') },
                    { key: 'accountType', label: 'Role', width: '16%', secondary: true, render: (u) => <RoleBadge role={u.isAdmin ? 'ADMIN' : 'STAFF'} /> },
                    { key: 'status', label: 'Status', width: '13%', render: (u) => <StatusBadge status={u.status} /> },
                    { key: 'createdAt', label: 'Created', width: '13%', secondary: true, render: (u) => <span className="tabular">{fmtDate(u.createdAt)}</span> },
                  ]}
                />
                <div className="worklist-foot tabular">
                  <span>{rows.length} of {total} account{total === 1 ? '' : 's'}</span>
                </div>
              </>
            );
          }}
        </Async>
      </section>

      <Pagination page={page} nextPage={page < totalPages ? page + 1 : null} busy={st.loading} onPageChange={setPage} label="Account pages" />

      {creating && (
        <CreateAccount
          deptsState={depts}
          onClose={() => setCreating(false)}
          onDone={() => { setCreating(false); st.reload(); }}
        />
      )}
    </>
  );
}

function CreateAccount({ deptsState, onClose, onDone }) {
  const toast = useToast();
  const departments = deptsState.data ?? [];
  const [f, setF] = useState({ fullName: '', email: '', password: '', accountType: 'STAFF', departmentId: '', staffId: '' });
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      const selectedDept = departments.find((d) => String(d.departmentId) === String(f.departmentId));
      const payload = USE_MOCK
        ? {
          staffId: f.staffId.trim() || `ST-${Math.floor(10000 + Math.random() * 90000)}`,
          name: f.fullName.trim(),
          email: f.email.trim(),
          accountType: f.accountType,
          department: f.accountType === 'ADMIN' ? '' : (selectedDept?.departmentName ?? ''),
        }
        : {
          email: f.email.trim().toLowerCase(),
          fullName: f.fullName.trim(),
          password: f.password,
          accountType: f.accountType,
          departmentId: f.accountType === 'STAFF' ? String(f.departmentId) : null,
        };
      await api.createAdminUser(payload);
      toast('Account created.');
      onDone();
    } catch (x) {
      setErr(x.message);
      setBusy(false);
    }
  }

  const needsDept = f.accountType === 'STAFF';
  const invalid = !f.fullName.trim()
    || !f.email.trim()
    || (!USE_MOCK && f.password.length < 8)
    || (needsDept && (!f.departmentId || !!deptsState.error));

  return (
    <Modal title="Create account" busy={busy} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Full name" htmlFor="n">
          <input id="n" className="input" required autoFocus placeholder={`e.g. ${demoNames.riley}`} value={f.fullName} onChange={set('fullName')} />
        </Field>
        <Field label="Hospital email" htmlFor="e">
          <input id="e" type="email" className="input" required placeholder="name@hospital.org" value={f.email} onChange={set('email')} />
        </Field>
        <Field label="Initial password" htmlFor="p" help="8 to 128 characters.">
          <div className="input-wrap">
            <input
              id="p"
              type={showPw ? 'text' : 'password'}
              className="input"
              required={!USE_MOCK}
              minLength={USE_MOCK ? undefined : 8}
              maxLength={128}
              autoComplete="new-password"
              placeholder="At least 8 characters"
              value={f.password}
              onChange={set('password')}
            />
            <button type="button" className="input-toggle" aria-label={showPw ? 'Hide password' : 'Show password'} onClick={() => setShowPw((s) => !s)}>
              <Icon name={showPw ? 'eye-off' : 'eye'} size={17} />
            </button>
          </div>
        </Field>
        <div className="grid2 grid2--tight">
          <Field label="Account type" htmlFor="at">
            <select id="at" className="select" value={f.accountType} onChange={set('accountType')}>
              <option value="STAFF">Clinical Staff</option>
              <option value="ADMIN">Administrator</option>
            </select>
          </Field>
          <Field label="Department" htmlFor="dept" error={needsDept && deptsState.error ? 'Could not load departments.' : undefined}>
            <select
              id="dept"
              className="select"
              disabled={f.accountType === 'ADMIN' || deptsState.loading || !!deptsState.error}
              required={needsDept}
              value={f.accountType === 'ADMIN' ? '' : f.departmentId}
              onChange={set('departmentId')}
            >
              {f.accountType === 'ADMIN'
                ? <option value="">Hospital-wide</option>
                : <option value="">{deptsState.loading ? 'Loading…' : 'Select department'}</option>}
              {departments.map((d) => (
                <option key={d.departmentId} value={d.departmentId}>{d.departmentName}</option>
              ))}
            </select>
          </Field>
        </div>
        {needsDept && deptsState.error && (
          <Notice tone="danger" action={<Button size="sm" onClick={deptsState.reload}>Retry</Button>}>
            Could not load departments.
          </Notice>
        )}
        {err && <Notice tone="danger">{err}</Notice>}
        <div className="form-actions">
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={busy || invalid}>
            <span>{busy ? 'Creating…' : 'Create account'}</span>
          </Button>
        </div>
      </form>
    </Modal>
  );
}

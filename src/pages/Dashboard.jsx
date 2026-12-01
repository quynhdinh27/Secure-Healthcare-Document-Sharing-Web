import { useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api/endpoints';
import { listActiveRotations } from '../services/rotation';
import { KEYS_CHANGED_EVENT } from '../services/vault';
import { useAuth } from '../auth/AuthContext';
import { getDeviceAccess, SECURITY_ACTION } from '../components/deviceAccess';
import { Async, Button, Notice, PageHeader, RoleBadge, Table } from '../components/ui';
import { fmtDate } from '../utils/format';
import { useAsync } from '../utils/hooks';

const deviceMessage = {
  NOT_SET_UP: 'Set up this browser before opening or uploading encrypted files.',
  MISSING_LOCAL: 'Restore your access with the recovery passphrase you saved when setting up MedShare.',
  UNAVAILABLE: 'MedShare couldn’t check whether this device is ready.',
};

export default function Dashboard() {
  const { user } = useAuth();
  const nav = useNavigate();
  const sum = useAsync(() => api.getDashboardSummary(), [user.id]);
  const device = useAsync(() => getDeviceAccess(user.id), [user.id]);
  const jobs = useAsync(listActiveRotations, [user.id]);
  const pendingFolderCount = new Set(jobs.data?.map((job) => job.folderId)).size;
  const readiness = device.data;
  const ready = readiness === 'READY';

  useEffect(() => {
    window.addEventListener(KEYS_CHANGED_EVENT, device.reload);
    return () => window.removeEventListener(KEYS_CHANGED_EVENT, device.reload);
  }, [device.reload]);

  return (
    <>
      <PageHeader title="Dashboard" sub={`Welcome back, ${user.name}.`}>
        {user.isAdmin && <Button variant="primary" to="/admin/accounts">Open admin console</Button>}
        {!user.isAdmin && ready && <Button variant="primary" to="/folders">Browse folders</Button>}
      </PageHeader>

      {!user.isAdmin && deviceMessage[readiness] && (
        <Notice tone="warn" action={readiness === 'UNAVAILABLE'
          ? <Button variant="primary" onClick={device.reload} disabled={device.loading}>Check again</Button>
          : <Button variant="primary" to="/security">{SECURITY_ACTION[readiness]}</Button>}>
          {deviceMessage[readiness]}
        </Notice>
      )}

      <section aria-labelledby="recent-folders">
        <h2 id="recent-folders" className="section-title">Recently updated folders</h2>
        <Async state={sum}>
          {(s) => (
            <>
              <Table
                caption="Recently updated treatment folders"
                compact
                rowKey={(r) => r.folderId}
                rows={s.recentFolders ?? []}
                onRowClick={(r) => nav(`/folders/${r.folderId}`)}
                empty={{
                  title: 'No treatment folders yet',
                  description: 'Folders shared with your account will appear here.',
                  action: !user.isAdmin && ready && <Button to="/folders" state={{ create: true }}>Create treatment folder</Button>,
                }}
                columns={[
                  {
                    key: 'name', label: 'Treatment folder', width: '56%', wrap: true,
                    render: (r) => (
                      <>
                        <Link className="tbl-link" to={`/folders/${r.folderId}`}>{r.name}</Link>
                        {(r.treatmentReference || r.reference) && <div className="muted-note mono">{r.treatmentReference || r.reference}</div>}
                      </>
                    ),
                  },
                  { key: 'role', label: 'Your role', width: '16%', wrap: true, render: (r) => <RoleBadge role={r.role} /> },
                  { key: 'updatedAt', label: 'Last updated', width: '28%', wrap: true, render: (r) => fmtDate(r.updatedAt) },
                ]}
              />
              <p className="tbl-foot">{s.folderCount ?? 0} accessible folders · {s.documentCount ?? 0} documents{s.activityCount != null && ` · ${s.activityCount} recent events`}</p>
            </>
          )}
        </Async>
      </section>

      {jobs.error && (
        <Notice tone="warn" action={<Button size="sm" onClick={jobs.reload}>Try again</Button>}>
          Pending document key updates couldn’t be checked.
        </Notice>
      )}
      {pendingFolderCount > 0 && (
        <Notice tone="warn" action={<Button size="sm" to="/security/rotation-audit">View updates</Button>}>
          Document access is paused in {pendingFolderCount} treatment {pendingFolderCount === 1 ? 'folder' : 'folders'} where you are an Owner or Editor.
        </Notice>
      )}
    </>
  );
}

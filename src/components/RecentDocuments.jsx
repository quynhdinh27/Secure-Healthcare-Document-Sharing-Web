import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api/endpoints';
import { useAuth } from '../auth/AuthContext';
import { useAsync } from '../utils/hooks';
import { fmtDate } from '../utils/format';
import { categoryLabel } from '../utils/constants';
import { Async, Table } from './ui';
import { FileIcon } from './MedKey';

export function FolderRecents({ folders }) {
  const { user } = useAuth();
  const summary = useAsync(() => api.getDashboardSummary(), [user.id]);
  return <RecentDocuments summary={summary} folders={folders} />;
}

export function RecentDocuments({ summary, folders }) {
  const nav = useNavigate();
  const allowed = folders && new Map(folders.map((f) => [String(f.id), f]));
  const rows = (summary.data?.recentDocuments ?? [])
    .filter((r) => !allowed || allowed.has(String(r.folderId)))
    .slice(0, 6);
  return (
    <section aria-labelledby="recent-docs-h" className="worklist-panel mk-recent">
      <div className="panel-head">
        <h2 id="recent-docs-h">Recent documents</h2>
        {!folders && (
          <Link className="linkbtn linkbtn--compact" to="/folders">
            All folders
          </Link>
        )}
      </div>
      <Async state={summary}>
        {() => (
          <Table
            caption="Recent documents"
            compact
            rowKey={(r) => r.documentId}
            rows={rows}
            onRowClick={(r) => nav(`/folders/${r.folderId}/documents/${r.documentId}`)}
            empty="No recent documents in these folders."
            columns={[
              {
                key: 'documentName',
                label: 'Document',
                width: '35%',
                wrap: true,
                stop: true,
                render: (r) => (
                  <Link className="tbl-link mk-doc-link" to={`/folders/${r.folderId}/documents/${r.documentId}`}>
                    <FileIcon name={r.documentName} />
                    <span>
                      {r.documentName}
                      {r.category && <span className="tbl-subline">{categoryLabel(r.category)}</span>}
                    </span>
                  </Link>
                ),
              },
              {
                key: 'folderName',
                label: 'Treatment folder',
                width: '24%',
                wrap: true,
                secondary: true,
                render: (r) => r.folderName || allowed?.get(String(r.folderId))?.name || '—',
              },
              {
                key: 'patient',
                label: 'Patient / Episode',
                width: '16%',
                wrap: true,
                secondary: true,
                render: (r) => (
                  <span className="mono">
                    {r.patientRef || '—'}
                    {r.treatmentReference && <span className="tbl-subline">{r.treatmentReference}</span>}
                  </span>
                ),
              },
              {
                key: 'updatedAt',
                label: 'Updated',
                width: '15%',
                wrap: true,
                render: (r) => <span className="tabular">{fmtDate(r.updatedAt)}</span>,
              },
              {
                key: 'version',
                label: 'Version',
                width: '10%',
                render: (r) => <span className="mono mk-version">v{r.currentVersionNumber ?? 1}</span>,
              },
            ]}
          />
        )}
      </Async>
    </section>
  );
}

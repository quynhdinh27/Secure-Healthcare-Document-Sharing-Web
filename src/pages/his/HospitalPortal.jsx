import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../../api/endpoints';
import { nFolder } from '../../api/normalize';
import { useAuth } from '../../auth/AuthContext';
import { HOSPITAL_EPISODES, episodePath, toHandoffPayload } from '../../components/HospitalSuite';
import { Icon } from '../../components/Icons';
import { Badge, Button, Notice, PageHeader, Table } from '../../components/ui';
import { resolveHisHandoffView } from '../Folders';
import { demoNames } from '../../utils/demoNames';

const WARDS = [
  { id: 'ALL', label: 'All wards' },
  { id: 'Cardiology Ward 4B', label: 'Cardiology 4B' },
  { id: 'Oncology Unit 6A', label: 'Oncology 6A' },
  { id: 'General Medicine 3C', label: 'General Medicine 3C' },
];

const DIAGNOSTIC_ORDERS = [
  {
    id: 'ORD-LIS-884',
    modality: 'LIS',
    title: 'Histopathology and IHC biopsy panel',
    patientRef: 'PT-74109',
    episodeRef: 'EP-2091',
    unit: 'Pathology Lab → Oncology 6A',
    status: 'Finalized',
    timestamp: 'Today · 10:15',
    episodeId: 'ep-2091',
    notes: 'Specimen verified by pathology attending. Ready to attach encrypted report to tumor board folder.',
  },
  {
    id: 'ORD-PACS-412',
    modality: 'PACS',
    title: 'Thoracic CT with IV contrast (series and report)',
    patientRef: 'PT-63920',
    episodeRef: 'EP-2104',
    unit: 'Radiology PACS → General Medicine 3C',
    status: 'Signed',
    timestamp: 'Today · 11:05',
    episodeId: 'ep-2104',
    notes: 'Structured radiology PDF and key imaging slices signed for ward consultation.',
  },
  {
    id: 'ORD-LIS-902',
    modality: 'LIS',
    title: 'High-sensitivity troponin and lipid profile',
    patientRef: 'PT-88412',
    episodeRef: 'EP-2048',
    unit: 'Biochemistry Lab → Cardiology 4B',
    status: 'Finalized',
    timestamp: 'Today · 09:20',
    episodeId: 'ep-2048',
    notes: 'Pre-procedure panel attached to coronary angiography consultation episode.',
  },
  {
    id: 'ORD-PACS-419',
    modality: 'PACS',
    title: '12-lead ECG baseline and ambulatory Holter summary',
    patientRef: 'PT-51904',
    episodeRef: 'EP-2118',
    unit: 'Cardiology Diagnostics → Outpatient Clinic B',
    status: 'Signed',
    timestamp: 'Today · 11:30',
    episodeId: 'ep-2118',
    notes: 'Outpatient cardiology rhythm strip ready for afternoon clinic follow-up review.',
  },
];

const CLINIC_SHIFTS = [
  {
    id: 'SH-01',
    shift: 'Morning clinical round · 07:30-13:00',
    department: 'Cardiology Ward 4B',
    lead: demoNames.riley,
    room: 'Ward 4B & Cath Lab',
    encounters: 12,
    handoffEpisodeId: 'ep-2048',
    status: 'Active shift',
  },
  {
    id: 'SH-02',
    shift: 'Multidisciplinary board · 10:00-12:30',
    department: 'Oncology Unit 6A',
    lead: demoNames.alex,
    room: 'Conference Room 6A',
    encounters: 7,
    handoffEpisodeId: 'ep-2091',
    status: 'In progress',
  },
  {
    id: 'SH-03',
    shift: 'Afternoon outpatient clinic · 13:30-17:30',
    department: 'Outpatient Clinic B',
    lead: demoNames.riley,
    room: 'Room 204',
    encounters: 16,
    handoffEpisodeId: 'ep-2118',
    status: 'Scheduled',
  },
  {
    id: 'SH-04',
    shift: 'Evening ward handover · 17:00-22:00',
    department: 'General Medicine 3C',
    lead: demoNames.sam,
    room: 'Ward Station 3C',
    encounters: 14,
    handoffEpisodeId: 'ep-2104',
    status: 'Upcoming',
  },
];

const IDLE_LOOKUP = { status: 'idle', folders: null, error: '' };

export function useEpisodeFolderLookup(enabled, userId) {
  const accountKey = enabled ? String(userId ?? '') : '';
  const [state, setState] = useState(() => ({ accountKey, ...IDLE_LOOKUP }));
  const seqRef = useRef(0);

  useEffect(() => {
    seqRef.current += 1;
    return () => {
      seqRef.current += 1;
    };
  }, [accountKey]);

  const checkFolders = useCallback(async () => {
    if (!enabled || !accountKey) return;
    const seq = ++seqRef.current;
    const targetAccount = accountKey;
    setState((prev) => ({
      ...(prev.accountKey === targetAccount ? prev : IDLE_LOOKUP),
      accountKey: targetAccount,
      status: 'loading',
      error: '',
    }));
    try {
      const rows = await api.listFolders();
      if (seqRef.current !== seq) return;
      setState({ accountKey: targetAccount, status: 'ready', folders: rows.map(nFolder), error: '' });
    } catch (err) {
      if (seqRef.current !== seq) return;
      setState({
        accountKey: targetAccount,
        status: 'error',
        folders: null,
        error: err?.message || 'Could not check your accessible MedShare folders.',
      });
    }
  }, [enabled, accountKey]);

  const activeState = state.accountKey === accountKey ? state : IDLE_LOOKUP;
  return { status: activeState.status, folders: activeState.folders, error: activeState.error, checkFolders };
}

export function describeEpisodeLookup(lookup, episode) {
  if (lookup.status === 'idle') return { tone: 'neutral', text: 'Not checked yet' };
  if (lookup.status === 'loading') return { tone: 'info', text: 'Checking…' };
  if (lookup.status === 'error') return { tone: 'danger', text: 'Check failed' };
  const view = resolveHisHandoffView(lookup.folders ?? [], toHandoffPayload(episode));
  if (view.matchedFolder) {
    return { tone: 'ok', text: `Accessible match · ${view.matchedFolder.name}`, view };
  }
  if (view.ambiguous) {
    return { tone: 'warn', text: `Choose a matching folder (${view.candidates.length})`, view };
  }
  return { tone: 'neutral', text: 'No accessible match', view };
}

function EpisodeHandoffControls({ episode, lookup, isAdmin }) {
  if (isAdmin) {
    return (
      <p className="muted-note">
        Hospital Administrator accounts manage staff identity in <Link to="/admin/accounts">Hospital IAM</Link> and do not create clinical folders.
      </p>
    );
  }
  const match = describeEpisodeLookup(lookup, episode);
  return (
    <div className="his-handoff-bar">
      <div className="his-handoff-status" aria-live="polite">
        <Badge tone={match.tone}>{match.text}</Badge>
        {lookup.status === 'error' && (
          <Button size="sm" onClick={lookup.checkFolders}>Retry check</Button>
        )}
      </div>
      <div className="his-handoff-actions">
        <Button size="sm" onClick={lookup.checkFolders} disabled={lookup.status === 'loading'}>
          <Icon name="search" size={15} />
          <span>{lookup.status === 'loading' ? 'Checking…' : 'Check MedShare folders'}</span>
        </Button>
        <Button
          size="sm"
          variant="primary"
          to={episodePath(episode)}
          state={{ hisHandoff: toHandoffPayload(episode) }}
        >
          <Icon name="lock" size={15} />
          <span>{match.view?.matchedFolder ? 'Open in MedShare' : 'Hand off to MedShare'}</span>
        </Button>
      </div>
    </div>
  );
}

function SimulatedBadge() {
  return (
    <span className="his-sim-pill">
      <Icon name="building" size={14} />
      <span>Simulated hospital workflow · synthetic data</span>
    </span>
  );
}

export function HisOverview() {
  const { user } = useAuth();
  const isAdmin = Boolean(user?.isAdmin);
  const lookup = useEpisodeFolderLookup(!isAdmin, user?.id);
  const [selectedId, setSelectedId] = useState(HOSPITAL_EPISODES[0].id);
  const selected = HOSPITAL_EPISODES.find((ep) => ep.id === selectedId) ?? HOSPITAL_EPISODES[0];

  return (
    <>
      <PageHeader
        title="Hospital Overview"
        sub="Daily clinical operations across MedCore HIS wards, outpatient clinics, and diagnostic services."
      >
        <SimulatedBadge />
        <Button variant="primary" to={isAdmin ? '/admin/accounts' : '/dashboard'}>
          <Icon name={isAdmin ? 'users' : 'lock'} size={16} />
          <span>{isAdmin ? 'Open Hospital IAM' : 'Open MedShare module'}</span>
        </Button>
      </PageHeader>

      <div className="kpi-grid" aria-label="Simulated hospital census">
        <Link to="/his/emr" className="kpi-card kpi-card--link">
          <span className="kpi-label">Active inpatient episodes</span>
          <strong className="kpi-value mono">3</strong>
          <span className="kpi-meta">Cardiology 4B · Oncology 6A · Medicine 3C</span>
        </Link>
        <Link to="/his/diagnostics" className="kpi-card kpi-card--link">
          <span className="kpi-label">Lab (LIS) &amp; PACS ready</span>
          <strong className="kpi-value mono">4</strong>
          <span className="kpi-meta">2 pathology/lab · 2 imaging studies</span>
        </Link>
        <Link to="/his/schedule" className="kpi-card kpi-card--link">
          <span className="kpi-label">Active clinic shifts</span>
          <strong className="kpi-value mono">4</strong>
          <span className="kpi-meta">49 scheduled encounters today</span>
        </Link>
        <Link to={isAdmin ? '/admin/accounts' : '/dashboard'} className="kpi-card kpi-card--link kpi-card--live">
          <span className="kpi-label">MedShare E2EE module</span>
          <strong className="kpi-value">Live</strong>
          <span className="kpi-meta">Open encrypted clinical record sharing →</span>
        </Link>
      </div>

      <section aria-labelledby="his-episodes-h" className="gap-t-lg">
        <div className="card-head-row gap-b-sm">
          <div>
            <h2 id="his-episodes-h" className="section-title section-title--first">Care episodes ready for MedShare handoff</h2>
            <p className="muted-note">Select a hospital episode to check your accessible MedShare treatment folders or launch an encrypted handover.</p>
          </div>
          {!isAdmin && (
            <Button size="sm" onClick={lookup.checkFolders} disabled={lookup.status === 'loading'}>
              <Icon name="refresh" size={15} />
              <span>{lookup.status === 'loading' ? 'Checking folders…' : 'Check MedShare folders'}</span>
            </Button>
          )}
        </div>

        <div className="his-split">
          <div className="his-list" aria-label="Sample hospital care episodes">
            {HOSPITAL_EPISODES.map((ep) => {
              const active = ep.id === selected.id;
              const match = !isAdmin && lookup.status !== 'idle' ? describeEpisodeLookup(lookup, ep) : null;
              return (
                <button
                  key={ep.id}
                  type="button"
                  className={`his-row-btn${active ? ' is-selected' : ''}`}
                  aria-pressed={active}
                  onClick={() => setSelectedId(ep.id)}
                >
                  <div className="his-row-head">
                    <strong>{ep.hisName}</strong>
                    <span className="mono">{ep.hisEpisode}</span>
                  </div>
                  <div className="his-row-meta">
                    <span>{ep.sourceLabel}</span>
                    <span>Patient <span className="mono">{ep.hisPatient}</span></span>
                    {match && <Badge tone={match.tone}>{match.text}</Badge>}
                  </div>
                </button>
              );
            })}
          </div>

          <aside className="card his-detail" aria-labelledby="his-selected-h">
            <div className="card-head-row">
              <Badge tone="info">{selected.orderType}</Badge>
              <span className="muted-note tabular">{selected.updated}</span>
            </div>
            <h3 id="his-selected-h" className="his-detail-title">{selected.hisName}</h3>
            <p className="muted-note">{selected.summary}</p>
            <dl className="kv-list kv-compact kv-narrow gap-t-sm">
              <div className="kv"><dt>Patient Ref</dt><dd className="mono">{selected.hisPatient}</dd></div>
              <div className="kv"><dt>Episode Ref</dt><dd className="mono">{selected.hisEpisode}</dd></div>
              <div className="kv"><dt>Ward / Location</dt><dd>{selected.ward} · {selected.bed}</dd></div>
              <div className="kv"><dt>Care handoff</dt><dd>{selected.department}</dd></div>
              <div className="kv"><dt>Attending</dt><dd>{selected.attending}</dd></div>
            </dl>
            <div className="divider" />
            <EpisodeHandoffControls episode={selected} lookup={lookup} isAdmin={isAdmin} />
          </aside>
        </div>
      </section>
    </>
  );
}

export function HisEmrWards() {
  const { user } = useAuth();
  const isAdmin = Boolean(user?.isAdmin);
  const lookup = useEpisodeFolderLookup(!isAdmin, user?.id);
  const [ward, setWard] = useState('ALL');
  const inpatientEpisodes = useMemo(
    () => HOSPITAL_EPISODES.filter((ep) => ep.hisSource !== 'OPD'),
    [],
  );
  const visible = useMemo(
    () => (ward === 'ALL' ? inpatientEpisodes : inpatientEpisodes.filter((ep) => ep.ward === ward)),
    [ward, inpatientEpisodes],
  );
  const [selectedId, setSelectedId] = useState(inpatientEpisodes[0].id);
  const selected = visible.find((ep) => ep.id === selectedId) ?? visible[0];

  return (
    <>
      <PageHeader
        title="Inpatient Wards & EMR"
        sub="Active ward episodes and interdepartmental consultations linked to MedShare encrypted folders."
      >
        <SimulatedBadge />
      </PageHeader>

      <div className="toolbar">
        <select
          className="select"
          aria-label="Filter by hospital ward"
          value={ward}
          onChange={(e) => setWard(e.target.value)}
        >
          {WARDS.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
        </select>
        {!isAdmin && (
          <Button size="sm" onClick={lookup.checkFolders} disabled={lookup.status === 'loading'}>
            <Icon name="search" size={15} />
            <span>{lookup.status === 'loading' ? 'Checking MedShare…' : 'Check MedShare folders'}</span>
          </Button>
        )}
      </div>

      <div className="his-split">
        <div className="his-list" aria-label="Inpatient ward episodes">
          {visible.map((ep) => {
            const active = ep.id === selected.id;
            return (
              <button
                key={ep.id}
                type="button"
                className={`his-row-btn${active ? ' is-selected' : ''}`}
                aria-pressed={active}
                onClick={() => setSelectedId(ep.id)}
              >
                <div className="his-row-head">
                  <strong>{ep.hisName}</strong>
                  <span className="mono">{ep.hisEpisode}</span>
                </div>
                <div className="his-row-meta">
                  <span>{ep.ward} · {ep.bed}</span>
                  <span>Patient <span className="mono">{ep.hisPatient}</span></span>
                  <Badge tone="info">{ep.status}</Badge>
                </div>
              </button>
            );
          })}
        </div>

        <aside className="card his-detail" aria-labelledby="emr-selected-h">
          <div className="card-head-row">
            <Badge tone="info">{selected.ward}</Badge>
            <span className="muted-note">{selected.bed}</span>
          </div>
          <h2 id="emr-selected-h" className="his-detail-title">{selected.hisName}</h2>
          <p className="muted-note">{selected.summary}</p>
          <dl className="kv-list kv-compact kv-narrow gap-t-sm">
            <div className="kv"><dt>Patient Ref</dt><dd className="mono">{selected.hisPatient}</dd></div>
            <div className="kv"><dt>Episode Ref</dt><dd className="mono">{selected.hisEpisode}</dd></div>
            <div className="kv"><dt>Routing</dt><dd>{selected.department}</dd></div>
            <div className="kv"><dt>Attending</dt><dd>{selected.attending}</dd></div>
            <div className="kv"><dt>Last ward note</dt><dd>{selected.updated}</dd></div>
          </dl>
          <div className="divider" />
          <EpisodeHandoffControls episode={selected} lookup={lookup} isAdmin={isAdmin} />
        </aside>
      </div>
    </>
  );
}

export function HisDiagnostics() {
  const { user } = useAuth();
  const isAdmin = Boolean(user?.isAdmin);
  const [params, setParams] = useSearchParams();
  const lookup = useEpisodeFolderLookup(!isAdmin, user?.id);
  const urlModality = params.get('modality');
  const modality = urlModality === 'LIS' || urlModality === 'PACS' ? urlModality : 'ALL';
  const visible = useMemo(
    () => (modality === 'ALL' ? DIAGNOSTIC_ORDERS : DIAGNOSTIC_ORDERS.filter((o) => o.modality === modality)),
    [modality],
  );
  const [selectedId, setSelectedId] = useState(() => visible[0]?.id ?? DIAGNOSTIC_ORDERS[0].id);
  const selectedOrder = visible.find((o) => o.id === selectedId) ?? visible[0];
  const linkedEpisode = HOSPITAL_EPISODES.find((ep) => ep.id === selectedOrder.episodeId) ?? HOSPITAL_EPISODES[0];

  function selectModality(next) {
    const updated = new URLSearchParams(params);
    if (next === 'ALL') updated.delete('modality');
    else updated.set('modality', next);
    setParams(updated, { replace: true });
  }

  return (
    <>
      <PageHeader
        title="Lab (LIS) & Imaging (PACS)"
        sub="Finalized pathology panels and diagnostic imaging studies ready for encrypted handover to clinical care teams."
      >
        <SimulatedBadge />
      </PageHeader>

      <div className="toolbar" role="group" aria-label="Filter diagnostic queue">
        {[['ALL', 'All diagnostics (4)'], ['LIS', 'Laboratory · LIS (2)'], ['PACS', 'Radiology · PACS (2)']].map(([key, label]) => (
          <Button
            key={key}
            size="sm"
            variant={modality === key ? 'primary' : undefined}
            aria-pressed={modality === key}
            onClick={() => selectModality(key)}
          >
            {label}
          </Button>
        ))}
      </div>

      <div className="his-split">
        <div className="his-list" aria-label="Diagnostic orders queue">
          {visible.map((order) => {
            const active = order.id === selectedOrder.id;
            return (
              <button
                key={order.id}
                type="button"
                className={`his-row-btn${active ? ' is-selected' : ''}`}
                aria-pressed={active}
                onClick={() => setSelectedId(order.id)}
              >
                <div className="his-row-head">
                  <strong>{order.title}</strong>
                  <span className="mono">{order.id}</span>
                </div>
                <div className="his-row-meta">
                  <Badge tone={order.modality === 'LIS' ? 'ok' : 'info'}>{order.modality}</Badge>
                  <span>Episode <span className="mono">{order.episodeRef}</span></span>
                  <span>{order.status}</span>
                </div>
              </button>
            );
          })}
        </div>

        <aside className="card his-detail" aria-labelledby="diag-selected-h">
          <div className="card-head-row">
            <Badge tone={selectedOrder.modality === 'LIS' ? 'ok' : 'info'}>{selectedOrder.modality} · {selectedOrder.status}</Badge>
            <span className="mono muted-note">{selectedOrder.id}</span>
          </div>
          <h2 id="diag-selected-h" className="his-detail-title">{selectedOrder.title}</h2>
          <p className="muted-note">{selectedOrder.notes}</p>
          <dl className="kv-list kv-compact kv-narrow gap-t-sm">
            <div className="kv"><dt>Linked episode</dt><dd>{linkedEpisode.hisName}</dd></div>
            <div className="kv"><dt>Patient / Episode</dt><dd className="mono">{selectedOrder.patientRef} · {selectedOrder.episodeRef}</dd></div>
            <div className="kv"><dt>Department route</dt><dd>{selectedOrder.unit}</dd></div>
            <div className="kv"><dt>Completed</dt><dd>{selectedOrder.timestamp}</dd></div>
          </dl>
          <div className="divider" />
          <EpisodeHandoffControls episode={linkedEpisode} lookup={lookup} isAdmin={isAdmin} />
        </aside>
      </div>
    </>
  );
}

export function HisSchedule() {
  const { user } = useAuth();
  const isAdmin = Boolean(user?.isAdmin);
  const lookup = useEpisodeFolderLookup(!isAdmin, user?.id);
  const [selectedShiftId, setSelectedShiftId] = useState(CLINIC_SHIFTS[2].id);
  const selectedShift = CLINIC_SHIFTS.find((s) => s.id === selectedShiftId) ?? CLINIC_SHIFTS[0];
  const linkedEpisode = HOSPITAL_EPISODES.find((ep) => ep.id === selectedShift.handoffEpisodeId) ?? HOSPITAL_EPISODES[0];

  return (
    <>
      <PageHeader
        title="Outpatient & Clinic Shifts"
        sub="Department shift rosters and outpatient encounters requiring cross-shift clinical record handover."
      >
        <SimulatedBadge />
      </PageHeader>

      <Notice>
        When care moves between outpatient clinics, inpatient rounds, and specialist boards, clinicians hand off encrypted files through MedShare rather than email or unencrypted shared drives.
      </Notice>

      <Table
        caption="Hospital shift and clinic schedule"
        compact
        rowKey={(r) => r.id}
        rows={CLINIC_SHIFTS}
        onRowClick={(r) => setSelectedShiftId(r.id)}
        columns={[
          {
            key: 'shift',
            label: 'Shift / Clinic session',
            width: '34%',
            wrap: true,
            stop: true,
            render: (r) => (
              <button
                type="button"
                className="linkbtn his-table-pick"
                aria-pressed={r.id === selectedShift.id}
                onClick={() => setSelectedShiftId(r.id)}
              >
                <span>
                  <strong>{r.department}</strong>
                  <span className="tbl-subline">{r.shift}</span>
                  <span className="tbl-subline tbl-mobile-only">{r.room}</span>
                </span>
              </button>
            ),
          },
          { key: 'lead', label: 'Lead clinician', width: '20%', wrap: true },
          { key: 'room', label: 'Location', secondary: true, width: '18%', wrap: true },
          { key: 'encounters', label: 'Encounters', width: '12%', render: (r) => <span className="mono">{r.encounters}</span> },
          { key: 'status', label: 'Status', width: '16%', wrap: true, render: (r) => <Badge tone={r.id === selectedShift.id ? 'ok' : 'info'}>{r.status}</Badge> },
        ]}
      />

      <section className="card gap-t-lg" aria-labelledby="shift-handoff-h">
        <div className="card-head-row">
          <div>
            <Badge tone="info">{selectedShift.department}</Badge>
            <h2 id="shift-handoff-h" className="his-detail-title">{linkedEpisode.hisName}</h2>
            <p className="muted-note">{selectedShift.shift} · {selectedShift.room} · {selectedShift.lead} · {linkedEpisode.summary}</p>
          </div>
          <span className="mono">{linkedEpisode.hisPatient} · {linkedEpisode.hisEpisode}</span>
        </div>
        <div className="divider" />
        <EpisodeHandoffControls episode={linkedEpisode} lookup={lookup} isAdmin={isAdmin} />
      </section>
    </>
  );
}

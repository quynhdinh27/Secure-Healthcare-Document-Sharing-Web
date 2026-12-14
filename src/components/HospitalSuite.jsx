import { Link } from 'react-router-dom';
import { MedShareMark } from './MedShareLogo';
import { Icon } from './Icons';
import { Badge, Button, Modal } from './ui';
import { demoNames } from '../utils/demoNames';

export const HOSPITAL_EPISODES = [
  {
    id: 'ep-2048',
    hisPatient: 'PT-88412',
    hisEpisode: 'EP-2048',
    hisName: 'Coronary angiography consult',
    hisSource: 'EMR',
    sourceLabel: 'Inpatient Wards & EMR',
    ward: 'Cardiology Ward 4B',
    bed: 'Bed 4B-12',
    attending: demoNames.riley,
    department: 'Cardiology → Oncology',
    status: 'Interdepartmental consult',
    updated: 'Today · 09:40',
    summary: 'Post-angiography findings and baseline 12-lead ECG queued for joint Oncology consultation.',
    orderType: 'EMR Care Episode',
  },
  {
    id: 'ep-2091',
    hisPatient: 'PT-74109',
    hisEpisode: 'EP-2091',
    hisName: 'Oncology pathology board',
    hisSource: 'LIS',
    sourceLabel: 'Laboratory (LIS)',
    ward: 'Oncology Unit 6A',
    bed: 'Bed 6A-04',
    attending: demoNames.alex,
    department: 'Pathology Lab → Oncology',
    status: 'Final lab report ready',
    updated: 'Today · 10:15',
    summary: 'Histopathology biopsy panel and immunohistochemistry markers finalized for tumor board review.',
    orderType: 'LIS Pathology Order',
  },
  {
    id: 'ep-2104',
    hisPatient: 'PT-63920',
    hisEpisode: 'EP-2104',
    hisName: 'Thoracic CT diagnostic handoff',
    hisSource: 'PACS',
    sourceLabel: 'Radiology & Imaging (PACS)',
    ward: 'General Medicine 3C',
    bed: 'Bed 3C-08',
    attending: demoNames.sam,
    department: 'Radiology → General Medicine',
    status: 'Radiology study signed',
    updated: 'Today · 11:05',
    summary: 'Contrast-enhanced thoracic CT series and structured diagnostic impression ready for ward handover.',
    orderType: 'PACS Imaging Study',
  },
  {
    id: 'ep-2118',
    hisPatient: 'PT-51904',
    hisEpisode: 'EP-2118',
    hisName: 'Outpatient cardiology follow-up',
    hisSource: 'OPD',
    sourceLabel: 'Outpatient & Clinic Shifts',
    ward: 'Outpatient Clinic B · Room 204',
    bed: 'Slot 14:30',
    attending: demoNames.riley,
    department: 'Outpatient → Cardiology',
    status: 'Follow-up scheduled',
    updated: 'Today · 11:30',
    summary: 'Discharge medication reconciliation and ambulatory ECG follow-up scheduled for afternoon clinic shift.',
    orderType: 'Outpatient Encounter',
  },
];

export const HOSPITAL_MODULES = [
  {
    id: 'opd',
    name: 'Outpatient & Appointments',
    short: 'OPD Clinic',
    icon: 'clock',
    context: 'Clinic appointment rosters, shift handovers, and ambulatory visits.',
    availability: 'Simulated',
    tone: 'neutral',
    route: '/his/schedule',
    previewTab: 'emr',
    previewIndex: 3,
    episode: ['PT-51904', 'EP-2118', 'Outpatient cardiology follow-up', 'OPD'],
  },
  {
    id: 'emr',
    name: 'Inpatient Wards & EMR',
    short: 'EMR Wards',
    icon: 'medical-cross',
    context: 'Ward bed census, inpatient care episodes, and interdepartmental consults.',
    availability: 'Simulated',
    tone: 'neutral',
    route: '/his/emr',
    previewTab: 'emr',
    previewIndex: 0,
    episode: ['PT-88412', 'EP-2048', 'Coronary angiography consult', 'EMR'],
  },
  {
    id: 'lis',
    name: 'Laboratory (LIS)',
    short: 'LIS Lab',
    icon: 'activity',
    context: 'Pathology, hematology, and biochemistry orders linked by Episode ID.',
    availability: 'Simulated',
    tone: 'neutral',
    route: '/his/diagnostics?modality=LIS',
    previewTab: 'diagnostics',
    previewIndex: 0,
    episode: ['PT-74109', 'EP-2091', 'Oncology pathology board', 'LIS'],
  },
  {
    id: 'pacs',
    name: 'Radiology & Imaging (PACS)',
    short: 'PACS Imaging',
    icon: 'eye',
    context: 'CT, MRI, and ECG studies routed directly to attending clinical teams.',
    availability: 'Simulated',
    tone: 'neutral',
    route: '/his/diagnostics?modality=PACS',
    previewTab: 'diagnostics',
    previewIndex: 1,
    episode: ['PT-63920', 'EP-2104', 'Thoracic CT diagnostic handoff', 'PACS'],
  },
  {
    id: 'pharmacy',
    name: 'Pharmacy & Billing',
    short: 'Pharmacy',
    icon: 'building',
    context: 'Inpatient dispensing, medication reconciliation, and hospital billing.',
    availability: 'Platform scope',
    tone: 'neutral',
    route: null,
  },
  {
    id: 'iam',
    name: 'Hospital Staff & IAM',
    short: 'Hospital IAM',
    icon: 'users',
    context: 'Staff provisioning, department access, password resets, and admin audit.',
    availability: 'Live account administration',
    tone: 'info',
    route: '/admin/accounts',
  },
  {
    id: 'medshare',
    name: 'MedShare · Encrypted Clinical Document Sharing',
    short: 'MedShare E2EE',
    icon: 'lock',
    context: 'Client-side encrypted treatment folders, signed manifests, and care-team key rotation.',
    availability: 'Live E2EE module',
    tone: 'ok',
    route: '/dashboard',
    previewTab: 'medshare',
    active: true,
  },
];

const episodeFields = ['hisPatient', 'hisEpisode', 'hisName', 'hisSource'];

export function toHandoffPayload(episode) {
  if (!episode) return null;
  if (Array.isArray(episode)) {
    return Object.fromEntries(episodeFields.map((field, i) => [field, episode[i]]));
  }
  return Object.fromEntries(episodeFields.map((field) => [field, episode[field]]));
}

export function episodePath(episode) {
  const payload = toHandoffPayload(episode);
  const query = new URLSearchParams(episodeFields.map((field) => [field, payload[field]]));
  return `/folders?${query}`;
}

export function readHisHandoff(params, state) {
  const values = episodeFields.map((field) => params?.get?.(field) ?? state?.hisHandoff?.[field]);
  // Only the allowlisted synthetic episodes from the suite can be passed through this demo handoff.
  const match = HOSPITAL_EPISODES.find((ep) => episodeFields.every((field, i) => ep[field] === values[i]));
  return match ? toHandoffPayload(match) : null;
}

export function hospitalModulePath(user) {
  return user ? (user.isAdmin ? '/admin/accounts' : '/dashboard') : '/login';
}

export function SuiteDots() {
  return <span className="suite-dots" aria-hidden="true">{Array.from({ length: 9 }, (_, index) => <i key={index} />)}</span>;
}

export function HospitalBrand({ detailed = false }) {
  return (
    <span className="hospital-brand">
      <MedShareMark size={36} />
      <span><strong>MedCore HIS</strong><small>{detailed ? 'Hospital Management Platform' : 'Hospital System'}</small></span>
    </span>
  );
}

export function HospitalSuite({ user, onClose, onLaunch }) {
  return (
    <Modal
      title="MedCore Hospital Information System"
      lead="MedShare is embedded inside MedCore HIS as the end-to-end encrypted clinical document sharing module."
      onClose={onClose}
      wide
    >
      <ul className="suite-module-list">
        {HOSPITAL_MODULES.map(({ id, name, icon, context, active, episode, availability, tone, route }) => (
          <li key={id} className={active ? 'suite-module-current' : undefined}>
            {active ? (
              <Link to={hospitalModulePath(user)} onClick={onLaunch}>
                <Icon name={icon} size={20} />
                <span><strong>{name}</strong><small>{context}</small></span>
                <Badge tone={tone}>{availability}</Badge>
              </Link>
            ) : route && user && (!route.startsWith('/admin') || user.isAdmin) ? (
              <Link to={route} onClick={onLaunch}>
                <Icon name={icon} size={20} />
                <span><strong>{name}</strong><small id={episode && `his-episode-${episode[3]}`}>{episode ? episode.slice(0, 3).join(' · ') : context}</small></span>
                <Badge tone={tone}>{availability}</Badge>
              </Link>
            ) : (
              <div>
                <Icon name={icon} size={20} />
                <span><strong>{name}</strong><small id={episode && `his-episode-${episode[3]}`}>{episode ? episode.slice(0, 3).join(' · ') : context}</small></span>
                <Badge tone={tone}>{availability}</Badge>
              </div>
            )}
            {episode && !user?.isAdmin && (
              <Link
                className="suite-handoff"
                to={user ? episodePath(episode) : `/login?from=${encodeURIComponent(episodePath(episode))}`}
                state={user ? { hisHandoff: toHandoffPayload(episode) } : { from: episodePath(episode) }}
                aria-describedby={`his-episode-${episode[3]}`}
                onClick={onLaunch}
              >
                Hand off episode to MedShare <span aria-hidden="true">→</span>
              </Link>
            )}
          </li>
        ))}
      </ul>
      <div className="suite-context">
        <h3>How MedShare plugs into the hospital suite</h3>
        <p>This thesis demo models surrounding hospital workflows (EMR, LIS, PACS, Outpatient) with synthetic patient and episode codes. Selecting any care episode hands off its identifiers directly into the live MedShare E2EE module backed by Express and MySQL.</p>
      </div>
      <div className="form-actions">
        <Button to="/hospital#architecture" onClick={onLaunch}>View integration architecture</Button>
      </div>
    </Modal>
  );
}

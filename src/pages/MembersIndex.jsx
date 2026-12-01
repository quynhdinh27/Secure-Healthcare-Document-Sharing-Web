import { Navigate, useLocation } from 'react-router-dom';
import { lastFolder } from '../utils/hooks';
import Folders from './Folders';

export default function MembersIndex() {
  const { state } = useLocation();
  const id = state?.chooseFolder ? null : lastFolder();
  return id && /^[\w-]+$/.test(id)
    ? <Navigate to={`/folders/${id}/members`} replace state={{ fromMembersIndex: true }} />
    : <Folders pickFor="members" />;
}

import { useEffect } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { RequireAuth, useAuth } from './auth/AuthContext';
import Layout from './components/Layout';
import { Loading } from './components/ui';
import { pageTitle } from './utils/pageTitle';
import Login from './pages/Login';
import MedKeyLanding from './pages/MedKeyLanding';
import Dashboard from './pages/Dashboard';
import Folders from './pages/Folders';
import FolderDetail from './pages/FolderDetail';
import UploadDocument from './pages/UploadDocument';
import DocumentDetails from './pages/DocumentDetails';
import VersionHistory from './pages/VersionHistory';
import CompareVersions from './pages/CompareVersions';
import History from './pages/History';
import AccountDevices from './pages/AccountDevices';
import AdminOverview from './pages/admin/AdminOverview';
import Accounts from './pages/admin/Accounts';
import AccountDetails from './pages/admin/AccountDetails';
import AdminAuditLog from './pages/admin/AdminAuditLog';
import AdminSecurityLog from './pages/admin/AdminSecurityLog';

function RoleRedirect({ staffTo, adminTo }) {
  const { user } = useAuth();
  return <Navigate to={user?.isAdmin ? adminTo : staffTo} replace />;
}

function FallbackRedirect() {
  const { user, ready } = useAuth();
  if (!ready) {
    return (
      <div className="portal-loading">
        <Loading label="Checking session…" />
      </div>
    );
  }
  if (user) {
    return <Navigate to={user.isAdmin ? '/admin/accounts' : '/folders'} replace />;
  }
  return <Navigate to="/" replace />;
}

export default function App() {
  const { pathname } = useLocation();
  useEffect(() => { document.title = pageTitle(pathname); }, [pathname]);

  return (
    <Routes>
      <Route path="/" element={<MedKeyLanding />} />
      <Route path="/login" element={<Login />} />
      <Route path="/hospital" element={<Navigate to="/" replace />} />
      <Route path="/welcome" element={<Navigate to="/" replace />} />
      <Route path="/preview/*" element={<Navigate to="/" replace />} />

      <Route element={<RequireAuth><Layout /></RequireAuth>}>
        {/* Staff clinical workspace */}
        <Route path="home" element={<RequireAuth staffOnly><Dashboard /></RequireAuth>} />
        <Route path="folders" element={<RequireAuth staffOnly><Folders /></RequireAuth>} />
        <Route path="folders/:folderId" element={<RequireAuth staffOnly><FolderDetail /></RequireAuth>} />
        <Route path="folders/:folderId/members" element={<RequireAuth staffOnly><FolderDetail initialTab="members" /></RequireAuth>} />
        <Route path="folders/:folderId/upload" element={<RequireAuth staffOnly><UploadDocument /></RequireAuth>} />
        <Route path="folders/:folderId/documents/:documentId" element={<RequireAuth staffOnly><DocumentDetails /></RequireAuth>} />
        <Route path="folders/:folderId/documents/:documentId/versions" element={<RequireAuth staffOnly><VersionHistory /></RequireAuth>} />
        <Route path="folders/:folderId/documents/:documentId/compare" element={<RequireAuth staffOnly><CompareVersions /></RequireAuth>} />
        <Route path="history" element={<RequireAuth staffOnly><History /></RequireAuth>} />
        <Route path="account" element={<RequireAuth staffOnly><AccountDevices /></RequireAuth>} />

        {/* Legacy staff/shared route redirects */}
        <Route path="dashboard" element={<RoleRedirect staffTo="/home" adminTo="/admin/overview" />} />
        <Route path="his/*" element={<RoleRedirect staffTo="/folders" adminTo="/admin/accounts" />} />
        <Route path="members" element={<RoleRedirect staffTo="/folders" adminTo="/admin/accounts" />} />
        <Route path="audit" element={<RoleRedirect staffTo="/history" adminTo="/admin/audit" />} />
        <Route path="security" element={<RoleRedirect staffTo="/account" adminTo="/admin/security" />} />
        <Route path="security/rotation-audit" element={<RoleRedirect staffTo="/history" adminTo="/admin/security" />} />

        {/* Hospital Administration */}
        <Route path="admin/overview" element={<RequireAuth admin><AdminOverview /></RequireAuth>} />
        <Route path="admin/accounts" element={<RequireAuth admin><Accounts /></RequireAuth>} />
        <Route path="admin/accounts/:userId" element={<RequireAuth admin><AccountDetails /></RequireAuth>} />
        <Route path="admin/audit" element={<RequireAuth admin><AdminAuditLog /></RequireAuth>} />
        <Route path="admin/security" element={<RequireAuth admin><AdminSecurityLog /></RequireAuth>} />
        <Route path="admin/activity" element={<Navigate to="/admin/audit" replace />} />
      </Route>

      <Route path="*" element={<FallbackRedirect />} />
    </Routes>
  );
}

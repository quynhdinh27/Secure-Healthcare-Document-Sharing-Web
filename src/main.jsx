import React from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { AuthProvider } from './auth/AuthContext';
import { DeviceAccessProvider } from './components/DeviceAccessProvider';
import { ReauthProvider, ToastProvider } from './components/Providers';
import './styles.css';
import './medkey.css';
import './medkey-portal.css';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <BrowserRouter>
      <ToastProvider>
        <AuthProvider>
          <ReauthProvider>
            <DeviceAccessProvider>
              <App />
            </DeviceAccessProvider>
          </ReauthProvider>
        </AuthProvider>
      </ToastProvider>
    </BrowserRouter>
  </React.StrictMode>,
);

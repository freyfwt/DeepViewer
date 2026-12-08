import { Routes, Route } from 'react-router-dom';
import { AppShell } from './components/layout/AppShell.js';
import { WelcomePage } from './pages/WelcomePage.js';
import { AnalyzedPrsPage } from './pages/AnalyzedPrsPage.js';
import { RepoPrListPage } from './pages/RepoPrListPage.js';
import { PrOverviewPage } from './pages/PrOverviewPage.js';
import { PrDetailPage } from './pages/PrDetailPage.js';
import { SettingsPage } from './pages/SettingsPage.js';

export default function App() {
  return (
    <AppShell>
      <Routes>
        <Route path="/" element={<WelcomePage />} />
        <Route path="/analyzed" element={<AnalyzedPrsPage />} />
        <Route path="/repos/:repoId" element={<RepoPrListPage />} />
        <Route path="/repos/:repoId/pr/:prNumber" element={<PrOverviewPage />} />
        <Route path="/repos/:repoId/pr/:prNumber/detail" element={<PrDetailPage />} />
        <Route path="/settings" element={<SettingsPage />} />
      </Routes>
    </AppShell>
  );
}

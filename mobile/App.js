import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Image, Linking, Modal, Platform, Pressable, ScrollView, StatusBar, TextInput, View, useWindowDimensions } from 'react-native';
import { Text } from './src/text';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import NetInfo from '@react-native-community/netinfo';

import {
  API_BASE, KEYS, SERVER_SETUP_REQUIRED, api, loadServer, autoRetryRejected, cached, checkBackendVersion, demoVideoUrl, flushAll, readQueue,
  readReconQueue, setSessionEndedHandler, setToken,
} from './src/api';
import { autoRetryFailed, flushTripActions, outboxCount } from './src/tripLocal';
import { prefetchCrew } from './src/crewPrefetch';
import { notify } from './src/dialog';
import { COLORS, CONTENT_MAX_WIDTH, ROLE_LABELS, initials, styles } from './src/theme';
import { Banner, Button, Card, DialogHost, Field, Pill } from './src/ui';
import Icon from './src/icons';
import { useSidebarLayout } from './src/layout';
import { PasswordRules } from './src/password';

import AccountScreen from './src/screens/AccountScreen';
import AdminScreen from './src/screens/AdminScreen';
import AuditLogScreen from './src/screens/AuditLogScreen';
import OverviewScreen from './src/screens/OverviewScreen';
import SmtpScreen from './src/screens/SmtpScreen';
import QrMenuScreen from './src/screens/QrMenuScreen';
import LoginScreen from './src/screens/LoginScreen';
import NetworkSetupScreen from './src/screens/NetworkSetupScreen';
import { loadFonts } from './src/fonts';
import SplashScreen from './src/SplashScreen';
import CommsScreen from './src/screens/comms/CommsScreen';
import NotificationsScreen from './src/screens/NotificationsScreen';
import { BellIcon } from './src/screens/comms/shared';
import CrewScreen from './src/screens/CrewScreen';
import FlightSalesScreen from './src/screens/FlightSalesScreen';
import SalesHub from './src/screens/SalesHub';
import DashboardScreen from './src/screens/DashboardScreen';
import PlanningScreen from './src/screens/PlanningScreen';
import CeoScreen from './src/screens/CeoScreen';
import FinanceScreen from './src/screens/FinanceScreen';
import InventoryScreen from './src/screens/InventoryScreen';
import LogsScreen from './src/screens/LogsScreen';
import ReportsScreen from './src/screens/ReportsScreen';
import SyncScreen from './src/screens/SyncScreen';
import CashScreen from './src/screens/CashScreen';
import CompareScreen from './src/screens/CompareScreen';
import { DisplaySettings, PageFade, SaveStatus, SearchButton, SearchModal } from './src/screens/AppTools';
import { adoptServerPrefs, loadPrefs, subscribe as subscribePrefs } from './src/prefs';
import WarehouseScreen from './src/screens/WarehouseScreen';

/** Navigation is derived from the server's permission matrix, not hardcoded. */
const NAV = [
  // Administrators land on the user-analytics dashboard.
  { key: 'overview', label: 'Dashboard', icon: 'activity', short: 'Home', permission: 'security_view' },
  // The crew iPad sells here; Management, Inventory and the administrator get
  // the sector-wise sales overview instead (7.13).
  { key: 'crew', label: 'Sales', icon: 'sales', short: 'Sales', anyPermission: ['crew', 'sales_view'] },
  { key: 'inventory', label: 'Inventory', icon: 'inventory', short: 'Inventory', permission: 'inventory' },
  { key: 'warehouse', label: 'Warehouse', icon: 'warehouse', short: 'Store', permission: 'warehouse' },
  { key: 'dashboard', label: 'Dashboard', icon: 'dashboard', short: 'Insights', permission: 'dashboard' },
  // 7.18: any two periods side by side (Management and the administrator).
  { key: 'compare', label: 'Sales comparison', icon: 'compare', short: 'Compare', permission: 'compare' },
  // 7.24: one page for the CEO: today, month, year, forecast and the top problems.
  { key: 'ceo', label: 'CEO view', icon: 'activity', short: 'CEO', permission: 'planning' },
  // 7.23: budget, product strategy and performance reviews.
  { key: 'planning', label: 'Revenue Planning', icon: 'target', short: 'Planning', anyPermission: ['planning', 'planning_products'] },
  // 7.18: the crew's upload queue, live commission and the stock return; and
  // Inventory's stock-return review. Not for Management or the administrator.
  { key: 'sync', label: 'Sync & Return Stock', icon: 'sync', short: 'Sync', permission: 'sync', hideRoles: ['management', 'admin'] },
  // Management see the whole screen; the inventory supervisor reaches it for
  // the sales ledger alone, so the tab is labelled for what they actually get.
  { key: 'logs', label: 'Performance & Sales Logs', icon: 'ledger', short: 'Logs', anyPermission: ['sales_view', 'sales_report'], fullPermission: 'logs', altLabel: 'Sales Logs' },
  { key: 'rates', label: 'Rates', icon: 'rates', short: 'Rates', permission: 'rates' },
  // Crew file the post-flight cabin reports here; management read and correct them.
  { key: 'reports', label: 'Reports', icon: 'reports', short: 'Reports', anyPermission: ['flight_reports', 'reports_view'] },
  // 7.18: the floating cash and cash sales collection of every sector.
  { key: 'cash', label: 'Cash', icon: 'cash', short: 'Cash', anyPermission: ['cash', 'cash_view'] },
  { key: 'comms', label: 'Communication Manager', icon: 'comms', short: 'Comms', anyPermission: ['comms_view', 'comms_admin'] },
  { key: 'smtp', label: 'SMTP Settings', icon: 'smtp', short: 'Email', permission: 'smtp_view' },
  { key: 'admin', label: 'Users & Access', icon: 'users', short: 'Users', permission: 'users' },
  { key: 'audit', label: 'Audit Log', icon: 'audit', short: 'Audit', permission: 'security_view' },
  // Passenger menu opened by QR code; administrators only.
  { key: 'qrmenu', label: 'QR Menu', icon: 'qr', short: 'QR Menu', permission: 'qr_menu' },
  // Everyone; reached from the account menu (and the sidebar on laptops).
  { key: 'account', label: 'My Account', icon: 'account', short: 'Account', always: true, menuOnly: true },
];

/** Sidebar sections on laptops and larger screens. */
const GROUPS = [
  { title: 'Overview', keys: ['overview', 'ceo', 'dashboard', 'compare', 'planning'] },
  { title: 'Operations', keys: ['crew', 'inventory', 'warehouse', 'sync', 'cash', 'logs', 'rates', 'reports'] },
  { title: 'Communication', keys: ['comms', 'smtp'] },
  { title: 'Administration', keys: ['admin', 'audit', 'qrmenu', 'account'] },
];

const EXTRA_PAGES = { notifications: { label: 'Notifications', icon: 'bell' } };

const canSee = (item, permissions = [], role = '') => !(item.hideRoles || []).includes(role)
  && (item.always || (item.anyPermission
    ? item.anyPermission.some((p) => permissions.includes(p))
    : permissions.includes(item.permission)));
// 7.18: a crew member's own login, or the earlier shared iPad account.
export const CREW_ROLES = ['crew', 'crew_supervisor'];
// 7.19: Management and the administrator get Sales with its own sections:
// sales by flight, the sales report and sale corrections.
const SALES_HUB_ROLES = ['management', 'admin'];

/** The pages a user may open, with the labels they see. */
function allowedNav(user) {
  return NAV
    .filter((item) => canSee(item, user.permissions, user.role))
    .map((item) => (
      item.fullPermission && !user.permissions?.includes(item.fullPermission)
        ? { ...item, label: item.altLabel }
        // 7.19: the sales report and sale corrections moved to Sales.
        : item.key === 'logs' && SALES_HUB_ROLES.includes(user.role) ? { ...item, label: 'Performance Logs' }
          : item
    ));
}

// Sidebar palette (dark navy, as in the reference design).
const SIDEBAR = {
  bg: '#0B1F3A', border: '#1B3253', text: '#C9D6E8', muted: '#7F93B0',
  active: 'rgba(255,255,255,0.10)', hover: 'rgba(255,255,255,0.06)', accent: '#4E9BE6',
  activeStrong: 'rgba(78,155,230,0.22)', icon: '#9FB3CF',
};

/** The web reset link: /reset-password?token=… (also used for invitations). */
function readResetToken() {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return null;
  try {
    const url = new URL(window.location.href);
    return url.pathname.replace(/\/+$/, '').endsWith('/reset-password') ? url.searchParams.get('token') : null;
  } catch {
    return null;
  }
}

export default function App() {
  return (
    <SafeAreaProvider>
      <AppContent />
    </SafeAreaProvider>
  );
}

function AppContent() {
  const insets = useSafeAreaInsets();
  const [user, setUser] = useState(null);
  const desktop = useSidebarLayout(user?.role);
  const [resetToken, setResetToken] = useState(readResetToken);
  const [menuOpen, setMenuOpen] = useState(false);
  // 7.18: the Demo video button in the top bar (uploaded file or admin link).
  const demoVideo = useDemoVideo(!!user);
  // Laptop sidebar: collapsed to an icon rail, and which sections are folded.
  // Remembered per browser; storage may be unavailable, so failures are ignored.
  const [sidebarState, setSidebarState] = useState(() => {
    try {
      const raw = Platform.OS === 'web' && window.localStorage.getItem('obs.sidebar');
      return raw ? JSON.parse(raw) : { collapsed: false, folded: {} };
    } catch {
      return { collapsed: false, folded: {} };
    }
  });
  // 7.19: below 1200 px the sidebar is a slim rail with short labels, and
  // the full menu opens over the page (closing again once a page is picked).
  const { width: winWidth } = useWindowDimensions();
  const roomy = winWidth >= 1200;
  const [drawer, setDrawer] = useState(false);
  useEffect(() => { if (roomy) setDrawer(false); }, [roomy]);
  const updateSidebar = (patch) => setSidebarState((current) => {
    const next = { ...current, ...patch };
    try { if (Platform.OS === 'web') window.localStorage.setItem('obs.sidebar', JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  });
  const [booting, setBooting] = useState(true);
  // 7.26: 'needed' (no server set on this phone yet) or 'editing' (the pencil on the sign-in page).
  const [serverSetup, setServerSetup] = useState(null);
  // Keep the splash up briefly so it doesn't just flash on fast starts.
  const [splashShown, setSplashShown] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSplashShown(true), 1200);
    return () => clearTimeout(t);
  }, []);
  const [page, setPage] = useState('crew');
  const [online, setOnline] = useState(true);
  const [queueCount, setQueueCount] = useState(0);
  const [profileOpen, setProfileOpen] = useState(false);
  const [versionWarning, setVersionWarning] = useState(null);
  const [syncNotice, setSyncNotice] = useState(null);
  // 7.18: cash that does not match the sales, shown to everyone at the top.
  const [cashAlerts, setCashAlerts] = useState([]);
  const [cashFocus, setCashFocus] = useState(null);
  // 7.18: search from anywhere, and the pages it can open on one record.
  const [searchOpen, setSearchOpen] = useState(false);
  const [salesFocus, setSalesFocus] = useState(null);
  const [logsFocus, setLogsFocus] = useState(null);
  // Language, text size and theme: a change redraws every screen.
  const [prefsVersion, setPrefsVersion] = useState(0);
  useEffect(() => subscribePrefs(() => setPrefsVersion((v) => v + 1)), []);
  // Set when a sector is finished, so the crew land on that sector's reports
  // instead of having to find it again. Declared with the other state: every
  // hook must run on every render, and there are early returns further down.
  const [reportsFlightId, setReportsFlightId] = useState(null);
  const [unread, setUnread] = useState({ unread: 0, urgent: false });
  const [alertFocus, setAlertFocus] = useState(null);
  const [bellOpen, setBellOpen] = useState(false);   // 7.24: the bell's drop-down
  const autoSyncBusy = useRef(false);
  // Keeps the selected module tab visible when the tab row scrolls on a phone.
  const navRef = useRef(null);
  const navOffsets = useRef({});
  useEffect(() => {
    const x = navOffsets.current[page];
    if (navRef.current && x !== undefined) navRef.current.scrollTo({ x: Math.max(0, x - 24), animated: true });
  }, [page]);

  /* ------------------------ notifications ------------------------ */
  // The bell's unread count. Polled, because the alert engine runs on the server.
  const refreshCashAlerts = useCallback(async () => {
    if (!user || !online || user.must_change_password) return;
    if (!(user.permissions || []).some((p) => p === 'cash' || p === 'cash_view')) return setCashAlerts([]);
    try { setCashAlerts(await api('/cash/alerts')); } catch { /* next tick */ }
  }, [user, online]);
  useEffect(() => {
    refreshCashAlerts();
    const timer = setInterval(refreshCashAlerts, 60000);
    return () => clearInterval(timer);
  }, [refreshCashAlerts]);

  const refreshUnread = useCallback(async () => {
    if (!user || !online || user.must_change_password) return;
    try {
      setUnread(await api('/notifications/unread-count'));
    } catch { /* offline or signed out: keep the last count */ }
  }, [user, online]);

  useEffect(() => {
    refreshUnread();
    const timer = setInterval(refreshUnread, 30000);
    return () => clearInterval(timer);
  }, [refreshUnread]);

  /* --------------------------- session --------------------------- */
  useEffect(() => {
    (async () => {
      try {
        // Work Sans. Never blocks for long: offline devices fall back to the system font.
        await loadFonts();
        await loadPrefs();
        // 7.26: the phone app talks to no server until Network setup is done.
        if (SERVER_SETUP_REQUIRED && !(await loadServer())) {
          setServerSetup('needed');
          return;
        }
        await restoreSession();
      } finally {
        setBooting(false);
      }
    })();
  }, []);

  async function restoreSession() {
    const raw = await AsyncStorage.getItem(KEYS.session);
    if (!raw) return;
    const session = JSON.parse(raw);
    setToken(session.token);
    // Confirm the token is still valid; fall back to it offline.
    try {
      const me = await api('/me');
      applyUser({ ...session, ...me });
    } catch (error) {
      if (error.permanent) await AsyncStorage.removeItem(KEYS.session);
      else applyUser(session);
    }
  }

  function applyUser(session) {
    setUser(session);
    setToken(session.token);
    checkBackendVersion().then(setVersionWarning);
    const first = NAV.find((item) => canSee(item, session.permissions, session.role));
    setPage(first?.key || 'account');
    // 7.18: the user's own start page and display settings, from any device.
    if (!session.must_change_password) {
      api('/me/prefs').then((prefs) => {
        adoptServerPrefs(prefs);
        const start = prefs.start_page && NAV.find((item) => item.key === prefs.start_page);
        if (start && canSee(start, session.permissions, session.role)) setPage(start.key);
      }).catch(() => {});
    }
  }

  function openSearchResult(r) {
    setSearchOpen(false);
    if (r.type === 'flight' && r.page === 'crew') setSalesFocus(r.id);
    if (r.type === 'flight' && r.page === 'cash') setCashFocus(r.id);
    if (r.type === 'crew' && r.page === 'logs') setLogsFocus({ id: r.id, name: r.title });
    setPage(r.page);
  }

  // Re-check periodically so the warning clears by itself once the server is
  // restarted, instead of lingering until the next sign-in.
  useEffect(() => {
    if (!user) return undefined;
    const recheck = () => checkBackendVersion().then(setVersionWarning);
    const timer = setInterval(recheck, 20000);
    return () => clearInterval(timer);
  }, [user]);



  /* -------------------------- connectivity ------------------------ */
  const refreshQueue = useCallback(async () => {
    const [sales, recon, steps] = await Promise.all([readQueue(), readReconQueue(), outboxCount()]);
    setQueueCount(sales.length + recon.length + steps);
  }, []);

  useEffect(() => { refreshQueue(); }, [refreshQueue]);

  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      setOnline(Boolean(state.isConnected && state.isInternetReachable !== false));
    });
    // A web browser reports connectivity through window events instead.
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      const goOnline = () => setOnline(true);
      const goOffline = () => setOnline(false);
      window.addEventListener('online', goOnline);
      window.addEventListener('offline', goOffline);
      return () => {
        unsubscribe();
        window.removeEventListener('online', goOnline);
        window.removeEventListener('offline', goOffline);
      };
    }
    NetInfo.fetch().then((state) => {
      setOnline(Boolean(state.isConnected && state.isInternetReachable !== false));
    });
    return unsubscribe;
  }, []);

  // Queued sales upload themselves. This runs on a short timer rather than only
  // on connectivity events, because the network can report "connected" while the
  // server is still unreachable, and because a device can come back online
  // without NetInfo firing.
  const autoSync = useCallback(async () => {
    if (autoSyncBusy.current || !user) return;
    // Taken before anything is awaited, so two triggers at once (back online
    // and the timer) never send the same queued step twice.
    autoSyncBusy.current = true;
    // 7.25: refused sales and trip steps go back in the queue by themselves (spaced out),
    // so nobody has to press Retry once the phone is back on Wi-Fi.
    if (online) {
      await autoRetryRejected().catch(() => 0);
      await autoRetryFailed().catch(() => 0);
    }
    const [queue, reconQueue, steps] = await Promise.all([readQueue(), readReconQueue(), outboxCount()]).catch(() => [[], [], 0]);
    if (!queue.length && !reconQueue.length && !steps) { autoSyncBusy.current = false; return; }
    try {
      const result = await flushAll();
      // The trip steps (finish, remaining stock, forms, start second, stock
      // return, finish whole flight) go up only once every sale is in, so the
      // server never sees a sector finished before its last sale.
      const stepsResult = result.remaining ? { accepted: 0 } : await flushTripActions();
      await refreshQueue();
      const parts = [];
      if (result.accepted) parts.push(`${result.accepted} sale(s)`);
      if (result.reconciliations) parts.push(`${result.reconciliations} stock count(s)`);
      if (stepsResult.accepted) parts.push(`${stepsResult.accepted} trip step(s)`);
      if (parts.length) {
        setSyncNotice(`Uploaded ${parts.join(' and ')}.`);
        setTimeout(() => setSyncNotice(null), 6000);
      }
    } catch {
      // Still offline or the server is down; the next tick will try again.
    } finally {
      autoSyncBusy.current = false;
    }
  }, [user, refreshQueue, online]);

  useEffect(() => {
    if (!user) return undefined;
    const timer = setInterval(autoSync, 12000);
    return () => clearInterval(timer);
  }, [user, autoSync]);

  // Upload the moment the connection comes back rather than waiting for a tick.
  useEffect(() => {
    if (online && user) autoSync();
  }, [online, user, autoSync]);

  // 7.19: a crew login keeps a copy of everything it needs on board (sectors,
  // stock, cabin forms, cash sheets): right after signing in, whenever the
  // connection comes back, and every few minutes while online. Pages then
  // open with no signal even if they were never opened before.
  useEffect(() => {
    if (!online || !user || user.must_change_password || !['crew', 'crew_supervisor'].includes(user.role)) return undefined;
    const run = () => autoSync().catch(() => {}).finally(() => prefetchCrew(user).catch(() => {}));
    run();
    const timer = setInterval(run, 5 * 60 * 1000);
    return () => clearInterval(timer);
  }, [online, user, autoSync]);

  async function logout() {
    try { await api('/logout', { method: 'POST' }); } catch { /* offline logout is fine */ }
    await signedOut();
  }

  async function signedOut() {
    await AsyncStorage.removeItem(KEYS.session);
    setToken(null);
    setUser(null);
    setProfileOpen(false);
    setMenuOpen(false);
  }

  // The server ended the session (idle or time limit, signed out from another
  // device, password changed): go back to the sign-in page and say why.
  const endedRef = useRef(false);
  useEffect(() => {
    setSessionEndedHandler((detail) => {
      if (endedRef.current) return;
      endedRef.current = true;
      signedOut().then(() => {
        notify({ title: 'Signed out', message: detail || 'Your session has ended. Please sign in again.' });
        endedRef.current = false;
      });
    });
    return () => setSessionEndedHandler(null);
  }, []);

  // After a forced password change, pick up the cleared flag.
  async function refreshMe() {
    try {
      const me = await api('/me');
      const session = { ...user, ...me };
      await AsyncStorage.setItem(KEYS.session, JSON.stringify(session));
      setUser(session);
    } catch { /* keep the current state */ }
  }

  // Keep the browser tab title in step with the page.
  const pageMeta = (user && allowedNav(user).find((n) => n.key === page)) || NAV.find((n) => n.key === page) || EXTRA_PAGES[page];
  useEffect(() => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      document.title = user && pageMeta ? `${pageMeta.label} · Himalaya Airlines OBS` : 'Himalaya Airlines OBS';
    }
  }, [user, pageMeta]);

  if (booting || !splashShown) {
    return <SplashScreen />;
  }

  // 7.26: Network setup (first start, or the pencil on the sign-in page).
  if (serverSetup) {
    return (
      <>
        <DialogHost />
        <NetworkSetupScreen
          onCancel={serverSetup === 'editing' ? () => setServerSetup(null) : undefined}
          onSaved={async () => {
            const first = serverSetup === 'needed';
            setServerSetup(null);
            if (first) await restoreSession();
            notify({ title: 'Network setup', message: 'The server answered. You can sign in now.' });
          }}
        />
      </>
    );
  }

  // A reset or invitation link opened in the browser.
  if (resetToken) {
    return (
      <>
        <DialogHost />
        <LoginScreen
          onLogin={applyUser}
          notify={notify}
          resetToken={resetToken}
          onResetDone={() => {
            if (Platform.OS === 'web' && typeof window !== 'undefined') window.history.replaceState({}, '', '/');
            setResetToken(null);
            // A reset signs out every session, including any in this browser.
            if (user) signedOut();
          }}
        />
      </>
    );
  }

  if (!user) {
    return (
      <>
        <DialogHost />
        <LoginScreen onLogin={applyUser} notify={notify} onNetworkSetup={() => setServerSetup('editing')} />
      </>
    );
  }

  // A weak or administrator-set password has to be replaced before anything else.
  if (user.must_change_password) {
    return (
      <SafeAreaView style={styles.appRoot} edges={['left', 'right', 'bottom']}>
        <StatusBar barStyle="light-content" backgroundColor="transparent" translucent />
        <View style={{ backgroundColor: COLORS.primary, paddingTop: insets.top + 12, paddingBottom: 12, paddingHorizontal: 16 }}>
          <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '600', width: '100%', maxWidth: CONTENT_MAX_WIDTH, alignSelf: 'center' }}>
            Himalaya Airlines OBS
          </Text>
        </View>
        <AccountScreen user={user} online={online} forced onPasswordChanged={refreshMe} onLogout={logout} />
        <DialogHost />
      </SafeAreaView>
    );
  }

  const allowed = allowedNav(user);
  // Phones and tablets: the existing top tab row (My Account is in the profile menu).
  const visible = allowed.filter((item) => !item.menuOnly);
  const goToReports = (flightId) => {
    setReportsFlightId(flightId || null);
    setPage('reports');
  };

  // 7.18: open the Cash page on one flight's sheet (from Sales or Sync).
  const openCash = (flightId) => { setCashFocus(flightId || null); setPage('cash'); };
  const screenProps = { user, online, onQueueChange: refreshQueue, goToReports, goTo: setPage, openCash };

  const banners = (
    <>
      {!!syncNotice && (
        <View style={{ paddingHorizontal: 16, paddingTop: 12 }}>
          <Banner tone="success" message={syncNotice} />
        </View>
      )}
      {!!versionWarning && (
        <View style={{ paddingHorizontal: 16, paddingTop: 12 }}>
          <Banner tone="danger" message={versionWarning} />
        </View>
      )}
    </>
  );
  // 7.24: cash differences live behind the bell (with the notifications), not
  // as banners across every page.
  const bellCount = (unread.unread || 0) + cashAlerts.length;
  const bellUrgent = unread.urgent || cashAlerts.length > 0;
  const bellPanel = (
    <BellPanel visible={bellOpen} onClose={() => setBellOpen(false)} cashAlerts={cashAlerts} unread={unread.unread || 0}
      onCash={(alert) => { setBellOpen(false); setCashFocus(alert.flight_id); setPage('cash'); }}
      onAll={() => { setBellOpen(false); setPage('notifications'); }}
      onNote={(note) => {
        setBellOpen(false);
        api(`/notifications/${note.id}/read`, { method: 'POST' }).then(refreshUnread).catch(() => {});
        if (note.kind === 'LATE_SALE') setPage('sync');
        else if (['ORDER_REQUEST', 'ORDER_UPDATE', 'EXPIRY', 'RETURN_OVERDUE'].includes(note.kind)) setPage('warehouse');
        else if (note.incident_id) { setAlertFocus(note.incident_id); setPage('comms'); }
        else setPage('notifications');
      }} />
  );

  const content = (
    <PageFade key={`${page}-${prefsVersion}`}>
      {page === 'overview' && <OverviewScreen {...screenProps} />}
      {page === 'crew' && (CREW_ROLES.includes(user.role)
        ? <CrewScreen {...screenProps} />
        : SALES_HUB_ROLES.includes(user.role)
          ? <SalesHub {...screenProps} focusFlightId={salesFocus} onFocused={() => setSalesFocus(null)} />
          : <FlightSalesScreen {...screenProps} focusFlightId={salesFocus} onFocused={() => setSalesFocus(null)} />)}
      {page === 'inventory' && <InventoryScreen {...screenProps} />}
      {page === 'warehouse' && <WarehouseScreen {...screenProps} />}
      {page === 'dashboard' && <DashboardScreen {...screenProps} />}
      {page === 'compare' && <CompareScreen {...screenProps} />}
      {page === 'planning' && <PlanningScreen {...screenProps} />}
      {page === 'ceo' && <CeoScreen {...screenProps} />}
      {page === 'sync' && <SyncScreen {...screenProps} />}
      {page === 'logs' && <LogsScreen {...screenProps} salesMoved={SALES_HUB_ROLES.includes(user.role)} focusCrew={logsFocus} onFocused={() => setLogsFocus(null)} />}
      {page === 'rates' && <FinanceScreen {...screenProps} />}
      {page === 'reports' && (
        <ReportsScreen
          {...screenProps}
          initialFlightId={reportsFlightId}
          onHandled={() => setReportsFlightId(null)}
        />
      )}
      {page === 'admin' && <AdminScreen {...screenProps} />}
      {page === 'audit' && <AuditLogScreen {...screenProps} />}
      {page === 'smtp' && <SmtpScreen {...screenProps} />}
      {page === 'qrmenu' && <QrMenuScreen {...screenProps} />}
      {page === 'cash' && (
        <CashScreen {...screenProps} focusFlightId={cashFocus} onFocused={() => setCashFocus(null)} onAlertsChanged={refreshCashAlerts} />
      )}
      {page === 'account' && <AccountScreen {...screenProps} onLogout={logout} />}
      {page === 'comms' && (
        <CommsScreen
          {...screenProps}
          initialAlertId={alertFocus}
          onHandled={() => setAlertFocus(null)}
        />
      )}
      {page === 'notifications' && (
        <NotificationsScreen
          {...screenProps}
          onChange={refreshUnread}
          openAlert={(id) => { setAlertFocus(id); setPage('comms'); }}
        />
      )}
    </PageFade>
  );

  /* ---------------- laptop and larger: sidebar + top bar ---------------- */
  if (desktop) {
    return (
      <View style={{ flex: 1, flexDirection: 'row', backgroundColor: COLORS.background }}>
        <Sidebar
          items={allowed}
          page={page}
          onSelect={setPage}
          collapsed={roomy ? !!sidebarState.collapsed : true}
          folded={sidebarState.folded || {}}
          onFold={(title) => updateSidebar({ folded: { ...(sidebarState.folded || {}), [title]: !(sidebarState.folded || {})[title] } })}
          onToggle={() => (roomy ? updateSidebar({ collapsed: !sidebarState.collapsed }) : setDrawer(true))}
          user={user}
        />
        {drawer && !roomy && (
          <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 50, flexDirection: 'row' }}>
            <Sidebar
              items={allowed}
              page={page}
              onSelect={(key) => { setDrawer(false); setPage(key); }}
              collapsed={false}
              floating
              folded={sidebarState.folded || {}}
              onFold={(title) => updateSidebar({ folded: { ...(sidebarState.folded || {}), [title]: !(sidebarState.folded || {})[title] } })}
              onToggle={() => setDrawer(false)}
              user={user}
            />
            <Pressable
              onPress={() => setDrawer(false)}
              accessibilityLabel="Close the menu"
              style={{ flex: 1, backgroundColor: 'rgba(8,20,38,0.45)' }}
            />
          </View>
        )}
        <View style={{ flex: 1, minWidth: 0 }}>
          <TopBar
            meta={pageMeta}
            user={user}
            online={online}
            queueCount={queueCount}
            unread={{ unread: bellCount, urgent: bellUrgent }}
            onBell={() => setBellOpen(true)}
            onSearch={CREW_ROLES.includes(user.role) ? null : () => setSearchOpen(true)}
            onMenu={() => setMenuOpen(true)}
            sidebarCollapsed={roomy ? !!sidebarState.collapsed : !drawer}
            onToggleSidebar={() => (roomy ? updateSidebar({ collapsed: !sidebarState.collapsed }) : setDrawer(!drawer))}
            demoVideo={demoVideo}
          />
          {banners}
          {bellPanel}
          {content}
        </View>
        <UserMenu
          visible={menuOpen}
          user={user}
          onClose={() => setMenuOpen(false)}
          onAccount={() => { setMenuOpen(false); setPage('account'); }}
          onVideo={() => { setMenuOpen(false); openDemoVideo(demoVideo); }}
          onLogout={logout}
        />
        <SearchModal visible={searchOpen} onClose={() => setSearchOpen(false)} onPick={openSearchResult} />
        <DialogHost />
      </View>
    );
  }

  /* ---------------- phones and tablets: unchanged layout ---------------- */
  return (
    <SafeAreaView style={styles.appRoot} edges={['left', 'right', 'bottom']}>
      <StatusBar barStyle="light-content" backgroundColor="transparent" translucent />

      {/* Blue header runs under the status bar; its content starts below it. */}
      <View style={{
        backgroundColor: COLORS.primary, paddingHorizontal: 16,
        paddingTop: insets.top + 10, paddingBottom: 10,
      }}>
        <View style={[styles.rowBetween, { width: '100%', maxWidth: CONTENT_MAX_WIDTH, alignSelf: 'center' }]}>
          <View style={[styles.flex1, { flexDirection: 'row', alignItems: 'center' }]}>
          <Image
            source={require('./assets/app-icon.png')}
            style={{ width: 38, height: 38, borderRadius: 10, marginRight: 10, borderWidth: 1, borderColor: 'rgba(255,255,255,0.4)' }}
            resizeMode="contain"
            accessibilityLabel="Himalaya Airlines OBS"
          />
          <View style={styles.flex1}>
            <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '600' }} numberOfLines={1}>
              Himalaya Airlines OBS
            </Text>
            <Text style={{ color: '#D7E5F3', fontSize: 12, marginTop: 1 }} numberOfLines={1}>
              {user.name} · {ROLE_LABELS[user.role] || user.role}
            </Text>
          </View>
          </View>
          <View style={[styles.row, styles.gap8]}>
            <SaveStatus online={online} queueCount={queueCount} onDark compact />
            <DemoVideoButton video={demoVideo} onDark />
            {!CREW_ROLES.includes(user.role) && <SearchButton onOpen={() => setSearchOpen(true)} color="#FFFFFF" />}
            <Pressable
              onPress={() => setBellOpen(true)}
              accessibilityRole="button"
              accessibilityLabel={`Notifications, ${bellCount} unread`}
              style={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }}
            >
              <BellIcon />
              {bellCount > 0 && (
                <View style={{
                  position: 'absolute', top: 3, right: 3, minWidth: 17, height: 17, borderRadius: 9,
                  paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center',
                  backgroundColor: bellUrgent ? COLORS.danger : COLORS.accent,
                }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700' }}>
                    {bellCount > 99 ? '99+' : bellCount}
                  </Text>
                </View>
              )}
            </Pressable>
            <Pressable
              onPress={() => setProfileOpen(true)}
              accessibilityRole="button"
              accessibilityLabel={`Account: ${user.name}`}
              style={{
                width: 36, height: 36, borderRadius: 18, backgroundColor: COLORS.primaryDark,
                alignItems: 'center', justifyContent: 'center',
              }}
            >
              <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 12 }}>
                {initials(user.name)}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>

      {/* Module tabs: underlined, so they read as the top level and the chip
          rows inside each screen read as the second level. */}
      <View style={{ backgroundColor: COLORS.surface, borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
        <ScrollView
          ref={navRef}
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ width: '100%', maxWidth: CONTENT_MAX_WIDTH + 32, alignSelf: 'center' }}
          contentContainerStyle={{ paddingHorizontal: 8 }}
          accessibilityRole="tablist"
        >
          {visible.map((item) => {
            const active = page === item.key;
            return (
              <Pressable
                key={item.key}
                onPress={() => setPage(item.key)}
                onLayout={(e) => { navOffsets.current[item.key] = e.nativeEvent.layout.x; }}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                style={({ hovered }) => ({
                  paddingTop: 12, paddingBottom: 10, paddingHorizontal: 14, minHeight: 44,
                  justifyContent: 'center',
                  borderBottomWidth: 2,
                  borderBottomColor: active ? COLORS.primary : 'transparent',
                  backgroundColor: hovered && !active ? COLORS.surfaceAlt : 'transparent',
                })}
              >
                <Text style={{
                  color: active ? COLORS.primary : COLORS.muted,
                  fontWeight: active ? '600' : '500', fontSize: 14,
                }}>
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      {banners}
      {bellPanel}

      {content}

      <DialogHost />

      <ProfileModal
        visible={profileOpen}
        user={user}
        onClose={() => setProfileOpen(false)}
        onLogout={logout}
        onAccount={() => { setProfileOpen(false); setPage('account'); }}
        pages={visible}
      />
      <SearchModal visible={searchOpen} onClose={() => setSearchOpen(false)} onPick={openSearchResult} />
    </SafeAreaView>
  );
}

/* ---------------------------- demo video ----------------------------- */
// 7.18: the how-to video the administrator uploads or links. The button is
// always in the top bar; with nothing set it says so instead of hiding.
function openDemoVideo(video) {
  const url = demoVideoUrl(video?.url);
  if (!url) {
    notify({
      title: 'Demo video',
      message: 'No demo video has been added yet. An administrator can upload one or set a link in Admin → App demo video.',
    });
    return;
  }
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener');
    return;
  }
  Linking.openURL(url).catch(() => notify({
    title: 'Demo video', message: 'Could not open the video. Check the internet connection and try again.',
  }));
}

function useDemoVideo(active = true) {
  const [video, setVideo] = useState(null);
  useEffect(() => {
    if (!active) return undefined;
    let live = true;
    const load = () => cached('appVideo', '/app-video', null)
      .then((r) => { if (live) setVideo(r.data || null); }).catch(() => {});
    load();
    const timer = setInterval(load, 5 * 60 * 1000);
    return () => { live = false; clearInterval(timer); };
  }, [active]);
  return video;
}

function DemoVideoButton({ video, onDark = false, compact: forced }) {
  const { width } = useWindowDimensions();
  // A narrow phone header has room for the ▶ only; the label is read out.
  const compact = forced ?? width < 480;
  const has = !!video?.url;
  const fg = onDark ? '#FFFFFF' : COLORS.primary;
  return (
    <Pressable
      onPress={() => openDemoVideo(video)}
      accessibilityRole="button"
      accessibilityLabel={has ? `Demo video: ${video.title || 'App demo video'}` : 'Demo video'}
      hitSlop={6}
      style={({ pressed, hovered }) => ({
        flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0,
        height: 34, minWidth: 34, paddingHorizontal: compact ? 0 : 12, justifyContent: 'center',
        borderRadius: 999, borderWidth: 1,
        borderColor: onDark ? 'rgba(255,255,255,0.55)' : COLORS.primary,
        backgroundColor: onDark
          ? (pressed || hovered ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.12)')
          : (pressed || hovered ? COLORS.surfaceAlt : 'transparent'),
      })}
    >
      <Text style={{ fontSize: 11, color: fg }}>{'\u25B6'}</Text>
      {!compact && (
        <Text style={{ fontSize: 13, fontWeight: '700', color: fg }} numberOfLines={1}>Demo video</Text>
      )}
    </Pressable>
  );
}

/* ------------------------------ profile ------------------------------ */
function ProfileModal({ visible, user, onClose, onLogout, onAccount, pages = [] }) {
  const [form, setForm] = useState({ old_password: '', new_password: '', confirm_password: '' });
  const [message, setMessage] = useState(null);
  const { height } = useWindowDimensions();
  // 7.18: the "App demo video" the administrator uploads or links (cached for offline).
  const video = useDemoVideo(visible);
  const openVideo = () => openDemoVideo(video);

  async function changePassword() {
    try {
      await api('/change-password', { method: 'POST', body: form });
      setMessage({ tone: 'success', text: 'Password changed.' });
      setForm({ old_password: '', new_password: '', confirm_password: '' });
    } catch (error) {
      setMessage({ tone: 'danger', text: error.message });
    }
  }

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        onPress={onClose}
        style={{ flex: 1, backgroundColor: COLORS.overlay, justifyContent: 'center', alignItems: 'center', padding: 20 }}
      >
        <Pressable
          onPress={(e) => e.stopPropagation()}
          style={{
            backgroundColor: COLORS.background, borderRadius: 12,
            width: '100%', maxWidth: 420, maxHeight: Math.max(320, height - 40), overflow: 'hidden',
          }}
        >
          {/* Scrolls on a small phone; the whole card shows on a tablet or laptop. */}
          <ScrollView contentContainerStyle={{ padding: 20 }} keyboardShouldPersistTaps="handled">
            {/* 7.18: name on the left, the Demo video button always at the top right. */}
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginBottom: 12 }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={{ fontSize: 16, fontWeight: '600', color: COLORS.text }} numberOfLines={1}>
                  {user.name}
                </Text>
                <Text style={styles.mono} numberOfLines={1}>
                  {user.employee_id} · {ROLE_LABELS[user.role] || user.role}
                </Text>
              </View>
              <Pressable
                onPress={openVideo}
                accessibilityRole="button"
                accessibilityLabel={video?.url ? `Demo video: ${video.title || 'App demo video'}` : 'Demo video'}
                hitSlop={8}
                style={({ pressed }) => ({
                  flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0,
                  paddingVertical: 7, paddingHorizontal: 12, borderRadius: 999, minHeight: 34,
                  backgroundColor: video?.url ? (pressed ? COLORS.primaryDark || COLORS.primary : COLORS.primary) : (pressed ? COLORS.surfaceAlt : 'transparent'),
                  borderWidth: 1, borderColor: COLORS.primary,
                  opacity: pressed ? 0.85 : 1,
                })}
              >
                <Text style={{ fontSize: 11, color: video?.url ? '#FFFFFF' : COLORS.primary }}>{'\u25B6'}</Text>
                <Text style={{ fontSize: 13, fontWeight: '700', color: video?.url ? '#FFFFFF' : COLORS.primary }} numberOfLines={1}>
                  Demo video
                </Text>
              </Pressable>
            </View>
            {!!video?.url && !!video.title && video.title !== 'App demo video' && (
              <Text style={[styles.mono, { marginTop: -6, marginBottom: 10 }]} numberOfLines={2}>{'\u25B6'} {video.title}</Text>
            )}

            <Card style={{ marginBottom: 12 }}>
              <Text style={[styles.sectionTitle, { marginBottom: 10 }]}>Change password</Text>
              {message && <Banner tone={message.tone} message={message.text} />}
              <Field
                label="Current password"
                value={form.old_password}
                onChangeText={(v) => setForm({ ...form, old_password: v })}
                secureTextEntry
              />
              <Field
                label="New password"
                value={form.new_password}
                onChangeText={(v) => setForm({ ...form, new_password: v })}
                secureTextEntry
              />
              {!!form.new_password && <PasswordRules password={form.new_password} person={user} />}
              <Field
                label="Confirm new password"
                value={form.confirm_password}
                onChangeText={(v) => setForm({ ...form, confirm_password: v })}
                secureTextEntry
              />
              <Button title="Update password" tone="secondary" onPress={changePassword} />
            </Card>

            <Card style={{ marginBottom: 12 }}>
              <DisplaySettings pages={pages} />
            </Card>
            <Button title="My account & devices" tone="secondary" style={{ marginBottom: 8 }} onPress={onAccount} />
            <View style={[styles.row, styles.gap8]}>
              <Button title="Close" tone="ghost" style={styles.flex1} onPress={onClose} />
              <Button title="Sign out" tone="danger" style={styles.flex1} onPress={onLogout} />
            </View>
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

/* ------------------------- laptop shell (≥ 1024 px) ------------------------- */
// 7.19: a slim, quiet scrollbar for the dark sidebar (web), instead of the
// browser's grey bar with arrows.
let sidebarCssDone = false;
function useSidebarCss() {
  useEffect(() => {
    if (Platform.OS !== 'web' || sidebarCssDone || typeof document === 'undefined') return;
    sidebarCssDone = true;
    const tag = document.createElement('style');
    tag.textContent = `
      [data-navscroll] { scrollbar-width: thin; scrollbar-color: transparent transparent; }
      [data-navscroll]:hover { scrollbar-color: rgba(255,255,255,0.22) transparent; }
      [data-navscroll]::-webkit-scrollbar { width: 6px; }
      [data-navscroll]::-webkit-scrollbar-button { display: none; height: 0; }
      [data-navscroll]::-webkit-scrollbar-track { background: transparent; }
      [data-navscroll]::-webkit-scrollbar-thumb { background: transparent; border-radius: 6px; }
      [data-navscroll]:hover::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.22); }
      input[aria-label="Find a page"]:focus-visible, input[aria-label="Find a page"]:focus { outline: none !important; }
    `;
    document.head.appendChild(tag);
  }, []);
}

function Sidebar({ items, page, onSelect, collapsed, folded, onFold, onToggle, user, floating = false }) {
  useSidebarCss();
  const [find, setFind] = useState('');
  const [findFocus, setFindFocus] = useState(false);
  const byKey = Object.fromEntries(items.map((i) => [i.key, i]));
  // Two "Dashboard" entries only if someone has both; name them apart then.
  const both = byKey.overview && byKey.dashboard;
  const labelOf = (item) => (both && item.key === 'dashboard' ? 'Sales dashboard' : item.label);
  const q = find.trim().toLowerCase();
  const matches = (item) => !q || labelOf(item).toLowerCase().includes(q) || (item.short || '').toLowerCase().includes(q);
  const firstMatch = q ? items.find((i) => GROUPS.some((g) => g.keys.includes(i.key)) && matches(i)) : null;
  const width = collapsed ? 76 : 256;

  const navItem = (item) => {
    const active = page === item.key;
    const label = labelOf(item);
    if (collapsed) {
      // Rail: icon over a short label, so every page is still named.
      return (
        <Pressable
          key={item.key}
          onPress={() => onSelect(item.key)}
          accessibilityRole="menuitem"
          accessibilityLabel={label}
          accessibilityState={{ selected: active }}
          style={({ hovered }) => ({
            alignItems: 'center', justifyContent: 'center', gap: 3, marginHorizontal: 8, marginVertical: 1,
            paddingVertical: 7, borderRadius: 12,
            backgroundColor: active ? SIDEBAR.activeStrong : hovered ? SIDEBAR.hover : 'transparent',
            ...(Platform.OS === 'web' ? { transitionProperty: 'background-color', transitionDuration: '150ms' } : {}),
          })}
        >
          <Icon name={item.icon} size={20} color={active ? '#FFFFFF' : SIDEBAR.text} />
          <Text style={{ fontSize: 10.5, lineHeight: 13, fontWeight: active ? '700' : '500', color: active ? '#FFFFFF' : SIDEBAR.muted, textAlign: 'center' }} numberOfLines={1}>
            {item.short || label}
          </Text>
        </Pressable>
      );
    }
    return (
      <Pressable
        key={item.key}
        onPress={() => { setFind(''); onSelect(item.key); }}
        accessibilityRole="menuitem"
        accessibilityLabel={label}
        accessibilityState={{ selected: active }}
        style={({ hovered }) => ({
          flexDirection: 'row', alignItems: 'center', gap: 12, marginHorizontal: 10, marginVertical: 1,
          paddingHorizontal: 12, minHeight: 38, paddingVertical: 8, borderRadius: 10,
          backgroundColor: active ? SIDEBAR.activeStrong : hovered ? SIDEBAR.hover : 'transparent',
          ...(Platform.OS === 'web' ? { transitionProperty: 'background-color', transitionDuration: '150ms' } : {}),
        })}
      >
        {active && (
          <View style={{ position: 'absolute', left: 0, top: 9, bottom: 9, width: 3, borderRadius: 2, backgroundColor: SIDEBAR.accent }} />
        )}
        <Icon name={item.icon} size={18} color={active ? '#FFFFFF' : SIDEBAR.icon} />
        <Text
          style={{ color: active ? '#FFFFFF' : SIDEBAR.text, fontSize: 13.5, lineHeight: 18, fontWeight: active ? '600' : '500', flex: 1 }}
          numberOfLines={2}
        >
          {label}
        </Text>
      </Pressable>
    );
  };

  return (
    <View style={{
      width, backgroundColor: SIDEBAR.bg, borderRightWidth: 1, borderRightColor: SIDEBAR.border,
      ...(floating ? { shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 24, shadowOffset: { width: 6, height: 0 }, elevation: 16 } : {}),
    }}>
      {/* Brand */}
      <View style={{
        flexDirection: 'row', alignItems: 'center', gap: 10, height: 64,
        paddingHorizontal: collapsed ? 0 : 16, justifyContent: collapsed ? 'center' : 'flex-start',
        borderBottomWidth: 1, borderBottomColor: SIDEBAR.border,
      }}>
        <Image
          source={require('./assets/app-icon.png')}
          style={{ width: 36, height: 36, borderRadius: 10 }}
          resizeMode="contain"
          accessibilityLabel="Himalaya Airlines OBS"
        />
        {!collapsed && (
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }} numberOfLines={1}>Himalaya Airlines</Text>
            <Text style={{ color: SIDEBAR.muted, fontSize: 11.5 }} numberOfLines={1}>Onboard Sales · OBS</Text>
          </View>
        )}
      </View>

      {/* Find a page */}
      {!collapsed && (
        <View style={{
          flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 12, marginTop: 12, marginBottom: 4,
          paddingHorizontal: 10, height: 36, borderRadius: 10,
          backgroundColor: 'rgba(255,255,255,0.06)', borderWidth: 1, borderColor: findFocus ? SIDEBAR.accent : SIDEBAR.border,
        }}>
          <Icon name="search" size={15} color={SIDEBAR.muted} />
          <TextInput
            value={find}
            onChangeText={setFind}
            placeholder="Find a page"
            placeholderTextColor={SIDEBAR.muted}
            accessibilityLabel="Find a page"
            onFocus={() => setFindFocus(true)}
            onBlur={() => setFindFocus(false)}
            onSubmitEditing={() => { if (firstMatch) { setFind(''); onSelect(firstMatch.key); } }}
            style={{ flex: 1, color: '#FFFFFF', fontSize: 13, paddingVertical: 0, minWidth: 0, ...(Platform.OS === 'web' ? { outlineStyle: 'none' } : {}) }}
          />
          {!!find && (
            <Pressable onPress={() => setFind('')} accessibilityLabel="Clear" hitSlop={8}>
              <Text style={{ color: SIDEBAR.muted, fontSize: 14 }}>×</Text>
            </Pressable>
          )}
        </View>
      )}

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingTop: collapsed ? 10 : 6, paddingBottom: 12 }}
        accessibilityRole="menu"
        dataSet={{ navscroll: '1' }}
      >
        {GROUPS.map((group, gi) => {
          const entries = group.keys.map((k) => byKey[k]).filter(Boolean).filter(matches);
          if (!entries.length) return null;
          const isFolded = !collapsed && !q && !!folded[group.title];
          return (
            <View key={group.title} style={{ marginBottom: collapsed ? 4 : 6 }}>
              {collapsed ? (
                gi > 0 && <View style={{ height: 1, backgroundColor: SIDEBAR.border, marginHorizontal: 18, marginVertical: 6 }} />
              ) : (
                <Pressable
                  onPress={() => onFold(group.title)}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: !isFolded }}
                  accessibilityLabel={`${group.title} section, ${isFolded ? 'show' : 'hide'}`}
                  style={({ hovered }) => ({
                    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
                    marginHorizontal: 10, paddingHorizontal: 12, paddingTop: 12, paddingBottom: 6, borderRadius: 8,
                    opacity: hovered ? 1 : 0.85,
                  })}
                >
                  <Text style={{ color: SIDEBAR.muted, fontSize: 10.5, fontWeight: '700', letterSpacing: 1 }}>
                    {group.title.toUpperCase()}
                  </Text>
                  <Icon name={isFolded ? 'chevronRight' : 'chevronDown'} size={13} color={SIDEBAR.muted} />
                </Pressable>
              )}
              {!isFolded && entries.map(navItem)}
            </View>
          );
        })}
        {!!q && !firstMatch && (
          <Text style={{ color: SIDEBAR.muted, fontSize: 12.5, paddingHorizontal: 22, paddingVertical: 10 }}>No page called "{find.trim()}".</Text>
        )}
      </ScrollView>

      {/* Footer: who is signed in, and the collapse / expand control. */}
      <View style={{
        borderTopWidth: 1, borderTopColor: SIDEBAR.border, padding: collapsed ? 8 : 10,
        flexDirection: collapsed ? 'column' : 'row', alignItems: 'center', gap: 8,
      }}>
        {!!user && (
          <Pressable
            onPress={() => onSelect('account')}
            accessibilityRole="button"
            accessibilityLabel={`My account: ${user.name}`}
            style={({ hovered }) => ({
              flexDirection: 'row', alignItems: 'center', gap: 10, flex: collapsed ? 0 : 1, minWidth: 0,
              padding: 6, borderRadius: 10, backgroundColor: hovered ? SIDEBAR.hover : 'transparent',
            })}
          >
            <View style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: SIDEBAR.accent, alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 12 }}>{initials(user.name)}</Text>
            </View>
            {!collapsed && (
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }} numberOfLines={1}>{user.name}</Text>
                <Text style={{ color: SIDEBAR.muted, fontSize: 11.5 }} numberOfLines={1}>{ROLE_LABELS[user.role] || user.role}</Text>
              </View>
            )}
          </Pressable>
        )}
        {!!onToggle && (
          <Pressable
            onPress={onToggle}
            accessibilityRole="button"
            accessibilityLabel={collapsed ? 'Show the full menu' : floating ? 'Close the menu' : 'Make the menu smaller'}
            hitSlop={6}
            style={({ hovered }) => ({
              width: 32, height: 32, borderRadius: 8, alignItems: 'center', justifyContent: 'center',
              backgroundColor: hovered ? SIDEBAR.hover : 'transparent', borderWidth: 1, borderColor: SIDEBAR.border,
            })}
          >
            <Text style={{ color: SIDEBAR.text, fontSize: 15, fontWeight: '700', marginTop: -2 }}>
              {collapsed ? '»' : '«'}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

/** 7.24: what the bell holds: cash differences first, then the notifications. */
function BellPanel({ visible, onClose, cashAlerts, unread, onCash, onAll, onNote }) {
  // 7.24: the latest unread notifications (order requests, stock alerts...) listed in the drop-down.
  const [notes, setNotes] = useState([]);
  useEffect(() => {
    if (!visible) return;
    api('/notifications?unread_only=true&limit=8').then((d) => setNotes(d?.items || [])).catch(() => setNotes([]));
  }, [visible, unread]);
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable onPress={onClose} style={{ flex: 1, backgroundColor: 'rgba(8,20,38,0.25)' }} accessibilityLabel="Close notifications">
        <Pressable onPress={() => {}} style={{
          position: 'absolute', top: 60, right: 12, left: 12, maxWidth: 420, marginLeft: 'auto', maxHeight: '75%',
          backgroundColor: COLORS.surface, borderRadius: 12, borderWidth: 1, borderColor: COLORS.border,
          shadowColor: '#000', shadowOpacity: 0.15, shadowRadius: 16, shadowOffset: { width: 0, height: 6 }, elevation: 8,
        }}>
          <View style={[styles.rowBetween, { padding: 14, borderBottomWidth: 1, borderBottomColor: COLORS.border }]}>
            <Text style={{ fontSize: 16, fontWeight: '700', color: COLORS.text }}>Notifications</Text>
            <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" hitSlop={8}>
              <Text style={{ fontSize: 20, color: COLORS.muted, lineHeight: 20 }}>×</Text>
            </Pressable>
          </View>
          <ScrollView style={{ flexGrow: 0 }}>
            {!!cashAlerts.length && (
              <Text style={[styles.label, { paddingHorizontal: 14, paddingTop: 10, marginBottom: 4 }]}>
                Cash differences ({cashAlerts.length})
              </Text>
            )}
            {cashAlerts.map((alert) => (
              <Pressable key={alert.id} onPress={() => onCash(alert)} accessibilityRole="button"
                style={({ hovered }) => ({
                  flexDirection: 'row', gap: 10, paddingHorizontal: 14, paddingVertical: 10,
                  borderBottomWidth: 1, borderBottomColor: COLORS.border, backgroundColor: hovered ? COLORS.surfaceAlt : 'transparent',
                })}>
                <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: COLORS.danger, marginTop: 6 }} />
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 13, color: COLORS.text }}>{alert.message}</Text>
                  <Text style={{ fontSize: 12, color: COLORS.primary, marginTop: 2 }}>Open the cash sheet ›</Text>
                </View>
              </Pressable>
            ))}
            {!!notes.length && (
              <Text style={[styles.label, { paddingHorizontal: 14, paddingTop: 10, marginBottom: 4 }]}>
                Unread ({unread})
              </Text>
            )}
            {notes.map((note) => (
              <Pressable key={note.id} onPress={() => onNote(note)} accessibilityRole="button"
                style={({ hovered }) => ({
                  flexDirection: 'row', gap: 10, paddingHorizontal: 14, paddingVertical: 10,
                  borderBottomWidth: 1, borderBottomColor: COLORS.border, backgroundColor: hovered ? COLORS.surfaceAlt : 'transparent',
                })}>
                <View style={{ width: 8, height: 8, borderRadius: 4, marginTop: 6,
                  backgroundColor: ['CRITICAL', 'OUT'].includes(note.severity) ? COLORS.danger : COLORS.info }} />
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>{note.title}</Text>
                  <Text style={{ fontSize: 12.5, color: COLORS.muted, marginTop: 2 }} numberOfLines={3}>{note.body}</Text>
                  <Text style={{ fontSize: 12, color: COLORS.primary, marginTop: 2 }}>
                    {note.kind === 'LATE_SALE' ? 'Open the stock returns ›' : ['ORDER_REQUEST', 'ORDER_UPDATE', 'EXPIRY', 'RETURN_OVERDUE'].includes(note.kind) ? 'Open Main Inventory ›' : note.incident_id ? 'Open the alert ›' : 'Open ›'}
                  </Text>
                </View>
              </Pressable>
            ))}
            {!cashAlerts.length && !unread && (
              <Text style={[styles.mono, { padding: 14 }]}>Nothing new.</Text>
            )}
          </ScrollView>
          <Pressable onPress={onAll} accessibilityRole="button"
            style={({ hovered }) => ({ padding: 12, alignItems: 'center', backgroundColor: hovered ? COLORS.surfaceAlt : 'transparent', borderBottomLeftRadius: 12, borderBottomRightRadius: 12 })}>
            <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.primary }}>
              {unread ? `${unread} unread notification(s) · open all` : 'Open all notifications'}
            </Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

function TopBar({ meta, user, online, queueCount, unread, onBell, onSearch, onMenu, sidebarCollapsed, onToggleSidebar, demoVideo }) {
  return (
    <View style={{
      height: 64, backgroundColor: COLORS.surface, borderBottomWidth: 1, borderBottomColor: COLORS.border,
      flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, gap: 12,
    }}>
      <Pressable
        onPress={onToggleSidebar}
        accessibilityRole="button"
        accessibilityLabel={sidebarCollapsed ? 'Show the side menu' : 'Hide the side menu'}
        style={({ hovered }) => ({
          width: 38, height: 38, borderRadius: 8, alignItems: 'center', justifyContent: 'center',
          backgroundColor: hovered ? COLORS.surfaceAlt : 'transparent',
        })}
      >
        <Icon name="menu" size={20} color={COLORS.muted} />
      </Pressable>
      <View style={{ width: 34, height: 34, borderRadius: 8, backgroundColor: COLORS.primarySoft, alignItems: 'center', justifyContent: 'center' }}>
        <Icon name={meta?.icon || 'dashboard'} size={18} color={COLORS.primary} />
      </View>
      <Text style={{ fontSize: 18, fontWeight: '600', color: COLORS.text, flex: 1 }} numberOfLines={1} accessibilityRole="header">
        {meta?.label || ''}
      </Text>
      <SaveStatus online={online} queueCount={queueCount} />
      <DemoVideoButton video={demoVideo} compact={false} />
      {!!onSearch && <SearchButton onOpen={onSearch} />}
      <Pressable
        onPress={onBell}
        accessibilityRole="button"
        accessibilityLabel={`Notifications, ${unread.unread} unread`}
        style={({ hovered }) => ({
          width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center',
          backgroundColor: hovered ? COLORS.surfaceAlt : 'transparent',
        })}
      >
        <Icon name="bell" size={20} color={COLORS.muted} />
        {unread.unread > 0 && (
          <View style={{
            position: 'absolute', top: 4, right: 4, minWidth: 17, height: 17, borderRadius: 9,
            paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center',
            backgroundColor: unread.urgent ? COLORS.danger : COLORS.accent,
          }}>
            <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700' }}>
              {unread.unread > 99 ? '99+' : unread.unread}
            </Text>
          </View>
        )}
      </Pressable>
      <Pressable
        onPress={onMenu}
        accessibilityRole="button"
        accessibilityLabel={`Account menu: ${user.name}`}
        style={({ hovered }) => ({
          flexDirection: 'row', alignItems: 'center', gap: 10, paddingLeft: 6, paddingRight: 10, height: 44,
          borderRadius: 22, backgroundColor: hovered ? COLORS.surfaceAlt : 'transparent',
        })}
      >
        <View style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: COLORS.primary, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 12 }}>{initials(user.name)}</Text>
        </View>
        <View style={{ maxWidth: 180 }}>
          <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text }} numberOfLines={1}>{user.name}</Text>
          <Text style={{ fontSize: 12, color: COLORS.muted }} numberOfLines={1}>{ROLE_LABELS[user.role] || user.role}</Text>
        </View>
        <Icon name="chevronDown" size={16} color={COLORS.muted} />
      </Pressable>
    </View>
  );
}

function UserMenu({ visible, user, onClose, onAccount, onVideo, onLogout }) {
  const item = (icon, label, onPress, color = COLORS.text) => (
    <Pressable
      onPress={onPress}
      accessibilityRole="menuitem"
      style={({ hovered }) => ({
        flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, height: 42,
        backgroundColor: hovered ? COLORS.surfaceAlt : 'transparent',
      })}
    >
      <Icon name={icon} size={18} color={color} />
      <Text style={{ fontSize: 14, color }}>{label}</Text>
    </Pressable>
  );
  return (
    <Modal visible={visible} transparent animationType="none" onRequestClose={onClose}>
      <Pressable onPress={onClose} style={{ flex: 1 }}>
        <Pressable
          onPress={(e) => e.stopPropagation()}
          accessibilityRole="menu"
          style={{
            position: 'absolute', top: 58, right: 20, width: 260, backgroundColor: COLORS.surface,
            borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, paddingVertical: 6,
            shadowColor: '#0A1628', shadowOpacity: 0.16, shadowRadius: 18, shadowOffset: { width: 0, height: 8 },
            elevation: 8,
          }}
        >
          <View style={{ paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: COLORS.surfaceAlt, marginBottom: 4 }}>
            <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text }} numberOfLines={1}>{user.name}</Text>
            <Text style={{ fontSize: 12, color: COLORS.muted }} numberOfLines={1}>{user.email || user.employee_id}</Text>
          </View>
          {item('account', 'My account', onAccount)}
          {!!onVideo && item('play', 'Demo video', onVideo)}
          {item('logout', 'Sign out', onLogout, COLORS.danger)}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

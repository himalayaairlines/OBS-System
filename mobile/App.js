import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Image, Linking, Modal, Platform, Pressable, ScrollView, StatusBar, View, useWindowDimensions } from 'react-native';
import { Text } from './src/text';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import NetInfo from '@react-native-community/netinfo';

import {
  API_BASE, KEYS, api, cached, checkBackendVersion, flushAll, readQueue,
  readReconQueue, setSessionEndedHandler, setToken,
} from './src/api';
import { flushTripActions, outboxCount } from './src/tripLocal';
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
import { loadFonts } from './src/fonts';
import SplashScreen from './src/SplashScreen';
import CommsScreen from './src/screens/comms/CommsScreen';
import NotificationsScreen from './src/screens/NotificationsScreen';
import { BellIcon } from './src/screens/comms/shared';
import CrewScreen from './src/screens/CrewScreen';
import FlightSalesScreen from './src/screens/FlightSalesScreen';
import DashboardScreen from './src/screens/DashboardScreen';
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
  { key: 'overview', label: 'Dashboard', icon: 'analytics', permission: 'security_view' },
  // The crew iPad sells here; Management, Inventory and the administrator get
  // the sector-wise sales overview instead (7.13).
  { key: 'crew', label: 'Sales', icon: 'sales', anyPermission: ['crew', 'sales_view'] },
  { key: 'inventory', label: 'Inventory', icon: 'inventory', permission: 'inventory' },
  { key: 'warehouse', label: 'Warehouse', icon: 'warehouse', permission: 'warehouse' },
  { key: 'dashboard', label: 'Dashboard', icon: 'dashboard', permission: 'dashboard' },
  // 7.18: any two periods side by side (Management and the administrator).
  { key: 'compare', label: 'Sales comparison', icon: 'analytics', permission: 'compare' },
  // 7.18: the crew's upload queue, live commission and the stock return; and
  // Inventory's stock-return review. Not for Management or the administrator.
  { key: 'sync', label: 'Sync & Return Stock', icon: 'sync', permission: 'sync', hideRoles: ['management', 'admin'] },
  // Management see the whole screen; the inventory supervisor reaches it for
  // the sales ledger alone, so the tab is labelled for what they actually get.
  { key: 'logs', label: 'Performance & Sales Logs', icon: 'ledger', anyPermission: ['sales_view', 'sales_report'], fullPermission: 'logs', altLabel: 'Sales Logs' },
  { key: 'rates', label: 'Rates', icon: 'rates', permission: 'rates' },
  // Crew file the post-flight cabin reports here; management read and correct them.
  { key: 'reports', label: 'Reports', icon: 'reports', anyPermission: ['flight_reports', 'reports_view'] },
  // 7.18: the floating cash and cash sales collection of every sector.
  { key: 'cash', label: 'Cash', icon: 'cash', anyPermission: ['cash', 'cash_view'] },
  { key: 'comms', label: 'Communication Manager', icon: 'comms', anyPermission: ['comms_view', 'comms_admin'] },
  { key: 'smtp', label: 'SMTP Settings', icon: 'smtp', permission: 'smtp_view' },
  { key: 'admin', label: 'Users & Access', icon: 'users', permission: 'users' },
  { key: 'audit', label: 'Audit Log', icon: 'audit', permission: 'security_view' },
  // Passenger menu opened by QR code; administrators only.
  { key: 'qrmenu', label: 'QR Menu', icon: 'qr', permission: 'qr_menu' },
  // Everyone; reached from the account menu (and the sidebar on laptops).
  { key: 'account', label: 'My Account', icon: 'account', always: true, menuOnly: true },
];

/** Sidebar sections on laptops and larger screens. */
const GROUPS = [
  { title: 'Overview', keys: ['overview', 'dashboard', 'compare'] },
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

// Sidebar palette (dark navy, as in the reference design).
const SIDEBAR = {
  bg: '#0B1F3A', border: '#1B3253', text: '#C9D6E8', muted: '#7F93B0',
  active: 'rgba(255,255,255,0.10)', hover: 'rgba(255,255,255,0.05)', accent: '#4E9BE6',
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
  const updateSidebar = (patch) => setSidebarState((current) => {
    const next = { ...current, ...patch };
    try { if (Platform.OS === 'web') window.localStorage.setItem('obs.sidebar', JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  });
  const [booting, setBooting] = useState(true);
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
        const raw = await AsyncStorage.getItem(KEYS.session);
        if (raw) {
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
      } finally {
        setBooting(false);
      }
    })();
  }, []);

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
    const [queue, reconQueue, steps] = await Promise.all([readQueue(), readReconQueue(), outboxCount()]);
    if (!queue.length && !reconQueue.length && !steps) return;
    autoSyncBusy.current = true;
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
  }, [user, refreshQueue]);

  useEffect(() => {
    if (!user) return undefined;
    const timer = setInterval(autoSync, 12000);
    return () => clearInterval(timer);
  }, [user, autoSync]);

  // Upload the moment the connection comes back rather than waiting for a tick.
  useEffect(() => {
    if (online && user) autoSync();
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
  const pageMeta = NAV.find((n) => n.key === page) || EXTRA_PAGES[page];
  useEffect(() => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      document.title = user && pageMeta ? `${pageMeta.label} · Himalaya Airlines OBS` : 'Himalaya Airlines OBS';
    }
  }, [user, pageMeta]);

  if (booting || !splashShown) {
    return <SplashScreen />;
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
        <LoginScreen onLogin={applyUser} notify={notify} />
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

  const allowed = NAV
    .filter((item) => canSee(item, user.permissions, user.role))
    .map((item) => (
      item.fullPermission && !user.permissions?.includes(item.fullPermission)
        ? { ...item, label: item.altLabel }
        : item
    ));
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
      {cashAlerts.slice(0, 3).map((alert) => (
        <View key={alert.id} style={{ paddingHorizontal: 16, paddingTop: 12 }}>
          <Pressable onPress={() => { setCashFocus(alert.flight_id); setPage('cash'); }} accessibilityRole="button">
            <Banner tone="danger" message={`${alert.message} Tap to open the cash sheet.`} />
          </Pressable>
        </View>
      ))}
      {cashAlerts.length > 3 && (
        <View style={{ paddingHorizontal: 16, paddingTop: 6 }}>
          <Text style={styles.mono}>…and {cashAlerts.length - 3} more cash difference(s) on the Cash page.</Text>
        </View>
      )}
    </>
  );

  const content = (
    <PageFade key={`${page}-${prefsVersion}`}>
      {page === 'overview' && <OverviewScreen {...screenProps} />}
      {page === 'crew' && (CREW_ROLES.includes(user.role)
        ? <CrewScreen {...screenProps} />
        : <FlightSalesScreen {...screenProps} focusFlightId={salesFocus} onFocused={() => setSalesFocus(null)} />)}
      {page === 'inventory' && <InventoryScreen {...screenProps} />}
      {page === 'warehouse' && <WarehouseScreen {...screenProps} />}
      {page === 'dashboard' && <DashboardScreen {...screenProps} />}
      {page === 'compare' && <CompareScreen {...screenProps} />}
      {page === 'sync' && <SyncScreen {...screenProps} />}
      {page === 'logs' && <LogsScreen {...screenProps} focusCrew={logsFocus} onFocused={() => setLogsFocus(null)} />}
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
          collapsed={sidebarState.collapsed}
          folded={sidebarState.folded || {}}
          onFold={(title) => updateSidebar({ folded: { ...(sidebarState.folded || {}), [title]: !(sidebarState.folded || {})[title] } })}
        />
        <View style={{ flex: 1, minWidth: 0 }}>
          <TopBar
            meta={pageMeta}
            user={user}
            online={online}
            queueCount={queueCount}
            unread={unread}
            onBell={() => setPage('notifications')}
            onSearch={CREW_ROLES.includes(user.role) ? null : () => setSearchOpen(true)}
            onMenu={() => setMenuOpen(true)}
            sidebarCollapsed={sidebarState.collapsed}
            onToggleSidebar={() => updateSidebar({ collapsed: !sidebarState.collapsed })}
          />
          {banners}
          {content}
        </View>
        <UserMenu
          visible={menuOpen}
          user={user}
          onClose={() => setMenuOpen(false)}
          onAccount={() => { setMenuOpen(false); setPage('account'); }}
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
            {!CREW_ROLES.includes(user.role) && <SearchButton onOpen={() => setSearchOpen(true)} color="#FFFFFF" />}
            <Pressable
              onPress={() => setPage('notifications')}
              accessibilityRole="button"
              accessibilityLabel={`Notifications, ${unread.unread} unread`}
              style={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }}
            >
              <BellIcon />
              {unread.unread > 0 && (
                <View style={{
                  position: 'absolute', top: 3, right: 3, minWidth: 17, height: 17, borderRadius: 9,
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

/* ------------------------------ profile ------------------------------ */
function ProfileModal({ visible, user, onClose, onLogout, onAccount, pages = [] }) {
  const [form, setForm] = useState({ old_password: '', new_password: '', confirm_password: '' });
  const [message, setMessage] = useState(null);
  const { height } = useWindowDimensions();
  // 7.18: the "App demo video" link the administrator sets (cached for offline).
  const [video, setVideo] = useState(null);
  useEffect(() => {
    if (!visible) return;
    cached('appVideo', '/app-video', null).then((r) => setVideo(r.data || null)).catch(() => {});
  }, [visible]);

  async function openVideo() {
    const url = video?.url || '';
    // Only https links are stored; checked again here before opening.
    if (!/^https:\/\/[^\s<>"']+$/.test(url)) return;
    try {
      await Linking.openURL(url);
    } catch (error) {
      setMessage({ tone: 'danger', text: 'Could not open the video. Check the internet connection and try again.' });
    }
  }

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
            {!!video?.url && (
              <Pressable
                onPress={openVideo}
                accessibilityRole="link"
                accessibilityLabel={video.title || 'App demo video'}
                hitSlop={8}
                style={({ pressed }) => ({
                  alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 6,
                  paddingVertical: 6, paddingHorizontal: 10, marginBottom: 10, borderRadius: 999,
                  borderWidth: 1, borderColor: COLORS.primary, backgroundColor: pressed ? COLORS.surfaceAlt : 'transparent',
                  minHeight: 32,
                })}
              >
                <Text style={{ fontSize: 12, color: COLORS.primary }}>{'\u25B6'}</Text>
                <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.primary }} numberOfLines={1}>
                  {video.title || 'App demo video'}
                </Text>
              </Pressable>
            )}
            <Text style={{ fontSize: 16, fontWeight: '600', color: COLORS.text }} numberOfLines={1}>
              {user.name}
            </Text>
            <Text style={[styles.mono, { marginBottom: 12 }]} numberOfLines={1}>
              {user.employee_id} · {ROLE_LABELS[user.role] || user.role}
            </Text>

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
function Sidebar({ items, page, onSelect, collapsed, folded, onFold }) {
  const byKey = Object.fromEntries(items.map((i) => [i.key, i]));
  // Two "Dashboard" entries only if someone has both; name them apart then.
  const both = byKey.overview && byKey.dashboard;
  return (
    <View style={{ width: collapsed ? 68 : 248, backgroundColor: SIDEBAR.bg, borderRightWidth: 1, borderRightColor: SIDEBAR.border }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: collapsed ? 17 : 18, height: 64, borderBottomWidth: 1, borderBottomColor: SIDEBAR.border }}>
        <Image
          source={require('./assets/app-icon.png')}
          style={{ width: 34, height: 34, borderRadius: 8 }}
          resizeMode="contain"
          accessibilityLabel="Himalaya Airlines OBS"
        />
        {!collapsed && (
          <View style={{ flex: 1 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '600' }} numberOfLines={1}>Himalaya Airlines</Text>
            <Text style={{ color: SIDEBAR.muted, fontSize: 12 }} numberOfLines={1}>Onboard Sales (OBS)</Text>
          </View>
        )}
      </View>
      <ScrollView contentContainerStyle={{ paddingVertical: 12 }} accessibilityRole="menu">
        {GROUPS.map((group) => {
          const entries = group.keys.map((k) => byKey[k]).filter(Boolean);
          if (!entries.length) return null;
          const isFolded = !collapsed && !!folded[group.title];
          return (
            <View key={group.title} style={{ marginBottom: collapsed ? 6 : 10 }}>
              {collapsed ? (
                <View style={{ height: 1, backgroundColor: SIDEBAR.border, marginHorizontal: 14, marginVertical: 6 }} />
              ) : (
                <Pressable
                  onPress={() => onFold(group.title)}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: !isFolded }}
                  accessibilityLabel={`${group.title} section, ${isFolded ? 'show' : 'hide'}`}
                  style={({ hovered }) => ({
                    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
                    paddingHorizontal: 20, paddingTop: 8, paddingBottom: 6, opacity: hovered ? 1 : 0.9,
                  })}
                >
                  <Text style={{ color: SIDEBAR.muted, fontSize: 11, fontWeight: '600', letterSpacing: 0.8 }}>
                    {group.title.toUpperCase()}
                  </Text>
                  <Icon name={isFolded ? 'chevronRight' : 'chevronDown'} size={14} color={SIDEBAR.muted} />
                </Pressable>
              )}
              {!isFolded && entries.map((item) => {
                const active = page === item.key;
                const label = both && item.key === 'dashboard' ? 'Sales dashboard' : item.label;
                return (
                  <Pressable
                    key={item.key}
                    onPress={() => onSelect(item.key)}
                    accessibilityRole="menuitem"
                    accessibilityLabel={label}
                    accessibilityState={{ selected: active }}
                    style={({ hovered }) => ({
                      flexDirection: 'row', alignItems: 'center', gap: 12, marginHorizontal: 10,
                      paddingHorizontal: collapsed ? 13 : 12, height: 40, borderRadius: 12,
                      backgroundColor: active ? SIDEBAR.active : hovered ? SIDEBAR.hover : 'transparent',
                      // 7.18: the open page glows softly; a hovered one slides a touch.
                      ...(active ? { shadowColor: SIDEBAR.accent, shadowOpacity: 0.25, shadowRadius: 10, shadowOffset: { width: 0, height: 2 } } : {}),
                      transform: [{ translateX: hovered && !active ? 2 : 0 }],
                      ...(Platform.OS === 'web' ? { transitionProperty: 'transform, background-color', transitionDuration: '150ms' } : {}),
                    })}
                  >
                    {active && (
                      <View style={{ position: 'absolute', left: -10, top: 8, bottom: 8, width: 3, borderRadius: 2, backgroundColor: SIDEBAR.accent }} />
                    )}
                    <Icon name={item.icon} size={18} color={active ? '#FFFFFF' : SIDEBAR.text} />
                    {!collapsed && <Text
                      style={{ color: active ? '#FFFFFF' : SIDEBAR.text, fontSize: 14, fontWeight: active ? '600' : '500', flex: 1 }}
                      numberOfLines={1}
                    >
                      {label}
                    </Text>}
                  </Pressable>
                );
              })}
            </View>
          );
        })}
      </ScrollView>
      {!collapsed && (
        <Text style={{ color: SIDEBAR.muted, fontSize: 11, paddingHorizontal: 20, paddingVertical: 12, borderTopWidth: 1, borderTopColor: SIDEBAR.border }}>
          Onboard Sales Revenue System
        </Text>
      )}
    </View>
  );
}

function TopBar({ meta, user, online, queueCount, unread, onBell, onSearch, onMenu, sidebarCollapsed, onToggleSidebar }) {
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

function UserMenu({ visible, user, onClose, onAccount, onLogout }) {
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
          {item('logout', 'Sign out', onLogout, COLORS.danger)}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

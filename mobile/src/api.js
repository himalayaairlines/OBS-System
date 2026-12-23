import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

/*
 * 7.26: the server address.
 *
 * On the phone and tablet apps it is NOT built in: the app does not talk to any
 * server until the Network setup (IP address and port) has been entered and
 * tested, so a correct user name and password alone are not enough to use it.
 * The browser version keeps the address it was built with (it is served by the
 * OBS server itself).
 */
export const SERVER_SETUP_REQUIRED = Platform.OS !== 'web' || process.env.EXPO_PUBLIC_FORCE_NETWORK_SETUP === '1';
const SERVER_KEY = 'obs.server';
const BUILD_BASE = process.env.EXPO_PUBLIC_API_BASE || 'http://43.245.85.147:8005';
export let API_BASE = SERVER_SETUP_REQUIRED ? '' : BUILD_BASE;
let serverConfig = null;

export const NETWORK_SETUP_MESSAGE = 'Network setup is not done. Tap the pencil on the sign-in page and enter the server IP address and port.';

/** host "43.245.85.147" or "https://obs.example.com", port "8005" -> "http://43.245.85.147:8005". */
export function serverBase(host, port) {
  let h = String(host || '').trim().replace(/\/+$/, '');
  let scheme = 'http';
  const m = h.match(/^(https?):\/\//i);
  if (m) { scheme = m[1].toLowerCase(); h = h.slice(m[0].length); }
  h = h.replace(/\/.*$/, '');
  const p = String(port || '').trim();
  return `${scheme}://${h}${p ? `:${p}` : ''}`;
}

/** Problems with what was typed, or null. */
export function serverProblem(host, port) {
  const h = String(host || '').trim().replace(/^(https?):\/\//i, '').replace(/\/.*$/, '');
  if (!h) return 'Enter the server IP address.';
  const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ip && ip.slice(1).some((x) => Number(x) > 255)) return 'The IP address is not valid (each part is 0 to 255).';
  if (!ip && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(h)) return 'The IP address is not valid.';
  const p = String(port || '').trim();
  if (!/^\d{1,5}$/.test(p) || Number(p) < 1 || Number(p) > 65535) return 'Enter the port (1 to 65535).';
  return null;
}

export function serverSettings() {
  return serverConfig;
}

/** Read the saved server at start-up. Returns it, or null when Network setup is still needed. */
export async function loadServer() {
  if (!SERVER_SETUP_REQUIRED) return { base: API_BASE };
  try {
    const saved = JSON.parse((await AsyncStorage.getItem(SERVER_KEY)) || 'null');
    if (saved?.host && saved?.port && !serverProblem(saved.host, saved.port)) {
      serverConfig = saved;
      API_BASE = serverBase(saved.host, saved.port);
      return saved;
    }
  } catch { /* fall through: not set up */ }
  serverConfig = null;
  API_BASE = '';
  return null;
}

/** GET base/health with XMLHttpRequest (React Native's own networking), as a second way in. */
function healthByXhr(base, timeoutMs) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', `${base}/health`);
    xhr.timeout = timeoutMs;
    xhr.onload = () => {
      let payload = null;
      try { payload = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      resolve({ ok: xhr.status >= 200 && xhr.status < 300, payload });
    };
    xhr.onerror = () => reject(new Error(`XHR network error (status ${xhr.status})`));
    xhr.ontimeout = () => reject(new Error('XHR timed out'));
    xhr.send();
  });
}

async function healthByFetch(base, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${base}/health`, { signal: controller.signal });
    const payload = await response.json().catch(() => null);
    return { ok: response.ok, payload };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check that an OBS server answers at host:port (its /health). Throws ApiError with a plain message.
 * 7.26: tries fetch, then XMLHttpRequest; the technical reason is kept in error.detail for IT.
 */
export async function testServer(host, port) {
  const problem = serverProblem(host, port);
  if (problem) throw new ApiError(problem, 400);
  const base = serverBase(host, port);
  const reasons = [];
  for (const [name, attempt] of [['fetch', healthByFetch], ['xhr', healthByXhr]]) {
    try {
      const { ok, payload } = await attempt(base, 10000);
      if (ok && payload?.status === 'online') return { base, version: payload.version };
      const error = new ApiError('Something answered at that address, but it is not the OBS server. Check the IP address and port.', 0);
      error.detail = `${name}: answered without OBS status`;
      throw error;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      reasons.push(`${name}: ${error?.name === 'AbortError' ? 'timed out' : (error?.message || String(error))}`);
    }
  }
  const error = new ApiError('No OBS server answered at that address. Check the IP address, the port and the Wi-Fi or mobile data.', 0);
  error.detail = `${Platform.OS} · ${reasons.join(' · ')}`;
  throw error;
}

/** Test, then keep the server for this device. */
export async function saveServer(host, port) {
  const tested = await testServer(host, port);
  const saved = { host: String(host).trim().replace(/\/+$/, ''), port: String(port).trim(), saved_at: new Date().toISOString() };
  await AsyncStorage.setItem(SERVER_KEY, JSON.stringify(saved));
  serverConfig = saved;
  API_BASE = tested.base;
  return { ...saved, version: tested.version };
}

// The phone apps never show the server's address to users (7.26).
function serverName() {
  return SERVER_SETUP_REQUIRED ? 'The OBS server' : `The API at ${API_BASE}`;
}

function needServer() {
  if (!API_BASE) throw new ApiError(NETWORK_SETUP_MESSAGE, 0);
}

function base() {
  needServer();
  return API_BASE;
}

// The oldest backend this app can talk to. Bump both this and API_VERSION in
// backend/main.py whenever endpoints are added.
export const REQUIRED_API_VERSION = '7.26';

export const KEYS = {
  session: 'obs.session',
  queue: 'obs.queue',
  reconQueue: 'obs.reconQueue',
  dutyQueue: 'obs.dutyQueue',
  rejected: 'obs.rejected',
  lastSync: 'obs.lastSync',
  cache: 'obs.cache.',
};

/*
 * Every read-modify-write of a queue goes through this.
 *
 * Without it, a sale recorded while a sync was in flight was read by neither
 * side and was erased when the flush wrote the queue back. Cash sales
 * disappeared. Network calls are deliberately NOT held inside the lock: the
 * flush takes it to read, releases it for the upload, then takes it again to
 * remove only the records the server actually confirmed.
 */
let storageLock = Promise.resolve();

export function withQueueLock(fn) {
  const run = storageLock.then(fn, fn);
  storageLock = run.then(() => undefined, () => undefined);
  return run;
}

let sessionToken = null;
export function setToken(token) {
  sessionToken = token;
}
export function getToken() {
  return sessionToken;
}

// Called when the server says the session has ended (idle or absolute limit,
// signed out elsewhere, password changed on another device).
let onSessionEnded = null;
export function setSessionEndedHandler(fn) {
  onSessionEnded = fn;
}

// Tells the server which app made the request, for the signed-in devices list.
const CLIENT_NAME = Platform.OS === 'web' ? null : `${Platform.OS}-app`;

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
    // 4xx means the request itself is wrong, so retrying will not help.
    // 7.24: 429 (too many requests) and 408 are worth retrying later, not rejected.
    this.permanent = status >= 400 && status < 500 && status !== 429 && status !== 408;
  }
}

const inFlight = new Map();

export async function api(endpoint, { method = 'GET', body, auth = true, timeout = 15000 } = {}) {
  const verb = method.toUpperCase();
  const key = `${verb} ${endpoint}`;

  // Collapse duplicate concurrent GETs without caching stale data.
  if (verb === 'GET' && inFlight.has(key)) return inFlight.get(key);

  const run = (async () => {
    needServer();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const headers = {};
      if (body) headers['Content-Type'] = 'application/json';
      if (auth && sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
      if (CLIENT_NAME) headers['X-OBS-Client'] = CLIENT_NAME;

      const response = await fetch(`${base()}${endpoint}`, {
        method: verb,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        // A 404 on a path the app knows about almost always means the server is
        // an older build rather than a genuine missing record.
        const detail = payload.detail || (response.status === 404
          ? `The server does not have ${endpoint}. It is probably running an older build — restart uvicorn from the current backend folder.`
          : `Request failed (${response.status})`);
        if (response.status === 401 && auth && sessionToken && onSessionEnded) onSessionEnded(detail);
        throw new ApiError(detail, response.status);
      }
      return payload;
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new ApiError('The server did not respond. Check that the API is running and reachable.', 0);
      }
      if (error instanceof ApiError) throw error;
      // "Failed to fetch" on its own tells the user nothing, so name the address
      // that could not be reached.
      // 7.19: in plain words for the crew; the address is kept for IT.
      throw new ApiError(
        SERVER_SETUP_REQUIRED
          ? 'No connection to the OBS server. Check the Wi-Fi or mobile data and try again, or check the Network setup.'
          : `No connection to the OBS server. Check the Wi-Fi or mobile data and try again (server: ${API_BASE}).`,
        0,
      );
    } finally {
      clearTimeout(timer);
      if (verb === 'GET') inFlight.delete(key);
    }
  })();

  if (verb === 'GET') inFlight.set(key, run);
  return run;
}

/** GET a text resource (CSV export). Errors come back as ApiError like api(). */
export async function apiText(endpoint, { timeout = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const headers = sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {};
    const response = await fetch(`${base()}${endpoint}`, { headers, signal: controller.signal });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new ApiError(payload.detail || `Request failed (${response.status})`, response.status);
    }
    return await response.text();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(SERVER_SETUP_REQUIRED ? 'Could not reach the OBS server.' : `Could not reach the API at ${API_BASE}.`, 0);
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* Offline cache                                                       */
/* ------------------------------------------------------------------ */

/**
 * Fetch and cache. If the network fails, fall back to the last good copy so
 * crew can still work from a cold start in the air.
 */
export async function cached(name, endpoint, fallback = []) {
  try {
    const data = await api(endpoint);
    await AsyncStorage.setItem(KEYS.cache + name, JSON.stringify({ at: Date.now(), data }));
    return { data, stale: false };
  } catch (error) {
    const raw = await AsyncStorage.getItem(KEYS.cache + name);
    if (raw) {
      const parsed = JSON.parse(raw);
      return { data: parsed.data, stale: true, cachedAt: parsed.at, error };
    }
    return { data: fallback, stale: true, error };
  }
}

export async function readCache(name, fallback = null) {
  const raw = await AsyncStorage.getItem(KEYS.cache + name);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw).data;
  } catch {
    return fallback;
  }
}

/** The cached copy with the time it was written, or null. */
export async function readCacheEntry(name) {
  const raw = await AsyncStorage.getItem(KEYS.cache + name);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function writeCache(name, data) {
  await AsyncStorage.setItem(KEYS.cache + name, JSON.stringify({ at: Date.now(), data }));
}

/* ------------------------------------------------------------------ */
/* Offline sale queue                                                  */
/* ------------------------------------------------------------------ */
export async function readQueue() {
  const raw = await AsyncStorage.getItem(KEYS.queue);
  return raw ? JSON.parse(raw) : [];
}

export async function writeQueue(items) {
  await AsyncStorage.setItem(KEYS.queue, JSON.stringify(items));
}

export async function readRejected() {
  const raw = await AsyncStorage.getItem(KEYS.rejected);
  return raw ? JSON.parse(raw) : [];
}

export async function writeRejected(items) {
  await AsyncStorage.setItem(KEYS.rejected, JSON.stringify(items));
}

export async function readReconQueue() {
  const raw = await AsyncStorage.getItem(KEYS.reconQueue);
  return raw ? JSON.parse(raw) : [];
}

export async function writeReconQueue(items) {
  await AsyncStorage.setItem(KEYS.reconQueue, JSON.stringify(items));
}

/** Add a sale to the outbox. Safe to call while a sync is running. */
export async function enqueueSale(payload) {
  return withQueueLock(async () => {
    const queue = await readQueue();
    queue.push({ payload, queuedAt: new Date().toISOString(), attempts: 0 });
    await writeQueue(queue);
    return queue.length;
  });
}

/**
 * Change a sale that is still in the outbox (7.14). `mutate` gets the payload
 * and returns the new one; the previous shape and the remarks are kept on
 * the payload as a device edit, which the server records in the sale's
 * history when it uploads. Returns false if the sale has already gone up.
 */
export async function editQueuedSale(orderRef, mutate, remarks) {
  return withQueueLock(async () => {
    const queue = await readQueue();
    const index = queue.findIndex((item) => item.payload.order_ref === orderRef);
    if (index < 0) return false;
    const before = queue[index].payload;
    const after = mutate({ ...before, lines: before.lines.map((l) => ({ ...l })) });
    const edit = {
      at: new Date().toISOString(),
      remarks,
      before: { seat_number: before.seat_number, lines: before.lines },
      after: { seat_number: after.seat_number, lines: after.lines },
    };
    queue[index] = { ...queue[index], payload: { ...after, device_edits: [...(before.device_edits || []), edit] }, editedAt: edit.at };
    await writeQueue(queue);
    return true;
  });
}

/**
 * Push the queue to the server.
 *
 * The server answers per transaction. Anything marked `permanent` is moved to
 * a rejected list for supervisor review instead of being retried forever —
 * that is what used to jam the whole queue behind one bad record.
 *
 * The queue is re-read after the upload so that anything sold while the
 * request was in the air survives. Only the refs the server answered for are
 * removed.
 */
export async function flushQueue() {
  const queue = await withQueueLock(() => readQueue());
  if (!queue.length) return { accepted: 0, rejected: 0, remaining: 0 };

  const batch = queue.slice(0, 50);
  const response = await api('/sales/sync', {
    method: 'POST',
    body: { transactions: batch.map((item) => item.payload) },
  });

  const byRef = new Map(response.results.map((r) => [r.order_ref, r]));
  const newlyRejected = [];

  const remaining = await withQueueLock(async () => {
    // Re-read: the array captured above may be out of date by now.
    const current = await readQueue();
    const stillQueued = [];
    for (const item of current) {
      const result = byRef.get(item.payload.order_ref);
      if (!result) {
        stillQueued.push(item);
        continue;
      }
      if (result.status === 'success' || result.status === 'already_recorded') continue;
      if (result.permanent) {
        // Keep the retry count, so the automatic retries space out (7.25).
        newlyRejected.push({ ...item, reason: result.detail, rejectedAt: item.rejectedAt || new Date().toISOString(),
          lastAutoRetryAt: item.lastAutoRetryAt });
      } else {
        stillQueued.push({ ...item, attempts: (item.attempts || 0) + 1, lastError: result.detail });
      }
    }
    await writeQueue(stillQueued);
    if (newlyRejected.length) {
      await writeRejected([...(await readRejected()), ...newlyRejected]);
    }
    return stillQueued.length;
  });

  await AsyncStorage.setItem(KEYS.lastSync, new Date().toISOString());

  return {
    accepted: response.accepted,
    rejected: newlyRejected.length,
    remaining,
  };
}

/* ------------------------------------------------------------------ */
/* Duty group — formed on board, so it queues like a sale              */
/* ------------------------------------------------------------------ */
export async function readDutyQueue() {
  const raw = await AsyncStorage.getItem(KEYS.dutyQueue);
  return raw ? JSON.parse(raw) : [];
}

export async function writeDutyQueue(items) {
  await AsyncStorage.setItem(KEYS.dutyQueue, JSON.stringify(items));
}

/**
 * Record the crew working this sector.
 *
 * Tries the server first so the crew get an immediate confirmation, and falls
 * back to the outbox when there is no signal. `client_ref` makes the server
 * side idempotent, so a replay after a timeout cannot create a second group.
 */
export async function saveDutyGroup(flightId, memberIds) {
  const clientRef = `DG-${flightId}-${Date.now().toString(36)}`;
  const payload = { member_ids: memberIds, client_ref: clientRef };
  try {
    const group = await api(`/flights/${flightId}/duty-group`, { method: 'POST', body: payload });
    await writeCache(`dutyGroup.${flightId}`, group);
    return { group, queued: false };
  } catch (error) {
    if (error.permanent) throw error;
    await withQueueLock(async () => {
      const queue = await readDutyQueue();
      queue.push({ flightId, payload, queuedAt: new Date().toISOString() });
      await writeDutyQueue(queue);
    });
    // Stand in for the server copy so selling can start straight away.
    const pending = {
      flight_id: flightId,
      client_ref: clientRef,
      pending: true,
      members: memberIds.map((id) => ({ id })),
    };
    await writeCache(`dutyGroup.${flightId}`, pending);
    return { group: pending, queued: true };
  }
}

export async function flushDutyGroups() {
  const queue = await withQueueLock(() => readDutyQueue());
  if (!queue.length) return { accepted: 0, remaining: 0 };

  const done = new Set();
  let accepted = 0;
  for (const entry of queue) {
    try {
      const group = await api(`/flights/${entry.flightId}/duty-group`, {
        method: 'POST', body: entry.payload,
      });
      await writeCache(`dutyGroup.${entry.flightId}`, group);
      done.add(entry.payload.client_ref);
      accepted += 1;
    } catch (error) {
      if (error.permanent) done.add(entry.payload.client_ref);
    }
  }

  const remaining = await withQueueLock(async () => {
    const current = await readDutyQueue();
    const left = current.filter((e) => !done.has(e.payload.client_ref));
    await writeDutyQueue(left);
    return left.length;
  });
  return { accepted, remaining };
}

/**
 * Upload any queued leftover counts.
 *
 * Always runs AFTER the sales queue. The server works out the expected
 * remainder from recorded sales, so sending a count while sales are still
 * queued on this device would produce a variance that is an artefact of sync
 * order rather than a real discrepancy.
 */
export async function flushReconciliations() {
  const queue = await readReconQueue();
  if (!queue.length) return { accepted: 0, remaining: 0 };

  const remaining = [];
  let accepted = 0;
  for (const entry of queue) {
    try {
      await api('/reconciliations', { method: 'POST', body: entry.payload });
      accepted += 1;
    } catch (error) {
      if (error.permanent) {
        // Nothing the device can do; keep it visible rather than silently lost.
        remaining.push({ ...entry, lastError: error.message, permanent: true });
      } else {
        remaining.push({ ...entry, attempts: (entry.attempts || 0) + 1 });
      }
    }
  }
  await writeReconQueue(remaining);
  return { accepted, remaining: remaining.length };
}

/**
 * Duty groups, then sales, then leftover counts. The order matters: a sale
 * cannot be accepted until the group it names exists on the server, and a
 * leftover count is only meaningful once every sale is in.
 */
export async function flushAll() {
  const duty = await flushDutyGroups();
  const sales = await flushQueue();
  const recon = await flushReconciliations();
  return {
    ...sales,
    dutyGroups: duty.accepted,
    dutyRemaining: duty.remaining,
    reconciliations: recon.accepted,
    reconRemaining: recon.remaining,
  };
}

/* ------------------------------------------------------------------ */
/* Excel download — works on web and on native                         */
/* ------------------------------------------------------------------ */
export async function downloadReport(query, FileSystem, Sharing, path = '/reports/sales.xlsx') {
  const url = `${base()}${path}?${query}`;

  if (Platform.OS === 'web') {
    // A plain <a href> cannot carry the Authorization header, and a
    // cross-origin download attribute is ignored, so fetch to a blob instead.
    const response = await fetch(url, { headers: { Authorization: `Bearer ${sessionToken}` } });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}));
      throw new ApiError(detail.detail || `Export failed (${response.status})`, response.status);
    }
    const blob = await response.blob();
    const href = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.download = filenameFrom(response) || path.split('/').pop();
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(href), 4000);
    return { platform: 'web' };
  }

  const base = path.split('/').pop();
  const ext = base.includes('.') ? base.split('.').pop() : 'xlsx';
  const target = `${FileSystem.cacheDirectory}${base.replace(`.${ext}`, '')}-${Date.now()}.${ext}`;
  const result = await FileSystem.downloadAsync(url, target, {
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
  if (result.status !== 200) throw new ApiError(`Export failed (${result.status})`, result.status);
  if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(result.uri);
  return { platform: 'native', uri: result.uri };
}

function filenameFrom(response) {
  const header = response.headers.get('content-disposition') || '';
  const match = header.match(/filename="?([^"]+)"?/);
  return match ? match[1] : null;
}

/**
 * Upload a spreadsheet. On web this takes a File from an <input type="file">;
 * on native it takes the object expo-document-picker returns.
 */
/** 7.21: open a signed-in document (a form's PDF) in a new tab / the share sheet. */
export async function openDocument(path, FileSystem, Sharing) {
  if (Platform.OS === 'web') {
    const win = window.open('', '_blank');
    const response = await fetch(`${base()}${path}`, { headers: { Authorization: `Bearer ${sessionToken}` } });
    if (!response.ok) {
      if (win) win.close();
      const detail = await response.json().catch(() => ({}));
      throw new ApiError(detail.detail || `Could not open the document (${response.status})`, response.status);
    }
    const href = URL.createObjectURL(await response.blob());
    if (win) win.location.href = href; else window.open(href, '_blank');
    setTimeout(() => URL.revokeObjectURL(href), 120000);
    return;
  }
  const target = `${FileSystem.cacheDirectory}form-${Date.now()}.pdf`;
  const result = await FileSystem.downloadAsync(`${base()}${path}`, target, { headers: { Authorization: `Bearer ${sessionToken}` } });
  if (result.status !== 200) throw new ApiError(`Could not open the document (${result.status})`, result.status);
  if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(result.uri, { mimeType: 'application/pdf' });
}

export async function uploadFile(endpoint, file, fields = {}) {
  const form = new FormData();
  if (!file) {
    // 7.21: some uploads are optional (a new form without its PDF).
  } else if (Platform.OS === 'web') {
    form.append('file', file, file.name);
  } else {
    form.append('file', {
      uri: file.uri,
      name: file.name || 'upload.xlsx',
      type: file.mimeType || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  }
  Object.entries(fields).forEach(([key, value]) => {
    if (value !== null && value !== undefined) form.append(key, String(value));
  });

  const response = await fetch(`${base()}${endpoint}`, {
    method: 'POST',
    headers: sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {},
    body: form,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(payload.detail || `Upload failed (${response.status})`, response.status);
  }
  return payload;
}

/** 7.18: the demo video link as the device opens it. An uploaded video is
 * stored as a server path (/public/app-video/…), so it gets the API address. */
export function demoVideoUrl(url) {
  const u = String(url || '');
  if (u.startsWith('/public/app-video/')) return `${API_BASE}${u}`;
  return /^https:\/\/[^\s<>"']+$/.test(u) ? u : '';
}

export function orderRef() {
  const random = Math.random().toString(36).slice(2, 10).toUpperCase();
  return `ORD-${Date.now().toString(36).toUpperCase()}-${random}`;
}

/**
 * Compare the running backend against what this app expects. Returns null when
 * they match, otherwise a message to show the user.
 */
export async function checkBackendVersion() {
  try {
    const health = await api('/health', { auth: false, timeout: 8000 });
    const running = health.version ? String(health.version) : null;

    // No version field at all means a build from before the handshake existed.
    if (!running) {
      return `${serverName()} is an older build — it does not report a version. `
        + `This app needs ${REQUIRED_API_VERSION}. Stop uvicorn (Ctrl-C) and start it again `
        + 'from the backend folder you just extracted, then reload this page.';
    }

    if (running === REQUIRED_API_VERSION) return null;
    const [runMajor, runMinor = 0] = running.split('.').map(Number);
    const [needMajor, needMinor = 0] = REQUIRED_API_VERSION.split('.').map(Number);
    if (runMajor > needMajor || (runMajor === needMajor && runMinor >= needMinor)) return null;
    return `${serverName()} is running version ${running} but this app needs `
      + `${REQUIRED_API_VERSION}. Stop uvicorn (Ctrl-C) and start it again from the backend `
      + 'folder you just extracted, then reload this page.';
  } catch {
    return null; // offline is handled separately
  }
}

/**
 * 7.18: send a table to the server and get it back as an Excel workbook or a
 * PDF, then save or share it (any table in the app).
 */
export async function exportTable({ title, subtitle, columns, rows, format }) {
  const response = await fetch(`${base()}/export/table`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}) },
    body: JSON.stringify({ title, subtitle: subtitle || null, format, columns, rows }),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new ApiError(typeof detail.detail === 'string' ? detail.detail : `Export failed (${response.status})`, response.status);
  }
  const blob = await response.blob();
  const name = (filenameFrom(response) || `${title}.${format}`).replace(/[^A-Za-z0-9._-]/g, '-');
  if (Platform.OS === 'web') {
    const href = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(href), 4000);
    return { platform: 'web' };
  }
  const base64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
  const FileSystem = require('expo-file-system/legacy');
  const Sharing = require('expo-sharing');
  const uri = `${FileSystem.cacheDirectory}${name}`;
  await FileSystem.writeAsStringAsync(uri, base64, { encoding: FileSystem.EncodingType.Base64 });
  if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(uri);
  return { platform: 'native', uri };
}

/** 7.24: an authorised image (or other file) as a local URL the page can show. */
export async function fetchBlobUrl(path) {
  const response = await fetch(`${base()}${path}`, { headers: sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {} });
  if (!response.ok) throw new ApiError(`Could not load (${response.status})`, response.status);
  const blob = await response.blob();
  if (Platform.OS === 'web') return URL.createObjectURL(blob);
  const base64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
  return base64;
}

/*
 * 7.25: rejected sales are tried again by themselves. A refusal is often only
 * the order things reached the server in (a sale before its PAX load, or a
 * server not yet updated), so nobody has to press Retry: each one goes back
 * into the queue after 1 min, 5 min, 15 min, 1 h, 3 h and then every 6 h.
 * Discard stays for a sale that really must not be uploaded.
 */
export const AUTO_RETRY_MINUTES = [1, 5, 15, 60, 180, 360];

export function nextAutoRetry(item) {
  const n = item.autoRetries || 0;
  const wait = AUTO_RETRY_MINUTES[Math.min(n, AUTO_RETRY_MINUTES.length - 1)];
  const from = Date.parse(item.lastAutoRetryAt || item.rejectedAt || item.failedAt || 0) || 0;
  return from + wait * 60000;
}

/** Moves the rejected sales that are due back into the upload queue. Returns how many. */
export async function autoRetryRejected(now = Date.now()) {
  return withQueueLock(async () => {
    const rejected = await readRejected();
    const due = rejected.filter((r) => nextAutoRetry(r) <= now);
    if (!due.length) return 0;
    const queue = await readQueue();
    const queued = new Set(queue.map((q) => q.payload?.order_ref));
    const stamp = new Date(now).toISOString();
    await writeQueue([...queue, ...due.filter((r) => !queued.has(r.payload?.order_ref)).map(({ reason, ...r }) => ({   // eslint-disable-line no-unused-vars
      ...r, attempts: 0, autoRetries: (r.autoRetries || 0) + 1, lastAutoRetryAt: stamp, lastRejection: reason,
    }))]);
    await writeRejected(rejected.filter((r) => !due.includes(r)));
    return due.length;
  });
}

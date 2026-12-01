/*
 * 7.19: everything a crew login needs on board, fetched as soon as the phone
 * is signed in and has a connection, so Sales, Reports and Cash all open
 * with no signal later — without the crew having to open each page first.
 *
 * Runs again every few minutes while online. It never overwrites a copy that
 * holds this phone's own work still waiting to upload.
 */
import { api, cached, readCacheEntry, readQueue, writeCache } from './api';
import { readOutbox } from './tripLocal';

const CREW_ROLES = ['crew', 'crew_supervisor'];
const DAYS_BACK = 10;      // sectors older than this are not needed on board
const DAYS_AHEAD = 7;

let running = false;

const iso = (offset) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const recent = (date) => {
  const day = String(date || '').slice(0, 10);
  return day >= iso(-DAYS_BACK) && day <= iso(DAYS_AHEAD);
};

/** Every leg of the trip a sector belongs to, each leg's cash sheet as the server has it. */
export async function fetchCashTrip(flightId) {
  const first = await api(`/cash/flights/${flightId}`);
  const legs = first.trip_legs?.length ? first.trip_legs : [{ id: first.flight.id }];
  const got = await Promise.all(legs.map((leg) => (leg.id === first.flight.id ? first
    : api(`/cash/flights/${leg.id}`).catch(() => null))));   // a leg this login is not on is left out
  return got.filter(Boolean);
}

async function quietly(fn) {
  try { return await fn(); } catch { return null; }
}

export async function prefetchCrew(user) {
  if (!user || !CREW_ROLES.includes(user.role) || running) return { done: false };
  running = true;
  try {
    const [queue, outbox] = await Promise.all([readQueue(), readOutbox().catch(() => [])]);
    const busy = queue.length > 0 || outbox.length > 0;

    // Sales page: reference lists (the Sales page also refreshes these).
    const [flights] = await Promise.all([
      quietly(() => cached('flights', '/flights')),
      quietly(() => cached('products', '/products')),
      quietly(() => cached('bundles', '/bundles')),
      quietly(() => cached('rates', '/exchange-rates/active')),
      quietly(() => cached('aircraftTypes', '/aircraft-types')),
      quietly(() => cached('crewRoster', '/crew-roster')),
      quietly(() => cached('reportForms', '/report-forms')),
    ]);
    const myFlights = (flights?.stale ? [] : (flights?.data || [])).filter((f) => recent(f.flight_date));

    // The trolley, crew on board and trip progress of each sector, only
    // where the phone has no copy yet (its own copy may hold queued sales).
    for (const f of myFlights) {
      if (!busy && !(await readCacheEntry(`inventory.${f.id}`))) {
        await quietly(async () => writeCache(`inventory.${f.id}`, await api(`/inventory/${f.id}`)));
      }
      await quietly(() => cached(`dutyGroup.${f.id}`, `/flights/${f.id}/duty-group`, null));
      if (!busy) await quietly(async () => writeCache(`tripProgress.${f.id}`, await api(`/flights/${f.id}/trip-progress`)));
    }

    // Reports: the sectors and each sector's forms.
    const sectors = await quietly(() => cached('reportSectors', '/flight-reports/my-sectors', []));
    for (const s of (sectors?.stale ? [] : (sectors?.data || [])).filter((x) => recent(x.flight_date))) {
      await quietly(() => cached(`sectorReports.${s.id}`, `/flights/${s.id}/reports`, null));
    }

    // Cash: the list and every trip's sheet (both legs together).
    const list = await quietly(() => api('/cash/sheets'));
    if (Array.isArray(list)) {
      await writeCache('cashSheets', list);
      const waiting = new Set(outbox.filter((e) => /^\/cash\/flights\/\d+\/blocks$/.test(e.endpoint)).map((e) => e.flightId));
      const seen = new Set();
      for (const row of list.filter((r) => recent(r.flight_date))) {
        if (seen.has(row.id)) continue;
        const sheets = await quietly(() => fetchCashTrip(row.id));
        if (!sheets?.length) continue;
        sheets.forEach((x) => seen.add(x.flight.id));
        if (sheets.some((x) => waiting.has(x.flight.id))) continue;   // this phone's own entries are not up yet
        for (const x of sheets) await writeCache(`cashTrip.${x.flight.id}`, sheets);
      }
    }
    await writeCache('crewPrefetchAt', Date.now());
    return { done: true };
  } finally {
    running = false;
  }
}

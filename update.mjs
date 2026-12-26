// Pobiera ceny lotów Ryanair z Katowic do Bari i na Sardynię i zapisuje stronę index.html (wygląd: template.html).
// Uruchomienie: node update.mjs
import { readFile, writeFile, rename, rm } from 'node:fs/promises';

const ORIGIN = 'KTW';
const DESTINATIONS = {
  BRI: { name: 'Bari', region: 'bari' },
  AHO: { name: 'Alghero', region: 'sardynia' },
  CAG: { name: 'Cagliari', region: 'sardynia' },
  OLB: { name: 'Olbia', region: 'sardynia' },
};
const MONTHS_AHEAD = 12;
const LIMITS = { ideal: 120, max: 160 };

// Zaplanowane wyjazdy: dzień wylotu (out, a przy zakresie też outTo) i zakres dni powrotu. Tu zmienisz terminy.
const TRIPS = [
  { name: 'Sardynia', to: 'AHO', out: '2027-04-17', outTo: '2027-04-18', backFrom: '2027-04-23', backTo: '2027-04-25' },
  // Wizz Air odrzuca automatyczne zapytania, więc jego lot jest wpisany ręcznie, z datą sprawdzenia.
  { name: 'Neapol', to: 'NAP', out: '2027-04-17', outTo: '2027-04-18', backFrom: '2027-04-23', backTo: '2027-04-25',
    wizz: { day: '2027-04-23', time: '15:15', price: 419, checked: '2026-12-26' } },
  { name: 'Bari', to: 'BRI', out: '2027-07-24', outTo: '2027-07-26', backFrom: '2027-08-02', backTo: '2027-08-02' },
];
const NEARBY_DAYS = 2;
// Liczba dorosłych: do sum na stronie i do linków. Ryanair podaje skryptowi tylko cenę za 1 osobę.
const PEOPLE = 3;
// Najmniejszy spadek ceny za osobę (w obie strony), o którym wysyłamy powiadomienie.
const MIN_DROP = 1;
// Cena docelowa jednego lotu za osobę: osobny, pilny alert, gdy lot w wybranych dniach tyle kosztuje lub mniej.
const TARGET_PRICE = 120;
// Wyjazdy są sprawdzane przy każdym uruchomieniu, pełna lista lotów rzadziej.
const FULL_EVERY_MINUTES = 30;

const DATA_FILE = new URL('./data.json', import.meta.url);
const TEMPLATE_FILE = new URL('./template.html', import.meta.url);
const PAGE_FILE = new URL('./index.html', import.meta.url);
const ALERT_FILE = new URL('./alert.txt', import.meta.url);
const TARGET_FILE = new URL('./alert-target.txt', import.meta.url);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (attempt === 3) throw err;
      await sleep(attempt * 3000);
    }
  }
}

async function loadPrevious() {
  try {
    return JSON.parse(await readFile(DATA_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`Pomijam poprzednie dane: ${err.message}`);
    return null;
  }
}

function upcomingMonths() {
  const now = new Date();
  return Array.from({ length: MONTHS_AHEAD }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() + i, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
}

const previous = await loadPrevious();
const oldFlights = previous?.flights ?? [];
const errors = [];

const months = upcomingMonths();
// Minuta zapasu, bo uruchomienia nie są co do sekundy.
const full = !previous?.fullAttemptAt || previous.months.join() !== months.join() ||
  Date.now() - new Date(previous.fullAttemptAt) > (FULL_EVERY_MINUTES - 1) * 60e3;

// Lista tras jest sprawdzana przy każdym pełnym pobraniu, więc nowe połączenie (np. Cagliari) pojawi się samo.
let routes = previous?.routes?.map((r) => r.code) ?? ['BRI', 'AHO'];
if (full) try {
  const list = await getJson(
    `https://www.ryanair.com/api/views/locate/searchWidget/routes/pl/airport/${ORIGIN}`);
  const served = new Set(list.map((r) => r.arrivalAirport.code));
  routes = Object.keys(DESTINATIONS).filter((code) => served.has(code));
} catch (err) {
  errors.push(`lista tras: ${err.message}`);
}

// Pobiera najtańszy lot na każdy dzień miesiąca. Gdy się nie uda, zostają poprzednie ceny,
// a strona pokazuje ostrzeżenie.
async function fetchMonth(from, to, month, old) {
  try {
    const data = await getJson(
      `https://services-api.ryanair.com/farfnd/v4/oneWayFares/${from}/${to}/cheapestPerDay` +
      `?outboundMonthOfDate=${month}-01&currency=PLN`);
    return data.outbound.fares
      .filter((fare) => fare.price && !fare.soldOut && !fare.unavailable)
      .map((fare) => {
        if (fare.price.currencyCode !== 'PLN') throw new Error(`waluta ${fare.price.currencyCode}`);
        const price = fare.price.value;
        const last = old.find((f) => f.to === to && (f.from ?? from) === from && f.departure === fare.departureDate);
        return {
          from,
          to,
          departure: fare.departureDate,
          arrival: fare.arrivalDate,
          price,
          // Ostatnia inna cena, do pokazania spadku lub wzrostu.
          before: last ? (last.price !== price ? last.price : last.before) : null,
        };
      });
  } catch (err) {
    errors.push(`${from}-${to} ${month}: ${err.message}`);
    return old.filter((f) => f.to === to && (f.from ?? from) === from && f.departure.startsWith(month));
  } finally {
    await sleep(250);
  }
}

const flights = [];
for (const to of routes) {
  for (const month of months) {
    if (full || TRIPS.some((t) => t.to === to && [t.out, t.outTo].some((d) => d?.startsWith(month)))) {
      flights.push(...await fetchMonth(ORIGIN, to, month, oldFlights));
    } else {
      flights.push(...oldFlights.filter((f) => f.to === to && f.departure.startsWith(month)));
    }
  }
}

// Powroty tylko dla zaplanowanych wyjazdów, razem z dniami tuż przed i po terminie.
const shiftDay = (day, n) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const today = new Date().toLocaleDateString('sv-SE');
const trips = TRIPS.map((t) => ({ outTo: t.out, ...t })).filter((t) => t.outTo >= today).map((t) => {
  const days = [];
  for (let d = shiftDay(t.backFrom, -NEARBY_DAYS); d <= shiftDay(t.backTo, NEARBY_DAYS); d = shiftDay(d, 1)) {
    if (d > t.outTo) days.push(d);
  }
  return { ...t, days };
});
const returnMonths = new Set(trips.flatMap((t) => t.days.map((d) => `${t.to}|${d.slice(0, 7)}`)));
const returns = [];
for (const key of returnMonths) {
  const [from, month] = key.split('|');
  returns.push(...await fetchMonth(from, ORIGIN, month, previous?.returns ?? []));
}
// Wyloty na trasach, których nie ma na głównej liście (np. Neapol).
const tripFlights = [];
for (const t of trips.filter((t) => !routes.includes(t.to))) {
  tripFlights.push(...await fetchMonth(ORIGIN, t.to, t.out.slice(0, 7), previous?.tripFlights ?? []));
}

// Spadki ceny za osobę dla każdej pary wybranych dni. Cena odniesienia rośnie razem z ceną,
// a maleje dopiero po wysłaniu powiadomienia, więc kilka małych spadków też się zsumuje.
const now = new Date().toISOString();
const refs = { ...previous?.refs };
const drops = [];
// Historia każdego lotu na stronie: [czas, cena] tylko przy zmianie, null = zniknął ze sprzedaży.
const history = { ...previous?.history };
// Loty, o których cenie docelowej już powiadomiliśmy. Alert wraca, gdy cena wzrośnie i znów spadnie.
const targets = {};
const hits = [];
const zl = (n) => `${n.toFixed(2).replace('.', ',')} zł`;
const shortDay = (s) => `${s.slice(8, 10)}.${s.slice(5, 7)}`;
for (const t of trips) {
  const outs = [...flights, ...tripFlights].filter((f) => f.to === t.to
    && f.departure.slice(0, 10) >= t.out && f.departure.slice(0, 10) <= t.outTo);
  const backs = returns.filter((f) => f.from === t.to
    && f.departure.slice(0, 10) >= t.backFrom && f.departure.slice(0, 10) <= t.backTo);
  const shown = returns.filter((f) => f.from === t.to && t.days.includes(f.departure.slice(0, 10)));
  const seen = new Set();
  for (const f of [...outs, ...shown]) {
    const key = `${f.from ?? ORIGIN}-${f.to}|${f.departure.slice(0, 10)}`;
    seen.add(key);
    const log = history[key] ?? [];
    if (log.at(-1)?.[1] !== f.price) history[key] = [...log, [now, f.price]];
  }
  for (const [key, log] of Object.entries(history)) {
    const mine = key.startsWith(`${ORIGIN}-${t.to}|`) || key.startsWith(`${t.to}-${ORIGIN}|`);
    if (mine && !errors.length && !seen.has(key) && log.at(-1)[1] != null) history[key] = [...log, [now, null]];
  }
  for (const f of [...outs, ...backs]) {
    if (f.price > TARGET_PRICE) continue;
    const key = `${f.from ?? ORIGIN}-${f.to}|${f.departure.slice(0, 10)}`;
    targets[key] = true;
    if (!previous?.targets?.[key]) {
      hits.push(`${t.name}, ${outs.includes(f) ? 'wylot' : 'powrót'} ${shortDay(f.departure)} o ${f.departure.slice(11, 16)}: ` +
        `${zl(f.price)} za osobę. Dla ${PEOPLE} osób: ${zl(f.price * PEOPLE)}.`);
    }
  }
  for (const out of outs) {
    for (const back of backs) {
      const key = `${t.to}|${out.departure.slice(0, 10)}|${back.departure.slice(0, 10)}`;
      const total = Math.round((out.price + back.price) * 100) / 100;
      const ref = refs[key];
      if (ref != null && total <= ref - MIN_DROP) {
        drops.push(`${t.name} ${shortDay(out.departure)} – ${shortDay(back.departure)}: ${zl(total)} za osobę ` +
          `(było ${zl(ref)}, taniej o ${zl(ref - total)}). Dla ${PEOPLE} osób: ${zl(total * PEOPLE)}.`);
        refs[key] = total;
      } else if (ref == null || total > ref) {
        refs[key] = total;
      }
    }
  }
}
await rm(ALERT_FILE, { force: true });
await rm(TARGET_FILE, { force: true });
if (hits.length) await writeFile(TARGET_FILE, hits.join('\n\n'));
if (drops.length) {
  await writeFile(ALERT_FILE, drops.join('\n\n'));
}

const result = {
  updatedAt: errors.length ? previous?.updatedAt ?? null : now,
  attemptedAt: now,
  fullAt: full && !errors.length ? now : previous?.fullAt ?? null,
  fullAttemptAt: full ? now : previous.fullAttemptAt,
  errors,
  limits: LIMITS,
  people: PEOPLE,
  origin: ORIGIN,
  months,
  trips,
  returns,
  tripFlights,
  refs,
  targets,
  target: TARGET_PRICE,
  history,
  routes: routes.map((code) => ({ code, ...DESTINATIONS[code] })),
  flights: flights.sort((a, b) => a.price - b.price || a.departure.localeCompare(b.departure)),
};

// Zapis przez plik tymczasowy, żeby strona nigdy nie wczytała połowy danych.
async function save(file, text) {
  const tmp = new URL(`${file.href}.tmp`);
  await writeFile(tmp, text);
  await rename(tmp, file);
}
const json = JSON.stringify(result);
const template = await readFile(TEMPLATE_FILE, 'utf8');
await save(PAGE_FILE, template.replace('/*DATA*/null', () => json.replaceAll('<', '\\u003c')));
await save(DATA_FILE, json);

const count = (limit) => flights.filter((f) => f.price <= limit).length;
console.log(`${full ? 'Pełne pobranie' : 'Tylko wyjazdy'}. Loty: ${flights.length}, do ${LIMITS.ideal} zł: ${count(LIMITS.ideal)}, ` +
  `do ${LIMITS.max} zł: ${count(LIMITS.max)}, błędy: ${errors.length}`);
console.log(`Spadki cen: ${drops.length}, cena docelowa: ${hits.length}`);
errors.forEach((e) => console.error(e));
if (errors.length) process.exitCode = 1;

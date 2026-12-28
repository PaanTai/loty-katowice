// Pobiera ceny lotów Ryanair z Katowic do Bari i na Sardynię i zapisuje stronę index.html (wygląd: template.html).
// Uruchomienie: node update.mjs
import { createHash } from 'node:crypto';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';

// Godziny lotów są w czasie lokalnym, a serwer GitHuba działa w UTC. Polska i Włochy mają ten sam czas.
process.env.TZ = 'Europe/Warsaw';

const ORIGIN = 'KTW';
const DESTINATIONS = {
  BRI: { name: 'Bari', region: 'bari' },
  AHO: { name: 'Alghero', region: 'sardynia' },
  CAG: { name: 'Cagliari', region: 'sardynia' },
  OLB: { name: 'Olbia', region: 'sardynia' },
};
const MONTHS_AHEAD = 12;
const LIMITS = { ideal: 120, max: 160 };

// currency: waluta kraju docelowego, do kwot w poradniku.
// Zaplanowane wyjazdy: dzień wylotu (out, a przy zakresie też outTo) i zakres dni powrotu. Tu zmienisz terminy.
const TRIPS = [
  // Lotnisko Bergamo, około 50 km od Mediolanu.
  { name: 'Mediolan', to: 'BGY', currency: 'EUR', people: 2, out: '2027-02-09', backFrom: '2027-02-12', backTo: '2027-02-12' },
  // Kolejny wyjazd do tego samego miasta ma własne id: kod lotniska i dopisek.
  { id: 'BGY-2', name: 'Mediolan', to: 'BGY', currency: 'EUR', people: 2, out: '2027-02-28', backFrom: '2027-03-02', backTo: '2027-03-02' },
  { name: 'Sardynia', to: 'AHO', currency: 'EUR', out: '2027-04-17', outTo: '2027-04-18', backFrom: '2027-04-23', backTo: '2027-04-25' },
  // Wizz Air odrzuca automatyczne zapytania, więc jego lot jest wpisany ręcznie, z datą sprawdzenia.
  { name: 'Neapol', to: 'NAP', currency: 'EUR', out: '2027-04-17', outTo: '2027-04-18', backFrom: '2027-04-23', backTo: '2027-04-25',
    wizz: { day: '2027-04-23', time: '15:15', price: 419, checked: '2026-12-26' } },
  { name: 'Bari', to: 'BRI', currency: 'EUR', out: '2027-07-24', outTo: '2027-07-26', backFrom: '2027-08-02', backTo: '2027-08-02' },
];
const NEARBY_DAYS = 2;
// Liczba dorosłych, gdy wyjazd nie ma własnej (people): do sum na stronie i do linków. Ryanair podaje skryptowi tylko cenę za 1 osobę.
const PEOPLE = 3;
// Najmniejszy spadek ceny za osobę (w obie strony), o którym wysyłamy powiadomienie.
const MIN_DROP = 1;
// Cena docelowa jednego lotu za osobę: osobny, pilny alert, gdy lot w wybranych dniach tyle kosztuje lub mniej.
const TARGET_PRICE = 120;
// Wyjazdy są sprawdzane przy każdym uruchomieniu, pełna lista lotów rzadziej.
const FULL_EVERY_MINUTES = 30;

// Kurs średni NBP (tabela A) do kwot w poradniku. NBP ogłasza go raz w dni robocze.
const RATES_EVERY_HOURS = 6;

// Pogoda (Open-Meteo): średnie z poprzednich lat dla terminów wyjazdów, a tuż przed wyjazdem zwykła prognoza.
// sea: punkt na morzu blisko miasta, do temperatury wody. Miasto bez morza go nie ma.
const PLACES = {
  BGY: { city: 'Bergamo', at: [45.7, 9.67] },
  AHO: { city: 'Alghero', at: [40.56, 8.32], sea: [40.55, 8.25] },
  NAP: { city: 'Neapol', at: [40.85, 14.25], sea: [40.78, 14.2] },
  BRI: { city: 'Bari', at: [41.12, 16.87], sea: [41.16, 16.95] },
};
const CLIMATE_YEARS = 10;
const FORECAST_DAYS = 15;
const FORECAST_EVERY_HOURS = 3;

const DATA_FILE = new URL('./data.json', import.meta.url);
const TEMPLATE_FILE = new URL('./template.html', import.meta.url);
const PAGE_FILE = new URL('./index.html', import.meta.url);
const ALERT_FILE = new URL('./alert.txt', import.meta.url);
const TARGET_FILE = new URL('./alert-target.txt', import.meta.url);
const REMINDER_FILE = new URL('./alert-reminder.txt', import.meta.url);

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
const template = (await readFile(TEMPLATE_FILE, 'utf8')).replaceAll('\r', '');
const oldFlights = previous?.flights ?? [];
const errors = [];

const months = upcomingMonths();
// Minuta zapasu, bo uruchomienia nie są co do sekundy.
const full = !previous?.fullAttemptAt || previous.months.join() !== months.join() ||
  Date.now() - new Date(previous.fullAttemptAt) > (FULL_EVERY_MINUTES - 1) * 60e3;

const shiftDay = (day, n) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const today = new Date().toLocaleDateString('sv-SE');

// Polecenia ze strony ("Kupione" i plusik przy terminach) przychodzą prywatnym kanałem ntfy jako wiadomości z kodem.
let commands = [], commandIds;
if (process.env.NTFY_TOPIC) try {
  const res = await fetch(`https://ntfy.sh/${process.env.NTFY_TOPIC}/json?poll=1&since=12h`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const messages = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l))
    .filter((m) => m.event === 'message' && m.time * 1000 > Date.now() - 12 * 3600e3);
  const done = new Set(previous?.commandIds ?? []);
  for (const m of messages.filter((m) => !done.has(m.id))) {
    const [, verb, to, outDay, backDay] =
      m.message?.match(/\[(KUPIONE|COFNIJ|DODAJ|USUN) ([A-Z]{3}) (\d{4}-\d\d-\d\d)(?: (\d{4}-\d\d-\d\d))?\]/) ?? [];
    if (!verb) continue;
    done.add(m.id);
    commands.push({ verb, to, outDay, backDay, time: m.time });
  }
  commandIds = [...done].slice(-100);
} catch (err) {
  // Bez treści błędu z adresem, bo nazwa kanału jest tajna.
  console.warn(`Kanał ntfy: nie udało się odczytać (${err.name})`);
}

// Łączenie terminów stałych z dodanymi na stronie jest wspólne ze stroną, więc kod jest tylko w template.html.
const shared = template.match(/\/\/ <terminy>([\s\S]*?)\/\/ <\/terminy>/)[1];
const { isBack, applyPlan, withPlan } = await import(`data:text/javascript,${encodeURIComponent(`${shared}\nexport { isBack, applyPlan, withPlan };`)}`);

// Dni dodane plusikiem: [{ to, out, backs }]. Limity chronią przed pomyłką w dacie i zbyt wieloma zapytaniami.
let plan = previous?.plan ?? [];
const realDay = (d) => !Number.isNaN(Date.parse(d)) && shiftDay(d, 0) === d;
for (const { verb, to, outDay: out, backDay: back } of commands) {
  if (verb === 'USUN') plan = applyPlan(plan, { to, out, back, add: false });
  if (verb !== 'DODAJ' || !TRIPS.some((t) => t.to === to) || !realDay(out) || out < today || out > shiftDay(today, 365)) continue;
  if (back && (!realDay(back) || back <= out || back > shiftDay(out, 90))) continue;
  const next = applyPlan(plan, { to, out, back, add: true });
  if (next.length <= 20 && next.every((p) => p.backs.length <= 10)) plan = next;
}
plan = plan.filter((p) => (p.out >= today || p.backs.at(-1) >= today)
  && (p.backs.length || !TRIPS.some((t) => t.to === p.to && p.out >= t.out && p.out <= (t.outTo ?? t.out))));

const base = TRIPS.map((t) => ({ id: t.to, outTo: t.out, people: PEOPLE, ...t })).map((t) => {
  const days = [];
  for (let d = shiftDay(t.backFrom, -NEARBY_DAYS); d <= shiftDay(t.backTo, NEARBY_DAYS); d = shiftDay(d, 1)) {
    if (d > t.outTo) days.push(d);
  }
  return { ...t, days };
});
const allTrips = withPlan(base, plan);
const trips = allTrips.filter((t) => t.outTo >= today);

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
async function fetchMonth(from, to, month, old, problems = errors) {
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
    problems.push(`${from}-${to} ${month}: ${err.message}`);
    return old.filter((f) => f.to === to && (f.from ?? from) === from && f.departure.startsWith(month));
  } finally {
    await sleep(250);
  }
}

const flights = [];
for (const to of routes) {
  for (const month of months) {
    if (full || trips.some((t) => t.to === to && [t.out, t.outTo].some((d) => d?.startsWith(month)))) {
      flights.push(...await fetchMonth(ORIGIN, to, month, oldFlights));
    } else {
      flights.push(...oldFlights.filter((f) => f.to === to && f.departure.startsWith(month)));
    }
  }
}

// Powroty tylko dla zaplanowanych wyjazdów, razem z dniami tuż przed i po terminie.
const returnMonths = new Set(trips.flatMap((t) => t.days.map((d) => `${t.to}|${d.slice(0, 7)}`)));
const returns = [];
for (const key of returnMonths) {
  const [from, month] = key.split('|');
  returns.push(...await fetchMonth(from, ORIGIN, month, previous?.returns ?? []));
}
// Wyloty na trasach, których nie ma na głównej liście (np. Neapol).
const tripFlights = [];
for (const key of new Set(trips.filter((t) => !routes.includes(t.to)).map((t) => `${t.to}|${t.out.slice(0, 7)}`))) {
  const [to, month] = key.split('|');
  tripFlights.push(...await fetchMonth(ORIGIN, to, month, previous?.tripFlights ?? []));
}

// Loty na cały rok we wszystkich kierunkach, żeby dzień dodany plusikiem od razu miał cenę: { 'KTW-BGY': { dzień: [cena, odlot, przylot] } }.
// To dodatek: błąd zostawia poprzednie dane i nie psuje cen wyjazdów.
let calendar = previous?.calendar ?? null;
if (full || !calendar) {
  const fresh = {}, problems = [], fetched = [...flights, ...tripFlights, ...returns];
  for (const to of new Set(TRIPS.map((t) => t.to))) {
    for (const [from, dest] of [[ORIGIN, to], [to, ORIGIN]]) {
      const route = `${from}-${dest}`, days = fresh[route] = {};
      for (const month of months) {
        const same = (f) => f.from === from && f.to === dest && f.departure.startsWith(month);
        let list = fetched.filter(same);
        if (!list.length) {
          const before = problems.length;
          list = await fetchMonth(from, dest, month, [], problems);
          if (problems.length > before) {
            for (const [day, f] of Object.entries(calendar?.[route] ?? {})) if (day.startsWith(month)) days[day] = f;
            // Przy awarii serwera nie ma sensu pytać o każdy miesiąc osobno.
            if (problems.length >= 3) break;
          }
        }
        for (const f of list) days[f.departure.slice(0, 10)] = [f.price, f.departure.slice(11, 16), f.arrival.slice(0, 16)];
      }
      if (problems.length >= 3) break;
    }
    if (problems.length >= 3) break;
  }
  if (problems.length < 3) calendar = fresh;
  problems.forEach((p) => console.warn(`Kalendarz: ${p}`));
}

// Kursy walut krajów docelowych. Gdy NBP nie odpowie, zostaje poprzedni kurs ze swoją datą.
let rates = previous?.rates?.mid ? previous.rates : null;
const currencies = [...new Set(TRIPS.map((t) => t.currency))].filter((c) => c !== 'PLN');
if (!rates || currencies.some((c) => !rates.mid[c]) || Date.now() - new Date(rates.at) > RATES_EVERY_HOURS * 3600e3) try {
  const mid = {};
  let day;
  for (const c of currencies) {
    const res = await fetch(`https://api.nbp.pl/api/exchangerates/rates/a/${c.toLowerCase()}/?format=json`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const [rate] = (await res.json()).rates;
    if (!(rate.mid > 0)) throw new Error(`brak kursu ${c}`);
    mid[c] = rate.mid;
    day = rate.effectiveDate;
  }
  rates = { at: new Date().toISOString(), day, mid };
} catch (err) {
  console.warn(`Kurs NBP: ${err.message}`);
}

// Pogoda. Błąd pogody nie wpływa na ceny: zostają poprzednie dane, a następna próba jest przy pełnym pobraniu.
async function meteo(host, [latitude, longitude], params) {
  const query = new URLSearchParams({ latitude, longitude, timezone: 'Europe/Rome', ...params });
  const res = await fetch(`https://${host}.open-meteo.com/v1/${host.split('-')[0] === 'api' ? 'forecast' : host.split('-')[0]}?${query}`,
    { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
const mean = (list) => {
  const known = list.filter((n) => n != null);
  return known.length ? Math.round(known.reduce((a, b) => a + b, 0) / known.length * 10) / 10 : null;
};
async function pastYear(place, from, until, year) {
  const range = { start_date: year + from.slice(4), end_date: year + until.slice(4) };
  const [air, sea] = await Promise.all([
    meteo('archive-api', place.at, { ...range, daily: 'temperature_2m_max,temperature_2m_min,precipitation_sum' }),
    // Temperatura wody jest dostępna dopiero od 2023 roku.
    year < 2023 || !place.sea ? null : meteo('marine-api', place.sea, { ...range, hourly: 'sea_surface_temperature' }),
  ]);
  const d = air.daily;
  if (d.temperature_2m_max.some((n) => n == null)) throw new Error(`brak danych za ${year}`);
  return { year, max: mean(d.temperature_2m_max), min: mean(d.temperature_2m_min),
    rain: d.precipitation_sum.filter((mm) => mm >= 1).length, sea: sea && mean(sea.hourly.sea_surface_temperature) };
}
const weather = {};
// Dodany wyjazd, który przejął powroty od stałego, ma prawie te same dni, więc nie potrzebuje osobnej pogody.
for (const t of allTrips.map((t) => ({ ...t, until: t.backTo ?? t.added.at(-1) })).filter((t) => PLACES[t.to] && t.until >= today && !(t.mine && t.backTo))) {
  const id = t.id, place = PLACES[t.to], old = previous?.weather?.[id];
  const same = old?.from === t.out && old?.until === t.until;
  const w = weather[id] = same ? { ...old } : { name: t.name, city: place.city, from: t.out, until: t.until };
  try {
    // Po jednym roku, od najnowszego, bo serwis odrzuca wiele zapytań naraz. Po błędzie następna próba zaczyna od brakującego.
    const missing = CLIMATE_YEARS - (w.years?.length ?? 0);
    for (let i = 0; i < missing && (full || !same); i++) {
      const year = Number(t.out.slice(0, 4)) - 1 - (w.years?.length ?? 0);
      w.years = [...w.years ?? [], await pastYear(place, t.out, t.until, year)];
    }
    const end = shiftDay(today, FORECAST_DAYS - 1);
    if (t.out <= end && !(Date.now() - new Date(w.forecastAt) < FORECAST_EVERY_HOURS * 3600e3)) {
      const { daily: d } = await meteo('api', place.at, {
        start_date: t.out > today ? t.out : today, end_date: t.until < end ? t.until : end,
        daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
      });
      w.forecast = d.time.map((day, i) => ({ day, code: d.weather_code[i], max: d.temperature_2m_max[i],
        min: d.temperature_2m_min[i], rain: d.precipitation_probability_max[i] })).filter((x) => x.max != null && x.min != null);
      w.forecastAt = new Date().toISOString();
    }
  } catch (err) {
    console.warn(`Pogoda ${t.name}: ${err.message}`);
  }
}

// Kupione wyjazdy.
const bought = { ...previous?.bought };
const legOf = (f) => ({ departure: f.departure, arrival: f.arrival, price: f.price });
for (const { verb, to, outDay, backDay, time } of commands.filter((c) => c.backDay)) {
  if (verb === 'COFNIJ') {
    const id = Object.keys(bought).find((k) => k.slice(0, 3) === to && bought[k].out.departure.startsWith(outDay) && bought[k].back.departure.startsWith(backDay));
    delete bought[id];
  }
  if (verb !== 'KUPIONE') continue;
  const trip = trips.find((t) => t.to === to && outDay >= t.out && outDay <= t.outTo && t.days.includes(backDay));
  const out = [...flights, ...tripFlights].find((f) => f.to === to && f.departure.startsWith(outDay));
  const back = returns.find((f) => f.from === to && f.departure.startsWith(backDay));
  if (trip && out && back) bought[trip.id] = { name: trip.name, people: trip.people, at: new Date(time * 1000).toISOString(), out: legOf(out), back: legOf(back), sent: [] };
}

// Przypomnienia o odprawie. Każde wychodzi raz, a spóźnione tylko wtedy, gdy nadal ma sens.
const HOUR = 3600e3;
const reminders = [];
const fmtLeg = (d) => `${d.slice(8, 10)}.${d.slice(5, 7)} o ${d.slice(11, 16)}`;
for (const b of Object.values(bought)) {
  for (const [kind, label] of [['out', 'Wylot'], ['back', 'Powrót']]) {
    // Gdy przewoźnik zmieni godzinę, a lot jest jeszcze w sprzedaży, bierzemy nową.
    const code = Object.keys(bought).find((k) => bought[k] === b).slice(0, 3);
    const live = (kind === 'out' ? [...flights, ...tripFlights] : returns)
      .find((f) => (kind === 'out' ? f.to : f.from) === code && f.departure.slice(0, 10) === b[kind].departure.slice(0, 10));
    if (live) Object.assign(b[kind], { departure: live.departure, arrival: live.arrival });
    const left = new Date(b[kind].departure) - Date.now();
    const head = `${b.name}. ${label} ${fmtLeg(b[kind].departure)}.`;
    const steps = [
      ['week', 168, 48, `${head} Został tydzień. Sprawdź dowody lub paszporty wszystkich osób, kartę EKUZ, noclegi i zasady w zakładce Poradnik.`],
      ['open', 24, 12, `${head} Odprawa online jest już otwarta. Zrób ją teraz dla wszystkich osób w aplikacji Ryanair i sprawdź, czy każda karta pokładowa się otwiera.`],
      ['last', 12, 2, `${head} Odprawa online zamyka się 2 godziny przed odlotem. Jeśli wszyscy mają już karty pokładowe, nic nie musisz robić.`],
    ].filter(([id]) => kind === 'out' || id !== 'week');
    for (const [id, from, to, text] of steps) {
      if (left <= from * HOUR && left > to * HOUR && !b.sent.includes(`${kind}-${id}`)) {
        reminders.push(text);
        b.sent = [...b.sent, `${kind}-${id}`];
      }
    }
  }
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
  const backs = returns.filter((f) => f.from === t.to && isBack(t, f.departure.slice(0, 10)));
  const shown = returns.filter((f) => f.from === t.to && t.days.includes(f.departure.slice(0, 10)));
  const seen = new Set();
  for (const f of [...outs, ...shown]) {
    const key = `${f.from ?? ORIGIN}-${f.to}|${f.departure.slice(0, 10)}`;
    seen.add(key);
    const log = history[key] ?? [];
    if (log.at(-1)?.[1] !== f.price) history[key] = [...log, [now, f.price]];
  }
  for (const [key, log] of Object.entries(history)) {
    // Tylko dni tego wyjazdu, bo do tego samego miasta mogą być dwa.
    const [route, day] = key.split('|');
    const mine = route === `${ORIGIN}-${t.to}` && day >= t.out && day <= t.outTo || route === `${t.to}-${ORIGIN}` && t.days.includes(day);
    if (mine && !errors.length && !seen.has(key) && log.at(-1)[1] != null) history[key] = [...log, [now, null]];
  }
  for (const f of [...outs, ...backs]) {
    if (f.price > TARGET_PRICE || bought[t.id]) continue;
    const key = `${f.from ?? ORIGIN}-${f.to}|${f.departure.slice(0, 10)}`;
    // Ten sam powrót może należeć do dwóch wyjazdów, a alert ma być jeden.
    const repeated = targets[key];
    targets[key] = true;
    if (!previous?.targets?.[key] && !repeated) {
      hits.push(`${t.name}, ${outs.includes(f) ? 'wylot' : 'powrót'} ${shortDay(f.departure)} o ${f.departure.slice(11, 16)}: ` +
        `${zl(f.price)} za osobę. Dla ${t.people} osób: ${zl(f.price * t.people)}.`);
    }
  }
  for (const out of outs) {
    for (const back of backs) {
      const key = `${t.to}|${out.departure.slice(0, 10)}|${back.departure.slice(0, 10)}`;
      const total = Math.round((out.price + back.price) * 100) / 100;
      const ref = refs[key];
      if (bought[t.id]) {
        refs[key] = total;
      } else if (ref != null && total <= ref - MIN_DROP) {
        drops.push(`${t.name} ${shortDay(out.departure)} – ${shortDay(back.departure)}: ${zl(total)} za osobę ` +
          `(było ${zl(ref)}, taniej o ${zl(ref - total)}). Dla ${t.people} osób: ${zl(total * t.people)}.`);
        refs[key] = total;
      } else if (ref == null || total > ref) {
        refs[key] = total;
      }
    }
  }
}
await rm(ALERT_FILE, { force: true });
await rm(TARGET_FILE, { force: true });
await rm(REMINDER_FILE, { force: true });
if (reminders.length) await writeFile(REMINDER_FILE, reminders.join('\n\n'));
if (hits.length) await writeFile(TARGET_FILE, hits.join('\n\n'));
if (drops.length) {
  await writeFile(ALERT_FILE, drops.join('\n\n'));
}

const result = {
  // Wersja wyglądu strony: gdy się zmieni, przycisk "Odśwież" wczytuje całą stronę od nowa.
  page: createHash('sha256').update(template).digest('hex').slice(0, 12),
  updatedAt: errors.length ? previous?.updatedAt ?? null : now,
  attemptedAt: now,
  fullAt: full && !errors.length ? now : previous?.fullAt ?? null,
  fullAttemptAt: full ? now : previous.fullAttemptAt,
  errors,
  limits: LIMITS,
  people: PEOPLE,
  origin: ORIGIN,
  months,
  base,
  plan,
  calendar,
  trips,
  returns,
  tripFlights,
  refs,
  targets,
  target: TARGET_PRICE,
  rates,
  weather,
  bought,
  commandIds: commandIds ?? previous?.commandIds ?? [],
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
await save(PAGE_FILE, template.replace('/*DATA*/null', () => json.replaceAll('<', '\\u003c')));
await save(DATA_FILE, json);

const count = (limit) => flights.filter((f) => f.price <= limit).length;
console.log(`${full ? 'Pełne pobranie' : 'Tylko wyjazdy'}. Loty: ${flights.length}, do ${LIMITS.ideal} zł: ${count(LIMITS.ideal)}, ` +
  `do ${LIMITS.max} zł: ${count(LIMITS.max)}, błędy: ${errors.length}`);
console.log(`Spadki cen: ${drops.length}, cena docelowa: ${hits.length}, przypomnienia: ${reminders.length}, kupione: ${Object.keys(bought).length}`);
errors.forEach((e) => console.error(e));
if (errors.length) process.exitCode = 1;

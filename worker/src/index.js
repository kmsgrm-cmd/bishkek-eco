// Сборщик данных портала «Экология Бишкека» на Cloudflare Workers.
// Каждые 5 минут: снимает показания дворовых датчиков и копит их сутки, чтобы считать средние за час и за сутки.
// Каждые 30 минут: IQAir и WAQI. Сравнение городов обновляется по два города за запуск (лимит подзапросов).
// Раз в сутки: история зим (CAMS) и Safecast. Всё хранится одним ключом в KV, отдаётся по адресу /data.json.
// Ключи API — секреты Worker (IQAIR_KEY, WAQI_TOKEN), в коде их нет.

const LAT = 42.87, LON = 74.59;
const UA = { 'User-Agent': 'bishkek-eco/1.0' };
const CITIES = { almaty: [43.24, 76.89], tashkent: [41.31, 69.28], dushanbe: [38.56, 68.79], astana: [51.17, 71.45],
  moscow: [55.76, 37.62], ulaanbaatar: [47.89, 106.91], beijing: [39.9, 116.4], delhi: [28.61, 77.21],
  istanbul: [41.01, 28.98], berlin: [52.52, 13.4] };
const PM_TYPES = ['SDS011', 'SPS30', 'PMS5003', 'PMS7003'], HUM_TYPES = ['DHT22', 'BME280', 'SHT31'];

const getJSON = async (url, ms = 25000) => {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} ${url.split('?')[0]}`);
  return r.json();
};
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const r1 = v => v == null ? null : Math.round(v * 10) / 10;
const scTs = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const errors = [];
const safe = async (name, fn) => { try { return await fn(); } catch (e) { errors.push(`${name}: ${e.message}`); return undefined; } };

// ---------- дворовые датчики ----------
async function sampleSensors(st, now) {
  const list = await getJSON('https://data.sensor.community/airrohr/v1/filter/area=42.87,74.59,12', 40000);
  const buf = st.buf || (st.buf = {}); // id -> {la, lo, s: [[t, P2, P1, hum]]}
  const hum = {};
  for (const s of list) {
    const ty = s.sensor.sensor_type.name, key = s.location.latitude + ',' + s.location.longitude;
    const v = Object.fromEntries(s.sensordatavalues.map(x => [x.value_type, parseFloat(x.value)]));
    if (HUM_TYPES.includes(ty) && v.humidity != null) hum[key] = v.humidity;
  }
  for (const s of list) {
    if (!PM_TYPES.includes(s.sensor.sensor_type.name)) continue;
    const v = Object.fromEntries(s.sensordatavalues.map(x => [x.value_type, parseFloat(x.value)]));
    if (!(v.P2 >= 0 && v.P2 < 1000)) continue;
    const t = Date.parse(s.timestamp.replace(' ', 'T') + 'Z'), id = s.sensor.id;
    const b = buf[id] || (buf[id] = { la: +s.location.latitude, lo: +s.location.longitude, s: [] });
    if (b.s.length && b.s[b.s.length - 1][0] >= t) continue; // этот замер уже записан
    b.s.push([t, r1(v.P2), r1(v.P1), hum[s.location.latitude + ',' + s.location.longitude] ?? null]);
  }
  for (const id in buf) { buf[id].s = buf[id].s.filter(x => now - x[0] < 25 * 36e5); if (!buf[id].s.length) delete buf[id]; }
}

// Суточное среднее считается как среднее почасовых средних: так перерывы в связи не перекашивают результат
// в сторону часов, когда датчик передавал чаще. Нужны данные хотя бы за 18 часов из 24.
function dayMean(h24, i) {
  const byH = {};
  for (const x of h24) if (x[i] != null) (byH[Math.floor(x[0] / 36e5)] ||= []).push(x[i]);
  const hm = Object.values(byH).map(mean);
  return hm.length >= 18 ? r1(mean(hm)) : null;
}

function sensorAverages(st, now) {
  const out = [];
  for (const [id, b] of Object.entries(st.buf || {})) {
    const h1 = b.s.filter(x => now - x[0] < 36e5), h24 = b.s.filter(x => now - x[0] < 24 * 36e5);
    if (h1.length < 3) continue; // меньше трёх замеров за час — среднее ненадёжно
    const col = (a, i) => a.map(x => x[i]).filter(x => x != null);
    out.push({ id: +id, la: b.la, lo: b.lo, ts: scTs(h1[h1.length - 1][0]), pm25: r1(mean(col(h1, 1))), pm10: r1(mean(col(h1, 2))),
      hum: r1(mean(col(h1, 3))), n1: h1.length, pm25_24h: dayMean(h24, 1), hum_24h: dayMean(h24, 3) });
  }
  return out;
}

// PM2.5 по индексу US AQI (EPA, 2024) — обратный пересчёт, как на странице
const BP = [[0, 9, 0, 50], [9.1, 35.4, 51, 100], [35.5, 55.4, 101, 150], [55.5, 125.4, 151, 200], [125.5, 225.4, 201, 300], [225.5, 325.4, 301, 500]];
const pmAqi = x => { for (const [a, b, i, j] of BP) if (x <= j) return a + (x - i) * (b - a) / (j - i); return 325; };
// Суточное среднее IQAir: копим почасовые значения (IQAir обновляет индекс раз в час), нужно не меньше 12 часов
function iqair24(st, now) {
  const h = (st.iqh || []).filter(x => now - x[0] < 24 * 36e5);
  return h.length >= 12 ? { pm: r1(mean(h.map(x => pmAqi(x[1])))), n: h.length } : null;
}

// ---------- IQAir, WAQI ----------
async function iqair(env) {
  if (!env.IQAIR_KEY) return null;
  const d = (await getJSON(`https://api.airvisual.com/v2/city?city=Bishkek&state=Bishkek&country=Kyrgyzstan&key=${env.IQAIR_KEY}`)).data;
  const p = d.current.pollution, w = d.current.weather;
  return { aqi: p.aqius, main: p.mainus, ts: p.ts, temp: w.tp, hum: w.hu, wind: w.ws };
}
async function waqi(env) {
  if (!env.WAQI_TOKEN) return null;
  const d = await getJSON(`https://api.waqi.info/map/bounds?latlng=42.70,74.35,43.00,74.85&networks=all&token=${env.WAQI_TOKEN}`);
  if (d.status !== 'ok') throw new Error('WAQI: ' + JSON.stringify(d).slice(0, 100));
  return d.data.map(s => ({ la: s.lat, lo: s.lon, aqi: s.aqi, name: s.station.name, ts: s.station.time, uid: s.uid }));
}
async function waqiCity(env, c) {
  const [la, lo] = CITIES[c];
  const m = await getJSON(`https://api.waqi.info/map/bounds?latlng=${la - .15},${lo - .2},${la + .15},${lo + .2}&token=${env.WAQI_TOKEN}`);
  const sts = (m.data || []).filter(s => /^\d+$/.test(String(s.aqi))).sort((a, b) => ((a.lat - la) ** 2 + (a.lon - lo) ** 2) - ((b.lat - la) ** 2 + (b.lon - lo) ** 2)).slice(0, 8);
  const vals = [], names = [];
  await Promise.all(sts.map(async s => {
    if (s.uid < 0) { vals.push(+s.aqi); names.push(s.station.name); return; } // народные датчики: индекс уже по PM2.5
    const d = await getJSON(`https://api.waqi.info/feed/@${s.uid}/?token=${env.WAQI_TOKEN}`).catch(() => null);
    const pm = d?.status === 'ok' ? d.data?.iaqi?.pm25?.v : null;
    if (pm != null) { vals.push(pm); names.push(s.station.name); }
  }));
  return { aqi: vals.length ? Math.round(median(vals)) : null, n: vals.length, station: names.slice(0, 3).join('; '), t: Date.now() };
}

// ---------- раз в сутки ----------
async function winters() {
  const today = new Date(), y0 = today.getUTCMonth() >= 8 ? today.getUTCFullYear() : today.getUTCFullYear() - 1, res = [];
  for (let y = 2022; y <= y0; y++) {
    const start = `${y}-12-01`, endD = new Date(Math.min(Date.UTC(y + 1, 1, 28), today.getTime())), end = endD.toISOString().slice(0, 10);
    if (start > today.toISOString().slice(0, 10)) continue;
    const d = (await getJSON(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${LAT}&longitude=${LON}&hourly=pm2_5&timezone=Asia%2FBishkek&start_date=${start}&end_date=${end}`)).hourly;
    const days = {};
    d.time.forEach((t, i) => { if (d.pm2_5[i] != null) (days[t.slice(0, 10)] ||= []).push(d.pm2_5[i]); });
    res.push({ label: `${y}/${String(y + 1).slice(2)}`, start, daily: Object.keys(days).sort().map(k => r1(mean(days[k]))) });
  }
  return res;
}
async function safecast() {
  const since = new Date(Date.now() - 730 * 864e5).toISOString().slice(0, 10);
  const d = await getJSON(`https://api.safecast.org/measurements.json?distance=30000&latitude=${LAT}&longitude=${LON}&captured_after=${since}&per_page=50`);
  return d.map(m => ({ v: m.value, u: m.unit, ts: m.captured_at, la: m.latitude, lo: m.longitude }));
}

// ---------- запуск по расписанию ----------
async function tick(env) {
  const now = Date.now(), min = new Date(now).getUTCMinutes();
  const st = (await env.KV.get('state', 'json')) || {};
  errors.length = 0;
  await safe('sensors', () => sampleSensors(st, now));
  const full = !st.slow || now - (st.slow.t || 0) > 25 * 6e4; // раз в ~30 минут
  if (full) {
    const [iq, wq] = await Promise.all([safe('iqair', () => iqair(env)), safe('waqi', () => waqi(env))]);
    st.slow = { t: now, iqair: iq ?? st.slow?.iqair ?? null, waqi: wq ?? st.slow?.waqi ?? null, iqair_ok: iq !== undefined };
    if (iq && iq.ts) { // почасовая история IQAir за сутки, без повторов одного и того же часа
      const t = Date.parse(iq.ts);
      st.iqh = (st.iqh || []).filter(x => x[0] !== t && now - x[0] < 25 * 36e5);
      st.iqh.push([t, iq.aqi]);
    }
  }
  if (env.WAQI_TOKEN) { // два города за раз, по кругу
    const names = Object.keys(CITIES), i = Math.floor(now / 3e5) % 5;
    st.cities ||= {};
    for (const c of names.slice(i * 2, i * 2 + 2)) { const v = await safe('waqi ' + c, () => waqiCity(env, c)); if (v) st.cities[c] = v; }
  }
  if (!st.daily || now - st.daily.t > 24 * 36e5) {
    const [w, s] = await Promise.all([safe('winters', winters), safe('safecast', safecast)]);
    st.daily = { t: now, winters: w ?? st.daily?.winters ?? null, safecast: s ?? st.daily?.safecast ?? null };
  }
  // устаревшие города (старше 3 часов) не показываем
  const cities = Object.fromEntries(Object.entries(st.cities || {}).map(([k, v]) => [k, now - v.t < 3 * 36e5 ? v : { aqi: null, n: 0, station: '' }]));
  const sens = sensorAverages(st, now);
  st.data = { t: new Date(now).toISOString().slice(0, 19) + '+00:00', src: 'cloudflare', sensors: sens.length ? sens : null,
    iqair: st.slow?.iqair ?? null, iqair_24h: iqair24(st, now), waqi: st.slow?.waqi ?? null, waqi_cities: Object.keys(cities).length ? cities : null,
    openaq: [], safecast: st.daily?.safecast ?? null, winters: st.daily?.winters ?? null, errors: [...errors] };
  await env.KV.put('state', JSON.stringify(st));
}

export default {
  async scheduled(ev, env, ctx) { await tick(env); },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=60' };
    if (url.pathname === '/tick') { // ручной запуск сбора, не чаще раза в 4 минуты
      const st = await env.KV.get('state', 'json');
      const age = st?.data ? Date.now() - Date.parse(st.data.t) : Infinity;
      if (age < 4 * 6e4) return new Response('Данные свежие, сбор не нужен', { headers: cors });
      await tick(env);
      return new Response('Сбор выполнен', { headers: cors });
    }
    if (url.pathname === '/data.json') {
      const cache = caches.default, key = new Request(url.origin + '/data.json');
      let r = await cache.match(key);
      if (r) return r;
      const st = await env.KV.get('state', 'json');
      if (!st?.data) return new Response('{"error":"нет данных"}', { status: 503, headers: { ...cors, 'Content-Type': 'application/json' } });
      r = new Response(JSON.stringify(st.data), { headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });
      ctx.waitUntil(cache.put(key, r.clone()));
      return r;
    }
    return new Response('Сборщик данных портала «Экология Бишкека». Данные: /data.json', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
};

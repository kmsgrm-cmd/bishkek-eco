// Сборщик данных портала «Экология Бишкека» на Cloudflare Workers.
// Каждые 10 минут: снимает показания дворовых датчиков и копит их сутки, чтобы считать средние за час и за сутки.
// Каждые 30 минут: IQAir, WAQI и посты Кыргызгидромета. Сравнение городов обновляется по два города за запуск (лимит подзапросов).
// Раз в сутки: история зим (CAMS) и Safecast. Всё, включая журнал прогноза, хранится одним ключом в KV
// (одна запись за запуск, около 150 в сутки), отдаётся по адресу /data.json.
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

// ---------- районы ----------
// Городская цифра считается по районам: сначала типичное значение в каждом районе, потом — между районами. Так район,
// где приборов много, не перевешивает остальные. Границы — те же, что на странице (osm.json, раз в сутки).
const inRing = (la, lo, r) => { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [a1, o1] = r[i], [a2, o2] = r[j]; if ((o1 > lo) !== (o2 > lo) && la < (a2 - a1) * (lo - o1) / (o2 - o1) + a1) c = !c; } return c; };
const districtOf = (st, la, lo) => { for (const d of st.fcin?.site?.districts || []) if (d.rings.some(g => inRing(la, lo, g))) return d.name; return null; };
// середина по районам; приборы вне районов (если границ нет — все) считаются отдельной группой
function byDistrict(st, items, inside = false) {
  const g = {};
  for (const x of items) { const d = districtOf(st, x.la, x.lo); if (d == null && inside && (st.fcin?.site?.districts || []).length) continue; (g[d ?? '—'] ||= []).push(x.v); }
  const m = Object.values(g).map(median).filter(v => v != null);
  return m.length ? median(m) : null;
}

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
  // Замеры берутся по порядку времени: если в ответе за последние минуты у датчика несколько замеров, записываются все новые
  // (при сборе раз в 10 минут иначе терялась бы часть замеров)
  const pmList = list.filter(s => PM_TYPES.includes(s.sensor.sensor_type.name)).sort((a, b) => a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0);
  for (const s of pmList) {
    const v = Object.fromEntries(s.sensordatavalues.map(x => [x.value_type, parseFloat(x.value)]));
    if (!(v.P2 >= 0 && v.P2 < 1000)) continue;
    const t = Date.parse(s.timestamp.replace(' ', 'T') + 'Z'), id = s.sensor.id;
    const b = buf[id] || (buf[id] = { la: +s.location.latitude, lo: +s.location.longitude, s: [] });
    if (b.s.length && b.s[b.s.length - 1][0] >= t) continue; // этот замер уже записан
    b.s.push([t, r1(v.P2), r1(v.P1), hum[s.location.latitude + ',' + s.location.longitude] ?? null]);
  }
  for (const id in buf) { buf[id].s = buf[id].s.filter(x => now - x[0] < 25 * 36e5); if (!buf[id].s.length) delete buf[id]; }
}

// Выбросы: замер в 5 с лишним раз выше середины за тот же час (и больше чем на 20 мкг/м³) — обычно мусор, а не смог.
const dropSpikes = v => { const m = median(v.filter(x => x != null)); return v.filter(x => x == null || !(m > 0 && x > 5 * m && x - m > 20)); };
// Завис: за 2 часа не меньше 8 одинаковых замеров. Целые малые числа (до 20) не в счёт: датчики, которые отдают целые
// значения, в чистом воздухе законно повторяют одно и то же число.
const isStuck = v => v.length >= 8 && v.every(x => x === v[0]) && (v[0] >= 20 || !Number.isInteger(v[0]));

// Суточное среднее считается как среднее почасовых средних: так перерывы в связи не перекашивают результат
// в сторону часов, когда датчик передавал чаще. Нужны данные хотя бы за 18 часов из 24.
function dayMean(h24, i) {
  const byH = {};
  for (const x of h24) if (x[i] != null) (byH[Math.floor(x[0] / 36e5)] ||= []).push(x[i]);
  const hm = Object.values(byH).map(v => mean(i === 3 ? v : dropSpikes(v)));
  return hm.length >= 18 ? r1(mean(hm)) : null;
}

function sensorAverages(st, now) {
  const out = [];
  for (const [id, b] of Object.entries(st.buf || {})) {
    const h1 = b.s.filter(x => now - x[0] < 36e5), h24 = b.s.filter(x => now - x[0] < 24 * 36e5);
    if (h1.length < 3) continue; // меньше трёх замеров за час — среднее ненадёжно
    const col = (a, i) => a.map(x => x[i]).filter(x => x != null);
    // Одиночные скачки (замер в 5 с лишним раз выше середины за час) в среднее не берём: это обычно мусор, а не смог.
    const m1 = median(col(h1, 1)), clean = h1.filter(x => x[1] == null || !(m1 > 0 && x[1] > 5 * m1 && x[1] - m1 > 20));
    // Зависший датчик (см. isStuck) или нулевой: целый час ровно 0.
    const h2 = col(b.s.filter(x => now - x[0] < 2 * 36e5), 1);
    const flag = isStuck(h2) ? 'stuck' : col(h1, 1).every(v => v === 0) ? 'zero' : null;
    const hrs = new Set(h24.filter(x => x[1] != null).map(x => Math.floor(x[0] / 36e5))).size;
    out.push({ id: +id, la: b.la, lo: b.lo, ts: scTs(h1[h1.length - 1][0]), pm25: r1(mean(col(clean, 1))), pm10: r1(mean(col(clean, 2))),
      hum: r1(mean(col(h1, 3))), n1: h1.length, spikes: h1.length - clean.length, flag, h24: hrs, pm25_24h: dayMean(h24, 1), hum_24h: dayMean(h24, 3) });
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

// ---------- почасовой прогноз смога ----------
// Прогноз на 24 часа: почасовой PM2.5 модели CAMS × поправка × типичный суточный ход.
// Поправка k — во сколько раз измерения за последние сутки выше модели (те же источники, что и главная цифра
// на странице: IQAir и медиана исправных дворовых датчиков), в пределах 1–6. Суточный ход — отношение измерений
// к модели по часам суток за две недели (profile.json), сглаженное по соседним часам. Без измерений прогноза нет:
// поправка по одному часу слишком шумная. Каждый час прогноз записывается в журнал и потом сравнивается с фактом;
// по этим сравнениям считается диапазон, в который факт попадает в 80% случаев.
const SITE = 'https://bishkek-eco.asia';
const aqiPM = c => { if (c == null || isNaN(c)) return null; c = Math.floor(c * 10) / 10; for (const [a, b, i, j] of BP) if (c <= b) return Math.round((j - i) / (b - a) * (c - a) + i); return 500; };
const cat = a => a <= 50 ? 0 : a <= 100 ? 1 : a <= 150 ? 2 : a <= 200 ? 3 : a <= 300 ? 4 : 5;
const HOUR = 36e5, LEADS = [1, 3, 6, 12, 24];
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

async function fcInputs(st, now) {
  const fi = st.fcin ||= {};
  const omq = 'latitude=42.87&longitude=74.59&timezone=GMT&past_days=1';
  const [c, h] = await Promise.all([
    safe('cams hourly', () => getJSON(`https://air-quality-api.open-meteo.com/v1/air-quality?${omq}&forecast_days=3&hourly=pm2_5`)),
    safe('city humidity', () => getJSON(`https://api.open-meteo.com/v1/forecast?${omq}&forecast_days=1&hourly=relative_humidity_2m`))]);
  const byT = (o, k) => Object.fromEntries(o.hourly.time.map((t, i) => [Date.parse(t + ':00Z'), o.hourly[k][i]]).filter(x => x[1] != null));
  if (c) fi.cams = { t: now, v: byT(c, 'pm2_5') };
  // суточные средние датчиков из запасного канала (GitHub): у сборщика их ещё нет у датчиков с перерывами в связи
  const gh = await safe('github data', () => getJSON('https://raw.githubusercontent.com/kmsgrm-cmd/bishkek-eco/data/data.json'));
  if (gh?.t && now - Date.parse(gh.t) < 2 * HOUR) fi.gh24 = { t: now, s: Object.fromEntries((gh.sensors || []).filter(x => x.pm25_24h != null).map(x => [x.id, [x.pm25_24h, x.hum_24h ?? null]])) };
  if (h) fi.rh = { t: now, v: byT(h, 'relative_humidity_2m') };
  if (!fi.site || now - fi.site.t > 6 * HOUR) { // список неисправных датчиков и суточный ход обновляются раз в сутки
    const [m, p, o] = await Promise.all([safe('model.json', () => getJSON(SITE + '/model.json')), safe('profile.json', () => getJSON(SITE + '/profile.json')), safe('osm.json', () => getJSON(SITE + '/osm.json'))]);
    fi.site = { t: now, bad: m?.bad_sensors ?? fi.site?.bad ?? {}, prof: p ?? fi.site?.prof ?? null, districts: o?.districts ?? fi.site?.districts ?? [] };
  }
}

// во сколько раз измерения в этот час суток обычно отличаются от модели, относительно среднего за сутки
function shape(prof) {
  const r = [...Array(24)].map((_, h) => prof?.measured?.[h] != null && prof?.model?.[h] > 0 ? prof.measured[h] / prof.model[h] : null);
  const sm = r.map((_, h) => { const w = [-1, 0, 1].map(d => r[(h + d + 24) % 24]).filter(x => x != null); return w.length ? mean(w) : null; });
  const ok = sm.filter(x => x != null); if (ok.length < 18) return Array(24).fill(1);
  const m = mean(ok); return sm.map(x => x == null ? 1 : Math.min(2, Math.max(0.5, x / m)));
}

// фактическое значение за час [t, t+1ч): как главная цифра — медиана IQAir и медианы исправных датчиков
function actual(st, t) {
  const p = actualParts(st, t), src = [p.sens, p.iq].filter(x => x != null);
  return src.length ? r1(median(src)) : null;
}
function actualParts(st, t) {
  const fi = st.fcin || {}, bad = fi.site?.bad || {}, rh = fi.rh?.v?.[t], vals = [];
  for (const [id, b] of Object.entries(st.buf || {})) {
    if (bad[id] != null) continue;
    const x = b.s.filter(z => z[0] >= t && z[0] < t + HOUR); if (x.length < 3) continue;
    const hm = mean(x.map(z => z[3]).filter(z => z != null)), hum = hm ?? rh;
    if (hum != null && hum > 85) continue;
    const v = x.map(z => z[1]).filter(z => z != null);
    if (isStuck(b.s.filter(z => z[0] >= t - HOUR && z[0] < t + HOUR).map(z => z[1]).filter(z => z != null)) || v.every(z => z === 0)) continue; // завис или ноль
    vals.push({ la: b.la, lo: b.lo, v: mean(dropSpikes(v)) });
  }
  const iq = (st.iqh || []).find(z => z[0] === t);
  return { sens: vals.length ? byDistrict(st, vals) : null, iq: iq ? pmAqi(iq[1]) : null };
}

function forecast(st, sens, now) {
  const fi = st.fcin || {}, H = Math.floor(now / HOUR) * HOUR;
  const cams = fi.cams && now - fi.cams.t < 3 * HOUR ? fi.cams.v : null; if (!cams) return null;
  const bad = fi.site?.bad || {}, rh = fi.rh?.v || {};
  const rhs = [...Array(24)].map((_, i) => rh[H - i * HOUR]).filter(x => x != null), rh24 = rhs.length >= 18 ? mean(rhs) : null;
  // суточные средние: свои, а где их нет — из запасного канала (как и на странице)
  const g = fi.gh24 && now - fi.gh24.t < 2 * HOUR ? fi.gh24.s : {}, all = {};
  for (const [id, v] of Object.entries(g)) all[id] = { p: v[0], h: v[1] };
  for (const s of sens || []) if (s.pm25_24h != null) all[s.id] = { p: s.pm25_24h, h: s.hum_24h };
  const s24 = Object.entries(all).filter(([id, v]) => bad[String(id)] == null && !((v.h ?? rh24 ?? 0) > 85)).map(([, v]) => v.p);
  const sens24 = s24.length >= 2 ? median(s24) : null, iq = iqair24(st, now), iq24 = iq ? iq.pm : null;
  // Пока IQAir работает, но его суточное среднее ещё не набралось (нужно 12 часов), поправка держалась бы на одних датчиках,
  // а их сутки бывают перекошены тяжёлой ночью. Такой прогноз не показываем: ждём обоих источников.
  if (iq24 == null && st.slow?.iqair && st.slow.iqair_ok !== false) return { made: new Date(H).toISOString().slice(0, 13) + ':00Z', wait: 'iqair24', n_iq: (st.iqh || []).filter(x => now - x[0] < 24 * HOUR).length, hours: [] };
  const meas = median([sens24, iq24].filter(x => x != null));
  const c24 = [...Array(24)].map((_, i) => cams[H - i * HOUR]).filter(x => x != null), cams24 = c24.length >= 18 ? mean(c24) : null;
  if (meas == null || !(cams24 > 0)) return null;
  const k = Math.min(6, Math.max(1, meas / cams24)), f = shape(fi.site?.prof);
  // диапазон: по журналу, когда в нём не меньше двух суток сравнений, иначе в полтора раза в обе стороны
  // Ошибка растёт с дальностью прогноза, поэтому пределы считаются отдельно для каждой дальности (1, 3, 6, 12, 24 часа),
  // если по ней в журнале не меньше 30 сравнений, иначе — по всем вместе.
  const evAll = (st.fclogEval || []).filter(e => e.a > 0 && e.pm > 0), ev = evAll.map(e => e.a / e.pm);
  const lo = ev.length >= 48 ? Math.min(0.9, q(ev, 0.1)) : 1 / 1.5, hi = ev.length >= 48 ? Math.max(1.1, q(ev, 0.9)) : 1.5;
  const band = {};
  for (const l of LEADS) { const e = evAll.filter(x => x.l === l).map(x => x.a / x.pm); band[l] = e.length >= 30 ? [Math.min(0.9, q(e, 0.1)), Math.max(1.1, q(e, 0.9))] : [lo, hi]; }
  const bandFor = i => band[LEADS.find(l => i <= l) ?? 24];
  // Привязка к нынешним измерениям: во сколько раз факт за последний полный час отличается от расчёта на тот же час.
  // Это отличие учитывается полностью для ближайших часов и постепенно сходит на нет (вдвое примерно за 4 часа),
  // чтобы прогноз на следующий час не расходился с тем, что показывают приборы сейчас.
  // Проверка на архиве 01.11–13.12.2026 (43 дня, см. заметку «Модель прогноза»): один расчёт CAMS × k на 12–24 часа
  // вперёд ошибается не меньше, чем простой уровень последних суток с поправкой на время суток, а на ближайшие часы
  // точнее всего «как сейчас». Поэтому прогноз — смесь трёх оценок:
  //  · «как сейчас»: последний измеренный час с поправкой на суточный ход (вес exp(−часы/4): через час 0,78, через 6 — 0,22);
  //  · CAMS × k с суточной поправкой, привязанный к последнему часу (привязка сходит на нет за ~12 часов);
  //  · уровень последних суток (meas) × обычный суточный ход замеров.
  // Две последние берутся поровну. На архиве смесь точнее прежнего способа примерно на 8 % на всех дальностях.
  const lh = t => (new Date(t).getUTCHours() + 6) % 24, base = t => cams[t] != null ? cams[t] * k * f[lh(t)] : null;
  const pmP = fi.site?.prof?.measured, pOK = Array.isArray(pmP) && pmP.filter(x => x > 0).length >= 18;
  const pAvg = pOK ? mean(pmP.filter(x => x > 0)) : null, dh = h => pOK && pmP[h] > 0 ? pmP[h] / pAvg : 1;
  let r0 = 1, ta = H, a0 = null;
  for (const i of [1, 2]) { const t = H - i * HOUR, a = actual(st, t), b = base(t); if (a != null && b > 0) { r0 = Math.min(10, Math.max(0.1, a / b)); ta = t; a0 = a; break; } }
  const hours = [];
  for (let i = 1; i <= 24; i++) {
    const t = H + i * HOUR, b = base(t); if (b == null) continue;
    const mCams = b * r0 ** Math.exp(-(t - ta) / HOUR / 12), mDay = meas * dh(lh(t));
    const wNow = a0 != null ? Math.exp(-i / 4) : 0, mNow = a0 != null ? a0 * dh(lh(t)) / dh(lh(ta)) : 0;
    const pm = wNow * mNow + (1 - wNow) * (mCams + mDay) / 2;
    const [bl, bh] = bandFor(i);
    hours.push({ t: new Date(t).toISOString().slice(0, 13) + ':00Z', pm: r1(pm), lo: r1(pm * bl), hi: r1(pm * bh) });
  }
  return { made: new Date(H).toISOString().slice(0, 13) + ':00Z', k: r1(k), basis: { iq24, sens24: r1(sens24), nsens: s24.length, cams24: r1(cams24), now_ratio: Math.round(r0 * 100) / 100 },
    range: { lo: Math.round(lo * 100) / 100, hi: Math.round(hi * 100) / 100, from_log: ev.length >= 48 }, method: 'blend', hours };
}

// журнал: раз в час записываем прогноз на 1, 3, 6, 12 и 24 часа вперёд и факт за прошедший час
function logForecast(st, log, fc, now) {
  const H = Math.floor(now / HOUR) * HOUR;
  log.e ||= []; log.act ||= {};
  if (log.made !== H && fc) {
    log.made = H;
    for (const l of LEADS) { const h = fc.hours.find(x => Date.parse(x.t) === H + l * HOUR); if (h) log.e.push({ t: H + l * HOUR, l, pm: h.pm, lo: h.lo, hi: h.hi }); }
  }
  for (let i = 1; i <= 2; i++) { const t = H - i * HOUR; if (log.act[t] == null) { const a = actual(st, t); if (a != null) log.act[t] = a; } }
  const old = now - 31 * 24 * HOUR;
  log.e = log.e.filter(e => e.t > old); for (const t in log.act) if (+t < old) delete log.act[t];
  const done = log.e.filter(e => log.act[e.t] != null).map(e => ({ ...e, a: log.act[e.t] }));
  st.fclogEval = done.slice(-24 * 14 * LEADS.length).map(e => ({ pm: e.pm, a: e.a, l: e.l }));
  const acc = {};
  for (const l of LEADS) {
    const d = done.filter(e => e.l === l); if (!d.length) continue;
    acc[l] = { n: d.length, mae: Math.round(mean(d.map(e => Math.abs(aqiPM(e.pm) - aqiPM(e.a))))),
      hit: Math.round(100 * d.filter(e => cat(aqiPM(e.pm)) === cat(aqiPM(e.a))).length / d.length),
      cover: Math.round(100 * d.filter(e => e.a >= e.lo && e.a <= e.hi).length / d.length) };
  }
  return { acc, done };
}

// ---------- Кыргызгидромет: индикативные посты (автоматические датчики) ----------
// Открытый файл, который загружает страница meteo.kg/ru/air-quality. Время в нём местное (UTC+6), без пояса.
// Берём только PM2.5: поле aqi не соответствует PM2.5 даже по шкале самого Кыргызгидромета, а PM10 почти равен PM2.5.
// Посты, которые молчат больше 3 часов (в файле есть и такие, что молчат с января), не берём.
async function kgm(now) {
  const d = await getJSON('https://www.meteo.kg/ru/air-quality-data.json');
  if (!Array.isArray(d)) throw new Error('Кыргызгидромет: неожиданный формат');
  return d.map(x => ({ id: x.id, name: String(x.name || '').replace(/\s+/g, ' ').trim(), la: +x.lat, lo: +x.long,
    pm25: x.pm25 === '' || x.pm25 == null ? NaN : parseFloat(x.pm25), t: Date.parse(String(x.measurementDate).replace(' ', 'T') + '+06:00') }))
    .filter(x => x.pm25 >= 0 && x.pm25 < 1000 && x.la && x.lo && now - x.t < 3 * HOUR && x.t - now < HOUR)
    .map(x => ({ id: x.id, name: x.name, la: x.la, lo: x.lo, pm25: r1(x.pm25), ts: new Date(x.t).toISOString() }));
}

// Сверка постов с другими приборами. Посты присылают по одному замеру в час (около :59), поэтому для каждого часа
// запоминаем середину по постам, а когда час закончился, сравниваем её с «фактом» за тот же час — так же, как считается
// главная цифра: середина между IQAir и исправными дворовыми датчиками, без часов с туманом. Журнал хранится 30 дней.
// Строка журнала: [час, посты, число постов, факт, влажность в городе, дворовые датчики, IQAir].
function kgCompare(st, now) {
  const k = (st.slow?.kgm || []).filter(x => now - Date.parse(x.ts) < 3 * HOUR);
  st.kgh ||= {};
  if (k.length) { const t = Math.floor(Math.max(...k.map(x => Date.parse(x.ts))) / HOUR) * HOUR, v = byDistrict(st, k.map(x => ({ la: x.la, lo: x.lo, v: x.pm25 })), true); if (v != null) st.kgh[t] = [r1(v), k.length]; }
  if (st.kgcmp?.length && st.kgcmp[0].length < 7) st.kgcmp = []; // старый формат первых часов
  st.kgcmp ||= [];
  for (const ts of Object.keys(st.kgh)) {
    const t = +ts;
    if (t + HOUR > now - 5 * 6e4) continue; // час ещё не закончился
    if (!st.kgcmp.some(x => x[0] === t)) {
      const p = actualParts(st, t), src = [p.sens, p.iq].filter(x => x != null), ref = src.length ? r1(median(src)) : null;
      if (ref != null || now - t > 3 * HOUR) st.kgcmp.push([t, st.kgh[t][0], st.kgh[t][1], ref, st.fcin?.rh?.v?.[t] ?? null, p.sens == null ? null : r1(p.sens), p.iq == null ? null : r1(p.iq)]);
      else continue;
    }
    delete st.kgh[t];
  }
  st.kgcmp = st.kgcmp.filter(x => now - x[0] < 30 * 24 * HOUR).sort((a, b) => a[0] - b[0]);
}

// Во сколько раз посты показывают больше (или меньше) других приборов: середина отношений за последние 7 дней.
// Берутся только часы без тумана (влажность до 85%) и не почти чистые (от 5 мкг/м³ у обоих: при чистом воздухе отношение
// случайно скачет). Нужно не меньше 3 часов. Если отношение вышло за пределы от 1/4 до 4, посты считаются ненадёжными.
function kgCoef(st, now) {
  const r = (st.kgcmp || []).filter(x => now - x[0] < 7 * 24 * HOUR && x[3] != null && x[3] >= 5 && x[1] >= 5 && (x[4] == null || x[4] <= 85));
  if (r.length < 3) return { k: null, n: r.length, why: 'мало часов для сверки' };
  // Сверка по нескольким дневным часам ничего не говорит о том, как посты ведут себя в смог: 13.12 первые три часа дали
  // делитель 3,4, а уже к вечеру посты с ним занижали смог почти вдвое. Поэтому посты входят в расчёт, только когда
  // сверка покрывает хотя бы сутки и и чистые часы, и смог (уровни различаются втрое и больше).
  const refs = r.map(x => x[3]), lo = Math.min(...refs), hi = Math.max(...refs), span = { lo: r1(lo), hi: r1(hi) };
  if (r.length < 24) return { k: null, n: r.length, ...span, why: 'мало часов для сверки' };
  if (hi / lo < 3) return { k: null, n: r.length, ...span, why: 'уровни смога пока почти одинаковые' };
  const k = median(r.map(x => x[1] / x[3]));
  if (!(k >= 0.25 && k <= 4)) return { k: null, n: r.length, raw: Math.round(k * 100) / 100, why: 'посты слишком сильно расходятся с другими приборами' };
  // ln(посты) = a + b·ln(факт): если посты плохо повторяют изменения смога по другим приборам, им нельзя верить ни с каким
  // делителем; при b заметно не равном 1 одного делителя мало — пересчёт идёт по этой формуле.
  const X = r.map(x => Math.log(x[3])), Y = r.map(x => Math.log(x[1])), mx = mean(X), my = mean(Y);
  const b = X.reduce((s, x, i) => s + (x - mx) * (Y[i] - my), 0) / X.reduce((s, x) => s + (x - mx) ** 2, 0), a = my - b * mx;
  const res = Y.map((y, i) => y - a - b * X[i]), r2 = 1 - res.reduce((s, e) => s + e * e, 0) / Y.reduce((s, y) => s + (y - my) ** 2, 0);
  const fit = { a: Math.round(a * 1000) / 1000, b: Math.round(b * 1000) / 1000, r2: Math.round(r2 * 100) / 100, ...span };
  if (!(r2 >= 0.5 && b >= 0.5 && b <= 2)) return { k: null, n: r.length, fit, why: 'посты плохо повторяют изменения смога' };
  // насколько сами IQAir и дворовые датчики согласны между собой в те же часы: без эталонного прибора это единственная
  // проверка, что шкала, к которой приводятся посты, не выдумана
  const both = r.filter(x => x[5] > 0 && x[6] > 0), agree = both.length >= 3 ? Math.round(median(both.map(x => x[5] / x[6])) * 100) / 100 : null;
  const out = { k: Math.round(k * 100) / 100, n: r.length, from: new Date(r[0][0]).toISOString().slice(0, 13) + ':00Z', agree, fit };
  if (b < 0.85 || b > 1.15) out.mode = 'level';
  return out;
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
    const [iq, wq, kg] = await Promise.all([safe('iqair', () => iqair(env)), safe('waqi', () => waqi(env)), safe('kyrgyzhydromet', () => kgm(now))]);
    st.slow = { t: now, iqair: iq ?? st.slow?.iqair ?? null, waqi: wq ?? st.slow?.waqi ?? null, iqair_ok: iq !== undefined, kgm: kg ?? st.slow?.kgm ?? null };
    if (iq && iq.ts) { // почасовая история IQAir за сутки, без повторов одного и того же часа
      const t = Date.parse(iq.ts);
      st.iqh = (st.iqh || []).filter(x => x[0] !== t && now - x[0] < 25 * 36e5);
      st.iqh.push([t, iq.aqi]);
    }
  }
  if (full || !st.fcin?.cams) await safe('forecast inputs', () => fcInputs(st, now));
  if (env.WAQI_TOKEN) { // два города за раз, по кругу
    const names = Object.keys(CITIES), i = Math.floor(now / 6e5) % 5; // номер 10-минутного запуска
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
  await safe('kyrgyzhydromet compare', () => kgCompare(st, now));
  const fc = (await safe('forecast', () => forecast(st, sens, now))) ?? null;
  // Журнал прогноза хранится внутри state: одна запись в KV за запуск вместо двух (на бесплатном тарифе 1000 записей в сутки).
  // Старый отдельный ключ fclog читается один раз, чтобы перенести накопленный журнал.
  if (!st.fclog) st.fclog = (await env.KV.get('fclog', 'json')) || {};
  const ev = (await safe('forecast log', () => logForecast(st, st.fclog, fc, now))) || { acc: {} };
  if (fc) fc.acc = ev.acc;
  st.data = { t: new Date(now).toISOString().slice(0, 19) + '+00:00', src: 'cloudflare', sensors: sens.length ? sens : null,
    iqair: st.slow?.iqair ?? null, iqair_24h: iqair24(st, now), waqi: st.slow?.waqi ?? null, waqi_cities: Object.keys(cities).length ? cities : null,
    fc_hourly: fc, openaq: [], kgm: (st.slow?.kgm || []).filter(x => now - Date.parse(x.ts) < 3 * HOUR), kgk: kgCoef(st, now), safecast: st.daily?.safecast ?? null, winters: st.daily?.winters ?? null, errors: [...errors] };
  await env.KV.put('state', JSON.stringify(st));
}

export default {
  async scheduled(ev, env, ctx) { await tick(env); },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=60' };
    if (url.pathname === '/tick') { // ручной запуск сбора: только с секретным ключом TICK_KEY и не чаще раза в 4 минуты
      // без ключа адрес открыт всем, а каждый запуск — запись в KV (на бесплатном тарифе их 1000 в сутки)
      if (!env.TICK_KEY || url.searchParams.get('key') !== env.TICK_KEY) return new Response('Ручной запуск отключён', { status: 403, headers: cors });
      const st = await env.KV.get('state', 'json');
      const age = st?.data ? Date.now() - Date.parse(st.data.t) : Infinity;
      if (age < 4 * 6e4) return new Response('Данные свежие, сбор не нужен', { headers: cors });
      await tick(env);
      return new Response('Сбор выполнен', { headers: cors });
    }
    if (url.pathname === '/forecast_log.json') { // журнал почасового прогноза: прогноз против факта
      const st = (await env.KV.get('state', 'json')) || {};
      const log = st.fclog || (await env.KV.get('fclog', 'json')) || {};
      const rows = (log.e || []).map(e => ({ t: new Date(e.t).toISOString().slice(0, 13) + ':00Z', lead: e.l, pm: e.pm, lo: e.lo, hi: e.hi, fact: log.act?.[e.t] ?? null }));
      return new Response(JSON.stringify({ rows }), { headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });
    }
    if (url.pathname === '/kg_compare.json') { // посты Кыргызгидромета против дворовых датчиков и IQAir, по часам
      const st = (await env.KV.get('state', 'json')) || {};
      const rows = (st.kgcmp || []).map(([t, kg, n, ref, rh, sens, iq]) => ({ t: new Date(t).toISOString().slice(0, 13) + ':00Z', kg, n, ref, rh, sens, iq, ratio: ref > 0 ? Math.round(kg / ref * 100) / 100 : null }));
      return new Response(JSON.stringify({ coef: kgCoef(st, Date.now()), rows }), { headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });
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

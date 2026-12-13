// Синтетические данные для проверки текстов страницы: любой час суток, любой уровень смога, сбои источников.
// Всё, что страница запрашивает из сети, подменяется этими ответами; время в браузере подменяется тоже.
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const PROF = JSON.parse(fs.readFileSync(path.join(ROOT, 'profile.json'), 'utf8'));
const MODEL = JSON.parse(fs.readFileSync(path.join(ROOT, 'model.json'), 'utf8'));
export const OSM = fs.readFileSync(path.join(ROOT, 'osm.json'), 'utf8');

const H = 36e5, DAY = 24 * H;
const BP = [[0, 9, 0, 50], [9.1, 35.4, 51, 100], [35.5, 55.4, 101, 150], [55.5, 125.4, 151, 200], [125.5, 225.4, 201, 300], [225.5, 325.4, 301, 500]];
export const aqiPM = c => { c = Math.floor(c * 10) / 10; for (const [a, b, i, j] of BP) if (c <= b) return Math.round((j - i) / (b - a) * (c - a) + i); return 500; };
export const pmAqi = x => { for (const [a, b, i, j] of BP) if (x <= j) return a + (x - i) * (b - a) / (j - i); return 325; };
const r1 = x => Math.round(x * 10) / 10;
const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
// местное время Бишкека (UTC+6) в формате Open-Meteo: «2026-12-15T16:00»
const loc = ms => new Date(ms + 6 * H).toISOString().slice(0, 16);
const locDay = ms => loc(ms).slice(0, 10);
const scTs = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

// День проверки — обычный декабрьский вторник; восход 08:05, закат 17:25 (как в Бишкеке в середине декабря)
export const DATE = '2026-12-15';

/**
 * o.hour, o.minute — местное время; o.aqi — индекс по приборам сейчас;
 * o.iq — индекс IQAir (по умолчанию как у датчиков; null — IQAir молчит);
 * o.sensors — false: датчиков нет; o.fch — 'ok' | 'none' | 'wait' | 'stale' (почасовой прогноз сборщика);
 * o.ext — false: сборщик не ответил вовсе; o.iq24 — false: суточного IQAir ещё нет; o.weather — 'calm' | 'windy';
 * o.cams — множитель занижения CAMS (по умолчанию 3); o.kg — false: постов Кыргызгидромета нет; o.kgk — во сколько раз посты завышают (null — ещё не сверены); o.kgnow — сбой: посты сейчас расходятся ещё во столько раз; o.kgagree — отношение датчиков к IQAir в журнале сверки; o.kglvl — {a, b}: расхождение постов зависит от уровня; o.stuck — один датчик завис; o.edge — есть датчики у порога; o.rh — влажность в городе, %; o.oaq — в OpenAQ есть недорогой датчик AirGradient; o.kgk 'flat' / 'bad' — сверка постов не готова: уровни одинаковые / посты не повторяют смог.
 */
export function scenario(o) {
  const hour = o.hour, minute = o.minute ?? 37;
  const now = Date.parse(`${DATE}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+06:00`);
  const curH = hour, P = PROF.measured, Mo = PROF.model;
  // «сейчас» по приборам — как главная цифра: медиана IQAir и медианы датчиков
  const iqA = o.iq === undefined ? o.aqi : o.iq, srcA = [o.sensors === false ? null : o.aqi, iqA].filter(x => x != null);
  const pmNow = pmAqi(srcA.length ? srcA.reduce((a, b) => a + b, 0) / srcA.length : o.aqi), pmSens = pmAqi(o.aqi);
  // «правда»: замеры меняются за сутки по профилю profile.json; расчёт CAMS занижен в o.cams раз и с другой формой
  const meas = ms => pmNow * P[+loc(ms).slice(11, 13)] / P[curH];
  const camsK = o.cams ?? 3, measDayMean = pmNow * mean(P) / P[curH];
  const cams = ms => measDayMean / camsK * Mo[+loc(ms).slice(11, 13)] / mean(Mo);
  const day0 = Date.parse(`${DATE}T00:00:00+06:00`);
  const calm = (o.weather ?? 'calm') === 'calm';

  // прогноз погоды Open-Meteo: 7 дней назад и 7 вперёд
  const fcT = [], hourly = { time: fcT, temperature_2m: [], relative_humidity_2m: [], wind_speed_10m: [], boundary_layer_height: [], precipitation: [] };
  for (let t = day0 - 7 * DAY; t < day0 + 7 * DAY; t += H) {
    const lh = +loc(t).slice(11, 13), dayish = lh >= 10 && lh <= 16;
    fcT.push(loc(t)); hourly.temperature_2m.push(dayish ? 2 : -4); hourly.relative_humidity_2m.push(o.rh ?? 65);
    hourly.wind_speed_10m.push(calm ? (dayish ? 1.6 : 0.7) : 4.5); hourly.boundary_layer_height.push(calm ? (dayish ? 450 : 90) : 900);
    hourly.precipitation.push(0);
  }
  const dTime = [...Array(14)].map((_, i) => locDay(day0 + (i - 7) * DAY));
  const fc = {
    current: { time: loc(now).slice(0, 14) + '15', temperature_2m: -1.2, relative_humidity_2m: o.rh ?? 65, apparent_temperature: -4, precipitation: 0, weather_code: 0, wind_speed_10m: hourly.wind_speed_10m[fcT.indexOf(loc(Math.floor(now / H) * H))], wind_direction_10m: 180, surface_pressure: 917, cloud_cover: 10 },
    hourly,
    daily: { time: dTime, weather_code: dTime.map(() => 1), temperature_2m_max: dTime.map(() => 3), temperature_2m_min: dTime.map(() => -6), precipitation_sum: dTime.map(() => 0), uv_index_max: dTime.map(() => 1.2), sunrise: dTime.map(d => d + 'T08:05'), sunset: dTime.map(d => d + 'T17:25') },
  };
  // расчёт загрязнения CAMS: 7 дней назад и 4 вперёд
  const aqT = [], aqPm = [], aqPm10 = [];
  for (let t = day0 - 7 * DAY; t < day0 + 4 * DAY; t += H) { aqT.push(loc(t)); aqPm.push(r1(cams(t))); aqPm10.push(r1(cams(t) * 1.2)); }
  const hNow = Math.floor(now / H) * H, camsNow = cams(hNow);
  const aq = { current: { time: loc(hNow), us_aqi: aqiPM(camsNow), european_aqi: 40, pm2_5: r1(camsNow), pm10: r1(camsNow * 1.2), nitrogen_dioxide: 20, sulphur_dioxide: 12, ozone: 50, carbon_monoxide: 900, dust: 2, uv_index: 0 }, hourly: { time: aqT, pm2_5: aqPm, pm10: aqPm10 } };

  // сборщик данных
  const sens = o.sensors === false ? [] : [[34313, .72], [52798, .9], [76617, 1], [83895, 1.08], [100460, 1.3], [35745, 7]].map(([id, f], i) => ({
    id, la: 42.84 + i * 0.01, lo: 74.56 + i * 0.012, ts: scTs(now - 4 * 60e3), pm25: r1(pmSens * f), pm10: r1(pmSens * f * 1.3),
    flag: o.stuck && i === 1 ? 'stuck' : null, hum: i % 2 ? 60 : null, pm25_24h: r1(pmSens * mean(P) / P[curH] * f), hum_24h: i % 2 ? 62 : null,
  }));
  const iqAqi = o.iq === undefined ? o.aqi : o.iq;
  const iqPm24 = iqAqi == null ? null : pmAqi(iqAqi) * mean(P) / P[curH];
  let fch = null;
  const fchMode = o.fch ?? 'ok';
  if (fchMode === 'wait') fch = { made: new Date(hNow).toISOString().slice(0, 13) + ':00Z', wait: 'iqair24', n_iq: 7, hours: [] };
  else if (fchMode === 'ok' || fchMode === 'stale') {
    const made = fchMode === 'stale' ? hNow - 5 * H : hNow, hours = [];
    for (let i = 1; i <= 24; i++) { const t = made + i * H, pm = meas(t); hours.push({ t: new Date(t).toISOString().slice(0, 13) + ':00Z', pm: r1(pm), lo: r1(pm / 1.5), hi: r1(pm * 1.5) }); }
    fch = { made: new Date(made).toISOString().slice(0, 13) + ':00Z', k: r1(camsK), basis: { iq24: iqPm24 == null ? null : r1(iqPm24), sens24: r1(measDayMean), nsens: 5, cams24: r1(measDayMean / camsK), now_ratio: 1 }, range: { lo: .67, hi: 1.5, from_log: false }, method: o.fcold ? undefined : 'blend', hours, acc: { 6: { n: 40, mae: 14, hit: 71, cover: 78 }, 24: { n: 30, mae: 22, hit: 55, cover: 70 } } };
  }
  const iqTs = new Date(now - 20 * 60e3).toISOString();
  // посты Кыргызгидромета: типичное значение — как у дворовых датчиков, чтобы главная цифра считалась так же, как в модели выше
  // (при расхождении IQAir с датчиками посты не добавляются: тогда середина трёх источников не совпала бы с этой моделью); o.kg = false — постов нет
  const KG_POSTS = [['7-мкрн, д. 5/1 (ПНЗ-5)', 42.831051, 74.61693, .85], ['ул. Жукеева-Пудовкина/ ул. Джантошева', 42.844986, 74.615809, .95],
    ['ж/м. Ынтымак, ул. Боз-Болток/ ул. Орто', 42.813876, 74.571395, 1], ['ж/м. Кок-Жар, ул. Кок-Жар/ ул. Конорчок, 48', 42.845432, 74.637456, 1],
    ['ул. Киевская, 63 (Министерство экономики)', 42.874614, 74.608614, 1.05], ['ул. Аула/ул. Элебесова (ПНЗ-7)', 42.930549, 74.61403, 1.15]];
  const kgOn = o.kg !== false && (o.iq === undefined || o.iq === null);
  // o.kgk — во сколько раз посты завышают (по умолчанию 1); null — посты ещё не сверены (мало часов)
  const kgK = o.kgk === undefined ? 1 : o.kgk;
  const kgm = kgOn ? KG_POSTS.map(([name, la, lo, f], i) => ({ id: 300 + i, name, la, lo, pm25: r1((o.kglvl ? Math.exp(o.kglvl.a + o.kglvl.b * Math.log(pmSens * f)) : pmSens * f * (kgK ?? 3)) * (o.kgnow ?? 1)), ts: new Date(now - 25 * 60e3).toISOString() })) : [];
  const kgk = kgOn ? (kgK == null ? { k: null, n: 5, lo: 7.2, hi: 13.2, why: 'мало часов для сверки' } : kgK === 'flat' ? { k: null, n: 40, lo: 12, hi: 30, why: 'уровни смога пока почти одинаковые' } : kgK === 'bad' ? { k: null, n: 60, fit: { a: 2, b: .3, r2: .2, lo: 5, hi: 120 }, why: 'посты плохо повторяют изменения смога' } : { k: kgK, n: 30, from: new Date(now - 2 * DAY).toISOString().slice(0, 13) + ':00Z', agree: o.kgagree ?? 1.05, ...(o.kglvl ? { mode: 'level', fit: { ...o.kglvl, r2: .8, lo: 5, hi: 150 } } : {}) }) : null;
  const ext = o.ext === false ? null : {
    t: new Date(now - 3 * 60e3).toISOString().slice(0, 19) + '+00:00', src: 'cloudflare',
    sensors: sens.length ? sens : null,
    iqair: iqAqi == null ? null : { aqi: iqAqi, ts: iqTs, stations: ['Swiss Embassy in Bishkek'] },
    iqair_24h: iqAqi == null || o.iq24 === false ? null : { pm: r1(iqPm24), n: 22 },
    waqi: [], waqi_cities: { almaty: { aqi: 120, n: 3, station: 'Zhandosov, Almaty, Kazakhstan (Жандосова); Al-Farabi, Almaty, Kazakhstan; Tole Bi, Almaty, Kazakhstan' } },
    fc_hourly: fch, openaq: o.oaq ? [{ id: 6552561, name: '1000 Melochey Bishkek', prov: 'AirGradient', la: 42.87786, lo: 74.62213, v: { pm25: { v: r1(pmSens * 1.6), u: 'µg/m³', ts: new Date(now - 30 * 60e3).toISOString() } } }] : [], kgm, kgk, safecast: [], winters: [
      { label: '2024/25', daily: [...Array(90)].map((_, i) => 30 + (i % 7) * 3) },
      { label: '2025/26', daily: [...Array(90)].map((_, i) => 28 + (i % 5) * 4) },
      { label: '2026/27', daily: [...Array(15)].map((_, i) => 32 + (i % 4) * 5) }],
  };
  // o.edge — датчики у порога: 100460 (самый высокий в сценарии) вдвое с лишним выше соседей, 34313 (самый низкий) вдвое ниже
  const model = { ...MODEL, date: DATE, k_recent: { k: 3.4, days: ['2026-12-12', '2026-12-13', '2026-12-14'] }, sensor_ratio: o.edge ? { '100460': 2.76, '83895': o.edge === 2 ? 2.2 : 1.1, '34313': 0.42, '52798': 0.9 } : { '52798': 0.9 } };
  const prof = { ...PROF, date: DATE };
  const cities = [[42.87, 74.59], [43.24, 76.89], [41.31, 69.28], [38.56, 68.79], [51.17, 71.45], [55.76, 37.62], [47.89, 106.91], [39.9, 116.4], [28.61, 77.21], [41.01, 28.98], [52.52, 13.4]]
    .map((c, i) => ({ latitude: c[0], longitude: c[1], current: { us_aqi: i === 0 ? aqiPM(camsNow) : 40 + i * 9, pm2_5: 10 + i } }));
  const fl = { daily: { time: [...Array(21)].map((_, i) => locDay(day0 + (i - 14) * DAY)), river_discharge: [...Array(21)].map((_, i) => 5 + (i % 3)) } };
  const quakes = { features: [{ properties: { mag: 3.4, place: '40 km SSE of Tokmok, Kyrgyzstan', time: now - 3 * DAY, url: 'https://earthquake.usgs.gov/earthquakes/eventpage/test1' }, geometry: { coordinates: [75.3, 42.5, 10] } }] };
  return { now, fc, aq, ext, model, prof, cities, fl, quakes };
}

// какой ответ отдать на какой адрес
export function responder(S) {
  return url => {
    const u = new URL(url), h = u.hostname, p = u.pathname;
    if (h === 'api.open-meteo.com') return S.fc;
    if (h === 'air-quality-api.open-meteo.com') return u.searchParams.get('latitude').includes(',') ? S.cities : S.aq;
    if (h === 'flood-api.open-meteo.com') return S.fl;
    if (h === 'earthquake.usgs.gov') return S.quakes;
    if (h === 'www.seismicportal.eu') return { features: [] };
    if (h === 'data.sensor.community') return [];
    if (h === 'data.bishkek-eco.asia' || h === 'bishkek-eco.komsagram.workers.dev' || h === 'raw.githubusercontent.com') return S.ext ?? undefined;
    if (p.endsWith('/osm.json')) return '__OSM__';
    if (p.endsWith('/profile.json')) return S.prof;
    if (p.endsWith('/model.json')) return S.model;
    return undefined;
  };
}

// Правила здравого смысла для текстов страницы. Каждое правило получает отрисованные тексты (T),
// сценарий (S) и параметры (o) и возвращает список нарушений.
import { aqiPM } from './scenarios.mjs';

const CATS = [[50, 'хороший'], [100, 'умеренный'], [150, 'вредный для детей, пожилых и больных'], [200, 'вредный'], [300, 'очень вредный'], [1e9, 'опасный']];
const catName = a => CATS.find(c => a <= c[0])[1];
const lvl = a => CATS.findIndex(c => a <= c[0]);
const plural = (n, a, b, c) => { const m = n % 100, k = n % 10; return m > 10 && m < 20 ? c : k === 1 ? a : k >= 2 && k <= 4 ? b : c; };
const txt = v => Array.isArray(v) ? v.join('\n') : String(v ?? '');
const card = (arr, head) => (arr || []).find(x => x.startsWith(head)) || '';
const SUNSET = 17 + 25 / 60, SUNRISE = 8 + 5 / 60;

// существительные, которые стоят после числа: [формы для 1, 2, 5]
const NOUNS = [['час', 'часа', 'часов'], ['день', 'дня', 'дней'], ['датчик', 'датчика', 'датчиков'], ['дворовый датчик', 'дворовых датчика', 'дворовых датчиков'],
  ['пункт', 'пункта', 'пунктов'], ['землетрясение', 'землетрясения', 'землетрясений'], ['станция', 'станции', 'станций'], ['замер', 'замера', 'замеров'],
  ['минута', 'минуты', 'минут'], ['раз', 'раза', 'раз']];

export function check(T, S, o) {
  const bad = [];
  const fail = (rule, msg) => bad.push({ rule, msg });
  const nowH = o.hour + (o.minute ?? 37) / 60;
  const all = Object.entries(T).filter(([k]) => !['hrShown', 'citiesRows'].includes(k)).map(([, v]) => txt(v)).join('\n');
  const med = +T.bigAqi;
  const hasMed = Number.isFinite(med);
  const ADV = [txt(T.adv), txt(T.sumAdv), txt(T.advSub)].join('\n');

  // 1. Ничего технического и пустого в тексте
  for (const w of ['undefined', 'NaN', 'null', 'Infinity', '[object']) if (all.includes(w)) fail('мусор в тексте', `«${w}» в тексте страницы`);
  if (/ {2,}|\s[.,:;]|\.\.(?!\.)|\(\s*\)|,\s*\./.test(all)) fail('пунктуация', (all.match(/.{0,40}( {2,}|\s[.,:;]|\.\.(?!\.)|\(\s*\)|,\s*\.).{0,40}/) || [''])[0]);
  if (/Не удалось показать этот блок/.test(all)) fail('ошибка блока', (all.match(/Не удалось показать этот блок[^\n]*/) || [''])[0]);

  // 2. Согласование чисел с существительными
  for (const f of NOUNS) {
    const re = new RegExp(`(?<![\\d,])(\\d+) (${f.map(x => x.replace(/ /g, '\\s')).sort((a, b) => b.length - a.length).join('|')})(?![а-яё])`, 'g');
    for (const m of all.matchAll(re)) { const n = +m[1], want = plural(n, ...f); if (m[2] !== want) fail('согласование чисел', `«${m[0]}» — нужно «${n} ${want}»`); }
  }

  if (/(?<![\d,])0 (час|часов|дней|датчиков)/.test(all)) fail('неуклюже', (all.match(/[^.]*(?<![\d,])0 (час|часов|дней|датчиков)[^.]*/) || [''])[0]);
  // 3. Смог, а не дым: в советах и прогнозе загрязнённый воздух — это смог
  for (const id of ['adv', 'sumAdv', 'sumFcCat', 'advSub', 'hrSub', 'hrParts', 'fcst', 'sumFc', 'headline', 'bigCat'])
    if (/дым(?!оход)/i.test(txt(T[id]))) fail('дым вместо смога', `${id}: ${txt(T[id]).match(/[^.]*дым[^.]*/i)[0]}`);

  // 4. Время: прошедшее не выдаётся за будущее; «сегодня»/«завтра» верны
  const hm = s => { const [h, m] = s.split(':').map(Number); return h + m / 60; };
  for (const m of all.matchAll(/сегодня (?:в|с|около) (\d\d:\d\d)/gi)) if (hm(m[1]) <= nowH) fail('прошедшее время как будущее', `«${m[0]}» в ${fmt(nowH)}`);
  for (const m of all.matchAll(/завтра (?:в|с|около) (\d\d:\d\d)/gi)) if (hm(m[1]) + 24 - nowH > 24.01 && !/до конца/.test(m[0])) fail('слишком далёкое «завтра»', `«${m[0]}» в ${fmt(nowH)}: это больше чем через сутки`);
  // время без «сегодня»/«завтра» в советах — непонятно, о каком дне речь (кроме «вечера» для завтрашнего дня внутри фразы «Завтра — …»)
  for (const m of ADV.matchAll(/(?<!сегодня |завтра |и )(?:в|около|с) (\d\d:\d\d)/g)) {
    const before = ADV.slice(Math.max(0, m.index - 60), m.index);
    if (!/(сегодня|завтра|Завтра)[^.]*$/.test(before)) fail('время без дня', `«…${before.slice(-30)}${m[0]}» в ${fmt(nowH)}`);
  }
  // «днём», «утром», «вечером» о сегодняшнем дне — только пока это время не прошло
  for (const [w, end] of [['утром', 12], ['днём', 17], ['вечером', 24]]) if (new RegExp(`сегодня ${w}`, 'i').test(all) && nowH >= end) fail('время суток', `«сегодня ${w}» в ${fmt(nowH)}`);
  for (const w of ['днём', 'днем']) if (new RegExp(`(?<!сегодня |завтра )${w}`, 'i').test(ADV)) fail('расплывчатое «днём»', `в советах «${w}» без дня и часа`);
  // «темно», «поздно гулять» — только вечером
  if (/уже темно/.test(ADV) && nowH < SUNSET && nowH >= SUNRISE) fail('время суток', `«уже темно» в ${fmt(nowH)}`);
  if (/темнеет|уже поздно|гулять поздно/.test(ADV) && nowH < SUNSET - 0.6 && nowH >= SUNRISE) fail('время суток', `«поздно» в ${fmt(nowH)}`);
  if (/когда рассветёт/.test(ADV) && !(nowH < SUNRISE)) fail('время суток', `«когда рассветёт» в ${fmt(nowH)}`);
  // прогулка — только в светлое время
  for (const m of ADV.matchAll(/лучше всего (?:сегодня |завтра )?около (\d\d):(\d\d)/g)) { const h = +m[1]; if (h < 8 || h + 1 > SUNSET) fail('прогулка в темноте', `«${m[0]}»: в это время темно`); }

  if (!hasMed) return bad;

  // 5. Числа и уровни совпадают
  const L = lvl(med);
  if (!new RegExp(`для индекса ${med}\\b`).test(txt(T.advSub))) fail('числа расходятся', `вверху ${med}, а советы даны для «${txt(T.advSub).slice(0, 60)}»`);
  if (!txt(T.advSub).includes(`«${catName(med)}»`)) fail('уровень не совпадает с числом', `советы: ${txt(T.advSub).slice(0, 90)}`);
  const head = { 0: 'чистый', 1: 'умеренно загрязнён', 2: 'вреден для детей', 3: 'вреден', 4: 'очень вреден', 5: 'опасен' }[L];
  if (!txt(T.headline).includes(head)) fail('заголовок не совпадает с числом', `${med}: «${txt(T.headline)}»`);
  const bish = (T.citiesRows || []).find(r => r[0] === 'Бишкек');
  if (bish && bish[1] !== String(med)) fail('числа расходятся', `вверху ${med}, в сравнении городов ${bish[1]}`);
  const sp = txt(T.spread).match(/от (\d+) до (\d+)/);
  if (sp && (med < +sp[1] || med > +sp[2])) fail('числа расходятся', `вверху ${med}, но «${sp[0]}»`);
  // везде, где рядом стоят число и уровень, уровень должен соответствовать числу
  for (const m of all.matchAll(/(?:≈|около)\s(\d+)[^«\n]{0,40}?«([а-яё ,]+)»/g)) if (catName(+m[1]) !== m[2]) fail('уровень не совпадает с числом', `«${m[0]}»`);
  for (const s of T.sumFc || []) { const m = s.match(/≈\s(\d+) · (.+)$/); if (m && catName(+m[1]) !== m[2]) fail('уровень не совпадает с числом', `сводка: «${s}»`); }
  const shared = txt(T.sumFcCat).match(/«(.+)»/);
  if (shared) for (const s of T.sumFc || []) { const m = s.match(/≈\s(\d+)/); if (m && catName(+m[1]) !== shared[1]) fail('уровень не совпадает с числом', `сводка: «${s}», общий уровень «${shared[1]}»`); }
  for (const s of T.hrParts || []) { const m = s.match(/(\d+)–(\d+) · Индекс загрязнения, скорее всего, около (\d+)/); if (m && (+m[3] < +m[1] || +m[3] > +m[2])) fail('числа расходятся', `«${s.slice(0, 80)}»: ожидаемое вне пределов`); }
  // сводка и подробный прогноз показывают одно и то же
  const nums = a => (a || []).map(s => (s.match(/≈\s(\d+)/) || [])[1]);
  if (String(nums(T.sumFc)) !== String(nums(T.fcst))) fail('числа расходятся', `сводка ${nums(T.sumFc)} против прогноза ${nums(T.fcst)}`);
  // «Сегодня» в прогнозе по дням не спорит с почасовым прогнозом на те же часы
  const today = card(T.fcst, 'Сегодня').match(/≈\s(\d+)/);
  if (today && T.hrShown) {
    const parts = (T.hrParts || []).filter(s => /^Сегодня/.test(s));
    const hv = parts.map(s => +(s.match(/около (\d+)/) || [])[1]).filter(Boolean);
    if (hv.length && Math.abs(lvl(+today[1]) - lvl(hv.reduce((a, b) => a + b, 0) / hv.length)) >= 1 && Math.abs(+today[1] - hv.reduce((a, b) => a + b, 0) / hv.length) > 25)
      fail('прогнозы спорят', `«Сегодня ≈ ${today[1]}», а по часам на сегодня ${hv.join(', ')}`);
  }
  // «Сегодня» не спорит с тем, что приборы показывают сейчас, если в оставшиеся часы смог по замерам не меняется сильно
  if (today && Math.abs(lvl(+today[1]) - L) >= 2) fail('прогнозы спорят', `вверху ${med}, а «Сегодня ≈ ${today[1]}»`);

  // 6. Советы соответствуют индексу и друг другу
  const src = [o.sensors === false ? null : o.aqi, o.iq === undefined ? o.aqi : o.iq].filter(x => x != null), Lw = lvl(Math.max(...src)) > lvl(Math.min(...src)) ? Math.max(L, lvl(Math.max(...src))) : L;
  const vent = card(T.adv, 'Проветривание'), walk = card(T.adv, 'Прогулка'), sport = card(T.adv, 'Спорт');
  if (L >= 2 && /Проветривать можно|можно в любое время/.test(vent)) fail('совет против индекса', `индекс ${med}: «${vent}»`);
  if (L >= 2 && /Без ограничений|Гулять можно/.test(walk)) fail('совет против индекса', `индекс ${med}: «${walk}»`);
  if (L >= 1 && /Без ограничений/.test(ADV)) fail('совет против индекса', `индекс ${med}: «без ограничений»`);
  if (L <= 1 && Lw <= 1 && /Только в помещении|остаться дома|не открывайте/.test(ADV)) fail('совет против индекса', `индекс ${med}: слишком строго`);
  if (L >= 3 && !/респиратор/i.test(card(T.adv, 'Респиратор')) ) fail('совет против индекса', `индекс ${med}: нет совета о респираторе`);
  if (L >= 3 && /Не нужен/.test(card(T.adv, 'Респиратор'))) fail('совет против индекса', `индекс ${med}: «респиратор не нужен»`);
  if (/Проветрите[^.]*сейчас/.test(vent) && L >= 2) fail('совет против индекса', `индекс ${med}: «${vent}»`);
  // время проветривания в советах — то же, что в почасовом прогнозе
  const vT = (vent.match(/Проветрите [^ ]+ минут (.+?): воздух/) || [])[1], hT = (txt(T.hrSub).match(/Лучшее время, чтобы проветрить, — (.+?), индекс/) || [])[1];
  if (vT && hT && vT !== hT) fail('советы спорят', `советы «${vT}», прогноз по часам «${hT}»`);
  // «будет чище» — значит, индекс в это время ниже нынешнего
  const hBest = txt(T.hrSub).match(/проветрить, — .+?, индекс около (\d+)/);
  if (hBest && +hBest[1] >= med) fail('советы спорят', `«лучшее время проветрить» с индексом ${hBest[1]}, а сейчас ${med}`);
  if (hBest && vT && /В ближайшие сутки чище не станет/.test(vent)) fail('советы спорят', 'и «чище не станет», и лучшее время');
  const hWorst = txt(T.hrSub).match(/Хуже всего, по прогнозу, будет (.+?), индекс около (\d+)/);
  if (hWorst && hBest && +hWorst[2] <= +hBest[1]) fail('советы спорят', `«хуже всего» ${hWorst[2]} не хуже «лучшего» ${hBest[1]}`);
  if (/можно в любое время/.test(vent) && /окна лучше держать закрытыми/.test(txt(T.hrSub))) fail('советы спорят', `«проветривать можно в любое время», но «${txt(T.hrSub)}»`);
  // сводка повторяет советы, а не спорит с ними
  const times = s => (s.match(/\d\d:\d\d/g) || []).join(',');
  const sWalk = card(T.sumAdv, 'Прогулки'), sVent = card(T.sumAdv, 'Проветривание');
  if (times(sWalk) !== times(walk.split(' · ').slice(0, 2).join(' '))) fail('советы спорят', `сводка «${sWalk}» против «${walk}»`);
  if (times(sVent) !== times(vent.split(' · ').slice(0, 2).join(' '))) fail('советы спорят', `сводка «${sVent}» против «${vent}»`);
  if (/Без ограничений/.test(sport) !== /без ограничений/.test(card(T.sumAdv, 'Спорт'))) fail('советы спорят', `спорт: «${sport}» и «${card(T.sumAdv, 'Спорт')}»`);
  // если приборы расходятся на целый уровень, это сказано
  if (Lw > L && !/расходятся/.test(txt(T.advSub))) fail('расхождение источников', `советы по худшему, но не сказано почему: ${txt(T.advSub)}`);
  return bad;
}

const fmt = h => `${String(Math.floor(h)).padStart(2, '0')}:${String(Math.round((h % 1) * 60)).padStart(2, '0')}`;

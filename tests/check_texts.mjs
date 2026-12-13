// Автотест текстов страницы: отрисовывает страницу для каждого часа суток при разных уровнях смога и сбоях
// источников и проверяет тексты правилами здравого смысла (tests/rules.mjs).
// Запуск: node tests/check_texts.mjs [--quick] [--dump час,индекс[,ключ=значение...]]
import { buildPage, openBrowser, renderScenario } from './render.mjs';
import { check } from './rules.mjs';
const plural = (n, a, b, c) => { const m = n % 100, k = n % 10; return m > 10 && m < 20 ? c : k === 1 ? a : k >= 2 && k <= 4 ? b : c; };
const states = n => `${n} ${plural(n, 'состояние', 'состояния', 'состояний')} страницы`;

const args = process.argv.slice(2);
const html = buildPage(), browser = await openBrowser();

if (args[0] === '--dump') {
  const [h, a, ...kv] = args[1].split(','), o = { hour: +h, aqi: +a };
  for (const x of kv) { const [k, v] = x.split('='); o[k] = v === 'false' ? false : v === 'null' ? null : isNaN(+v) ? v : +v; }
  const r = await renderScenario(browser, html, o);
  console.log(JSON.stringify(r.T, null, 1)); console.log(check(r.T, r.S, o), r.errors, r.overflow);
  await browser.close(); process.exit(0);
}

const LEVELS = [30, 80, 130, 180, 250, 350];
const HOURS = [...Array(24)].map((_, i) => i);
const cases = [];
for (const hour of args.includes('--quick') ? [0, 7, 9, 13, 15, 17, 19, 23] : HOURS) {
  for (const aqi of LEVELS) cases.push({ hour, aqi });
  // источники сильно расходятся: IQAir намного выше датчиков и наоборот
  cases.push({ hour, aqi: 80, iq: 180 }, { hour, aqi: 160, iq: 95 });
  // нет одного из источников
  cases.push({ hour, aqi: 130, iq: null }, { hour, aqi: 130, sensors: false });
  // нет почасового прогноза: не пришёл, устарел, ждёт суточного IQAir
  cases.push({ hour, aqi: 130, fch: 'none' }, { hour, aqi: 180, fch: 'stale' }, { hour, aqi: 130, fch: 'wait', iq24: false });
  // ветрено; минуты в начале часа
  cases.push({ hour, aqi: 130, weather: 'windy', minute: 2 });
}
// посты Кыргызгидромета: остались только они; туман (влажность выше 85%) — их показания не учитываются; постов нет вовсе
for (const hour of [1, 9, 15, 21]) cases.push({ hour, aqi: 130, sensors: false, iq: null }, { hour, aqi: 180, rh: 92 }, { hour, aqi: 130, kg: false });
// посты завышают втрое и сверены; посты ещё не сверены; посты занижают
for (const hour of [3, 12, 18]) cases.push({ hour, aqi: 130, kgk: 3.3 }, { hour, aqi: 80, kgk: null }, { hour, aqi: 180, kgk: 0.6 });
// сбой постов прямо сейчас (втрое сильнее обычного); IQAir и датчики сами расходятся между собой
for (const hour of [6, 16]) cases.push({ hour, aqi: 130, kgk: 3.3, kgnow: 3 }, { hour, aqi: 130, kgk: 3.3, kgagree: 2.2 });
// расхождение постов зависит от уровня смога; один датчик завис
for (const hour of [8, 20]) cases.push({ hour, aqi: 180, kgk: 3.3, kglvl: { a: 1.6, b: .75 } }, { hour, aqi: 130, stuck: true });
// датчики у порога (вдвое выше и вдвое ниже соседних), в том числе без постов — тогда район держится на одном датчике
for (const hour of [10, 22]) cases.push({ hour, aqi: 130, edge: true }, { hour, aqi: 80, edge: 2, kg: false }, { hour: hour - 1, aqi: 250, edge: true, kgk: null, layout: hour === 10 });
// сверка постов не готова: уровни пока одинаковые; посты не повторяют смог; недорогой датчик в OpenAQ (не должен входить в цифру)
for (const hour of [7, 19]) cases.push({ hour, aqi: 130, kgk: 'flat' }, { hour, aqi: 130, kgk: 'bad' }, { hour, aqi: 130, oaq: true }, { hour, aqi: 130, oaq: true, sensors: false });
// прогноз по часам от сборщика старого образца (пока воркер не обновился)
for (const hour of [9, 21]) cases.push({ hour, aqi: 130, fcold: true });
// вёрстка на телефоне шириной 360 px — при длинных и коротких числах
cases.push({ hour: 15, aqi: 350, layout: true, iq: 95 }, { hour: 9, aqi: 30, layout: true }, { hour: 21, aqi: 180, layout: true, fch: 'wait', iq24: false });
// всё отказало
cases.push({ hour: 12, aqi: 100, ext: false }, { hour: 20, aqi: 100, ext: false, fch: 'none' });

const out = new Map();
let n = 0;
const PAR = 6;
for (let i = 0; i < cases.length; i += PAR) {
  await Promise.all(cases.slice(i, i + PAR).map(async o => {
    const r = await renderScenario(browser, html, o);
    const v = check(r.T, r.S, o);
    for (const e of r.errors) v.push({ rule: 'ошибка в скрипте', msg: e });
    for (const e of r.overflow) v.push({ rule: 'вёрстка на узком экране', msg: e });
    for (const e of v) { const k = e.rule; if (!out.has(k)) out.set(k, []); out.get(k).push(`${JSON.stringify(o)} — ${e.msg}`); }
    n++;
  }));
}
await browser.close();
if (!out.size) { console.log(`Проверено ${states(n)}: нарушений нет.`); process.exit(0); }
for (const [k, v] of out) {
  console.log(`\n✗ ${k}: ${v.length}`);
  for (const x of [...new Set(v)].slice(0, args.includes('--all') ? 1e9 : 6)) console.log('   ' + x);
}
console.log(`\nПроверено ${states(n)}, нарушений: ${[...out.values()].reduce((a, v) => a + v.length, 0)}.`);
process.exit(1);

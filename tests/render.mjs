// Отрисовывает собранную страницу в Chromium с подменёнными данными и временем и возвращает все тексты.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { scenario, responder, OSM } from './scenarios.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

export function buildPage() {
  const out = path.join(fs.mkdtempSync('/tmp/bishkek-'), 'index.html');
  execFileSync('python3', [path.join(ROOT, 'src/build.py'), path.join(ROOT, 'src/template.html'), path.join(ROOT, 'src/snapshot.json'), out]);
  return fs.readFileSync(out, 'utf8');
}

// элементы с текстом; карточки собираются по отдельности, чтобы правила видели, к чему относится число
const IDS = ['stat', 'bigAqi', 'headline', 'bigCat', 'spread', 'distChips', 'distNote', 'bigSub', 'sumAdv', 'sumFc', 'sumFcCat', 'advSub', 'adv', 'srcs', 'pollut', 'scHidden',
  'hrSub', 'hrParts', 'hrNote', 'fcst', 'fcstNote', 'trendSub', 'profHead', 'profNote', 'citySub', 'cities', 'winHead', 'qHead', 'wNow', 'sun', 'rad', 'foot'];

export async function openBrowser() {
  return chromium.launch();
}

export async function renderScenario(browser, html, opts) {
  const S = scenario(opts), answer = responder(S);
  const ctx = await browser.newContext({ timezoneId: 'Asia/Bishkek', locale: 'ru-RU' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED|net::/.test(m.text())) errors.push(m.text()); });
  await page.clock.setFixedTime(S.now);
  await ctx.route('**/*', route => {
    const url = route.request().url();
    if (url === 'https://bishkek-eco.asia/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    // шрифты настоящие: от их ширины зависит, влезают ли числа в карточки
    if (/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(url)) return route.continue();
    const v = answer(url);
    if (v === '__OSM__') return route.fulfill({ status: 200, contentType: 'application/json', body: OSM });
    if (v === undefined) return route.abort();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(v) });
  });
  await page.goto('https://bishkek-eco.asia/');
  await page.waitForFunction(() => /^Обновлено/.test(document.getElementById('stat').textContent), null, { timeout: 15000 });
  await page.waitForTimeout(400); // дорисовка того, что пришло позже
  const T = await page.evaluate(ids => {
    const o = {};
    for (const id of ids) {
      const el = document.getElementById(id); if (!el) continue;
      const cards = el.querySelectorAll(':scope > .card, :scope > li, :scope > .row');
      o[id] = cards.length ? [...cards].map(c => c.tagName === 'LI' ? c.textContent.trim() : [...c.children].map(x => x.textContent.trim()).filter(Boolean).join(' · ') || c.textContent.trim()) : el.textContent.trim();
    }
    o.hrShown = document.getElementById('hrParts').style.display !== 'none';
    o.citiesRows = [...document.querySelectorAll('#cities tbody tr')].map(r => [...r.cells].map(c => (c.querySelector('.cn') || c).textContent.trim()));
    o.citiesNotes = [...document.querySelectorAll('#cities tbody tr td:first-child .note')].map(n => n.textContent.trim());
    return o;
  }, IDS);
  // вёрстка на узком телефоне: ничего не вылезает за край карточек и страницы, на каждой вкладке
  let overflow = [];
  if (opts.layout) {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.evaluate(() => document.fonts.ready);
    for (const tab of ['summary', 'advice', 'air', 'forecast', 'compare', 'nature', 'sources']) {
      await page.evaluate(t => { location.hash = t; }, tab);
      await page.waitForTimeout(150);
      overflow.push(...await page.evaluate(t => {
        const out = [], W = document.documentElement.clientWidth;
        for (const c of document.querySelectorAll('.card, .chip, .row')) {
          if (!c.offsetParent) continue;
          const r = c.getBoundingClientRect();
          if (r.right > W + 1) out.push(`${t}: карточка «${c.textContent.trim().slice(0, 40)}» шире экрана`);
          for (const x of c.querySelectorAll('*')) {
            if (!x.offsetParent || x.closest('svg')) continue;
            const q = x.getBoundingClientRect();
            if (q.width && (q.right > r.right + 1 || (x.clientWidth && x.scrollWidth > x.clientWidth + 1 && getComputedStyle(x).overflowX === 'visible'))) { out.push(`${t}: «${x.textContent.trim().slice(0, 40)}» вылезает за край карточки «${c.textContent.trim().slice(0, 20)}»`); break; }
          }
        }
        if (document.documentElement.scrollWidth > W + 1) out.push(`${t}: страница шире экрана (${document.documentElement.scrollWidth} px)`);
        return out;
      }, tab));
    }
  }
  await ctx.close();
  return { S, T, errors, overflow };
}

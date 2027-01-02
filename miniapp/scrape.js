// Раз в сутки собирает актуальные карточки с alga-tour.com в data.json (RU и EN).
// Если сайт недоступен, старый data.json остаётся как есть.
'use strict';
const fs = require('fs');
const path = require('path');
const BASE = 'https://alga-tour.com';
const OUT = path.join(__dirname, 'data.json');
const LOCAL = process.argv[2]; // папка с сохранёнными страницами для проверки без сети

const clean = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

async function get(p) {
  if (LOCAL) return fs.readFileSync(path.join(LOCAL, (p.replace(/^\//, '').replace('/', '_') || 'index') + '.html'), 'utf8');
  // сайт иногда не принимает соединение с первого раза — до 4 попыток с паузами
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(BASE + p, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/130 Safari/537.36', 'Accept-Language': 'ru,en' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`${p}: ${r.status}`);
      return await r.text();
    } catch (e) {
      if (i === 4 || / 404$/.test(e.message)) throw new Error(`${p}: ${e.message}${e.cause ? ' (' + (e.cause.code || e.cause.message) + ')' : ''}`);
      await new Promise((ok) => setTimeout(ok, i * 5000));
    }
  }
}

function cards(html) {
  const out = [];
  const re = /<a class="card[^"]*" href="([^"]+)">([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const b = m[2];
    const title = clean((/<h3>([\s\S]*?)<\/h3>/.exec(b) || [])[1]);
    if (!title) continue;
    const price = (/<span class="price">[\s\S]*?(\$\s?\d[\d\s]*)/.exec(b) || [])[1];
    out.push({
      title,
      label: clean((/<div class="label">[\s\S]*?<span>([\s\S]*?)<\/span>/.exec(b) || [])[1]),
      text: clean((/<p>([\s\S]*?)<\/p>/.exec(b) || [])[1]),
      price: price ? price.replace(/\s/g, '') : '',
      img: (/<img src="([^"]+)"/.exec(b) || [])[1] || '',
      url: BASE + m[1],
    });
  }
  return out;
}

// Даты авторского тура из текста страницы. Понимает почти любую запись Кати:
//  30.12 — 6.01.27 · 30.12.26 – 06.01.27 · 30.12.2026-06.01.2027 · 30/12 - 6/1/2027 · 1.5 — 8.5
//  30 декабря — 6 января 2027 · с 30 декабря по 6 января · 1–8 мая 2027 · 1 - 8.05.27
//  Dec 30 – Jan 6, 2027 · 30 December - 6 January 2027 · May 1–8
// Год можно не писать: берётся ближайший будущий (тур, начавшийся до 60 дней назад, — этот год).
function tourDatesFrom(text, now) {
  now = now || new Date();
  var MON = { 'янв': 1, 'фев': 2, 'мар': 3, 'апр': 4, 'мая': 5, 'май': 5, 'июн': 6, 'июл': 7, 'авг': 8, 'сен': 9, 'окт': 10, 'ноя': 11, 'дек': 12,
    'jan': 1, 'feb': 2, 'mar': 3, 'apr': 4, 'may': 5, 'jun': 6, 'jul': 7, 'aug': 8, 'sep': 9, 'oct': 10, 'nov': 11, 'dec': 12 };
  var t = ' ' + String(text).toLowerCase()
    .replace(/&nbsp;|&#160;| /g, ' ').replace(/&mdash;|&ndash;|&#8212;|&#8211;|—|–|−/g, '-')
    .replace(/(\d)\s*[\/\\]\s*(?=\d)/g, '$1.')
    .replace(/(\d)\s*г(ода|\.)?(?![а-я])/g, '$1')
    .replace(/\s+/g, ' ') + ' ';
  var MR = '(янв|фев|мар|апр|мая|май|июн|июл|авг|сен|окт|ноя|дек|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-zа-яё]*\\.?';
  t = t.replace(new RegExp('(^|[^a-zа-яё])' + MR + ' (\\d{1,2})(?:st|nd|rd|th)?(?![\\d.])', 'g'), function (_, a, m, d) { return a + d + ' ' + m; });
  t = t.replace(new RegExp('(?<![\\d.])(\\d{1,2})(?:st|nd|rd|th)?\\s*' + MR, 'g'), function (_, d, m) { return d + '.' + MON[m]; });
  t = t.replace(/(\d{1,2}\.\d{1,2}),?\s+(20\d{2})(?!\d)/g, '$1.$2');
  var D = '(\\d{1,2})', DM = '(\\d{1,2})(?:\\.(\\d{1,2}))?(?:\\.(\\d{4}|\\d{2}))?';
  var SEP = '\\s*(?:-|по|до|to|till|until|through)\\s*';
  var re = new RegExp('(?:^|[^\\d.])(?:с\\s+|from\\s+)?' + DM + SEP + D + '(?:\\.(\\d{1,2}))?(?:\\.(\\d{4}|\\d{2}))?(?![\\d])', 'g');
  var p2 = function (x) { return ('0' + x).slice(-2); };
  var Y = function (y) { return y.length === 2 ? 2000 + +y : +y; };
  var ok = function (d, m) { return m >= 1 && m <= 12 && d >= 1 && d <= 31; };
  var limit = new Date(now.getTime() - 60 * 864e5), seen = {}, out = [], m;
  while ((m = re.exec(t))) {
    if (!m[2] && !m[5]) continue;
    var d1 = +m[1], m1 = m[2] ? +m[2] : +m[5], d2 = +m[4], m2 = m[5] ? +m[5] : m1;
    if ((!m[2] || !m[5]) && d1 > d2) continue;
    if (!ok(d1, m1) || !ok(d2, m2)) continue;
    var yEnd, yStart;
    if (m[6]) { yEnd = Y(m[6]); yStart = m[3] ? Y(m[3]) : (m1 > m2 ? yEnd - 1 : yEnd); }
    else if (m[3]) { yStart = Y(m[3]); yEnd = m1 > m2 ? yStart + 1 : yStart; }
    else {
      yStart = now.getFullYear();
      if (new Date(yStart, m1 - 1, d1) < limit) yStart++;
      yEnd = m1 > m2 ? yStart + 1 : yStart;
    }
    var start = yStart + '-' + p2(m1) + '-' + p2(d1), end = yEnd + '-' + p2(m2) + '-' + p2(d2);
    var days = (new Date(end) - new Date(start)) / 864e5;
    if (!(days >= 0 && days <= 60) || seen[start]) continue;
    seen[start] = 1; out.push({ start: start, end: end });
  }
  return out.sort(function (a, b) { return a.start < b.start ? -1 : 1; });
}

// Блок тура, который правит Катя (текстовый блок на /avtorskie-tury): «Цена: 1790», «Основная цена: 1890», «Одноместное: 2490»,
// строки с датами «06.03 — 13.03.27», к дате можно дописать «мест нет». Правила те же, что у кода самой страницы.
// Возвращает { price, full, single, dates: [{ start, end, off? }] } или null, если блока нет. full — только когда она больше price.
function tourFrom(html, now) {
  var re = /<section[^>]*\btext-section\b[^>]*>([\s\S]*?)<\/section>/g, src = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' '), m;
  while ((m = re.exec(src))) {
    var r = { price: 0, full: 0, single: 0, dates: [] };
    m[1].replace(/<br\s*\/?>|<\/(p|div|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;|[\u00a0\u2009\u202f]/g, ' ').split('\n').forEach(function (l) {
      var x = /(основн|обычн|полн|одномест|предоплат)[^\d]{0,40}(\d{1,3}(?: \d{3})+|\d{3,5})/i.exec(l), k;
      if (x) { k = x[1].toLowerCase(); if (k !== 'предоплат') r[k === 'одномест' ? 'single' : 'full'] = +x[2].replace(/ /g, ''); return; }
      x = /(?:цена|стоимость)[^\d]{0,15}(\d{1,3}(?: \d{3})+|\d{3,5})/i.exec(l);
      if (x) { r.price = +x[1].replace(/ /g, ''); return; }
      tourDatesFrom(l, now).forEach(function (d) {
        if (/мест нет|нет мест|продан|закрыт/i.test(l)) d.off = true;
        r.dates.push(d);
      });
    });
    if (!r.price && !r.dates.length) continue;
    if (r.full <= r.price) r.full = 0;
    r.dates.sort(function (a, b) { return a.start < b.start ? -1 : 1; });
    return r;
  }
  return null;
}
// Не нашлось блока — остаются прежние данные; нет цены — прежние цены
function tourMerge(t, old) {
  if (!t) return old && old.dates ? old : null;
  if (!t.price && old && old.price) { t.price = old.price; t.full = old.full; t.single = old.single; }
  return t;
}

// Сезоны отеля: заголовок с датами («С 21 ДЕКАБРЯ ПО 10 ЯНВАРЯ 2027 ГОДА») и первая картинка под ним — таблица цен.
// Берём с русской страницы для обоих языков: на английской даты в заголовках не обновляются.
const MON = ['янв', 'фев', 'мар', 'апр', 'ма', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const MRU = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const MEN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function seasonRange(text, now = new Date()) {
  const M = '(янв|фев|мар|апр|ма[йя]|июн|июл|авг|сен|окт|ноя|дек)[а-я]*\\.?';
  let t = clean(text).toLowerCase().replace(/&mdash;|&ndash;|[—–−]/g, '-');
  t = t.replace(/(\d{1,2})[./](\d{1,2})(?:[./](\d{4}|\d{2}))?(?!\d)/g, (_, d, m, y) => `${d} ${(MRU[m - 1] || '?')}${y ? ' ' + (y.length === 2 ? '20' + y : y) : ''}`);
  t = t.replace(new RegExp('(^|\\D)(\\d{1,2})\\s*(-|по|до)\\s*(\\d{1,2})\\s+' + M, 'g'), '$1$2 $5 $3 $4 $5'); // «с 1 по 31 января»
  const p = [...t.matchAll(new RegExp('(\\d{1,2})\\s+' + M + '(?:\\s+(20\\d\\d))?', 'g'))]
    .map((m) => ({ d: +m[1], m: MON.findIndex((x, i) => (i === 4 ? /^ма[йя]$/.test(m[2]) : x === m[2])), y: +m[3] || 0 }));
  if (p.length !== 2) return null;
  const [a, b] = p, wrap = a.m > b.m || (a.m === b.m && a.d > b.d) ? 1 : 0;
  if (!b.y) { // года нет — ближайший ещё не закончившийся сезон
    b.y = a.y ? a.y + wrap : now.getFullYear();
    if (!a.y && new Date(Date.UTC(b.y, b.m, b.d + 1)) < now) b.y++;
  }
  if (!a.y) a.y = b.y - wrap;
  const iso = (x) => `${x.y}-${String(x.m + 1).padStart(2, '0')}-${String(x.d).padStart(2, '0')}`;
  const real = (x) => { const v = new Date(iso(x) + 'T00:00:00Z'); return !isNaN(v) && v.getUTCDate() === x.d; };
  if (!real(a) || !real(b) || iso(a) >= iso(b)) return null;
  const ya = a.y !== b.y && b.y - a.y > 1 ? ' ' + a.y : '';
  return { start: iso(a), end: iso(b), ru: `С ${a.d} ${MRU[a.m]}${ya} по ${b.d} ${MRU[b.m]} ${b.y}`, en: `${MEN[a.m]} ${a.d}${ya && ',' + ya} – ${MEN[b.m]} ${b.d}, ${b.y}` };
}
function seasons(html) {
  const out = [];
  let cur = null;
  const re = /<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>|<img\b[^>]*>/g;
  let m;
  while ((m = re.exec(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')))) {
    if (m[1] !== undefined) {
      const h = clean(m[1]);
      if (h) { cur = seasonRange(h); if (!cur && /\d/.test(h) && /янв|фев|март|апр|ма[йя]|июн|июл|авг|сент|окт|нояб|дек/i.test(h)) console.log('::warning::Не понял даты сезона: ' + h.slice(0, 80)); }
      continue;
    }
    if (!cur) continue;
    const src = (/\bdata-src="([^"]+)"/.exec(m[0]) || /\ssrc="([^"]+)"/.exec(m[0]) || [])[1] || '';
    if (!/^(https?:)?\/\/[^/]*wfolio\./.test(src)) continue;
    // адрес CDN зависит от того, откуда открыли сайт; i.wfolio.ru отдаёт те же файлы всем
    out.push({ ...cur, img: src.replace(/&amp;/g, '&').replace(/^(https?:)?\/\/[^/]+/, 'https://i.wfolio.ru') });
    cur = null;
  }
  return out.sort((a, b) => (a.start < b.start ? -1 : 1));
}
const slug = (u) => u.toLowerCase().replace(/\/+$/, '').split('/').pop();
// Отель не прочитался — остаются его сезоны из прошлого data.json, остальные данные обновляются как обычно
async function addSeasons(data) {
  let old = {};
  try { for (const h of JSON.parse(fs.readFileSync(OUT, 'utf8')).ru.hotels) if (h.seasons) old[slug(h.url)] = h.seasons; } catch (e) {}
  const got = {};
  await Promise.all(data.ru.hotels.map(async (h) => {
    const k = slug(h.url);
    try {
      got[k] = seasons(await get(new URL(h.url).pathname));
      if (!got[k].length) throw new Error('не найдено ни одного сезона');
    } catch (e) {
      got[k] = old[k];
      console.log(`::warning::Сезоны ${k}: ${e.message}${old[k] ? ', оставлены прежние' : ''}`);
    }
  }));
  for (const l of ['ru', 'en']) for (const h of data[l].hotels) {
    const s = got[slug(h.url)];
    if (s && s.length) h.seasons = s;
  }
  return Object.values(got).reduce((n, s) => n + (s ? s.length : 0), 0);
}

// Цены и время со страниц экскурсий и резортов (русских — они актуальнее). Поля — как в fxV() в index.html:
// a — взрослый, k — детский, p — приватный тур, d — дрон, s — сбор/начало, g — выход, e — конец, 1–4 — группы по Мале.
const FACTS = {
  'akuly-peschanaya-kosa-delfiny': 'akpdsge', 'ehkskursiya-snorkling-s-kitovoj-akuloj': 'akpsge', kaafuatoll: 'akpsge', 'akvarium-i-male-tur': 'akpsge', male: '1234',
  'olhuveli-sun-siyam': 'akse', 'adaaran-club-ranhali': 'akse', 'fihalhohi-island-resort': 'akse', 'centara-ras-fushi-resort': 'ase',
};
function factsFrom(html) {
  let t = clean(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')).replace(/[\u200b-\u200d\ufeff\u00a0]/g, ' ')
    .replace(/&mdash;|&ndash;|[—–−]/g, '-').replace(/(\d{1,2})\s*:\s*(\d\d)/g, '$1:$2').replace(/\s+/g, ' ');
  const cut = t.search(/ознакомьтесь с обязательными|ОБЯЗАТЕЛЬНЫЕ УСЛОВИЯ/i);
  if (cut > 0) t = t.slice(0, cut);
  const N = '(?:\\$\\s*(\\d[\\d ]{0,6})|(\\d[\\d ]{0,6})\\s*\\$)\\s*'; // «$65» и «65$»
  const usd = (re) => { const m = new RegExp(re, 'i').exec(t), n = m && +(m[1] || m[2]).replace(/ /g, ''); return n >= 1 && n <= 20000 ? n : null; };
  const time = (re) => { const m = new RegExp(re, 'i').exec(t); if (!m) return null; const [h, i] = m[1].split(':').map(Number); return h < 24 && i < 60 ? `${h}:${m[1].slice(-2)}` : null; };
  const T = '(\\d{1,2}:\\d\\d)', day = `[сc] ${T} до `;
  const group = (g) => usd(N + 'с человека \\(\\s*' + g);
  return {
    a: usd(N + 'с человека'), k: usd(N + '(?:с \\d+ ?х? )?до \\d+ ?-?(?:х|ти)? ?лет'), p: usd('приватный тур\\s*-?\\s*' + N), d: usd('с дрона\\s*-?\\s*' + N),
    s: time('встречаемся в ' + T) || time(day), g: time('(?:^|[^а-яё])в ' + T + ' ?отплываем'),
    e: time('возвра\\S*аемся (?:на )?[^.\\d]{0,40}?в ' + T) || time(`[сc] \\d{1,2}:\\d\\d до ${T}`),
    1: group('2-4 '), 2: group('5-8 '), 3: group('9-16 '), 4: group('от 20 '),
  };
}
const mins = (x) => { const [h, m] = x.split(':').map(Number); return h * 60 + m; };
// Поле не нашлось или выглядит неверно — остаётся прежнее значение
async function getFacts() {
  let old = {};
  try { old = JSON.parse(fs.readFileSync(OUT, 'utf8')).facts || {}; } catch (e) {}
  const out = {};
  let n = 0;
  await Promise.all(Object.keys(FACTS).map(async (k) => {
    const was = old[k] || {}, now = {}, bad = [];
    let f = {};
    try { f = factsFrom(await get('/' + k)); } catch (e) { bad.push(e.message); }
    if (f.a && f.k && f.k > f.a) { bad.push(`детская цена ${f.k} больше взрослой ${f.a}`); f.k = null; }
    if (f.s && f.e && mins(f.s) >= mins(f.e)) { bad.push(`время ${f.s}-${f.e}`); f.s = f.g = f.e = null; }
    for (const x of FACTS[k]) {
      if (f[x]) { now[x] = f[x]; n++; } else { bad.push('нет поля ' + x); if (was[x]) now[x] = was[x]; }
    }
    if (bad.length) console.log(`::warning::${k}: ${bad.join('; ')} — оставлены прежние значения`);
    out[k] = now;
  }));
  return { facts: Object.fromEntries(Object.keys(FACTS).map((k) => [k, out[k]])), n };
}

async function lang(prefix) {
  const [exc, hot] = await Promise.all(['/ekskursii', '/bron-oteley'].map((p) => get(prefix + p)));
  const e = cards(exc), h = cards(hot);
  if (e.length < 3 || h.length < 3) throw new Error(`${prefix || 'ru'}: мало карточек (${e.length}/${h.length})`);
  return { excursions: e, hotels: h };
}
// Тур один для обоих языков, Катя правит русскую страницу — берём с неё
async function getTour() {
  let old = null, t = null;
  try { old = JSON.parse(fs.readFileSync(OUT, 'utf8')).ru.tours; } catch (e) {}
  try { t = tourFrom(await get('/avtorskie-tury')); } catch (e) { console.log(`::warning::Тур: ${e.message}`); }
  if (!t || !t.price) console.log('::warning::Тур: на странице не нашлись ' + (t ? 'цены' : 'цены и даты') + ', оставлены прежние');
  return tourMerge(t, old) || { dates: [] };
}

(async () => {
  try {
    const data = { updated: new Date().toISOString(), ru: await lang(''), en: await lang('/en') };
    const tour = await getTour();
    data.ru.tours = { ...tour, url: BASE + '/avtorskie-tury' };
    data.en.tours = { ...tour, url: BASE + '/en/avtorskie-tury' };
    const ns = await addSeasons(data);
    const fc = await getFacts();
    data.facts = fc.facts;
    fs.writeFileSync(OUT, JSON.stringify(data, null, 1) + '\n');
    console.log(`ok: ${data.ru.excursions.length} экскурсий, ${data.ru.hotels.length} отелей, тур $${tour.price || '—'}, дат ${tour.dates.length}, ${ns} сезонов отелей, ${fc.n} цен и времён`);
  } catch (e) {
    console.error('Не обновлено, оставлен прежний data.json:', e.message);
    process.exitCode = 1; // чтобы сбой был виден в GitHub Actions, а не выглядел успехом
  }
})();

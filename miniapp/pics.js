// Кладёт фото с сайта рядом с приложением: img/<имя файла на CDN>.webp, сжатые под экран телефона.
// Запускается после scrape.js: node miniapp/pics.js [файл со списком адресов]. Что уже скачано, не трогает.
// Не вышло — не страшно: приложение само возьмёт это фото с сайта (см. locPic в index.html).
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const DIR = path.join(__dirname, 'img');
const LIST = process.argv[2];
const id = (u) => u.split(/[?#]/)[0].split('/').pop().replace(/\.\w+$/, '');

async function one(u, table) {
  const to = path.join(DIR, id(u) + '.webp');
  if (!/^[\w-]+$/.test(id(u))) throw new Error('странное имя');
  if (fs.existsSync(to)) return 0;
  let buf;
  for (let i = 1; !buf; i++) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error(String(r.status));
      buf = Buffer.from(await r.arrayBuffer());
    } catch (e) { if (i === 3) throw e; await new Promise((ok) => setTimeout(ok, i * 2000)); }
  }
  const max = table ? 2300 : 1500; // таблицы цен открывают крупно — им нужен запас
  const out = await sharp(buf).rotate().resize(max, max, { fit: 'inside', withoutEnlargement: true }).webp({ quality: table ? 84 : 77 }).toBuffer();
  fs.writeFileSync(to, out);
  return 1;
}

(async () => {
  fs.mkdirSync(DIR, { recursive: true });
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, 'data.json'), 'utf8'));
  // фото, вшитое сайтом прямо в страницу (data:…), выносим в файл как есть — data.json становится легче в несколько раз
  let cut = 0;
  for (const l of ['ru', 'en']) for (const c of [...d[l].excursions, ...d[l].hotels]) {
    const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(c.img || '');
    if (!m) continue;
    const b = Buffer.from(m[2], 'base64');
    const f = crypto.createHash('sha1').update(b).digest('hex').slice(0, 16) + '.' + m[1].replace('jpeg', 'jpg');
    fs.writeFileSync(path.join(DIR, f), b);
    c.img = 'img/' + f; cut++;
  }
  if (cut) fs.writeFileSync(path.join(__dirname, 'data.json'), JSON.stringify(d, null, 1) + '\n');
  const all = new Map(); // адрес → таблица цен?
  if (LIST) for (const l of fs.readFileSync(LIST, 'utf8').split('\n')) if (l.trim()) { const [u, t] = l.trim().split(/\s+/); all.set(u, t === 'table'); }
  for (const l of ['ru', 'en']) for (const c of [...d[l].excursions, ...d[l].hotels]) {
    if (/^https?:/.test(c.img)) all.set(c.img, false);
    for (const s of c.seasons || []) if (s.img) all.set(s.img, true);
  }
  const q = [...all];
  let n = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (q.length) {
      const [u, t] = q.shift();
      try { const k = await one(u, t); n += k; } catch (e) { console.log(`::warning::Фото ${id(u)}: ${e.message}`); process.exitCode = 1; }
    }
  }));
  console.log(`фото: новых ${n}, всего ${all.size}`);
})();

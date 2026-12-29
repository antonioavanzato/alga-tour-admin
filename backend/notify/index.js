'use strict';

/**
 * ALGA — рассыльщик уведомлений (alga-notify)
 * ───────────────────────────────────────────
 * Запускается по таймеру. Находит заявки, по которым уведомления ещё не
 * отправлены (notified != true), и шлёт Web Push на все телефоны админов.
 *
 * Принцип: каждый телефон получает push по заявке один раз.
 *  • push_ok — на какие телефоны push уже ушёл; повтор идёт только на остальные;
 *  • не дошло — ещё попытка на следующем запуске таймера, всего до MAX_TRIES;
 *  • push_tries увеличивается ДО отправки: упавшая функция не зациклится;
 *  • Telegram выключен (TELEGRAM_ENABLED != '1'): из Yandex Cloud до него не
 *    достучаться. Если включить — одна попытка, без повторов.
 *  • Телефон клиента в уведомления не попадает (152-ФЗ: push идёт через
 *    зарубежные серверы Apple/Google, Telegram — тоже за рубежом).
 * Перед обработкой заявка «захватывается» условной записью lock_until, чтобы два
 * одновременных запуска таймера не отправили одно и то же дважды.
 */

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, ScanCommand, UpdateCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');
const webpush = require('web-push');
const https = require('https');
const crypto = require('crypto');

const {
  YDB_DOCUMENT_ENDPOINT, YC_ACCESS_KEY_ID, YC_SECRET_ACCESS_KEY,
  BOT_TOKEN, CHAT_IDS, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT,
  BOOKINGS_TABLE = 'alga_bookings', SUBS_TABLE = 'alga_push_subs',
  TELEGRAM_ENABLED = '0',
} = process.env;

const LOCK_MS = 90 * 1000;          // дольше таймаута функции (60 с)
const MAX_TRIES = 5;                // запусков таймера на одну заявку
const PUSH_TTL = 24 * 3600;         // сколько секунд Apple/Google хранят push для выключенного телефона
const SUB_DEAD_MS = 24 * 3600e3;    // подписку без единого успеха дольше суток считаем мёртвой
const START_LIMIT_MS = 35 * 1000;   // позже этого новую заявку не начинаем: она ждёт следующего запуска

const ddb = DynamoDBDocumentClient.from(
  new DynamoDBClient({
    region: 'ru-central1', endpoint: YDB_DOCUMENT_ENDPOINT,
    credentials: { accessKeyId: YC_ACCESS_KEY_ID, secretAccessKey: YC_SECRET_ACCESS_KEY },
  }),
  { marshallOptions: { removeUndefinedValues: true } }
);

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT || 'mailto:algatours@yahoo.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

const TYPE_LABEL = {
  excursion: 'Морская экскурсия', resort: 'Выезд на резорт', hotel: 'Бронирование отеля',
  author: 'Авторский тур', diving: 'Дайвинг', sport: 'Активный спорт',
};
const fmtDate = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); return m ? `${m[3]}.${m[2]}.${m[1]}` : (s || ''); };
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

// ── Telegram: возвращает true при доставке ──────────────────────────
function tgSendOne(chat_id, text) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true });
    const req = https.request({
      hostname: 'api.telegram.org', path: `/bot${BOT_TOKEN}/sendMessage`, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => { if (res.statusCode !== 200) console.error('tg http', res.statusCode, d.slice(0, 200)); resolve(res.statusCode === 200); }); });
    req.setTimeout(8000, () => { console.error('tg timeout'); req.destroy(); resolve(false); });
    req.on('error', (e) => { console.error('tg error', e.message); resolve(false); });
    req.write(payload); req.end();
  });
}
async function tgSend(text) {
  if (!BOT_TOKEN || !CHAT_IDS) return true; // нечего слать — считаем «доставлено»
  const chats = CHAT_IDS.split(',').map((s) => s.trim()).filter(Boolean);
  const results = await Promise.all(chats.map((c) => tgSendOne(c, text)));
  return results.every(Boolean);
}

function tgMessage(b) {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const src = /Источник:\s*мини-приложение/i.test(b.notes || '') || /Telegram:\s*@/i.test(b.notes || '') ? 'Telegram' : 'Сайт';
  const notes = String(b.notes || '').replace(/(^|\n)\s*Источник:\s*мини-приложение\s*(?=\n|$)/i, '$1').trim();
  const L = [];
  L.push('<b>НОВАЯ ЗАЯВКА · ALGA</b>');
  L.push(`<i>${esc(TYPE_LABEL[b.service_type] || b.service_type)}  ·  ${src}</i>`);
  L.push('');
  L.push(`<b>${esc(b.fio) || '—'}</b>`);
  if (b.service) L.push(`→ ${esc(b.service)}`);
  const who = [];
  if (b.service_type === 'hotel') {
    if (b.guests) who.push(`${esc(b.guests)} гост.`);
    if (b.people) who.push(`${esc(b.people)} ном.`);
  } else if (b.people) who.push(`${esc(b.people)} чел.`);
  const when = b.date2 ? `${fmtDate(b.date1)} – ${fmtDate(b.date2)}` : fmtDate(b.date1);
  if (when || who.length) L.push(`◷ ${[when, ...who].filter(Boolean).join('  ·  ')}`);
  const where = [];
  if (b.island) where.push(esc(b.island));
  if (b.transfer) where.push('трансфер');
  if (where.length) L.push(`⌖ ${where.join('  ·  ')}`);
  if (notes) { L.push(''); L.push(`<blockquote>${esc(notes)}</blockquote>`); }
  L.push('');
  L.push(`<i>Получена ${esc(b.received)}</i>`);
  return L.join('\n');
}

// ── база: таблица целиком, а не только первая страница ───────────────
async function scanAll(TableName) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const res = await ddb.send(new ScanCommand({ TableName, ExclusiveStartKey }));
    for (const i of res.Items || []) items.push(i);
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

const subHash = (endpoint) => crypto.createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 12);

async function dropSub(row) {
  try { await ddb.send(new DeleteCommand({ TableName: SUBS_TABLE, Key: { endpoint: row.endpoint } })); }
  catch (e) { console.error('drop sub', e.message); }
}
async function markSub(row, fails, failSince) {
  try {
    await ddb.send(new UpdateCommand({
      TableName: SUBS_TABLE, Key: { endpoint: row.endpoint },
      UpdateExpression: 'SET fails = :f, fail_since = :s',
      ConditionExpression: 'attribute_exists(endpoint)', // удалённую подписку не воскрешаем
      ExpressionAttributeValues: { ':f': fails, ':s': failSince },
    }));
  } catch (e) { if (e.name !== 'ConditionalCheckFailedException') console.error('mark sub', e.message); }
}

// ── Web Push (каждая отправка ограничена таймаутом) ─────────────────
// Возвращает { retry, ok, log }: retry — остались телефоны, на которые push не ушёл
async function pushAll(b) {
  const ok = new Set(String(b.push_ok || '').split(',').filter(Boolean));
  // успехи прошлых попыток остаются в журнале, ошибки заменяются свежим результатом
  const log = String(b.push_log || '').split(' | ').filter((x) => /:20\d:/.test(x));
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return { retry: false, ok, log };

  const subs = (await scanAll(SUBS_TABLE)).filter((row) => !ok.has(subHash(row.endpoint)));
  const payload = JSON.stringify({
    title: 'Новая заявка ALGA',
    body: `${b.fio || 'Без имени'} · ${TYPE_LABEL[b.service_type] || ''}`,
    tag: `alga-${b.id}`, // одинаковый tag — устройство заменит, а не задублирует уведомление
  });
  let retry = false;
  await Promise.all(subs.map(async (row) => {
    const t0 = Date.now();
    const who = row.email || '?';
    let host = '?'; try { host = new URL(row.endpoint).host; } catch (_) {}
    let subscription = null; try { subscription = JSON.parse(row.subscription); } catch (_) {}
    if (!subscription) { log.push(`${who}:ERR bad subscription:0ms:${host}`); await dropSub(row); return; }

    let err = {};
    // две попытки: сетевой сбой при первой не должен стоить заявки
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await withTimeout(webpush.sendNotification(subscription, payload, { TTL: PUSH_TTL, urgency: 'high' }), 9000);
        ok.add(subHash(row.endpoint));
        log.push(`${who}:${r.statusCode}:${Date.now() - t0}ms:${host}`);
        if (row.fails) await markSub(row, 0, 0);
        return;
      } catch (e) {
        err = e || {};
        if (err.statusCode === 404 || err.statusCode === 410) break; // подписка точно мертва — повторять нечего
      }
    }
    const reason = String(err.body || err.message || 'error').replace(/[|\s]+/g, ' ').slice(0, 80);
    log.push(`${who}:ERR ${err.statusCode || ''} ${reason}:${Date.now() - t0}ms:${host}`);
    console.error('push', host, err.statusCode || reason);

    // 404/410 — удаляем сразу; прочие сбои — только если их не меньше трёх и длятся они дольше суток
    if (err.statusCode === 404 || err.statusCode === 410) { await dropSub(row); return; }
    const fails = (+row.fails || 0) + 1;
    const failSince = +row.fail_since || Date.now();
    if (fails >= 3 && Date.now() - failSince > SUB_DEAD_MS) { await dropSub(row); return; }
    await markSub(row, fails, failSince);
    retry = true;
  }));
  return { retry, ok, log };
}

// Захватить заявку: true, если этот запуск теперь владеет ею (другой запуск её не обрабатывает)
async function claim(b, now) {
  try {
    await ddb.send(new UpdateCommand({
      TableName: BOOKINGS_TABLE, Key: { id: b.id },
      UpdateExpression: 'SET lock_until = :l',
      ConditionExpression: 'attribute_exists(id) AND (attribute_not_exists(lock_until) OR lock_until < :now)',
      ExpressionAttributeValues: { ':l': now + LOCK_MS, ':now': now },
    }));
    return true;
  } catch (e) {
    if (e.name !== 'ConditionalCheckFailedException') console.error('claim', b.id, e.message);
    return false;
  }
}

// Записать поля заявки; удалённую в админке заявку не воскрешаем
async function saveBooking(id, fields) {
  const keys = Object.keys(fields);
  await ddb.send(new UpdateCommand({
    TableName: BOOKINGS_TABLE, Key: { id },
    UpdateExpression: 'SET ' + keys.map((k) => `${k} = :${k}`).join(', '),
    ConditionExpression: 'attribute_exists(id)',
    ExpressionAttributeValues: Object.fromEntries(keys.map((k) => [`:${k}`, fields[k]])),
  }));
}

async function processBooking(id) {
  // после захвата перечитываем: другой запуск мог закончить эту заявку, пока мы читали таблицу
  const b = (await ddb.send(new GetCommand({ TableName: BOOKINGS_TABLE, Key: { id }, ConsistentRead: true }))).Item;
  if (!b || b.notified === true) return false;
  if (b.push_done === true) { await saveBooking(id, { notified: true, lock_until: 0 }); return false; }

  const tries = (+b.push_tries || 0) + 1;
  if (tries > MAX_TRIES) { await saveBooking(id, { push_done: true, notified: true, lock_until: 0 }); return false; }
  await saveBooking(id, { push_tries: tries }); // до отправки — чтобы упавшая функция не повторяла вечно

  let res = null;
  try { res = await pushAll(b); } catch (e) { console.error('push', id, e.message); }

  // Telegram — по желанию, одна попытка, результат не влияет на повторы
  if (TELEGRAM_ENABLED === '1' && tries === 1) {
    try { await tgSend(tgMessage(b)); } catch (e) { console.error('tg', e.message); }
  }

  const done = (res && !res.retry) || tries >= MAX_TRIES;
  const fields = { lock_until: 0 };
  if (res) { fields.push_ok = [...res.ok].join(','); fields.push_log = res.log.join(' | '); }
  if (done) { fields.push_done = true; fields.notified = true; }
  await saveBooking(id, fields);
  return done;
}

// ── handler (таймер) ────────────────────────────────────────────────
module.exports.handler = async () => {
  const started = Date.now();
  let items = [];
  try { items = await scanAll(BOOKINGS_TABLE); }
  catch (e) { console.error('scan bookings', e.message); return { statusCode: 500 }; }

  // сначала заявки, которые ещё не пробовали: зависший телефон не задержит новые
  const pending = items.filter((b) => b.notified !== true)
    .sort((a, b) => (+a.push_tries || 0) - (+b.push_tries || 0) || (a.created_ts || 0) - (b.created_ts || 0))
    .slice(0, 20);
  let sent = 0;
  for (const b of pending) {
    if (Date.now() - started > START_LIMIT_MS) break;
    if (!(await claim(b, Date.now()))) continue;
    try { if (await processBooking(b.id)) sent++; }
    catch (e) { console.error('booking', b.id, e.name === 'ConditionalCheckFailedException' ? 'удалена' : e.message); }
  }
  return { statusCode: 200, body: JSON.stringify({ pending: pending.length, sent }) };
};

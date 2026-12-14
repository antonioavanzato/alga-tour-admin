'use strict';

/**
 * ALGA — рассыльщик уведомлений (alga-notify)
 * ───────────────────────────────────────────
 * Запускается по таймеру (раз в минуту). Находит заявки, по которым
 * уведомления ещё не отправлены (notified != true), и шлёт Telegram + Web Push
 * с жёсткими таймаутами и повторами.
 *
 * Принцип: заявка сохранена → ОДИН push в PWA админки. Без повторов.
 *  • push_done ставится до отправки — лучше пропустить, чем задублировать;
 *  • Telegram выключен (TELEGRAM_ENABLED != '1'): из Yandex Cloud до него не
 *    достучаться. Если включить — одна попытка, без повторов по минутам.
 *  • Телефон клиента в уведомления не попадает (152-ФЗ: push идёт через
 *    зарубежные серверы Apple/Google, Telegram — тоже за рубежом).
 * Перед обработкой заявка «захватывается» условной записью lock_until, чтобы два
 * одновременных запуска таймера не отправили одно и то же дважды.
 */

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, ScanCommand, UpdateCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');
const webpush = require('web-push');
const https = require('https');

const {
  YDB_DOCUMENT_ENDPOINT, YC_ACCESS_KEY_ID, YC_SECRET_ACCESS_KEY,
  BOT_TOKEN, CHAT_IDS, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT,
  BOOKINGS_TABLE = 'alga_bookings', SUBS_TABLE = 'alga_push_subs',
  TELEGRAM_ENABLED = '0',
} = process.env;

const LOCK_MS = 90 * 1000; // дольше таймаута функции (60 с)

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

// ── Web Push (каждая отправка ограничена таймаутом) ─────────────────
async function pushAll(b) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return;
  let subs = [];
  try { subs = (await ddb.send(new ScanCommand({ TableName: SUBS_TABLE }))).Items || []; }
  catch (e) { console.error('scan subs', e.message); return; }
  const payload = JSON.stringify({
    title: 'Новая заявка ALGA',
    body: `${b.fio || 'Без имени'} · ${TYPE_LABEL[b.service_type] || ''}`,
    tag: `alga-${b.id}`, // одинаковый tag — устройство заменит, а не задублирует уведомление
  });
  const log = [];
  await Promise.allSettled(subs.map(async (row) => {
    const t0 = Date.now();
    let host = '?'; try { host = new URL(row.endpoint).host; } catch (_) {}
    let lastErr = null;
    // две попытки: сетевой сбой при первой не должен стоить заявки
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await withTimeout(webpush.sendNotification(JSON.parse(row.subscription), payload, { TTL: 3600, urgency: 'high' }), 9000);
        log.push(`${row.email || '?'}:${r.statusCode}:${Date.now() - t0}ms:${host}`);
        if (row.fails) { try { await ddb.send(new UpdateCommand({ TableName: SUBS_TABLE, Key: { endpoint: row.endpoint }, UpdateExpression: 'SET fails = :z', ExpressionAttributeValues: { ':z': 0 } })); } catch (_) {} }
        return;
      } catch (e) {
        lastErr = e;
        if (e.statusCode === 404 || e.statusCode === 410) break; // подписка точно мертва — повторять нечего
      }
    }
    const e = lastErr || {};
    log.push(`${row.email || '?'}:ERR ${e.statusCode || ''} ${String(e.body || e.message).slice(0, 80)}:${Date.now() - t0}ms:${host}`);
    const fails = (+row.fails || 0) + 1;
    // мёртвая подписка (404/410) или 3 неудачи подряд — удаляем; живой телефон переподпишется при открытии админки
    if (e.statusCode === 404 || e.statusCode === 410 || fails >= 3) {
      try { await ddb.send(new DeleteCommand({ TableName: SUBS_TABLE, Key: { endpoint: row.endpoint } })); } catch (_) {}
    } else {
      try { await ddb.send(new UpdateCommand({ TableName: SUBS_TABLE, Key: { endpoint: row.endpoint }, UpdateExpression: 'SET fails = :f', ExpressionAttributeValues: { ':f': fails } })); } catch (_) {}
      console.error('push', e.statusCode || e.message);
    }
  }));
  try { await ddb.send(new UpdateCommand({ TableName: BOOKINGS_TABLE, Key: { id: b.id }, UpdateExpression: 'SET push_log = :l', ExpressionAttributeValues: { ':l': log.join(' | ') } })); } catch (e) { console.error('push_log', e.message); }
}

// Захватить заявку: true, если этот запуск теперь владеет ею (другой запуск её не обрабатывает)
async function claim(b, now) {
  try {
    await ddb.send(new UpdateCommand({
      TableName: BOOKINGS_TABLE, Key: { id: b.id },
      UpdateExpression: 'SET lock_until = :l',
      ConditionExpression: 'attribute_not_exists(lock_until) OR lock_until < :now',
      ExpressionAttributeValues: { ':l': now + LOCK_MS, ':now': now },
    }));
    return true;
  } catch (e) {
    if (e.name !== 'ConditionalCheckFailedException') console.error('claim', b.id, e.message);
    return false;
  }
}

// ── handler (таймер) ────────────────────────────────────────────────
module.exports.handler = async () => {
  let items = [];
  try { items = (await ddb.send(new ScanCommand({ TableName: BOOKINGS_TABLE }))).Items || []; }
  catch (e) { console.error('scan bookings', e.message); return { statusCode: 500 }; }

  const pending = items.filter((b) => b.notified !== true).sort((a, b) => (a.created_ts || 0) - (b.created_ts || 0)).slice(0, 20);
  let sent = 0;
  for (const b of pending) {
    const now = Date.now();
    if (!(await claim(b, now))) continue;

    // push — один раз: сначала фиксируем push_done, потом отправляем
    if (b.push_done !== true) {
      try {
        await ddb.send(new UpdateCommand({
          TableName: BOOKINGS_TABLE, Key: { id: b.id },
          UpdateExpression: 'SET push_done = :t', ExpressionAttributeValues: { ':t': true },
        }));
        await pushAll(b);
        sent++;
      } catch (e) { console.error('push mark', b.id, e.message); }
    }

    // Telegram — по желанию, одна попытка, результат не влияет на повторы
    if (TELEGRAM_ENABLED === '1' && b.tg_done !== true) {
      try { await tgSend(tgMessage(b)); } catch (e) { console.error('tg', e.message); }
    }

    try {
      await ddb.send(new UpdateCommand({
        TableName: BOOKINGS_TABLE, Key: { id: b.id },
        UpdateExpression: 'SET notified = :n, lock_until = :z',
        ExpressionAttributeValues: { ':n': true, ':z': 0 },
      }));
    } catch (e) { console.error('update notified', b.id, e.message); }
  }
  return { statusCode: 200, body: JSON.stringify({ pending: pending.length, sent }) };
};

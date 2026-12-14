'use strict';

/**
 * ALGA — API админ-панели (admin-api)
 * ───────────────────────────────────
 * Обслуживает PWA-админку (admin/index.html на GitHub Pages).
 * Действия (?action=…):
 *   login     POST  {email,password}          → {token,email}
 *   vapid     GET                             → {key}
 *   subscribe POST  {subscription, replace?}  → {ok:true, removed}  (replace:true — удалить старые подписки аккаунта)
 *   bookings  GET                             → {bookings:[…]}   (новые сверху)
 *   status    POST  {id,status}               → {ok:true}
 *   delete    POST  {id}                       → {ok:true}
 *   pk_reg_begin   POST (вход)  → параметры для создания ключа Face ID
 *   pk_reg_finish  POST (вход)  {token,id,clientDataJSON,authenticatorData,publicKey,alg} → {ok:true}
 *   pk_login_begin POST         → параметры для входа по Face ID
 *   pk_login       POST         {token,id,clientDataJSON,authenticatorData,signature} → {token,email}
 * Все действия кроме login/vapid требуют заголовок X-Alga-Token.
 *
 * URL функции: https://functions.yandexcloud.net/d4eeoorunareer57v93t
 * Админка на другом домене → нужны CORS-заголовки на каждом ответе.
 */

const { DynamoDBClient, CreateTableCommand, ListTablesCommand } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand, GetCommand, ScanCommand, UpdateCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const {
  YDB_DOCUMENT_ENDPOINT,
  YC_ACCESS_KEY_ID,
  YC_SECRET_ACCESS_KEY,
  JWT_SECRET,
  ADMIN_EMAILS,
  ADMIN_PASSWORD,
  VAPID_PUBLIC_KEY,
  BOOKINGS_TABLE = 'alga_bookings',
  SUBS_TABLE = 'alga_push_subs',
  PASSKEYS_TABLE = 'alga_passkeys',
  PASSKEY_RP_ID = 'antonioavanzato.github.io',
  PASSKEY_ORIGIN = 'https://antonioavanzato.github.io',
} = process.env;

const ddb = DynamoDBDocumentClient.from(
  new DynamoDBClient({
    region: 'ru-central1',
    endpoint: YDB_DOCUMENT_ENDPOINT,
    credentials: { accessKeyId: YC_ACCESS_KEY_ID, secretAccessKey: YC_SECRET_ACCESS_KEY },
  }),
  { marshallOptions: { removeUndefinedValues: true } }
);

const ADMINS = (ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const VALID_STATUS = new Set(['new', 'progress', 'done', 'cancel']);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Alga-Token',
  'Access-Control-Max-Age': '86400',
};
const json = (code, obj) => ({ statusCode: code, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS }, body: JSON.stringify(obj) });

function parseBody(event) {
  let raw = event.body || '';
  if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (e) { return {}; }
}

function getHeader(event, name) {
  const h = event.headers || {};
  return h[name] || h[name.toLowerCase()] || h[name.toUpperCase()] || null;
}

function requireAuth(event) {
  const token = getHeader(event, 'X-Alga-Token');
  if (!token) return null;
  try {
    const p = jwt.verify(token, JWT_SECRET);
    // сессией считается только токен входа (с почтой); служебные токены Face ID (с полем pk) — нет
    return p && p.email && !p.pk ? p : null;
  } catch (e) { return null; }
}

// ── действия ────────────────────────────────────────────────────────
async function login(body) {
  const email = (body.email || '').trim().toLowerCase();
  const password = body.password || '';
  if (!ADMINS.includes(email) || password !== ADMIN_PASSWORD) return json(401, { error: 'invalid' });
  const token = jwt.sign({ email }, JWT_SECRET, { expiresIn: '30d' });
  return json(200, { token, email });
}

async function listBookings() {
  const items = [];
  let ExclusiveStartKey;
  do {
    const res = await ddb.send(new ScanCommand({ TableName: BOOKINGS_TABLE, ExclusiveStartKey }));
    (res.Items || []).forEach((i) => items.push(i));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  items.sort((a, b) => (b.created_ts || 0) - (a.created_ts || 0));
  return json(200, { bookings: items });
}

async function setStatus(body) {
  const id = (body.id || '').toString();
  const status = (body.status || '').toString();
  if (!id || !VALID_STATUS.has(status)) return json(400, { error: 'bad request' });
  await ddb.send(new UpdateCommand({
    TableName: BOOKINGS_TABLE, Key: { id },
    UpdateExpression: 'SET #s = :s', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': status },
  }));
  return json(200, { ok: true });
}

async function remove(body) {
  const id = (body.id || '').toString();
  if (!id) return json(400, { error: 'bad request' });
  await ddb.send(new DeleteCommand({ TableName: BOOKINGS_TABLE, Key: { id } }));
  return json(200, { ok: true });
}

async function subscribe(body, auth) {
  const sub = body.subscription;
  if (!sub || !sub.endpoint) return json(400, { error: 'bad request' });
  await ddb.send(new PutCommand({
    TableName: SUBS_TABLE,
    Item: { endpoint: sub.endpoint, subscription: JSON.stringify(sub), email: auth.email, created_ts: Date.now() },
  }));
  // «Переподключить уведомления»: оставить у этого аккаунта только свежую подписку, старые (мёртвые) удалить
  let removed = 0;
  if (body.replace === true) {
    const me = String(auth.email || '').toLowerCase();
    let ExclusiveStartKey;
    do {
      const res = await ddb.send(new ScanCommand({ TableName: SUBS_TABLE, ExclusiveStartKey }));
      for (const row of res.Items || []) {
        if (String(row.email || '').toLowerCase() === me && row.endpoint !== sub.endpoint) {
          try { await ddb.send(new DeleteCommand({ TableName: SUBS_TABLE, Key: { endpoint: row.endpoint } })); removed++; } catch (e) { console.error('unsub', e.message); }
        }
      }
      ExclusiveStartKey = res.LastEvaluatedKey;
    } while (ExclusiveStartKey);
  }
  return json(200, { ok: true, removed });
}

// ── вход по Face ID (WebAuthn / passkey), без внешних библиотек ──────
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const RP_HASH = sha256(Buffer.from(PASSKEY_RP_ID));

async function ensurePasskeyTable() {
  const names = ((await rawClient.send(new ListTablesCommand({}))).TableNames) || [];
  if (names.includes(PASSKEYS_TABLE)) return;
  await rawClient.send(new CreateTableCommand({ TableName: PASSKEYS_TABLE, KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }], AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }] }));
  for (let i = 0; i < 10; i++) { // таблица появляется не мгновенно
    await new Promise((r) => setTimeout(r, 700));
    const n = ((await rawClient.send(new ListTablesCommand({}))).TableNames) || [];
    if (n.includes(PASSKEYS_TABLE)) return;
  }
}
// проверка clientDataJSON и authenticatorData, общая для создания ключа и входа
function checkClient(clientDataB64, authDataB64, type, challenge) {
  const cd = JSON.parse(fromB64u(clientDataB64).toString('utf8'));
  if (cd.type !== type) throw new Error('type');
  if (cd.challenge !== challenge) throw new Error('challenge');
  if (cd.origin !== PASSKEY_ORIGIN) throw new Error('origin');
  const ad = fromB64u(authDataB64);
  if (ad.length < 37 || !ad.subarray(0, 32).equals(RP_HASH)) throw new Error('rp');
  if (!(ad[32] & 0x01) || !(ad[32] & 0x04)) throw new Error('uv'); // присутствие + Face ID
  return ad;
}
function pkChallenge(purpose, email) {
  const ch = b64u(crypto.randomBytes(32));
  const token = jwt.sign({ pk: purpose, ch, pe: email || '' }, JWT_SECRET, { expiresIn: '5m' });
  return { ch, token };
}
function readPkToken(token, purpose) {
  const p = jwt.verify(String(token || ''), JWT_SECRET);
  if (p.pk !== purpose || !p.ch) throw new Error('token');
  return p;
}

async function pkRegBegin(auth) {
  const { ch, token } = pkChallenge('reg', auth.email);
  return json(200, { challenge: ch, token, rpId: PASSKEY_RP_ID, userId: b64u(sha256(Buffer.from(auth.email)).subarray(0, 16)), email: auth.email });
}
async function pkRegFinish(body, auth) {
  try {
    const t = readPkToken(body.token, 'reg');
    if (t.pe !== auth.email) return json(400, { error: 'bad token' });
    checkClient(body.clientDataJSON, body.authenticatorData, 'webauthn.create', t.ch);
    const alg = Number(body.alg);
    if (alg !== -7 && alg !== -257) return json(400, { error: 'alg' });
    crypto.createPublicKey({ key: fromB64u(body.publicKey), format: 'der', type: 'spki' }); // ключ читается
    await ensurePasskeyTable();
    await ddb.send(new PutCommand({ TableName: PASSKEYS_TABLE, Item: { id: String(body.id), email: auth.email, pub: String(body.publicKey), alg, counter: 0, created_ts: Date.now() } }));
    return json(200, { ok: true });
  } catch (e) { console.error('pk reg', e.message); return json(400, { error: 'verify failed' }); }
}
async function pkLoginBegin() {
  const { ch, token } = pkChallenge('login');
  return json(200, { challenge: ch, token, rpId: PASSKEY_RP_ID });
}
async function pkLogin(body) {
  try {
    const t = readPkToken(body.token, 'login');
    const ad = checkClient(body.clientDataJSON, body.authenticatorData, 'webauthn.get', t.ch);
    let cred = null;
    try { cred = (await ddb.send(new GetCommand({ TableName: PASSKEYS_TABLE, Key: { id: String(body.id) } }))).Item; } catch (e) {}
    if (!cred) return json(401, { error: 'unknown key' });
    const email = String(cred.email || '').toLowerCase();
    if (!ADMINS.includes(email)) return json(401, { error: 'not admin' });
    const key = crypto.createPublicKey({ key: fromB64u(cred.pub), format: 'der', type: 'spki' });
    const signed = Buffer.concat([ad, sha256(fromB64u(body.clientDataJSON))]);
    if (!crypto.verify('sha256', signed, key, fromB64u(body.signature))) return json(401, { error: 'bad signature' });
    const counter = ad.readUInt32BE(33);
    if (counter && cred.counter && counter <= cred.counter) return json(401, { error: 'counter' }); // копия ключа
    try { await ddb.send(new UpdateCommand({ TableName: PASSKEYS_TABLE, Key: { id: cred.id }, UpdateExpression: 'SET #c = :c, used_ts = :u', ExpressionAttributeNames: { '#c': 'counter' }, ExpressionAttributeValues: { ':c': counter, ':u': Date.now() } })); } catch (e) {}
    const token = jwt.sign({ email }, JWT_SECRET, { expiresIn: '30d' });
    return json(200, { token, email });
  } catch (e) { console.error('pk login', e.message); return json(401, { error: 'verify failed' }); }
}

// одноразовая инициализация таблиц Document API (защищено JWT_SECRET)
const rawClient = new DynamoDBClient({
  region: 'ru-central1', endpoint: YDB_DOCUMENT_ENDPOINT,
  credentials: { accessKeyId: YC_ACCESS_KEY_ID, secretAccessKey: YC_SECRET_ACCESS_KEY },
});
async function initTables() {
  const existing = new Set(((await rawClient.send(new ListTablesCommand({}))).TableNames) || []);
  const specs = [
    { TableName: BOOKINGS_TABLE, KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }], AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }] },
    { TableName: SUBS_TABLE, KeySchema: [{ AttributeName: 'endpoint', KeyType: 'HASH' }], AttributeDefinitions: [{ AttributeName: 'endpoint', AttributeType: 'S' }] },
  ];
  const created = [];
  for (const s of specs) { if (!existing.has(s.TableName)) { await rawClient.send(new CreateTableCommand(s)); created.push(s.TableName); } }
  return json(200, { ok: true, created, existing: [...existing] });
}

// ── handler ─────────────────────────────────────────────────────────
module.exports.handler = async (event) => {
  const method = (event.httpMethod || 'GET').toUpperCase();
  if (method === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };

  const params = event.queryStringParameters || {};
  const action = params.action || '';
  const body = method === 'POST' ? parseBody(event) : {};

  try {
    if (action === 'init') {
      if (getHeader(event, 'X-Init-Secret') !== JWT_SECRET) return json(403, { error: 'forbidden' });
      return await initTables();
    }
    if (action === 'login') return await login(body);
    if (action === 'vapid') return json(200, { key: VAPID_PUBLIC_KEY });
    if (action === 'pk_login_begin') return await pkLoginBegin();
    if (action === 'pk_login') return await pkLogin(body);

    // ниже — только для авторизованных
    const auth = requireAuth(event);
    if (!auth) return json(401, { error: 'unauthorized' });

    if (action === 'bookings') return await listBookings();
    if (action === 'status') return await setStatus(body);
    if (action === 'delete') return await remove(body);
    if (action === 'subscribe') return await subscribe(body, auth);
    if (action === 'pk_reg_begin') return await pkRegBegin(auth);
    if (action === 'pk_reg_finish') return await pkRegFinish(body, auth);

    return json(404, { error: 'unknown action' });
  } catch (e) {
    console.error(action, e.message);
    return json(500, { error: 'server error' });
  }
};

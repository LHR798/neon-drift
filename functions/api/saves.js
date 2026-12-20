/* ============================================================
   NEON DRIFT · 云端存档 API（v10.5.0）
   Cloudflare Pages Functions + D1

   路由（Pages 自动按文件路径映射）：
     POST /api/saves              { op:'put'|'load'|'del', pw, save? }
     GET  /api/saves?health=1     健康检查（部署后自检）

   设计：
     · 玩家自己设一个 4–32 位密码；服务端只保存 SHA-256(盐 + 密码) 的摘要，
       不落明文密码。摘要即主键：同一密码再次存档 = 覆盖为最新一局。
     · op=put  写入整局快照（玩家 / 敌人 / Boss / 波次 / 分数 / 升级…）
       op=load 取回快照（换设备输入同一个密码即可续玩）
       op=del  删除该密码的存档
     · 密码不存在 / 被删 一律返回 404 NOT_FOUND，不泄露任何额外信息。
     · 绑定要求同 scores：Pages 项目 Settings → Functions → D1 database
       bindings，变量名 DB（与 /api/scores 共用同一个库）。
     · 表 saves 会在首次请求时用 CREATE TABLE IF NOT EXISTS 懒建表，
       因此只部署代码也能直接跑（schema.sql 已同步补上该表）。
   ============================================================ */

const LIMITS = {
  pwMin: 4,
  pwMax: 32,
  saveMaxChars: 200000,   // 单份快照 JSON 上限（正常一局 ~30–60 KB）
  verMax: 24,
  /* 限频：同一 IP 在窗口内的请求上限（内存计数，按 isolates 独立） */
  rateWindowSec: 60,
  rateMaxPut: 30,
  rateMaxLoad: 60
};

const KEY_SALT = 'neon-drift-save-v1';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, max-age=0'
};

function json(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: CORS });
}
function fail(msg, status, extra) {
  return json(Object.assign({ ok: false, error: msg }, extra || {}), status || 400);
}

function clientIp(request) {
  return (request.headers.get('CF-Connecting-IP') ||
          request.headers.get('X-Forwarded-For') ||
          '0.0.0.0').split(',')[0].trim();
}

async function sha256hex(str) {
  try {
    const data = new TextEncoder().encode(str);
    const buf = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(buf))
      .map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (_) { return ''; }
}

/* 只存密码摘要：拿到数据库也无法直接还原明文密码 */
async function keyOf(pw) {
  const h = await sha256hex(KEY_SALT + '|' + pw);
  return h ? h.slice(0, 48) : '';
}

async function ipHash(ip) {
  try {
    const h = await sha256hex(ip + '|neon-drift-save-ip');
    return h ? h.slice(0, 24) : 'unknown';
  } catch (_) { return 'unknown'; }
}

/* ---------- 限频（按 IP 分桶，固定窗口） ---------- */
const rateCtr = new Map();
function rateOk(ip, kind) {
  const now = Date.now();
  const win = LIMITS.rateWindowSec * 1000;
  const k = ip + '|' + kind;
  let e = rateCtr.get(k);
  if (!e || now - e.t > win) { e = { t: now, n: 0 }; rateCtr.set(k, e); }
  if (rateCtr.size > 4000) rateCtr.clear();
  e.n++;
  const max = kind === 'put' ? LIMITS.rateMaxPut : LIMITS.rateMaxLoad;
  return e.n <= max;
}

/* ---------- 懒建表（按 DB 实例记，绑定或库被换时会自动重建） ---------- */
const schemaChecked = new WeakMap();
async function ensureSchema(db) {
  if (!db || typeof db !== 'object' || schemaChecked.get(db)) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS saves (
      key        TEXT    PRIMARY KEY,
      payload    TEXT    NOT NULL,
      ver        TEXT    NOT NULL DEFAULT '',
      size       INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      ip_hash    TEXT    NOT NULL DEFAULT ''
    )`).run();
  schemaChecked.set(db, true);
}
function isNoTable(e) {
  return /no such table|does not exist|SQLITE_ERROR/i.test(String(e && e.message || e));
}
async function withSchemaRetry(db, fn) {
  try { return await fn(); }
  catch (e) {
    if (!isNoTable(e)) throw e;
    schemaChecked.delete(db);
    await ensureSchema(db);
    return await fn();
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  if (!env || !env.DB) {
    return fail('D1_NOT_BOUND', 503, {
      hint: '请在 Pages 项目 Settings → Functions → D1 database bindings 添加变量名为 DB 的绑定，然后重新部署'
    });
  }
  if (url.searchParams.get('health') !== '1') {
    return fail('BAD_REQUEST', 400, { hint: 'POST /api/saves  { op:"put"|"load"|"del", pw, save? }' });
  }
  try {
    return await withSchemaRetry(env.DB, async () => {
      await ensureSchema(env.DB);
      const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM saves').first();
      return json({ ok: true, service: 'neon-drift-saves', bound: true,
                    rows: r ? r.n : 0, time: Date.now() });
    });
  } catch (e) {
    return fail('DB_ERROR', 500, { msg: String(e && e.message || e).slice(0, 160) });
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env || !env.DB) {
    return fail('D1_NOT_BOUND', 503, {
      hint: '请在 Pages 项目 Settings → Functions → D1 database bindings 添加变量名为 DB 的绑定，然后重新部署'
    });
  }
  let body = null;
  try { body = await request.json(); } catch (_) { return fail('BAD_JSON', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('BAD_BODY', 400);

  const op = typeof body.op === 'string' ? body.op : '';
  if (op !== 'put' && op !== 'load' && op !== 'del') return fail('BAD_OP', 400);

  const ip = clientIp(request);
  if (!rateOk(ip, op === 'put' ? 'put' : 'load')) return fail('RATE_LIMITED', 429);

  const pw = typeof body.pw === 'string' ? body.pw.trim() : '';
  if (pw.length < LIMITS.pwMin || pw.length > LIMITS.pwMax) return fail('BAD_PASSWORD', 400);

  const key = await keyOf(pw);
  if (!key) return fail('CRYPTO_UNAVAILABLE', 500);

  try {
    return await withSchemaRetry(env.DB, async () => {
      await ensureSchema(env.DB);
      const nowSec = Math.floor(Date.now() / 1000);

      if (op === 'put') {
        const save = body.save;
        if (!save || typeof save !== 'object' || Array.isArray(save)) return fail('BAD_SAVE', 400);
        let payload = '';
        try { payload = JSON.stringify(save); } catch (_) { return fail('BAD_SAVE', 400); }
        if (payload.length < 2) return fail('BAD_SAVE', 400);
        if (payload.length > LIMITS.saveMaxChars) return fail('SAVE_TOO_LARGE', 413);
        const ver = (typeof save.ver === 'string' ? save.ver : '').slice(0, LIMITS.verMax);
        const iph = await ipHash(ip);
        await env.DB.prepare(
          `INSERT INTO saves (key, payload, ver, size, created_at, updated_at, ip_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             payload    = excluded.payload,
             ver        = excluded.ver,
             size       = excluded.size,
             updated_at = excluded.updated_at,
             ip_hash    = excluded.ip_hash`
        ).bind(key, payload, ver, payload.length, nowSec, nowSec, iph).run();
        return json({ ok: true, op: 'put', size: payload.length, updatedAt: nowSec });
      }

      if (op === 'load') {
        const row = await env.DB.prepare(
          'SELECT payload, ver, updated_at FROM saves WHERE key = ?'
        ).bind(key).first();
        if (!row) return fail('NOT_FOUND', 404);
        let save = null;
        try { save = JSON.parse(row.payload); } catch (_) { return fail('CORRUPT_SAVE', 500); }
        return json({ ok: true, op: 'load', save: save,
                      ver: row.ver, updatedAt: row.updated_at });
      }

      /* op === 'del' */
      await env.DB.prepare('DELETE FROM saves WHERE key = ?').bind(key).run();
      return json({ ok: true, op: 'del' });
    });
  } catch (e) {
    return fail('DB_ERROR', 500, { msg: String(e && e.message || e).slice(0, 160) });
  }
}

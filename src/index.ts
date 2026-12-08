// Worker chính: API cho giao diện web + trang hủy đăng ký.
import { countSql, syncQueueSql } from './audience';
import { DEFAULT_SETTINGS, deliver, imageProblems, loadSettings, Settings, smtpOptions } from './mail';
import { SmtpError, testConnection } from './smtp';
import { countStats, statsOf } from './stats';
import {
  Env,
  HttpError,
  b64urlDecode,
  encryptText,
  errMsg,
  escapeHtml,
  hmac,
  isValidEmail,
  json,
  normKey,
  normalizeEmail,
  safeEqual,
} from './util';

export { CampaignSender } from './sender';

const COOKIE = 'em_sess';
const SESSION_DAYS = 7;

// ---------------------------------------------------------------- auth
async function makeSession(env: Env): Promise<string> {
  const exp = Date.now() + SESSION_DAYS * 86400000;
  return `${exp}.${await hmac(env.APP_SECRET, 'session:' + exp)}`;
}

async function isAuthed(req: Request, env: Env): Promise<boolean> {
  const cookie = req.headers.get('cookie') || '';
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(cookie);
  if (!m) return false;
  const [exp, sig] = m[1].split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(sig, await hmac(env.APP_SECRET, 'session:' + exp));
}

function cookieHeader(value: string, maxAge: number, secure: boolean) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

// ---------------------------------------------------------------- helpers
async function body<T = Record<string, unknown>>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, 'Dữ liệu gửi lên không hợp lệ');
  }
}

const str = (v: unknown, max = 1000) => String(v ?? '').slice(0, max);
const int = (v: unknown, def = 0) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? n : def;
};

function idsJson(v: unknown): string {
  const arr = Array.isArray(v) ? v : [];
  return JSON.stringify([...new Set(arr.map(Number).filter((n) => Number.isInteger(n) && n > 0))]);
}

function cleanFields(v: unknown): string {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, 50)) {
      const key = normKey(k).slice(0, 64);
      if (key && val != null && String(val).trim() !== '') out[key] = String(val).trim().slice(0, 1000);
    }
  }
  return JSON.stringify(out);
}

function csvCell(v: unknown): string {
  const s = String(v ?? '');
  return /[",\r\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function stub(env: Env, campaignId: number) {
  return env.SENDER.get(env.SENDER.idFromName('campaign:' + campaignId));
}

async function getCampaign(db: D1Database, id: number) {
  const c = await db.prepare('SELECT * FROM campaigns WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!c) throw new HttpError(404, 'Không tìm thấy chiến dịch');
  return c;
}

// Trạng thái chiến dịch cho trang web tự làm mới: không kèm nội dung email (có thể tới ~2MB vì có ảnh)
const CAMPAIGN_STATUS_COLS =
  'id, status, next_send_at, last_error, started_at, finished_at, delay_min, delay_max, n_total, n_pending, n_sent, n_failed, n_skipped';


async function saveSetting(db: D1Database, key: string, value: string) {
  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value).run();
}

// ---------------------------------------------------------------- API
async function api(req: Request, env: Env, url: URL): Promise<Response> {
  const db = env.DB;
  const path = url.pathname.replace(/\/+$/, '');
  const method = req.method;
  const secure = url.protocol === 'https:';

  if (!env.ADMIN_PASSWORD || !env.APP_SECRET) {
    throw new HttpError(500, 'Chưa cấu hình secret ADMIN_PASSWORD và APP_SECRET cho Worker (xem README).');
  }

  if (path === '/api/login' && method === 'POST') {
    const b = await body<{ password?: string }>(req);
    const a = await hmac(env.APP_SECRET, 'pw:' + str(b.password, 500));
    const e = await hmac(env.APP_SECRET, 'pw:' + env.ADMIN_PASSWORD);
    if (!safeEqual(a, e)) {
      await new Promise((r) => setTimeout(r, 800));
      throw new HttpError(401, 'Sai mật khẩu');
    }
    return json({ ok: true }, 200, { 'set-cookie': cookieHeader(await makeSession(env), SESSION_DAYS * 86400, secure) });
  }
  if (path === '/api/logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'set-cookie': cookieHeader('', 0, secure) });
  }
  const authed = await isAuthed(req, env);
  if (path === '/api/me') return json({ authed });
  if (!authed) throw new HttpError(401, 'Chưa đăng nhập');
  if (method !== 'GET' && req.headers.get('x-requested-with') !== 'fetch') throw new HttpError(403, 'Yêu cầu không hợp lệ');

  let m: RegExpExecArray | null;

  // ---------- Settings
  if (path === '/api/settings' && method === 'GET') {
    const s = await loadSettings(db);
    const { smtp_pass, ...rest } = s;
    return json({ ...rest, has_password: !!smtp_pass });
  }
  if (path === '/api/settings' && method === 'PUT') {
    const b = await body<Record<string, unknown>>(req);
    const stmts: D1PreparedStatement[] = [];
    const put = (k: string, v: string) =>
      stmts.push(db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, v));
    for (const k of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
      if (k === 'smtp_pass' || k === 'public_url' || !(k in b)) continue;
      let v = str(b[k], k === 'unsub_footer' ? 5000 : 300).trim();
      if (k === 'from_email' || k === 'reply_to') {
        v = normalizeEmail(v);
        if (v && !isValidEmail(v)) throw new HttpError(400, `Email không hợp lệ: ${v}`);
      }
      if (k === 'smtp_port' && (int(v) < 1 || int(v) > 65535)) throw new HttpError(400, 'Cổng SMTP không hợp lệ');
      put(k, v);
    }
    const pass = str(b.smtp_pass, 500);
    if (pass) put('smtp_pass', await encryptText(env.APP_SECRET, pass));
    put('public_url', url.origin);
    await db.batch(stmts);
    return json({ ok: true });
  }
  if (path === '/api/settings/test' && method === 'POST') {
    const b = await body<Record<string, unknown>>(req);
    const s = await loadSettings(db);
    for (const k of ['smtp_host', 'smtp_port', 'smtp_security', 'smtp_user', 'helo_name', 'from_email'] as const) {
      if (b[k] != null && String(b[k]).trim() !== '') s[k] = String(b[k]).trim();
    }
    if (b.smtp_pass) s.smtp_pass = await encryptText(env.APP_SECRET, str(b.smtp_pass, 500));
    let log: string[] = [];
    try {
      log = await testConnection(await smtpOptions(env, s));
      return json({ ok: true, log });
    } catch (e) {
      return json({ ok: false, error: errMsg(e), log: (e as { log?: string[] }).log ?? log });
    }
  }
  if (path === '/api/test-email' && method === 'POST') {
    const b = await body<Record<string, unknown>>(req);
    const to = normalizeEmail(str(b.to));
    if (!isValidEmail(to)) throw new HttpError(400, 'Email nhận thử không hợp lệ');
    const s = await loadSettings(db);
    if (!s.public_url) s.public_url = url.origin;
    let subject = str(b.subject, 1000);
    let html = str(b.html, 3_000_000);
    if (b.campaign_id && (!subject || !html)) {
      const c = await getCampaign(db, int(b.campaign_id));
      subject ||= String(c.subject || '');
      html ||= String(c.html || '');
    }
    if (!subject) subject = 'Email thử nghiệm từ công cụ gửi mail';
    if (!html) html = '<p>Xin chào {{ten|bạn}},</p><p>Đây là email thử nghiệm. Nếu bạn nhận được, cấu hình SMTP đã hoạt động.</p>';
    const r = (await db.prepare('SELECT email, name, fields FROM recipients WHERE email = ? LIMIT 1').bind(to).first<{
      email: string;
      name: string;
      fields: string;
    }>()) ?? { email: to, name: 'Nguyễn Văn A', fields: '{}' };
    const imgWarn = imageProblems(html);
    try {
      const res = await deliver(env, s, { subject: '[TEST] ' + subject, html }, r);
      return json({ ok: true, response: res, warning: imgWarn.length ? imgWarn.join('; ') : undefined });
    } catch (e) {
      return json({ ok: false, error: errMsg(e) });
    }
  }

  // ---------- Lists
  if (path === '/api/lists' && method === 'GET') {
    const { results } = await db
      .prepare('SELECT id, name, created_at, n AS count FROM lists ORDER BY id DESC')
      .all();
    return json(results);
  }
  if (path === '/api/lists' && method === 'POST') {
    const b = await body<{ name?: string }>(req);
    const name = str(b.name, 200).trim() || 'Danh sách mới';
    const r = await db.prepare('INSERT INTO lists (name, created_at) VALUES (?, ?) RETURNING id').bind(name, Date.now()).first<{ id: number }>();
    return json({ id: r!.id, name });
  }
  if ((m = /^\/api\/lists\/(\d+)$/.exec(path))) {
    const id = int(m[1]);
    if (method === 'PUT') {
      const b = await body<{ name?: string }>(req);
      await db.prepare('UPDATE lists SET name = ? WHERE id = ?').bind(str(b.name, 200).trim() || 'Danh sách', id).run();
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await db.batch([db.prepare('DELETE FROM recipients WHERE list_id = ?').bind(id), db.prepare('DELETE FROM lists WHERE id = ?').bind(id)]);
      return json({ ok: true });
    }
  }
  if ((m = /^\/api\/lists\/(\d+)\/recipients$/.exec(path))) {
    const id = int(m[1]);
    if (method === 'GET') {
      const q = str(url.searchParams.get('q'), 200).trim();
      const size = Math.min(500, Math.max(10, int(url.searchParams.get('size'), 50)));
      const page = Math.max(1, int(url.searchParams.get('page'), 1));
      let where = 'r.list_id = ?';
      const args: unknown[] = [id];
      if (q) {
        where += " AND (r.email LIKE ? ESCAPE '\\' OR r.name LIKE ? ESCAPE '\\' OR r.fields LIKE ? ESCAPE '\\')";
        const p = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
        args.push(p.toLowerCase(), p, p);
      }
      // Không tìm kiếm: lấy số người nhận đã lưu sẵn thay vì đếm lại cả danh sách
      const total = q
        ? await db.prepare(`SELECT COUNT(*) AS n FROM recipients r WHERE ${where}`).bind(...args).first<{ n: number }>()
        : await db.prepare('SELECT n FROM lists WHERE id = ?').bind(id).first<{ n: number }>();
      const { results } = await db
        .prepare(
          `SELECT r.id, r.email, r.name, r.fields, r.created_at, EXISTS(SELECT 1 FROM suppressions s WHERE s.email = r.email) AS blocked
           FROM recipients r WHERE ${where} ORDER BY r.id LIMIT ? OFFSET ?`,
        )
        .bind(...args, size, (page - 1) * size)
        .all();
      return json({ total: total?.n ?? 0, page, size, rows: results });
    }
    if (method === 'POST') {
      const b = await body<Record<string, unknown>>(req);
      const email = normalizeEmail(str(b.email));
      if (!isValidEmail(email)) throw new HttpError(400, `Email không hợp lệ: ${email}`);
      const r = await db
        .prepare('INSERT INTO recipients (list_id, email, name, fields, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(list_id, email) DO NOTHING')
        .bind(id, email, str(b.name, 200).trim(), cleanFields(b.fields), Date.now())
        .run();
      if (!r.meta.changes) throw new HttpError(409, 'Email này đã có trong danh sách');
      await db.prepare('UPDATE lists SET n = n + 1 WHERE id = ?').bind(id).run();
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await db.batch([db.prepare('DELETE FROM recipients WHERE list_id = ?').bind(id), db.prepare('UPDATE lists SET n = 0 WHERE id = ?').bind(id)]);
      return json({ ok: true });
    }
  }
  if ((m = /^\/api\/lists\/(\d+)\/import$/.exec(path)) && method === 'POST') {
    const id = int(m[1]);
    if (!(await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(id).first())) throw new HttpError(404, 'Không tìm thấy danh sách');
    const b = await body<{ rows?: { email?: string; name?: string; fields?: unknown }[]; mode?: string }>(req);
    const rows = Array.isArray(b.rows) ? b.rows.slice(0, 2000) : [];
    const update = b.mode === 'update';
    const valid: [string, string, string][] = [];
    const seen = new Set<string>();
    let invalid = 0;
    for (const r of rows) {
      const email = normalizeEmail(str(r.email, 300));
      if (!isValidEmail(email)) {
        invalid++;
        continue;
      }
      if (seen.has(email)) continue;
      seen.add(email);
      valid.push([email, str(r.name, 200).trim(), cleanFields(r.fields)]);
    }
    // Đếm những email đã có (tra chỉ mục, chỉ đọc đúng các email này) thay vì đếm cả danh sách trước và sau khi nhập
    const lookups: D1PreparedStatement[] = [];
    for (let i = 0; i < valid.length; i += 90) {
      const c = valid.slice(i, i + 90);
      lookups.push(
        db.prepare(`SELECT COUNT(*) AS n FROM recipients WHERE list_id = ? AND email IN (${c.map(() => '?').join(',')})`).bind(id, ...c.map((v) => v[0])),
      );
    }
    let existing = 0;
    for (let i = 0; i < lookups.length; i += 50) {
      for (const r of await db.batch<{ n: number }>(lookups.slice(i, i + 50))) existing += r.results[0]?.n ?? 0;
    }
    const now = Date.now();
    // Chế độ cập nhật: chỉ ghi khi tên/dữ liệu thực sự thay đổi (mỗi dòng ghi đều tính vào hạn mức)
    const newName = "CASE WHEN excluded.name <> '' THEN excluded.name ELSE recipients.name END";
    const newFields = 'json_patch(recipients.fields, excluded.fields)';
    const conflict = update
      ? `DO UPDATE SET name = ${newName}, fields = ${newFields} WHERE ${newName} IS NOT recipients.name OR ${newFields} IS NOT recipients.fields`
      : 'DO NOTHING';
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < valid.length; i += 15) {
      const chunk = valid.slice(i, i + 15);
      stmts.push(
        db
          .prepare(
            `INSERT INTO recipients (list_id, email, name, fields, created_at) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?)').join(', ')} ON CONFLICT(list_id, email) ${conflict}`,
          )
          .bind(...chunk.flatMap(([e, n, f]) => [id, e, n, f, now])),
      );
    }
    let changes = 0;
    for (let i = 0; i < stmts.length; i += 50) {
      for (const r of await db.batch(stmts.slice(i, i + 50))) changes += r.meta.changes ?? 0;
    }
    const inserted = Math.max(0, valid.length - existing);
    if (inserted) await db.prepare('UPDATE lists SET n = n + ? WHERE id = ?').bind(inserted, id).run();
    return json({
      inserted,
      existing: valid.length - inserted,
      duplicates: rows.length - invalid - valid.length,
      invalid,
      updated: update ? Math.max(0, changes - inserted) : 0,
    });
  }
  if ((m = /^\/api\/lists\/(\d+)\/export$/.exec(path)) && method === 'GET') {
    const id = int(m[1]);
    const { results } = await db
      .prepare('SELECT email, name, fields FROM recipients WHERE list_id = ? ORDER BY id')
      .bind(id)
      .all<{ email: string; name: string; fields: string }>();
    const keys = new Set<string>();
    const parsed = results.map((r) => {
      let f: Record<string, string> = {};
      try {
        f = JSON.parse(r.fields || '{}');
      } catch {
        /* bỏ qua */
      }
      Object.keys(f).forEach((k) => keys.add(k));
      return { ...r, f };
    });
    const cols = [...keys];
    const lines = [['email', 'name', ...cols].join(',')];
    for (const r of parsed) lines.push([r.email, r.name, ...cols.map((k) => r.f[k] ?? '')].map(csvCell).join(','));
    return new Response('﻿' + lines.join('\r\n'), {
      headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="danh-sach-${id}.csv"` },
    });
  }
  if ((m = /^\/api\/recipients\/(\d+)$/.exec(path)) && method === 'PUT') {
    const id = int(m[1]);
    const b = await body<Record<string, unknown>>(req);
    const email = normalizeEmail(str(b.email));
    if (!isValidEmail(email)) throw new HttpError(400, `Email không hợp lệ: ${email}`);
    try {
      await db
        .prepare('UPDATE recipients SET email = ?, name = ?, fields = ? WHERE id = ?')
        .bind(email, str(b.name, 200).trim(), cleanFields(b.fields), id)
        .run();
    } catch (e) {
      if (/UNIQUE/i.test(errMsg(e))) throw new HttpError(409, 'Email này đã có trong danh sách');
      throw e;
    }
    return json({ ok: true });
  }
  if (path === '/api/recipients/delete' && method === 'POST') {
    const b = await body<{ ids?: unknown[] }>(req);
    const ids = (b.ids || []).map(Number).filter((n) => Number.isInteger(n));
    const stmts = [];
    for (let i = 0; i < ids.length; i += 90) {
      const c = ids.slice(i, i + 90);
      stmts.push(db.prepare(`DELETE FROM recipients WHERE id IN (${c.map(() => '?').join(',')}) RETURNING list_id`).bind(...c));
    }
    // Trừ số người nhận của từng danh sách theo đúng số dòng đã xóa
    const removed = new Map<number, number>();
    if (stmts.length) {
      for (const r of await db.batch<{ list_id: number }>(stmts)) for (const x of r.results) removed.set(x.list_id, (removed.get(x.list_id) ?? 0) + 1);
    }
    if (removed.size) await db.batch([...removed].map(([lid, n]) => db.prepare('UPDATE lists SET n = MAX(0, n - ?) WHERE id = ?').bind(n, lid)));
    return json({ ok: true, deleted: [...removed.values()].reduce((a, b) => a + b, 0) });
  }

  // ---------- Suppressions (danh sách chặn)
  if (path === '/api/suppressions' && method === 'GET') {
    const q = str(url.searchParams.get('q'), 200).trim().toLowerCase();
    const page = Math.max(1, int(url.searchParams.get('page'), 1));
    const where = q ? "WHERE email LIKE ? ESCAPE '\\'" : '';
    const args = q ? ['%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%'] : [];
    const total = await db.prepare(`SELECT COUNT(*) AS n FROM suppressions ${where}`).bind(...args).first<{ n: number }>();
    const { results } = await db
      .prepare(`SELECT email, reason, created_at FROM suppressions ${where} ORDER BY created_at DESC LIMIT 100 OFFSET ?`)
      .bind(...args, (page - 1) * 100)
      .all();
    return json({ total: total?.n ?? 0, page, size: 100, rows: results });
  }
  if (path === '/api/suppressions' && method === 'POST') {
    const b = await body<{ emails?: unknown[]; reason?: string }>(req);
    const emails = [...new Set((b.emails || []).map((e) => normalizeEmail(str(e, 300))).filter(isValidEmail))].slice(0, 5000);
    const now = Date.now();
    const stmts = [];
    for (let i = 0; i < emails.length; i += 30) {
      const c = emails.slice(i, i + 30);
      stmts.push(
        db
          .prepare(`INSERT INTO suppressions (email, reason, created_at) VALUES ${c.map(() => "(?, 'manual', ?)").join(',')} ON CONFLICT(email) DO NOTHING`)
          .bind(...c.flatMap((e) => [e, now])),
      );
    }
    for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
    return json({ ok: true, added: emails.length });
  }
  if (path === '/api/suppressions/delete' && method === 'POST') {
    const b = await body<{ emails?: unknown[] }>(req);
    const emails = (b.emails || []).map((e) => normalizeEmail(str(e, 300)));
    const stmts = [];
    for (let i = 0; i < emails.length; i += 90) {
      const c = emails.slice(i, i + 90);
      stmts.push(db.prepare(`DELETE FROM suppressions WHERE email IN (${c.map(() => '?').join(',')})`).bind(...c));
    }
    if (stmts.length) await db.batch(stmts);
    return json({ ok: true });
  }

  // ---------- Campaigns
  if (path === '/api/audience-count' && method === 'POST') {
    const b = await body<Record<string, unknown>>(req);
    const spec = {
      list_ids: idsJson(b.list_ids),
      exclude_list_ids: idsJson(b.exclude_list_ids),
      include_rules: str(b.include_rules, 200000),
      exclude_rules: str(b.exclude_rules, 200000),
    };
    const r = await db.prepare(countSql(spec)).first<{ n: number }>();
    const all = await db.prepare(countSql({ ...spec, include_rules: '', exclude_rules: '' })).first<{ n: number }>();
    return json({ count: r?.n ?? 0, before_filters: all?.n ?? 0 });
  }
  if (path === '/api/campaigns' && method === 'GET') {
    const { results } = await db
      .prepare(
        `SELECT id, name, subject, status, created_at, updated_at, next_send_at, last_error, started_at, finished_at,
          n_total AS total, n_sent AS sent, n_failed AS failed, n_pending AS pending
         FROM campaigns ORDER BY id DESC`,
      )
      .all();
    return json(results);
  }
  if (path === '/api/campaigns' && method === 'POST') {
    const b = await body<{ name?: string; copy_from?: number }>(req);
    const now = Date.now();
    let src: Record<string, unknown> = {};
    if (b.copy_from) src = await getCampaign(db, int(b.copy_from));
    const r = await db
      .prepare(
        `INSERT INTO campaigns (name, subject, html, list_ids, exclude_list_ids, include_rules, exclude_rules, delay_min, delay_max, window_start, window_end, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .bind(
        str(b.name, 200).trim() || (src.name ? `${src.name} (bản sao)` : 'Chiến dịch mới'),
        src.subject ?? '',
        src.html ?? '',
        src.list_ids ?? '[]',
        src.exclude_list_ids ?? '[]',
        src.include_rules ?? '',
        src.exclude_rules ?? '',
        src.delay_min ?? 30,
        src.delay_max ?? 60,
        src.window_start ?? 0,
        src.window_end ?? 24,
        now,
        now,
      )
      .first<{ id: number }>();
    return json({ id: r!.id });
  }
  if ((m = /^\/api\/campaigns\/(\d+)$/.exec(path))) {
    const id = int(m[1]);
    if (method === 'GET') {
      const c = await getCampaign(db, id);
      return json({ ...c, stats: statsOf(c) });
    }
    if (method === 'PUT') {
      await getCampaign(db, id);
      const b = await body<Record<string, unknown>>(req);
      const dmin = Math.max(0, Math.min(86400, int(b.delay_min, 30)));
      const dmax = Math.max(dmin, Math.min(86400, int(b.delay_max, dmin)));
      const ws = Math.max(0, Math.min(24, int(b.window_start, 0)));
      const we = Math.max(0, Math.min(24, int(b.window_end, 24)));
      const html = str(b.html, 3_000_000);
      if (html.length >= 1_900_000) throw new HttpError(400, 'Nội dung email quá lớn (tối đa ~1.9MB). Hãy giảm kích thước ảnh.');
      await db
        .prepare(
          `UPDATE campaigns SET name = ?, subject = ?, html = ?, list_ids = ?, exclude_list_ids = ?, include_rules = ?, exclude_rules = ?,
           delay_min = ?, delay_max = ?, window_start = ?, window_end = ?, updated_at = ? WHERE id = ?`,
        )
        .bind(
          str(b.name, 200).trim() || 'Chiến dịch',
          str(b.subject, 1000),
          html,
          idsJson(b.list_ids),
          idsJson(b.exclude_list_ids),
          str(b.include_rules, 200000),
          str(b.exclude_rules, 200000),
          dmin,
          dmax,
          ws,
          we,
          Date.now(),
          id,
        )
        .run();
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await stub(env, id).destroy();
      await db.batch([db.prepare('DELETE FROM sends WHERE campaign_id = ?').bind(id), db.prepare('DELETE FROM campaigns WHERE id = ?').bind(id)]);
      return json({ ok: true });
    }
  }
  if ((m = /^\/api\/campaigns\/(\d+)\/(start|pause|restart|retry-failed)$/.exec(path)) && method === 'POST') {
    const id = int(m[1]);
    const action = m[2];
    const c = await getCampaign(db, id);
    const st = stub(env, id);
    const now = Date.now();

    if (action === 'pause') {
      await st.stop();
      // Đếm lại bộ đếm khi tạm dừng (phòng sai lệch), gộp vào cùng câu lệnh cập nhật trạng thái
      const stats = await countStats(db, id);
      await db
        .prepare(
          "UPDATE campaigns SET status = 'paused', next_send_at = NULL, updated_at = ?, n_total = ?, n_pending = ?, n_sent = ?, n_failed = ?, n_skipped = ? WHERE id = ?",
        )
        .bind(now, stats.total, stats.pending, stats.sent, stats.failed, stats.skipped, id)
        .run();
      return json({ ok: true, stats });
    }

    // Kiểm tra trước khi chạy
    const s = await loadSettings(db);
    const problems: string[] = [];
    if (!s.smtp_host || !s.smtp_user || !s.smtp_pass) problems.push('chưa cấu hình SMTP (máy chủ, tài khoản, mật khẩu)');
    if (!s.from_email && !s.smtp_user) problems.push('chưa có email người gửi');
    if (!String(c.subject || '').trim()) problems.push('chưa có tiêu đề email');
    if (!String(c.html || '').replace(/<[^>]*>/g, '').trim() && !/<img/i.test(String(c.html))) problems.push('chưa có nội dung email');
    if (idsJson(JSON.parse(String(c.list_ids || '[]'))) === '[]') problems.push('chưa chọn danh sách người nhận');
    const imgs = imageProblems(String(c.html || ''));
    if (imgs.length) problems.push(imgs.join('; ') + ' — hãy xóa các ảnh này và chèn lại bằng nút "🖼 Ảnh"');
    if (problems.length) throw new HttpError(400, 'Không thể bắt đầu: ' + problems.join('; '));

    const spec = c as unknown as Parameters<typeof syncQueueSql>[1];
    await st.stop();
    // Chỉ ghi những dòng thực sự thay đổi (không xóa rồi tạo lại cả hàng đợi: mỗi người nhận tạo lại tốn ~5 dòng ghi)
    const reset = (where: string) =>
      db.prepare(`UPDATE sends SET status = 'pending', attempts = 0, error = NULL, sent_at = NULL WHERE campaign_id = ? AND ${where}`).bind(id);
    if (action === 'retry-failed') {
      await reset("status = 'failed'").run();
    } else {
      // restart = đưa mọi email về "chờ gửi" rồi đồng bộ; start/tiếp tục = đồng bộ, giữ nguyên các email đã gửi
      const stmts = syncQueueSql(id, spec).map((sql) => db.prepare(sql));
      await db.batch(action === 'restart' ? [reset("status <> 'pending'"), ...stmts] : stmts);
    }
    const stats = await countStats(db, id);
    const counters = [stats.total, stats.pending, stats.sent, stats.failed, stats.skipped];
    if (stats.pending === 0) {
      await db
        .prepare('UPDATE campaigns SET status = ?, next_send_at = NULL, updated_at = ?, n_total = ?, n_pending = ?, n_sent = ?, n_failed = ?, n_skipped = ? WHERE id = ?')
        .bind(stats.total ? 'completed' : 'draft', now, ...counters, id)
        .run();
      return json({
        ok: false,
        message: stats.total ? 'Không còn người nhận nào cần gửi (tất cả đã được gửi).' : 'Không có người nhận nào phù hợp với danh sách và bộ lọc đã chọn.',
        stats,
      });
    }
    if (s.public_url !== url.origin) await saveSetting(db, 'public_url', url.origin);
    await db
      .prepare(
        `UPDATE campaigns SET status = 'running', last_error = NULL, started_at = COALESCE(started_at, ?), finished_at = NULL, next_send_at = ?, updated_at = ?,
           n_total = ?, n_pending = ?, n_sent = ?, n_failed = ?, n_skipped = ? WHERE id = ?`,
      )
      .bind(now, now, now, ...counters, id)
      .run();
    await st.start(id);
    return json({ ok: true, stats });
  }
  if ((m = /^\/api\/campaigns\/(\d+)\/status$/.exec(path)) && method === 'GET') {
    // Dành cho trang web tự làm mới: 1 dòng, không kèm nội dung email
    const c = await db.prepare(`SELECT ${CAMPAIGN_STATUS_COLS} FROM campaigns WHERE id = ?`).bind(int(m[1])).first<Record<string, unknown>>();
    if (!c) throw new HttpError(404, 'Không tìm thấy chiến dịch');
    return json({ ...c, stats: statsOf(c) });
  }
  if ((m = /^\/api\/campaigns\/(\d+)\/sends$/.exec(path)) && method === 'GET') {
    const id = int(m[1]);
    const status = str(url.searchParams.get('status'), 20);
    const q = str(url.searchParams.get('q'), 200).trim().toLowerCase();
    const page = Math.max(1, int(url.searchParams.get('page'), 1));
    const SIZE = 50;
    const off = (page - 1) * SIZE;
    const c = await db.prepare(`SELECT ${CAMPAIGN_STATUS_COLS} FROM campaigns WHERE id = ?`).bind(id).first<Record<string, unknown>>();
    if (!c) throw new HttpError(404, 'Không tìm thấy chiến dịch');
    const stats = statsOf(c);
    const COLS = 'id, email, name, status, attempts, error, sent_at';
    const byStatus = ['pending', 'sent', 'failed', 'skipped'].includes(status) ? (status as keyof typeof stats) : null;
    const all = async <T = Record<string, unknown>>(sql: string, ...args: unknown[]) => (await db.prepare(sql).bind(...args).all<T>()).results;
    let total: number;
    let rows: Record<string, unknown>[];
    // Mọi truy vấn dưới đây đi theo chỉ mục: chỉ đọc khoảng (vị trí trang + 50) dòng, không đọc cả nhật ký.
    // Riêng tìm kiếm theo email/tên phải duyệt cả nhật ký của chiến dịch (chỉ khi người dùng tìm).
    if (q) {
      let where = 'campaign_id = ?';
      const args: unknown[] = [id];
      if (byStatus) {
        where += ' AND status = ?';
        args.push(byStatus);
      }
      where += " AND (email LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')";
      const p = '%' + q.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
      args.push(p, p);
      total = (await db.prepare(`SELECT COUNT(*) AS n FROM sends WHERE ${where}`).bind(...args).first<{ n: number }>())?.n ?? 0;
      rows = await all(`SELECT ${COLS} FROM sends WHERE ${where} ORDER BY sent_at IS NULL, sent_at DESC, id LIMIT ? OFFSET ?`, ...args, SIZE, off);
    } else if (byStatus === 'pending') {
      total = stats.pending;
      rows = await all(`SELECT ${COLS} FROM sends WHERE campaign_id = ? AND status = 'pending' ORDER BY id LIMIT ? OFFSET ?`, id, SIZE, off);
    } else if (byStatus === 'sent') {
      total = stats.sent;
      rows = await all(
        `SELECT ${COLS} FROM sends INDEXED BY idx_sends_done WHERE campaign_id = ? AND sent_at IS NOT NULL AND status = 'sent' ORDER BY sent_at DESC, id DESC LIMIT ? OFFSET ?`,
        id,
        SIZE,
        off,
      );
    } else if (byStatus) {
      // lỗi / bỏ qua: thường ít, đọc hết nhóm đó rồi sắp xếp
      total = stats[byStatus];
      rows = await all(
        `SELECT ${COLS} FROM sends INDEXED BY idx_sends_campaign WHERE campaign_id = ? AND status = ? ORDER BY sent_at DESC, id DESC LIMIT ? OFFSET ?`,
        id,
        byStatus,
        SIZE,
        off,
      );
    } else {
      // Tất cả: email đã xử lý (mới nhất trước), sau đó email chờ gửi (theo thứ tự hàng đợi)
      total = stats.total;
      rows = await all(
        `SELECT ${COLS} FROM sends INDEXED BY idx_sends_done WHERE campaign_id = ? AND sent_at IS NOT NULL ORDER BY sent_at DESC, id DESC LIMIT ? OFFSET ?`,
        id,
        SIZE,
        off,
      );
      if (rows.length < SIZE) {
        let pendingOff = 0;
        if (!rows.length && off > 0) {
          const done = await db.prepare('SELECT COUNT(*) AS n FROM sends WHERE campaign_id = ? AND sent_at IS NOT NULL').bind(id).first<{ n: number }>();
          pendingOff = Math.max(0, off - (done?.n ?? 0));
        }
        rows = rows.concat(
          await all(`SELECT ${COLS} FROM sends WHERE campaign_id = ? AND status = 'pending' ORDER BY id LIMIT ? OFFSET ?`, id, SIZE - rows.length, pendingOff),
        );
      }
    }
    return json({ total, page, size: SIZE, rows, stats, status: c.status });
  }

  throw new HttpError(404, 'Không tìm thấy API');
}

// ---------------------------------------------------------------- Hủy đăng ký
function page(title: string, content: string, status = 200): Response {
  return new Response(
    `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;background:#f5f6f8;color:#1d2433;margin:0;display:grid;place-items:center;min-height:100vh;padding:16px;box-sizing:border-box}
.card{background:#fff;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.08);padding:32px;max-width:440px;width:100%;text-align:center}
h1{font-size:20px;margin:0 0 12px}p{color:#555;line-height:1.6}button{background:#d93025;color:#fff;border:0;border-radius:8px;padding:12px 22px;font-size:15px;cursor:pointer}</style></head>
<body><div class="card"><h1>${escapeHtml(title)}</h1>${content}</div></body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  );
}

async function unsubscribe(req: Request, env: Env, url: URL): Promise<Response> {
  const e = url.searchParams.get('e') || '';
  const t = url.searchParams.get('t') || '';
  let email = '';
  try {
    email = new TextDecoder().decode(b64urlDecode(e));
  } catch {
    /* bỏ qua */
  }
  const expected = env.APP_SECRET ? (await hmac(env.APP_SECRET, 'unsub:' + email)).slice(0, 22) : '';
  if (!email || !t || !expected || !safeEqual(t, expected)) return page('Liên kết không hợp lệ', '<p>Liên kết hủy đăng ký không hợp lệ hoặc đã hỏng.</p>', 400);
  if (req.method === 'POST') {
    const now = Date.now();
    const db = env.DB;
    const [, skipped] = await db.batch<{ campaign_id: number }>([
      db.prepare("INSERT INTO suppressions (email, reason, created_at) VALUES (?, 'unsubscribe', ?) ON CONFLICT(email) DO UPDATE SET reason = 'unsubscribe'").bind(email, now),
      // Chỉ xét các chiến dịch còn email chờ gửi => tra chỉ mục (campaign_id, email), không quét cả bảng sends
      db
        .prepare(
          `UPDATE sends SET status = 'skipped', error = 'Đã hủy đăng ký', sent_at = ?
            WHERE campaign_id IN (SELECT id FROM campaigns WHERE n_pending > 0) AND email = ? AND status = 'pending'
            RETURNING campaign_id`,
        )
        .bind(now, email),
    ]);
    const cids = skipped.results.map((r) => r.campaign_id);
    if (cids.length) {
      await db.batch(cids.map((cid) => db.prepare('UPDATE campaigns SET n_pending = MAX(0, n_pending - 1), n_skipped = n_skipped + 1 WHERE id = ?').bind(cid)));
    }
    return page('Đã hủy đăng ký', `<p>Email <b>${escapeHtml(email)}</b> sẽ không nhận thêm thư từ chúng tôi nữa.</p>`);
  }
  return page(
    'Hủy đăng ký nhận email',
    `<p>Bạn có chắc muốn ngừng nhận email tới <b>${escapeHtml(email)}</b>?</p><form method="post"><button type="submit">Xác nhận hủy đăng ký</button></form>`,
  );
}

// ---------------------------------------------------------------- entry
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, env, url);
      if (url.pathname === '/u') return await unsubscribe(req, env, url);
      return env.ASSETS.fetch(req);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      if (e instanceof SmtpError) return json({ error: e.message }, 400);
      console.error(e);
      const msg = errMsg(e);
      if (/no such (column|index|table)/i.test(msg)) {
        return json({ error: 'Database chưa được nâng cấp cho phiên bản mới. Hãy chạy "npm run db:migrate" rồi tải lại trang. (' + msg + ')' }, 500);
      }
      if (/limit|exceeded|quota/i.test(msg)) {
        return json({ error: 'Có thể đã hết hạn mức D1 trong ngày của Cloudflare (tính lại lúc 7h sáng giờ Việt Nam). Chi tiết: ' + msg }, 500);
      }
      return json({ error: 'Lỗi máy chủ: ' + msg }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

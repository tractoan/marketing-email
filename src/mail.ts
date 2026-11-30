// Đọc cấu hình, ghép nội dung email cho từng người nhận (thay {{biến}}), gửi qua SMTP.
import { buildMessage } from './mime';
import { SmtpError, SmtpOptions, SmtpSecurity, sendOne } from './smtp';
import { fixSymbolFontsHtml } from './symbols';
import { Env, b64url, decryptText, escapeHtml, hmac, normKey } from './util';

export interface Settings {
  smtp_host: string;
  smtp_port: string;
  smtp_security: string;
  smtp_user: string;
  smtp_pass: string; // đã mã hóa
  helo_name: string;
  from_name: string;
  from_email: string;
  reply_to: string;
  unsub_enabled: string; // '1' | '0'
  unsub_footer: string;
  daily_limit: string; // giới hạn toàn tài khoản / ngày, 0 = không giới hạn
  hourly_limit: string;
  public_url: string;
}

export const DEFAULT_FOOTER =
  'Bạn nhận được email này vì đã đăng ký nhận tin từ chúng tôi. Nếu không muốn nhận thêm, vui lòng <a href="{{unsubscribe_url}}">hủy đăng ký tại đây</a>.';

export const DEFAULT_SETTINGS: Settings = {
  smtp_host: 'mail9234.maychuemail.com',
  smtp_port: '465',
  smtp_security: 'ssl',
  smtp_user: '',
  smtp_pass: '',
  helo_name: '',
  from_name: '',
  from_email: '',
  reply_to: '',
  unsub_enabled: '1',
  unsub_footer: DEFAULT_FOOTER,
  daily_limit: '0',
  hourly_limit: '0',
  public_url: '',
};

export async function loadSettings(db: D1Database): Promise<Settings> {
  const { results } = await db.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
  const s: Settings = { ...DEFAULT_SETTINGS };
  for (const r of results) if (r.key in s) (s as unknown as Record<string, string>)[r.key] = r.value;
  return s;
}

export async function smtpOptions(env: Env, s: Settings): Promise<SmtpOptions> {
  if (!s.smtp_host || !s.smtp_user || !s.smtp_pass) {
    throw new SmtpError('Chưa cấu hình đủ máy chủ SMTP / tài khoản / mật khẩu', 'config');
  }
  let password: string;
  try {
    password = await decryptText(env.APP_SECRET, s.smtp_pass);
  } catch {
    throw new SmtpError('Không giải mã được mật khẩu SMTP (APP_SECRET đã đổi?). Hãy nhập lại mật khẩu.', 'config');
  }
  const security = (['ssl', 'starttls', 'none'].includes(s.smtp_security) ? s.smtp_security : 'ssl') as SmtpSecurity;
  return {
    host: s.smtp_host.trim(),
    port: Number(s.smtp_port) || 465,
    security,
    username: s.smtp_user.trim(),
    password,
    heloName: s.helo_name || (s.from_email.split('@')[1] ?? '') || 'localhost',
  };
}

export interface RecipientData {
  email: string;
  name: string;
  fields: string | Record<string, unknown>;
}

export function recipientVars(r: RecipientData): Record<string, string> {
  const vars: Record<string, string> = {};
  let fields: Record<string, unknown> = {};
  try {
    fields = typeof r.fields === 'string' ? JSON.parse(r.fields || '{}') : r.fields || {};
  } catch {
    /* bỏ qua */
  }
  for (const [k, v] of Object.entries(fields)) vars[normKey(k)] = v == null ? '' : String(v);
  const name = (r.name || '').trim();
  const words = name.split(/\s+/).filter(Boolean);
  Object.assign(vars, {
    email: r.email,
    name,
    ho_ten: name,
    ten: words.length ? words[words.length - 1] : '', // tên gọi (tiếng Việt: từ cuối)
    first_name: words.length ? words[words.length - 1] : '',
    ho: words.length > 1 ? words[0] : '',
  });
  return vars;
}

/** {{ten}}, {{ ten | Quý khách }} */
export function renderTemplate(tpl: string, vars: Record<string, string>, html: boolean): string {
  return tpl.replace(/\{\{\s*([^{}|]+?)\s*(?:\|\s*([^{}]*?)\s*)?\}\}/g, (_m, key: string, def?: string) => {
    let v = vars[normKey(key.replace(/<[^>]*>/g, ''))];
    if (v == null || v === '') v = (def ?? '').replace(/<[^>]*>/g, '');
    return html ? escapeHtml(v) : v;
  });
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, t: string) => {
      const label = t.replace(/<[^>]+>/g, '').trim();
      return href.startsWith('cid:') ? label : label && label !== href ? `${label} (${href})` : href;
    })
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|h[1-6]|li|tr|table|blockquote|ul|ol)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function wrapHtml(body: string, title: string): string {
  return `<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{margin:0;padding:0}img{max-width:100%;height:auto}table{border-collapse:collapse}td,th{padding:4px 8px}</style></head>
<body style="margin:0;padding:0;background:#ffffff"><div style="max-width:680px;margin:0 auto;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#222222">
${body}
</div></body></html>`;
}

/** Ảnh người nhận sẽ không xem được: ảnh trỏ tới file trên máy (dán từ Word) hoặc định dạng mail không hỗ trợ */
export function imageProblems(html: string): string[] {
  let local = 0;
  let empty = 0;
  const bad = new Map<string, number>();
  for (const m of html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const src = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!src) empty++;
    else if (!/^(https?:|data:|cid:|\/\/)/i.test(src)) local++; // file:///C:/..., blob:, đường dẫn tương đối...
    else {
      const d = /^data:([^;,]+)/i.exec(src);
      if (d && !/^image\/(png|jpe?g|gif)$/i.test(d[1])) {
        const t = d[1].replace(/^image\/(x-)?/i, '').toUpperCase();
        bad.set(t, (bad.get(t) ?? 0) + 1);
      }
    }
  }
  const out: string[] = [];
  if (local) out.push(`${local} ảnh đang trỏ tới file trên máy tính của bạn hoặc đường dẫn không hợp lệ (thường do dán từ Word), người nhận sẽ không thấy`);
  if (empty) out.push(`${empty} ảnh không có nguồn`);
  for (const [t, n] of bad) out.push(`${n} ảnh định dạng ${t} không hiển thị được trong email`);
  return out;
}

export async function unsubscribeUrl(env: Env, s: Settings, email: string): Promise<string> {
  const base = (s.public_url || '').replace(/\/+$/, '');
  const e = b64url(new TextEncoder().encode(email));
  const t = (await hmac(env.APP_SECRET, 'unsub:' + email)).slice(0, 22);
  return `${base}/u?e=${e}&t=${t}`;
}

export interface CampaignContent {
  subject: string;
  html: string;
}

export async function composeEmail(env: Env, s: Settings, c: CampaignContent, r: RecipientData): Promise<string> {
  const vars = recipientVars(r);
  const unsubOn = s.unsub_enabled !== '0' && !!s.public_url;
  vars.unsubscribe_url = unsubOn ? await unsubscribeUrl(env, s, r.email) : '#';
  let body = fixSymbolFontsHtml(c.html);
  if (unsubOn && !/unsubscribe_url/i.test(body) && (s.unsub_footer || '').trim()) {
    body += `\n<p style="margin-top:32px;padding-top:12px;border-top:1px solid #eeeeee;font-size:12px;color:#888888;text-align:center">${s.unsub_footer}</p>`;
  }
  const subject = renderTemplate(c.subject, vars, false);
  const html = wrapHtml(renderTemplate(body, vars, true), subject);
  return buildMessage({
    fromName: s.from_name,
    fromEmail: s.from_email || s.smtp_user,
    to: r.email,
    toName: r.name,
    replyTo: s.reply_to || undefined,
    subject,
    html,
    text: htmlToText(html),
    unsubscribeUrl: unsubOn ? vars.unsubscribe_url : undefined,
  });
}

export async function deliver(env: Env, s: Settings, c: CampaignContent, r: RecipientData): Promise<string> {
  const opts = await smtpOptions(env, s);
  const from = (s.from_email || s.smtp_user).trim();
  const data = await composeEmail(env, s, c, r);
  return sendOne(opts, from, r.email, data);
}

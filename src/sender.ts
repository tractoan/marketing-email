// Durable Object điều khiển việc gửi của 1 chiến dịch.
// Mỗi lần "alarm" kêu: gửi đúng 1 email, rồi hẹn alarm tiếp theo sau (delay_min..delay_max) giây.
import { DurableObject } from 'cloudflare:workers';
import { deliver, loadSettings, Settings } from './mail';
import { SmtpError } from './smtp';
import { Env, errMsg, TZ_OFFSET_MS } from './util';

const DAY = 86400000;
const HOUR = 3600000;
const MAX_ATTEMPTS = 3; // số lần thử lại với lỗi tạm thời
const MAX_FAIL_STREAK = 5; // lỗi liên tiếp => tự tạm dừng

interface CampaignRow {
  id: number;
  subject: string;
  html: string;
  delay_min: number;
  delay_max: number;
  window_start: number;
  window_end: number;
  status: string;
}

interface SendRow {
  id: number;
  email: string;
  name: string;
  fields: string;
  attempts: number;
}

/** Số ms phải chờ tới khung giờ được phép gửi (giờ Việt Nam). 0 = đang trong khung giờ */
export function windowWaitMs(now: number, start: number, end: number): number {
  start = Math.max(0, Math.min(24, Number(start) || 0));
  end = Math.max(0, Math.min(24, Number(end) || 0));
  if (start === end || (start === 0 && end === 24)) return 0;
  const local = now + TZ_OFFSET_MS;
  const dayStart = Math.floor(local / DAY) * DAY;
  const h = (local - dayStart) / HOUR;
  const inside = start < end ? h >= start && h < end : h >= start || h < end;
  if (inside) return 0;
  let next = dayStart + start * HOUR;
  if (next <= local) next += DAY;
  return next - local;
}

async function limitWaitMs(db: D1Database, s: Settings, now: number): Promise<{ ms: number; reason: string }> {
  const daily = Number(s.daily_limit) || 0;
  const hourly = Number(s.hourly_limit) || 0;
  if (daily > 0) {
    const dayStartUtc = Math.floor((now + TZ_OFFSET_MS) / DAY) * DAY - TZ_OFFSET_MS;
    const r = await db
      .prepare("SELECT COUNT(*) AS n FROM sends WHERE sent_at >= ? AND status = 'sent'")
      .bind(dayStartUtc)
      .first<{ n: number }>();
    if ((r?.n ?? 0) >= daily) return { ms: dayStartUtc + DAY - now + 5000, reason: `Đã đạt giới hạn ${daily} email/ngày` };
  }
  if (hourly > 0) {
    const r = await db
      .prepare("SELECT COUNT(*) AS n, MIN(sent_at) AS first FROM sends WHERE sent_at >= ? AND status = 'sent'")
      .bind(now - HOUR)
      .first<{ n: number; first: number }>();
    if ((r?.n ?? 0) >= hourly) return { ms: Math.max(1000, (r!.first ?? now) + HOUR - now + 1000), reason: `Đã đạt giới hạn ${hourly} email/giờ` };
  }
  return { ms: 0, reason: '' };
}

export class CampaignSender extends DurableObject<Env> {
  private busy = false;

  async start(campaignId: number): Promise<void> {
    await this.ctx.storage.put({ campaignId, running: true, failStreak: 0 });
    await this.ctx.storage.setAlarm(Date.now() + 300);
  }

  async stop(): Promise<void> {
    await this.ctx.storage.put('running', false);
    await this.ctx.storage.deleteAlarm();
  }

  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async alarm(): Promise<void> {
    if (this.busy) {
      await this.ctx.storage.setAlarm(Date.now() + 5000);
      return;
    }
    this.busy = true;
    try {
      await this.tick();
    } catch (e) {
      console.error('tick error', e);
      if (await this.ctx.storage.get<boolean>('running')) await this.ctx.storage.setAlarm(Date.now() + 60000);
    } finally {
      this.busy = false;
    }
  }

  private async schedule(cid: number, at: number, note: string | null = null) {
    if (!(await this.ctx.storage.get<boolean>('running'))) return;
    at = Math.round(at);
    await this.ctx.storage.setAlarm(at);
    await this.env.DB.prepare(
      "UPDATE campaigns SET next_send_at = ?, last_error = CASE WHEN ? IS NULL THEN last_error ELSE ? END WHERE id = ? AND status = 'running'",
    )
      .bind(at, note, note, cid)
      .run();
  }

  private async halt(cid: number, status: 'paused' | 'completed', error: string | null) {
    await this.ctx.storage.put('running', false);
    await this.ctx.storage.deleteAlarm();
    const now = Date.now();
    await this.env.DB.prepare(
      "UPDATE campaigns SET status = ?, last_error = ?, next_send_at = NULL, updated_at = ?, finished_at = CASE WHEN ? = 'completed' THEN ? ELSE finished_at END WHERE id = ? AND status = 'running'",
    )
      .bind(status, error, now, status, now, cid)
      .run();
  }

  private async tick() {
    const cid = await this.ctx.storage.get<number>('campaignId');
    if (!cid || !(await this.ctx.storage.get<boolean>('running'))) return;
    const db = this.env.DB;
    const c = await db.prepare('SELECT * FROM campaigns WHERE id = ?').bind(cid).first<CampaignRow>();
    if (!c || c.status !== 'running') {
      await this.ctx.storage.put('running', false);
      return;
    }
    const s = await loadSettings(db);
    const now = Date.now();

    const winWait = windowWaitMs(now, c.window_start, c.window_end);
    if (winWait > 0) return this.schedule(cid, now + winWait, `Ngoài khung giờ gửi (${c.window_start}h–${c.window_end}h), sẽ gửi tiếp khi tới giờ`);
    const lim = await limitWaitMs(db, s, now);
    if (lim.ms > 0) return this.schedule(cid, now + lim.ms, `${lim.reason}, sẽ gửi tiếp sau`);

    const row = await db
      .prepare("SELECT id, email, name, fields, attempts FROM sends WHERE campaign_id = ? AND status = 'pending' ORDER BY id LIMIT 1")
      .bind(cid)
      .first<SendRow>();
    if (!row) return this.halt(cid, 'completed', null);

    const blocked = await db.prepare('SELECT reason FROM suppressions WHERE email = ?').bind(row.email).first<{ reason: string }>();
    if (blocked) {
      await db
        .prepare("UPDATE sends SET status = 'skipped', error = ?, sent_at = ? WHERE id = ?")
        .bind({ unsubscribe: 'Đã hủy đăng ký', bounce: 'Địa chỉ không tồn tại (bị trả về trước đó)' }[blocked.reason] ?? 'Nằm trong danh sách chặn', now, row.id)
        .run();
      return this.schedule(cid, Date.now() + 200, null);
    }

    let extraWait = 0;
    try {
      const res = await deliver(this.env, s, c, row);
      await db
        .prepare("UPDATE sends SET status = 'sent', attempts = attempts + 1, error = NULL, sent_at = ? WHERE id = ?")
        .bind(Date.now(), row.id)
        .run();
      await db.prepare('UPDATE campaigns SET last_error = NULL WHERE id = ?').bind(cid).run();
      await this.ctx.storage.put('failStreak', 0);
      void res;
    } catch (e) {
      const err = e instanceof SmtpError ? e : new SmtpError(errMsg(e), 'unknown');
      const msg = err.message.slice(0, 500);
      // Lỗi cấp tài khoản (sai mật khẩu, cấu hình, người gửi bị từ chối) => dừng ngay, không đánh dấu người nhận lỗi
      if (err.stage === 'config' || err.stage === 'auth' || (err.stage === 'mail' && err.permanent)) {
        return this.halt(cid, 'paused', `Đã tự tạm dừng: ${msg}`);
      }
      const attempts = row.attempts + 1;
      const permanentForRecipient = err.permanent && (err.stage === 'rcpt' || err.stage === 'data');
      const final = permanentForRecipient || attempts >= MAX_ATTEMPTS;
      await db
        .prepare('UPDATE sends SET status = ?, attempts = ?, error = ?, sent_at = ? WHERE id = ?')
        .bind(final ? 'failed' : 'pending', attempts, msg, Date.now(), row.id)
        .run();
      // Địa chỉ không tồn tại (5.1.x) => tự thêm vào danh sách chặn để lần sau không gửi nữa
      const hardBounce = err.stage === 'rcpt' && err.permanent && /\b5\.1\.\d\b|user unknown|no such user|does not exist|not exist|mailbox unavailable|invalid recipient|recipient not found/i.test(msg);
      if (hardBounce) {
        await db
          .prepare("INSERT INTO suppressions (email, reason, created_at) VALUES (?, 'bounce', ?) ON CONFLICT(email) DO NOTHING")
          .bind(row.email, Date.now())
          .run();
      }
      // Lỗi do riêng người nhận (sai địa chỉ) không tính vào chuỗi lỗi liên tiếp
      const streak = ((await this.ctx.storage.get<number>('failStreak')) ?? 0) + (err.stage === 'rcpt' && err.permanent ? 0 : 1);
      await this.ctx.storage.put('failStreak', streak);
      if (streak >= MAX_FAIL_STREAK) {
        return this.halt(cid, 'paused', `Đã tự tạm dừng vì lỗi ${streak} lần liên tiếp. Lỗi cuối: ${msg}`);
      }
      await db.prepare('UPDATE campaigns SET last_error = ? WHERE id = ?').bind(`${row.email}: ${msg}`, cid).run();
      if (!permanentForRecipient) extraWait = 30000 * Math.max(1, streak); // lỗi tạm thời: chờ lâu hơn
    }

    const min = Math.max(0, Number(c.delay_min) || 0);
    const max = Math.max(min, Number(c.delay_max) || 0);
    const delay = (min + Math.random() * (max - min)) * 1000 + extraWait;
    return this.schedule(cid, Date.now() + Math.max(500, delay), null);
  }
}

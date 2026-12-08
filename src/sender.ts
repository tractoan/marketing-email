// Durable Object điều khiển việc gửi của 1 chiến dịch.
// Mỗi lần "alarm" kêu: gửi đúng 1 email, rồi hẹn alarm tiếp theo sau (delay_min..delay_max) giây.
//
// Tiết kiệm D1: mỗi email gửi thành công chỉ tốn 1 batch gồm 2 câu lệnh ghi
// (trạng thái người nhận + bộ đếm/giờ gửi kế tiếp của chiến dịch) ≈ 4 dòng ghi.
import { DurableObject } from 'cloudflare:workers';
import { deliver, loadSettings, Settings } from './mail';
import { SmtpError } from './smtp';
import { countStats, Stats } from './stats';
import { Env, errMsg, TZ_OFFSET_MS } from './util';

const DAY = 86400000;
const HOUR = 3600000;
const MAX_ATTEMPTS = 3; // số lần thử lại với lỗi tạm thời
const MAX_FAIL_STREAK = 5; // lỗi liên tiếp => tự tạm dừng
const RECORD_RETRY_MS = 10 * 60000; // không ghi được database (VD hết hạn mức ngày): thử lại sau 10 phút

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

type Delta = Partial<Record<'pending' | 'sent' | 'failed' | 'skipped', number>>;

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

// Đếm email đã gửi (mọi chiến dịch) từ thời điểm `since`. CROSS JOIN buộc SQLite duyệt theo từng chiến dịch
// rồi dùng chỉ mục (campaign_id, sent_at) => chỉ đọc các dòng trong khoảng thời gian, không quét cả bảng.
const SENT_SINCE_SQL = `SELECT COUNT(*) AS n, MIN(s.sent_at) AS first
  FROM campaigns c CROSS JOIN sends s ON s.campaign_id = c.id
  WHERE s.sent_at >= ? AND s.status = 'sent'`;

/**
 * Kiểm tra giới hạn/giờ và /ngày của tài khoản.
 * free = số email có thể gửi tiếp mà chưa cần kiểm tra lại (một nửa phần còn trống) — để không phải đếm mỗi email.
 */
async function checkLimits(db: D1Database, s: Settings, now: number): Promise<{ ms: number; reason: string; free: number }> {
  const daily = Number(s.daily_limit) || 0;
  const hourly = Number(s.hourly_limit) || 0;
  let free = Number.MAX_SAFE_INTEGER;
  if (daily > 0) {
    const dayStartUtc = Math.floor((now + TZ_OFFSET_MS) / DAY) * DAY - TZ_OFFSET_MS;
    const r = await db.prepare(SENT_SINCE_SQL).bind(dayStartUtc).first<{ n: number }>();
    const n = r?.n ?? 0;
    if (n >= daily) return { ms: dayStartUtc + DAY - now + 5000, reason: `Đã đạt giới hạn ${daily} email/ngày`, free: 0 };
    free = Math.min(free, Math.floor((daily - n) / 2));
  }
  if (hourly > 0) {
    const r = await db.prepare(SENT_SINCE_SQL).bind(now - HOUR).first<{ n: number; first: number | null }>();
    const n = r?.n ?? 0;
    if (n >= hourly) return { ms: Math.max(1000, (r?.first ?? now) + HOUR - now + 1000), reason: `Đã đạt giới hạn ${hourly} email/giờ`, free: 0 };
    free = Math.min(free, Math.floor((hourly - n) / 2));
  }
  return { ms: 0, reason: '', free };
}

export class CampaignSender extends DurableObject<Env> {
  private busy = false;
  // Số email còn được gửi mà chưa cần đếm lại giới hạn giờ/ngày (chỉ giữ trong bộ nhớ)
  private quotaFree = 0;
  private quotaKey = '';

  async start(campaignId: number): Promise<void> {
    this.quotaFree = 0;
    // giữ lại "unrecorded" (nếu có) để lần chạy tới ghi nhận trước, không gửi lại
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

  /**
   * Ghi kết quả của lượt này trong 1 batch (1 giao dịch): các câu lệnh `stmts` + bộ đếm, lỗi gần nhất,
   * giờ gửi kế tiếp của chiến dịch; rồi hẹn alarm. lastError: undefined = giữ nguyên, null = xóa.
   */
  private async commit(cid: number, stmts: D1PreparedStatement[], d: Delta, lastError: string | null | undefined, nextAt: number) {
    nextAt = Math.round(nextAt);
    const running = !!(await this.ctx.storage.get<boolean>('running'));
    const camp = this.env.DB.prepare(
      `UPDATE campaigns SET n_pending = n_pending + ?, n_sent = n_sent + ?, n_failed = n_failed + ?, n_skipped = n_skipped + ?,
         last_error = CASE WHEN ? THEN ? ELSE last_error END,
         next_send_at = CASE WHEN status = 'running' AND ? THEN ? ELSE next_send_at END
       WHERE id = ?`,
    ).bind(d.pending ?? 0, d.sent ?? 0, d.failed ?? 0, d.skipped ?? 0, lastError !== undefined ? 1 : 0, lastError ?? null, running ? 1 : 0, nextAt, cid);
    await this.env.DB.batch([...stmts, camp]);
    if (running) await this.ctx.storage.setAlarm(nextAt);
  }

  /** Dừng chiến dịch (tạm dừng / hoàn thành), đếm lại bộ đếm cho chính xác */
  private async halt(cid: number, status: 'paused' | 'completed', error: string | null, stmts: D1PreparedStatement[] = []) {
    await this.ctx.storage.put('running', false);
    await this.ctx.storage.deleteAlarm();
    const db = this.env.DB;
    if (stmts.length) await db.batch(stmts);
    const st: Stats = await countStats(db, cid);
    const now = Date.now();
    // Các biểu thức trong SET đều dùng giá trị cũ của status
    await db
      .prepare(
        `UPDATE campaigns SET
           status = CASE WHEN status = 'running' THEN ? ELSE status END,
           last_error = CASE WHEN status = 'running' THEN ? ELSE last_error END,
           finished_at = CASE WHEN status = 'running' AND ? = 'completed' THEN ? ELSE finished_at END,
           next_send_at = NULL, updated_at = ?,
           n_total = ?, n_pending = ?, n_sent = ?, n_failed = ?, n_skipped = ?
         WHERE id = ?`,
      )
      .bind(status, error, status, now, now, st.total, st.pending, st.sent, st.failed, st.skipped, cid)
      .run();
  }

  private nextAt(c: CampaignRow, extraWait = 0): number {
    const min = Math.max(0, Number(c.delay_min) || 0);
    const max = Math.max(min, Number(c.delay_max) || 0);
    const delay = (min + Math.random() * (max - min)) * 1000 + extraWait;
    return Date.now() + Math.max(500, delay);
  }

  private async tick() {
    const cid = await this.ctx.storage.get<number>('campaignId');
    if (!cid || !(await this.ctx.storage.get<boolean>('running'))) return;
    const db = this.env.DB;

    // Email đã gửi đi nhưng lần trước không ghi được vào database: ghi nhận trước, tuyệt đối không gửi lại
    const unrecorded = await this.ctx.storage.get<number>('unrecorded');
    if (unrecorded) {
      try {
        const r = await db
          .prepare("UPDATE sends SET status = 'sent', attempts = attempts + 1, error = NULL, sent_at = ? WHERE id = ? AND status = 'pending'")
          .bind(Date.now(), unrecorded)
          .run();
        if (r.meta.changes) await db.prepare('UPDATE campaigns SET n_pending = n_pending - 1, n_sent = n_sent + 1 WHERE id = ?').bind(cid).run();
      } catch (e) {
        console.error('vẫn chưa ghi được database', e);
        await this.ctx.storage.setAlarm(Date.now() + RECORD_RETRY_MS);
        return;
      }
      await this.ctx.storage.delete('unrecorded');
    }

    const c = await db.prepare('SELECT * FROM campaigns WHERE id = ?').bind(cid).first<CampaignRow>();
    if (!c || c.status !== 'running') {
      await this.ctx.storage.put('running', false);
      return;
    }
    const s = await loadSettings(db);
    const now = Date.now();

    const winWait = windowWaitMs(now, c.window_start, c.window_end);
    if (winWait > 0) return this.commit(cid, [], {}, `Ngoài khung giờ gửi (${c.window_start}h–${c.window_end}h), sẽ gửi tiếp khi tới giờ`, now + winWait);

    const quotaKey = `${Number(s.daily_limit) || 0}/${Number(s.hourly_limit) || 0}`;
    if (quotaKey !== this.quotaKey) {
      this.quotaKey = quotaKey;
      this.quotaFree = 0;
    }
    let checkedQuota = false;
    if (quotaKey !== '0/0' && this.quotaFree <= 0) {
      const lim = await checkLimits(db, s, now);
      if (lim.ms > 0) return this.commit(cid, [], {}, `${lim.reason}, sẽ gửi tiếp sau`, now + lim.ms);
      this.quotaFree = lim.free;
      checkedQuota = true;
    }

    const row = await db
      .prepare("SELECT id, email, name, fields, attempts FROM sends WHERE campaign_id = ? AND status = 'pending' ORDER BY id LIMIT 1")
      .bind(cid)
      .first<SendRow>();
    if (!row) return this.halt(cid, 'completed', null);

    const blocked = await db.prepare('SELECT reason FROM suppressions WHERE email = ?').bind(row.email).first<{ reason: string }>();
    if (blocked) {
      const why = { unsubscribe: 'Đã hủy đăng ký', bounce: 'Địa chỉ không tồn tại (bị trả về trước đó)' }[blocked.reason] ?? 'Nằm trong danh sách chặn';
      const skip = db.prepare("UPDATE sends SET status = 'skipped', error = ?, sent_at = ? WHERE id = ?").bind(why, now, row.id);
      return this.commit(cid, [skip], { pending: -1, skipped: 1 }, undefined, Date.now() + 200);
    }

    try {
      await deliver(this.env, s, c, row);
    } catch (e) {
      return this.onSendError(cid, c, row, e);
    }

    // Đã gửi thành công
    if (!checkedQuota && this.quotaFree > 0) this.quotaFree--;
    const sent = db.prepare("UPDATE sends SET status = 'sent', attempts = attempts + 1, error = NULL, sent_at = ? WHERE id = ?").bind(Date.now(), row.id);
    try {
      await this.commit(cid, [sent], { pending: -1, sent: 1 }, null, this.nextAt(c));
    } catch (e) {
      // Không ghi được (VD hết hạn mức ghi D1 trong ngày): nhớ lại để không gửi trùng cho người này, thử lại sau
      console.error('đã gửi nhưng không ghi được database', e);
      await this.ctx.storage.put('unrecorded', row.id);
      if (await this.ctx.storage.get<boolean>('running')) await this.ctx.storage.setAlarm(Date.now() + RECORD_RETRY_MS);
      return;
    }
    if (await this.ctx.storage.get<number>('failStreak')) await this.ctx.storage.put('failStreak', 0);
  }

  private async onSendError(cid: number, c: CampaignRow, row: SendRow, e: unknown) {
    const db = this.env.DB;
    const err = e instanceof SmtpError ? e : new SmtpError(errMsg(e), 'unknown');
    const msg = err.message.slice(0, 500);
    // Lỗi cấp tài khoản (sai mật khẩu, cấu hình, người gửi bị từ chối) => dừng ngay, không đánh dấu người nhận lỗi
    if (err.stage === 'config' || err.stage === 'auth' || (err.stage === 'mail' && err.permanent)) {
      return this.halt(cid, 'paused', `Đã tự tạm dừng: ${msg}`);
    }
    const attempts = row.attempts + 1;
    const permanentForRecipient = err.permanent && (err.stage === 'rcpt' || err.stage === 'data');
    const final = permanentForRecipient || attempts >= MAX_ATTEMPTS;
    // Còn chờ thử lại thì giữ sent_at = NULL (email chờ gửi không có thời gian gửi)
    const stmts = [
      db
        .prepare('UPDATE sends SET status = ?, attempts = ?, error = ?, sent_at = ? WHERE id = ?')
        .bind(final ? 'failed' : 'pending', attempts, msg, final ? Date.now() : null, row.id),
    ];
    // Địa chỉ không tồn tại (5.1.x) => tự thêm vào danh sách chặn để lần sau không gửi nữa
    const hardBounce =
      err.stage === 'rcpt' &&
      err.permanent &&
      /\b5\.1\.\d\b|user unknown|no such user|does not exist|not exist|mailbox unavailable|invalid recipient|recipient not found/i.test(msg);
    if (hardBounce) {
      stmts.push(
        db.prepare("INSERT INTO suppressions (email, reason, created_at) VALUES (?, 'bounce', ?) ON CONFLICT(email) DO NOTHING").bind(row.email, Date.now()),
      );
    }
    // Lỗi do riêng người nhận (sai địa chỉ) không tính vào chuỗi lỗi liên tiếp
    const prevStreak = (await this.ctx.storage.get<number>('failStreak')) ?? 0;
    const streak = prevStreak + (err.stage === 'rcpt' && err.permanent ? 0 : 1);
    if (streak !== prevStreak) await this.ctx.storage.put('failStreak', streak);
    if (streak >= MAX_FAIL_STREAK) {
      return this.halt(cid, 'paused', `Đã tự tạm dừng vì lỗi ${streak} lần liên tiếp. Lỗi cuối: ${msg}`, stmts);
    }
    const extraWait = permanentForRecipient ? 0 : 30000 * Math.max(1, streak); // lỗi tạm thời: chờ lâu hơn
    return this.commit(cid, stmts, final ? { pending: -1, failed: 1 } : {}, `${row.email}: ${msg}`, this.nextAt(c, extraWait));
  }
}

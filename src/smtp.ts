// SMTP client chạy trên Cloudflare Workers qua TCP socket (cloudflare:sockets).
// Lưu ý: Cloudflare chặn cổng 25, hãy dùng 465 (SSL/TLS) hoặc 587 (STARTTLS).
import { connect } from 'cloudflare:sockets';

export type SmtpSecurity = 'ssl' | 'starttls' | 'none';

export interface SmtpOptions {
  host: string;
  port: number;
  security: SmtpSecurity;
  username: string;
  password: string;
  heloName?: string;
  timeoutMs?: number;
}

/** stage: connect | greeting | ehlo | starttls | auth | mail | rcpt | data | config */
export class SmtpError extends Error {
  constructor(
    message: string,
    public stage: string,
    public code = 0,
  ) {
    super(message);
  }
  /** Lỗi 5xx: vĩnh viễn, gửi lại cũng vô ích */
  get permanent(): boolean {
    return this.code >= 500 && this.code < 600;
  }
}

interface Reply {
  code: number;
  lines: string[];
  text: string;
}

const enc = new TextEncoder();

function b64utf8(s: string): string {
  const bytes = enc.encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class SmtpClient {
  private socket!: Socket;
  private reader!: ReadableStreamDefaultReader<Uint8Array>;
  private writer!: WritableStreamDefaultWriter<Uint8Array>;
  private buf = '';
  private dec = new TextDecoder();
  private ext: string[] = [];
  /** Nhật ký hội thoại SMTP (không ghi mật khẩu) để hiển thị khi kiểm tra kết nối */
  readonly log: string[] = [];

  constructor(private o: SmtpOptions) {}

  private get timeout() {
    return this.o.timeoutMs ?? 30000;
  }

  private withTimeout<T>(p: Promise<T>, stage: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const t = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new SmtpError(`Hết thời gian chờ máy chủ (${stage})`, stage)), this.timeout);
    });
    return Promise.race([p, t]).finally(() => clearTimeout(timer));
  }

  private attach() {
    this.reader = this.socket.readable.getReader();
    this.writer = this.socket.writable.getWriter();
    this.buf = '';
  }

  async connect(): Promise<void> {
    const { host, port, security } = this.o;
    if (port === 25) throw new SmtpError('Cloudflare chặn cổng 25. Hãy dùng cổng 465 (SSL/TLS) hoặc 587 (STARTTLS).', 'config');
    this.log.push(`* Kết nối ${host}:${port} (${security})`);
    try {
      this.socket = connect(
        { hostname: host, port },
        { secureTransport: security === 'ssl' ? 'on' : security === 'starttls' ? 'starttls' : 'off', allowHalfOpen: false },
      );
      await this.withTimeout(this.socket.opened, 'connect');
    } catch (e) {
      throw new SmtpError(`Không kết nối được ${host}:${port}: ${errMsg(e)}`, 'connect');
    }
    this.attach();
    try {
      await this.expect(await this.read('greeting'), [220], 'greeting');
      await this.ehlo();
    } catch (e) {
      if (e instanceof SmtpError && (e.stage === 'connect' || e.stage === 'greeting')) {
        e.message += ` — Hãy kiểm tra lại cổng và chế độ bảo mật (thường: cổng 465 = SSL/TLS, cổng 587 = STARTTLS).`;
      }
      throw e;
    }

    if (security === 'starttls') {
      if (!this.ext.some((e) => e.toUpperCase().startsWith('STARTTLS'))) {
        throw new SmtpError('Máy chủ không hỗ trợ STARTTLS trên cổng này', 'starttls');
      }
      await this.cmd('STARTTLS', [220], 'starttls');
      this.reader.releaseLock();
      this.writer.releaseLock();
      try {
        this.socket = this.socket.startTls({ expectedServerHostname: host });
        this.attach();
        await this.ehlo();
      } catch (e) {
        throw new SmtpError(
          `Lỗi bắt tay TLS sau STARTTLS (chứng chỉ của máy chủ không hợp lệ hoặc không khớp tên "${host}"?): ${errMsg(e)}`,
          'connect',
        );
      }
    }
  }

  private async ehlo() {
    const name = this.o.heloName || 'localhost';
    await this.write(`EHLO ${name}\r\n`, `EHLO ${name}`);
    const r = await this.read('ehlo');
    if (r.code === 250) {
      this.ext = r.lines.slice(1).map((l) => l.slice(4).trim());
      return;
    }
    // Máy chủ quá cũ không hỗ trợ EHLO
    await this.cmd(`HELO ${name}`, [250], 'ehlo');
    this.ext = [];
  }

  async login(): Promise<void> {
    const { username, password } = this.o;
    if (!username) return;
    const authLine = this.ext.find((e) => /^AUTH[ =]/i.test(e)) || '';
    const methods = authLine.toUpperCase().split(/[ =]+/).slice(1);
    if (methods.includes('PLAIN') || !methods.includes('LOGIN')) {
      await this.cmd(`AUTH PLAIN ${b64utf8(`\0${username}\0${password}`)}`, [235], 'auth', 'AUTH PLAIN ********');
    } else {
      await this.cmd('AUTH LOGIN', [334], 'auth');
      await this.cmd(b64utf8(username), [334], 'auth', '[username]');
      await this.cmd(b64utf8(password), [235], 'auth', '********');
    }
  }

  async sendMail(from: string, to: string, data: string): Promise<string> {
    await this.cmd(`MAIL FROM:<${from}>`, [250], 'mail');
    await this.cmd(`RCPT TO:<${to}>`, [250, 251], 'rcpt');
    await this.cmd('DATA', [354], 'data');
    // Chuẩn hóa xuống dòng CRLF + dot-stuffing
    let body = data.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    if (!body.endsWith('\r\n')) body += '\r\n';
    await this.write(body + '.\r\n', `[nội dung ${body.length} byte]`);
    const r = await this.read('data');
    await this.expect(r, [250], 'data');
    return r.text;
  }

  async reset(): Promise<void> {
    await this.cmd('RSET', [250], 'mail');
  }

  async quit(): Promise<void> {
    try {
      await this.write('QUIT\r\n', 'QUIT');
      await this.read('quit');
    } catch {
      /* bỏ qua */
    }
    this.close();
  }

  close() {
    try {
      this.socket?.close();
    } catch {
      /* bỏ qua */
    }
  }

  private async cmd(line: string, ok: number[], stage: string, logAs?: string): Promise<Reply> {
    await this.write(line + '\r\n', logAs ?? line);
    const r = await this.read(stage);
    await this.expect(r, ok, stage);
    return r;
  }

  private async expect(r: Reply, ok: number[], stage: string) {
    if (!ok.includes(r.code)) {
      throw new SmtpError(`Máy chủ trả lời lỗi ở bước ${stage}: ${r.text}`, stage, r.code);
    }
  }

  private async write(s: string, logAs: string) {
    this.log.push('C: ' + logAs);
    try {
      await this.withTimeout(this.writer.write(enc.encode(s)), 'write');
    } catch (e) {
      if (e instanceof SmtpError) throw e;
      throw new SmtpError(`Mất kết nối khi gửi dữ liệu: ${errMsg(e)}`, 'connect');
    }
  }

  private async readLine(stage: string): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf('\n');
      if (i >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        return line;
      }
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await this.withTimeout(this.reader.read(), stage);
      } catch (e) {
        if (e instanceof SmtpError) throw e;
        throw new SmtpError(`Mất kết nối (${stage}): ${errMsg(e)}`, stage === 'greeting' ? 'connect' : stage);
      }
      if (chunk.done) throw new SmtpError(`Máy chủ đóng kết nối (${stage})`, stage === 'greeting' ? 'connect' : stage);
      this.buf += this.dec.decode(chunk.value, { stream: true });
    }
  }

  private async read(stage: string): Promise<Reply> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.readLine(stage);
      lines.push(line);
      this.log.push('S: ' + line);
      const m = /^(\d{3})(.?)/.exec(line);
      if (m && m[2] !== '-') return { code: Number(m[1]), lines, text: lines.join(' | ') };
      if (lines.length > 200) throw new SmtpError('Phản hồi SMTP không hợp lệ', stage);
    }
  }
}

/** Mở kết nối, đăng nhập, gửi 1 email rồi đóng. */
export async function sendOne(o: SmtpOptions, from: string, to: string, data: string): Promise<string> {
  const c = new SmtpClient(o);
  try {
    await c.connect();
    await c.login();
    const res = await c.sendMail(from, to, data);
    await c.quit();
    return res;
  } finally {
    c.close();
  }
}

/** Chỉ kiểm tra kết nối + đăng nhập. Trả về nhật ký hội thoại. */
export async function testConnection(o: SmtpOptions): Promise<string[]> {
  const c = new SmtpClient(o);
  try {
    await c.connect();
    await c.login();
    await c.quit();
    return c.log;
  } catch (e) {
    c.log.push('! ' + errMsg(e));
    (e as { log?: string[] }).log = c.log;
    throw e;
  } finally {
    c.close();
  }
}

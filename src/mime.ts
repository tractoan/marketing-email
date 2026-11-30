// Tạo nội dung email chuẩn MIME (UTF-8, tiếng Việt), hỗ trợ ảnh nhúng từ file Word.

const enc = new TextEncoder();

export interface MailParts {
  fromName: string;
  fromEmail: string;
  to: string;
  toName?: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  unsubscribeUrl?: string;
}

function bytesToB64(bytes: Uint8Array): string {
  let out = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    out += String.fromCharCode(...bytes.subarray(i, i + CH));
  }
  return btoa(out);
}

function wrap76(s: string): string {
  return s.replace(/.{1,76}/g, '$&\r\n');
}

/** RFC 2047 encoded-word, tách thành nhiều đoạn để mỗi dòng header không quá dài */
export function encodeWord(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const words: string[] = [];
  let cur = '';
  let curBytes = 0;
  for (const ch of s) {
    const n = enc.encode(ch).length;
    if (curBytes + n > 45) {
      words.push(cur);
      cur = '';
      curBytes = 0;
    }
    cur += ch;
    curBytes += n;
  }
  if (cur) words.push(cur);
  return words.map((w) => `=?UTF-8?B?${bytesToB64(enc.encode(w))}?=`).join('\r\n ');
}

function displayName(name: string): string {
  name = name.replace(/[\r\n]+/g, ' ').trim();
  if (!name) return '';
  if (/^[\x20-\x7e]*$/.test(name)) {
    return /[()<>[\]:;@\\,."]/.test(name) ? `"${name.replace(/["\\]/g, '\\$&')}"` : name;
  }
  return encodeWord(name);
}

export function formatAddress(name: string | undefined, email: string): string {
  const dn = displayName(name || '');
  return dn ? `${dn} <${email}>` : email;
}

/** Quoted-printable (RFC 2045) cho UTF-8 */
export function qpEncode(str: string): string {
  const bytes = enc.encode(str.replace(/\r\n?/g, '\n'));
  const out: string[] = [];
  let line = '';
  const hex = (b: number) => '=' + b.toString(16).toUpperCase().padStart(2, '0');
  const fixTrailing = (l: string) => {
    const last = l.charCodeAt(l.length - 1);
    return last === 32 || last === 9 ? l.slice(0, -1) + hex(last) : l;
  };
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 10) {
      out.push(fixTrailing(line), '\r\n');
      line = '';
      continue;
    }
    const tok = (b >= 33 && b <= 126 && b !== 61) || b === 32 || b === 9 ? String.fromCharCode(b) : hex(b);
    if (line.length + tok.length > 73) {
      out.push(line, '=\r\n');
      line = '';
    }
    line += tok;
  }
  out.push(fixTrailing(line));
  return out.join('');
}

function rid(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

interface InlineImage {
  cid: string;
  mime: string;
  b64: string;
  filename: string;
}

/** Ảnh dạng data:URI (từ file Word) -> chuyển thành ảnh nhúng CID để Gmail/Outlook hiển thị được */
function extractInlineImages(html: string, domain: string): { html: string; images: InlineImage[] } {
  const images: InlineImage[] = [];
  const out = html.replace(
    /(<img\b[^>]*?\bsrc\s*=\s*)(["'])data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)\2/gi,
    (_m, pre: string, q: string, mime: string, data: string) => {
      const n = images.length + 1;
      const cid = `img${n}.${rid().slice(0, 12)}@${domain}`;
      const ext = (mime.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/\+.*/, '');
      images.push({ cid, mime: mime.toLowerCase().replace('image/jpg', 'image/jpeg'), b64: data.replace(/\s+/g, ''), filename: `image${n}.${ext}` });
      return `${pre}${q}cid:${cid}${q}`;
    },
  );
  return { html: out, images };
}

export function buildMessage(m: MailParts): string {
  const domain = (m.fromEmail.split('@')[1] || 'localhost').toLowerCase();
  const date = new Date().toUTCString().replace('GMT', '+0000');
  const headers: string[] = [
    `From: ${formatAddress(m.fromName, m.fromEmail)}`,
    `To: ${formatAddress(m.toName, m.to)}`,
    `Subject: ${encodeWord(m.subject.replace(/[\r\n]+/g, ' '))}`,
    `Date: ${date}`,
    `Message-ID: <${rid()}@${domain}>`,
    'MIME-Version: 1.0',
  ];
  if (m.replyTo) headers.push(`Reply-To: ${m.replyTo}`);
  if (m.unsubscribeUrl) {
    headers.push(`List-Unsubscribe: <${m.unsubscribeUrl}>`);
    headers.push('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
  }

  const { html, images } = extractInlineImages(m.html, domain);
  const alt = `alt_${rid()}`;
  const parts: string[] = [];
  parts.push(
    `--${alt}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    qpEncode(m.text),
  );

  const htmlPart = ['Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: quoted-printable', '', qpEncode(html)];

  if (images.length) {
    const rel = `rel_${rid()}`;
    parts.push(`--${alt}`, `Content-Type: multipart/related; type="text/html"; boundary="${rel}"`, '', `--${rel}`, ...htmlPart);
    for (const img of images) {
      parts.push(
        `--${rel}`,
        `Content-Type: ${img.mime}; name="${img.filename}"`,
        'Content-Transfer-Encoding: base64',
        `Content-ID: <${img.cid}>`,
        `Content-Disposition: inline; filename="${img.filename}"`,
        '',
        wrap76(img.b64).trimEnd(),
      );
    }
    parts.push(`--${rel}--`);
  } else {
    parts.push(`--${alt}`, ...htmlPart);
  }
  parts.push(`--${alt}--`, '');

  headers.push(`Content-Type: multipart/alternative; boundary="${alt}"`);
  return headers.join('\r\n') + '\r\n\r\n' + parts.join('\r\n');
}

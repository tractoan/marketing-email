// Chuyển ký tự font ký hiệu (Wingdings, Symbol, Webdings...) sang Unicode.
// Word dùng font Wingdings để hiển thị ✓ ➢ ▪ ... nhưng ký tự thật được lưu là "ü", "Ø", "§"...
// Người nhận không có font đó (điện thoại, Mac, Gmail web) sẽ thấy "ü" thay vì ✓.
import { DINGBATS } from './dingbats-data';

const NAMES = Object.keys(DINGBATS);

/** Trả về tên font ký hiệu (VD "WINGDINGS") nếu font-family bắt đầu bằng font ký hiệu, ngược lại null */
export function symbolFontOf(fontFamily: string | null | undefined): string | null {
  if (!fontFamily) return null;
  const first = fontFamily.split(',')[0].trim().replace(/^["']+|["']+$/g, '').trim().toUpperCase();
  return NAMES.includes(first) ? first : null;
}

/** Mã ký tự trong font ký hiệu -> ký tự Unicode (undefined nếu không có trong bảng) */
export function mapSymbolCode(font: string, cp: number): string | undefined {
  if (cp === 0x20 || cp === 0xa0 || cp === 0x09 || cp === 0x0a || cp === 0x0d) return undefined;
  // Word đôi khi lưu ký tự ký hiệu trong vùng riêng U+F020..U+F0FF
  const code = cp >= 0xf020 && cp <= 0xf0ff ? cp - 0xf000 : cp;
  const m = DINGBATS[font]?.[code];
  return m === undefined ? undefined : String.fromCodePoint(m);
}

const LATIN1 =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'
    .split(' ')
    .reduce<Record<string, number>>((o, n, i) => ((o[n] = 160 + i), o), {});

function mapTextHtml(font: string, text: string): string {
  return text.replace(/&#(\d+);|&#x([0-9a-f]+);|&([a-zA-Z][a-zA-Z0-9]*);|[\s\S]/giu, (s, d?: string, h?: string, name?: string) => {
    let cp: number | undefined;
    if (d) cp = Number(d);
    else if (h) cp = parseInt(h, 16);
    else if (name) cp = LATIN1[name];
    else cp = s.codePointAt(0);
    if (cp === undefined) return s;
    return mapSymbolCode(font, cp) ?? s;
  });
}

function decodeAttr(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
}

/** font-family khai báo trực tiếp trên thẻ: string = font ký hiệu, null = font thường, undefined = không khai báo (kế thừa) */
function tagFont(attrs: string): string | null | undefined {
  const st = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  const style = st ? decodeAttr(st[1] ?? st[2] ?? '') : '';
  const ff = /(?:^|;)\s*font-family\s*:\s*([^;]+)/i.exec(style);
  if (ff) return symbolFontOf(ff[1]);
  const fs = /(?:^|;)\s*font\s*:\s*([^;]+)/i.exec(style);
  if (fs) {
    const m = /(wingdings(?:\s+[23])?|webdings|symbol)/i.exec(fs[1]);
    return m ? symbolFontOf(m[1]) : null;
  }
  const face = /\bface\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
  if (face) return symbolFontOf(decodeAttr(face[1] ?? face[2] ?? face[3] ?? ''));
  return undefined;
}

/** Bỏ khai báo font ký hiệu khỏi thẻ (vì nội dung đã được đổi sang Unicode) */
const SYMBOL_DECL = /(^|;)\s*font(?:-family)?\s*:(?:[^;&]|&[a-z]+;|&#\d+;)*(?:wingdings|webdings|symbol)(?:[^;&]|&[a-z]+;|&#\d+;)*;?/gi;
function stripSymbolFont(tag: string): string {
  return tag
    .replace(/(\bstyle\s*=\s*")([^"]*)(")/i, (_m, a: string, v: string, b: string) => a + v.replace(SYMBOL_DECL, '$1') + b)
    .replace(/(\bstyle\s*=\s*')([^']*)(')/i, (_m, a: string, v: string, b: string) => a + v.replace(SYMBOL_DECL, '$1') + b)
    .replace(/\s\bface\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, (m) => (/wingdings|webdings|symbol/i.test(m) ? '' : m));
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

/** Đổi mọi đoạn chữ đang dùng font ký hiệu trong HTML sang ký tự Unicode tương ứng */
export function fixSymbolFontsHtml(html: string): string {
  if (!/wingdings|webdings|symbol/i.test(html)) return html;
  const out: string[] = [];
  const stack: { tag: string; font: string | null | undefined }[] = [];
  const current = (): string | null => {
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i].font !== undefined) return stack[i].font as string | null;
    return null;
  };
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|[^<]+|</g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const tok = m[0];
    if (m[2] === undefined) {
      // văn bản hoặc chú thích
      const f = tok.startsWith('<!--') ? null : current();
      out.push(f ? mapTextHtml(f, tok) : tok);
      continue;
    }
    const tag = m[2].toLowerCase();
    if (m[1]) {
      const idx = stack.map((s) => s.tag).lastIndexOf(tag);
      if (idx >= 0) stack.length = idx;
      out.push(tok);
      continue;
    }
    const font = tagFont(m[3] || '');
    out.push(font ? stripSymbolFont(tok) : tok);
    if (!VOID.has(tag) && !/\/\s*>$/.test(tok)) stack.push({ tag, font });
  }
  return out.join('');
}

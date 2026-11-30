/* Xử lý nội dung đến từ Microsoft Word:
 * - Ký tự font ký hiệu (Wingdings, Symbol...) -> Unicode: "ü" -> ✓, "Ø" -> ➢, "§" -> ▪ ...
 * - Dán từ Word: dọn mã HTML của Word, lấy lại ảnh (Word để ảnh dạng file:///C:/... mà trình duyệt không đọc được,
 *   nên lấy dữ liệu ảnh từ bản RTF trong clipboard).
 */
(function () {
  'use strict';
  const DATA = window.DINGBATS_DATA || {};
  const NAMES = Object.keys(DATA);

  function fontOf(family) {
    if (!family) return null;
    const first = String(family).split(',')[0].trim().replace(/^["']+|["']+$/g, '').trim().toUpperCase();
    return NAMES.includes(first) ? first : null;
  }
  function mapCode(font, cp) {
    if (cp === 0x20 || cp === 0xa0 || cp === 0x09 || cp === 0x0a || cp === 0x0d) return undefined;
    const code = cp >= 0xf020 && cp <= 0xf0ff ? cp - 0xf000 : cp;
    const m = DATA[font] && DATA[font][code];
    return m === undefined ? undefined : String.fromCodePoint(m);
  }
  function mapText(font, text) {
    let out = '';
    for (const ch of text) out += mapCode(font, ch.codePointAt(0)) ?? ch;
    return out;
  }

  /** font-family khai báo trực tiếp trên phần tử: string = font ký hiệu, null = font thường, undefined = không khai báo */
  function elementFont(el) {
    const ff = el.style && el.style.fontFamily;
    if (ff) return fontOf(ff);
    if (el.hasAttribute && el.hasAttribute('face')) return fontOf(el.getAttribute('face'));
    return undefined;
  }

  /** Đổi chữ dùng font ký hiệu trong cây DOM sang Unicode. Trả về số ký tự đã đổi. */
  function fixDom(root) {
    let changed = 0;
    const doc = root.ownerDocument || document;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const symbolEls = new Set();
    let node;
    while ((node = walker.nextNode())) {
      let font = null;
      for (let el = node.parentElement; el; el = el === root ? null : el.parentElement) {
        const f = elementFont(el);
        if (f !== undefined) { font = f; if (f) symbolEls.add(el); break; }
      }
      if (!font) continue;
      const t = mapText(font, node.data);
      if (t !== node.data) { changed++; node.data = t; }
    }
    for (const el of symbolEls) {
      el.style.removeProperty('font-family');
      if (el.style.font && /wingdings|webdings|symbol/i.test(el.style.font)) el.style.removeProperty('font');
      el.removeAttribute('face');
      if (!el.getAttribute('style')) el.removeAttribute('style');
    }
    return changed;
  }

  /** Lấy ảnh PNG/JPEG từ RTF của Word (theo thứ tự xuất hiện) — cách làm giống CKEditor "Paste from Office" */
  function rtfImages(rtf) {
    if (!rtf) return [];
    const header = /{\\pict[\s\S]+?\\bliptag-?\d+(\\blipupi-?\d+)?({\\\*\\blipuid\s?[\da-fA-F]+)?[\s}]*?/;
    const pic = new RegExp('(?:(' + header.source + '))([\\da-fA-F\\s]+)\\}', 'g');
    const out = [];
    for (const m of rtf.match(pic) || []) {
      const type = m.includes('\\pngblip') ? 'image/png' : m.includes('\\jpegblip') ? 'image/jpeg' : null;
      if (type) out.push({ type, hex: m.replace(header, '').replace(/[^\da-fA-F]/g, '') });
    }
    return out;
  }
  function hexToDataUrl(hex, type) {
    let bin = '';
    for (let i = 0; i + 1 < hex.length; i += 2) bin += String.fromCharCode(parseInt(hex.substr(i, 2), 16));
    return `data:${type};base64,${btoa(bin)}`;
  }

  const isLocalSrc = (src) => /^(file|blob|webkit-fake-url|ms-appx|x-apple-[a-z-]+):/i.test(src || '') || /^[a-z]:[\\/]/i.test(src || '');
  function isWordHtml(html) {
    return /urn:schemas-microsoft-com:office|class="?Mso|mso-|<o:p>|ProgId.+Word/i.test(html) || /<img[^>]+src=["']?file:/i.test(html);
  }

  /** Dọn HTML dán từ Word. shrink: hàm nén ảnh (dataUrl -> dataUrl). Trả về {html, recovered, missing, symbols} */
  async function cleanWordHtml(html, rtf, shrink) {
    const s = html.indexOf('<!--StartFragment-->'), e = html.indexOf('<!--EndFragment-->');
    if (s >= 0 && e > s) html = html.slice(s + 20, e);
    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
    const body = doc.body;
    // Bỏ phần thừa của Word
    const walker = doc.createTreeWalker(body, NodeFilter.SHOW_COMMENT);
    const comments = [];
    while (walker.nextNode()) comments.push(walker.currentNode);
    comments.forEach((c) => c.remove());
    body.querySelectorAll('style, meta, link, script, xml, title').forEach((x) => x.remove());
    // Danh sách của Word: dấu đầu dòng là chữ thường + thụt lề âm (lề trái nằm trong CSS của Word, sẽ mất khi dán)
    body.querySelectorAll('[style*="mso-list"]').forEach((el) => {
      const st = el.getAttribute('style') || '';
      if (/mso-list:\s*ignore/i.test(st)) return;
      const lvl = Number((/level(\d+)/i.exec(st) || [])[1] || 1);
      el.style.removeProperty('text-indent');
      el.style.marginLeft = `${(lvl - 1) * 24}px`;
    });
    body.querySelectorAll('span').forEach((sp) => {
      // khoảng trắng 7pt "Times New Roman" Word chèn sau dấu đầu dòng
      if (/^[\s\u00a0]*$/.test(sp.textContent) && /font:\s*7(\.0)?pt/i.test(sp.getAttribute('style') || '')) sp.replaceWith('\u00a0');
    });
    [...body.getElementsByTagName('*')].forEach((el) => {
      if (/^(o|v|w|m):/i.test(el.tagName)) { el.replaceWith(...el.childNodes); return; }
      if (/^Mso/i.test(el.getAttribute('class') || '')) el.removeAttribute('class');
      el.removeAttribute('lang');
      const st = el.getAttribute('style');
      if (st && /mso-/i.test(st)) {
        const clean = st.split(';').filter((d) => d.trim() && !/^\s*mso-/i.test(d)).join(';');
        clean ? el.setAttribute('style', clean) : el.removeAttribute('style');
      }
    });
    const symbols = fixDom(body);
    // Ảnh: thay đường dẫn file:/// bằng dữ liệu ảnh lấy từ RTF
    const local = [...body.querySelectorAll('img')].filter((img) => isLocalSrc(img.getAttribute('src')));
    const pics = rtfImages(rtf);
    let recovered = 0, missing = 0;
    if (local.length && pics.length === local.length) {
      for (let i = 0; i < local.length; i++) {
        try {
          local[i].setAttribute('src', await shrink(hexToDataUrl(pics[i].hex, pics[i].type)));
          recovered++;
        } catch { local[i].remove(); missing++; }
      }
    } else {
      local.forEach((img) => img.remove());
      missing = local.length;
    }
    body.querySelectorAll('img').forEach((img) => {
      img.removeAttribute('v:shapes');
      const w = img.getAttribute('width');
      img.setAttribute('style', `max-width:100%;height:auto${w ? `;width:${w}px` : ''}`);
      img.removeAttribute('height');
    });
    return { html: body.innerHTML, recovered, missing, symbols };
  }

  /** Ảnh trong nội dung mà người nhận sẽ không xem được */
  /** Phân tích HTML trong tài liệu "trơ" (không tải ảnh, không chạy script) */
  function parseInert(html) {
    return new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html').body;
  }
  function brokenImages(root) {
    return [...root.querySelectorAll('img')].filter((img) => {
      const src = (img.getAttribute('src') || '').trim();
      if (!src || !/^(https?:|data:|cid:|\/\/)/i.test(src)) return true; // file:///, blob:, đường dẫn tương đối...
      const d = /^data:([^;,]+)/i.exec(src);
      return !!d && !/^image\/(png|jpe?g|gif)$/i.test(d[1]);
    });
  }

  window.WordFix = { fontOf, mapText, fixDom, cleanWordHtml, isWordHtml, rtfImages, brokenImages, isLocalSrc, parseInert };
})();

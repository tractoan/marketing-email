/* Phân tích danh sách email linh hoạt từ Excel / CSV / TXT / Word / văn bản dán vào.
 * - Tự nhận dạng dòng tiêu đề, cột email, cột tên (kể cả tách "Họ" + "Tên"), các cột khác.
 * - Tự tìm email trong ô bất kỳ, ô có nhiều email, dạng "Tên <email>".
 * - Sửa lỗi gõ phổ biến (gmail.con, gmial.com...), chuẩn hóa chữ thường, loại trùng.
 */
(function () {
  'use strict';

  const EMAIL_FIND = /[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?![a-z0-9-])/gi;
  const EMAIL_OK = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;

  const DOMAIN_FIX = {
    'gmail.con': 'gmail.com', 'gmail.cm': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.comm': 'gmail.com', 'gmail.om': 'gmail.com',
    'gmai.com': 'gmail.com', 'gmial.com': 'gmail.com', 'gmal.com': 'gmail.com', 'gamil.com': 'gmail.com', 'gmaill.com': 'gmail.com',
    'gnail.com': 'gmail.com', 'gmail.cpm': 'gmail.com', 'gmail.xom': 'gmail.com', 'gmail.vom': 'gmail.com',
    'yahoo.con': 'yahoo.com', 'yaho.com': 'yahoo.com', 'yahooo.com': 'yahoo.com', 'yhoo.com': 'yahoo.com', 'yahoo.com.vm': 'yahoo.com.vn',
    'hotmail.con': 'hotmail.com', 'hotmai.com': 'hotmail.com', 'hotmal.com': 'hotmail.com', 'hotmial.com': 'hotmail.com',
    'outlook.con': 'outlook.com', 'outlok.com': 'outlook.com', 'icloud.con': 'icloud.com',
  };

  function stripDiacritics(s) {
    return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D');
  }
  function normKey(s) {
    return stripDiacritics(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  }
  function normHeader(s) {
    return stripDiacritics(s).toLowerCase().replace(/[^a-z0-9&]+/g, ' ').trim();
  }
  function isValidEmail(e) {
    return typeof e === 'string' && e.length <= 254 && e.split('@')[0].length <= 64 && EMAIL_OK.test(e);
  }
  function cellText(v) {
    if (v == null) return '';
    return String(v).replace(/ /g, ' ').trim();
  }

  /** Tìm tất cả email trong chuỗi. Trả về {emails, fixed} */
  function findEmails(text) {
    let s = cellText(text);
    if (!s || s.indexOf('@') < 0) return { emails: [], fixed: 0 };
    s = s.replace(/mailto:/gi, ' ').replace(/\s*@\s*/g, '@').replace(/\(at\)|\[at\]/gi, '@');
    const out = [];
    let fixed = 0;
    for (let m of s.match(EMAIL_FIND) || []) {
      m = m.toLowerCase().replace(/^[.\-']+|[.\-']+$/g, '');
      const at = m.lastIndexOf('@');
      const dom = m.slice(at + 1);
      if (DOMAIN_FIX[dom]) {
        m = m.slice(0, at + 1) + DOMAIN_FIX[dom];
        fixed++;
      }
      if (isValidEmail(m)) out.push(m);
    }
    return { emails: out, fixed };
  }

  // ------------------------------------------------------------------ CSV
  function parseCSV(text, delim) {
    const rows = [];
    let row = [], field = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else q = false;
        } else field += c;
      } else if (c === '"' && field.trim() === '') { field = ''; q = true; }
      else if (c === delim) { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  function detectDelimiter(text) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 60);
    let best = null, bestScore = 0;
    for (const d of ['\t', ';', ',', '|']) {
      const counts = lines.map((l) => parseCSV(l, d)[0]?.length || 1);
      const freq = {};
      counts.forEach((c) => (freq[c] = (freq[c] || 0) + 1));
      let mode = 1, modeN = 0;
      for (const [k, n] of Object.entries(freq)) if (n > modeN || (n === modeN && +k > mode)) { mode = +k; modeN = n; }
      if (mode < 2) continue;
      const consistency = modeN / lines.length;
      const score = consistency * Math.min(mode, 6);
      if (consistency >= 0.6 && score > bestScore) { best = d; bestScore = score; }
    }
    return best;
  }

  /** Văn bản -> bảng (nếu có cấu trúc cột rõ ràng) hoặc văn bản tự do */
  function textToSource(text, name, forceTable) {
    const delim = detectDelimiter(text) || (forceTable ? ',' : null);
    if (delim) {
      const rows = parseCSV(text, delim);
      const withEmail = rows.filter((r) => r.some((c) => c.indexOf('@') >= 0));
      const multi = withEmail.filter((r) => findEmails(r.join(' ')).emails.length > 1).length;
      if (forceTable || multi <= withEmail.length * 0.2) return { tables: [{ name: name || 'Dữ liệu', rows }] };
    }
    return { text, tables: [] };
  }

  // ------------------------------------------------------------------ đọc file
  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = res;
      s.onerror = () => rej(new Error('Không tải được thư viện ' + src));
      document.head.appendChild(s);
    });
  }
  async function getXLSX() {
    if (!window.XLSX) await loadScript('vendor/xlsx.full.min.js');
    return window.XLSX;
  }
  async function getMammoth() {
    if (!window.mammoth) await loadScript('vendor/mammoth.browser.min.js');
    return window.mammoth;
  }

  async function readText(file) {
    const buf = await file.arrayBuffer();
    const b = new Uint8Array(buf);
    if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return new TextDecoder('windows-1258').decode(buf); // file CSV xuất từ Excel tiếng Việt cũ
    }
  }

  function htmlTables(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return [...doc.querySelectorAll('table')].map((t, i) => ({
      name: 'Bảng ' + (i + 1),
      rows: [...t.querySelectorAll('tr')].map((tr) => [...tr.children].map((td) => td.textContent.trim())),
    }));
  }

  /** Đọc file bất kỳ -> {tables:[{name, rows}], text?} */
  async function readFile(file) {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (['xlsx', 'xls', 'xlsm', 'xlsb', 'ods', 'numbers'].includes(ext)) {
      const XLSX = await getXLSX();
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
      const tables = wb.SheetNames.map((n) => ({
        name: n,
        rows: XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: false, defval: '', blankrows: false }).map((r) => r.map(cellText)),
      })).filter((t) => t.rows.length);
      return { tables };
    }
    if (ext === 'docx') {
      const mammoth = await getMammoth();
      const ab = await file.arrayBuffer();
      const html = (await mammoth.convertToHtml({ arrayBuffer: ab })).value;
      const tables = htmlTables(html).filter((t) => t.rows.some((r) => r.join(' ').includes('@')));
      if (tables.length) return { tables };
      const text = (await mammoth.extractRawText({ arrayBuffer: ab })).value;
      return textToSource(text, file.name);
    }
    if (ext === 'doc') throw new Error('Định dạng .doc (Word 97-2003) không được hỗ trợ. Hãy mở bằng Word và lưu lại thành .docx.');
    const text = await readText(file);
    if (ext === 'html' || ext === 'htm') {
      const tables = htmlTables(text);
      if (tables.length) return { tables };
      return textToSource(new DOMParser().parseFromString(text, 'text/html').body.textContent, file.name);
    }
    return textToSource(text, file.name, ext === 'csv' || ext === 'tsv');
  }

  // ------------------------------------------------------------------ phân tích bảng
  const FULLNAME = ['ho va ten', 'ho ten', 'hoten', 'ho & ten', 'ten day du', 'full name', 'fullname', 'name', 'ten khach hang', 'khach hang',
    'ten kh', 'ho ten kh', 'nguoi nhan', 'ten nguoi nhan', 'contact', 'contact name', 'customer', 'customer name', 'display name', 'ten', 'ten hoc vien', 'hoc vien', 'ten nhan vien'];
  const FIRST = ['first name', 'firstname', 'given name', 'ten', 'ten goi'];
  const LAST = ['last name', 'lastname', 'surname', 'family name', 'ho', 'ho dem', 'ho va ten dem', 'ho lot'];
  const SKIP_COL = ['stt', 'tt', 'no', 'no.', '#', 'so tt', 'id'];
  const EMAIL_HDR = /(^|\s)(e ?mail|mail|thu dien tu|dia chi email|email address)(\s|$)/;

  function analyze(rows0) {
    const rows = rows0.filter((r) => r.some((c) => cellText(c)));
    const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
    // Dòng tiêu đề = dòng cuối cùng không có email ngay trước dòng dữ liệu đầu tiên có email
    let firstData = rows.findIndex((r) => r.some((c) => findEmails(c).emails.length));
    if (firstData < 0) firstData = 0;
    let headerIdx = -1;
    if (firstData > 0) headerIdx = firstData - 1;
    else if (rows.length && rows[0].some((c) => EMAIL_HDR.test(normHeader(c)))) headerIdx = 0;
    const headers = [];
    for (let c = 0; c < width; c++) {
      const h = headerIdx >= 0 ? cellText(rows[headerIdx][c]) : '';
      headers.push(h);
    }
    const data = rows.slice(headerIdx + 1, headerIdx + 1 + 1000);
    const counts = new Array(width).fill(0);
    for (const r of data) for (let c = 0; c < width; c++) if (findEmails(r[c]).emails.length) counts[c]++;
    let emailCol = counts.indexOf(Math.max(...counts, 0));
    const hdrEmail = headers.findIndex((h, i) => EMAIL_HDR.test(normHeader(h)) && counts[i] >= Math.max(1, counts[emailCol] * 0.5));
    if (hdrEmail >= 0) emailCol = hdrEmail;

    const nh = headers.map(normHeader);
    let nameCol = -1, nameCol2 = -1;
    if (headerIdx >= 0) {
      for (const p of FULLNAME) {
        const i = nh.findIndex((h, idx) => idx !== emailCol && h === p);
        if (i >= 0) { nameCol = i; break; }
      }
      // Tách "Họ" + "Tên"
      const last = nh.findIndex((h, idx) => idx !== emailCol && LAST.includes(h));
      const first = nh.findIndex((h, idx) => idx !== emailCol && idx !== last && FIRST.includes(h));
      if (last >= 0 && first >= 0 && (nameCol < 0 || nameCol === first)) { nameCol = last; nameCol2 = first; }
      if (nameCol < 0) nameCol = nh.findIndex((h, idx) => idx !== emailCol && /(ho ten|ho va ten|full ?name|ten khach|customer name|contact name)/.test(h));
    } else {
      // Không có tiêu đề: cột chữ (không phải số, không có @) đầu tiên
      for (let c = 0; c < width && nameCol < 0; c++) {
        if (c === emailCol) continue;
        const vals = data.map((r) => cellText(r[c])).filter(Boolean);
        if (!vals.length) continue;
        const texty = vals.filter((v) => v.indexOf('@') < 0 && /\p{L}/u.test(v) && !/\d{3,}/.test(v) && v.length <= 60).length;
        if (texty >= vals.length * 0.7) nameCol = c;
      }
    }
    return { headerIdx, headers, emailCol, nameCol, nameCol2, width };
  }

  function columnLabel(m, c) {
    return m.headers[c] ? m.headers[c] : 'Cột ' + colLetter(c);
  }
  function colLetter(c) {
    let s = '';
    c++;
    while (c > 0) { const r = (c - 1) % 26; s = String.fromCharCode(65 + r) + s; c = Math.floor((c - 1) / 26); }
    return s;
  }

  function fromTable(rows0, m) {
    const rows = rows0.filter((r) => r.some((c) => cellText(c)));
    const records = [], invalid = [];
    let fixed = 0;
    const fieldCols = [];
    for (let c = 0; c < m.width; c++) {
      if (c === m.emailCol || c === m.nameCol || c === m.nameCol2) continue;
      const h = normHeader(m.headers[c] || '');
      if (SKIP_COL.includes(h)) continue;
      fieldCols.push([c, normKey(m.headers[c] || '') || 'cot_' + colLetter(c).toLowerCase()]);
    }
    for (const r of rows.slice(m.headerIdx + 1)) {
      let found = m.emailCol >= 0 ? findEmails(r[m.emailCol]) : { emails: [], fixed: 0 };
      if (!found.emails.length) {
        for (let c = 0; c < r.length && !found.emails.length; c++) if (c !== m.emailCol) found = findEmails(r[c]);
      }
      if (!found.emails.length) {
        const raw = r.map(cellText).filter(Boolean).join(' | ');
        if (raw) invalid.push(raw);
        continue;
      }
      fixed += found.fixed;
      let name = m.nameCol >= 0 ? cellText(r[m.nameCol]) : '';
      if (m.nameCol2 >= 0) name = (name + ' ' + cellText(r[m.nameCol2])).trim();
      if (name.indexOf('@') >= 0) name = '';
      const fields = {};
      for (const [c, k] of fieldCols) {
        const v = cellText(r[c]);
        if (v && findEmails(v).emails.join() !== found.emails.join()) fields[k] = v;
      }
      for (const e of found.emails) records.push({ email: e, name: found.emails.length > 1 ? name : name, fields });
    }
    return { records, invalid, fixed };
  }

  // ------------------------------------------------------------------ văn bản tự do
  function guessName(rest) {
    const segs = rest
      .replace(/mailto:/gi, ' ')
      .replace(/[<>"“”()[\]{}]/g, ' ')
      .split(/\s+[-–—:]\s+|[,;|\t]|\s{2,}/)
      .map((s) => s.trim().replace(/^[-–—:.\s]+|[-–—:.\s]+$/g, ''))
      .filter(Boolean);
    for (const s of segs) {
      const digits = (s.match(/\d/g) || []).length;
      if (/\p{L}/u.test(s) && digits < s.length / 3 && s.length <= 80 && !/^(email|e-mail|mail|name|ten|tên|họ tên)$/i.test(s)) return s.replace(/\s+/g, ' ');
    }
    return '';
  }

  function fromText(text) {
    const records = [], invalid = [];
    let fixed = 0;
    for (const line of String(text).split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      const pairRe = /(?:"?([^"<>,;\n]*?)"?\s*)<\s*([^<>\s]+@[^<>\s]+)\s*>/g;
      let pm, pairs = [];
      while ((pm = pairRe.exec(t))) pairs.push(pm);
      const found = findEmails(t);
      fixed += found.fixed;
      if (!found.emails.length) {
        if (t.indexOf('@') >= 0) invalid.push(t);
        continue;
      }
      if (pairs.length > 1) {
        for (const p of pairs) {
          const f = findEmails(p[2]);
          for (const e of f.emails) records.push({ email: e, name: guessName(p[1] || ''), fields: {} });
        }
        continue;
      }
      if (found.emails.length === 1) {
        const rest = t.replace(EMAIL_FIND, ' ').replace(/\s*@\s*/g, ' ');
        records.push({ email: found.emails[0], name: guessName(rest), fields: {} });
      } else {
        for (const e of found.emails) records.push({ email: e, name: '', fields: {} });
      }
      // phần chứa @ nhưng không hợp lệ
      for (const tok of t.split(/[\s,;|<>]+/)) {
        if (tok.indexOf('@') > 0 && !findEmails(tok).emails.length) invalid.push(tok);
      }
    }
    return { records, invalid, fixed };
  }

  function dedupe(records) {
    const map = new Map();
    let duplicates = 0;
    for (const r of records) {
      const ex = map.get(r.email);
      if (ex) {
        duplicates++;
        if (!ex.name && r.name) ex.name = r.name;
        ex.fields = Object.assign({}, r.fields, ex.fields);
      } else map.set(r.email, { email: r.email, name: r.name || '', fields: Object.assign({}, r.fields) });
    }
    return { records: [...map.values()], duplicates };
  }

  window.EmailParser = { readFile, textToSource, analyze, fromTable, fromText, dedupe, findEmails, isValidEmail, normKey, columnLabel, getMammoth, readText };
})();

// Sinh bảng chuyển ký tự font ký hiệu (Wingdings, Symbol, Webdings...) sang Unicode.
// Dữ liệu gốc: gói dingbat-to-unicode (BSD-2-Clause, (c) 2021 Michael Williamson), là phụ thuộc của mammoth.
// Chạy: node scripts/gen-dingbats.cjs  -> tạo public/dingbats.js và src/dingbats-data.ts
const fs = require('fs');
const path = require('path');
const src = require('dingbat-to-unicode/dist/dingbats.js').default;

// Thay các ký tự hiếm (nhiều điện thoại / Outlook không có font) bằng ký tự phổ biến tương đương
const OVERRIDES = {
  WINGDINGS: { 0x6c: 0x25cf /* ● */, 0xa8: 0x2610 /* ☐ */, 0xd8: 0x27a2 /* ➢ */, 0xe0: 0x2794 /* ➔ */, 0xe8: 0x2794 /* ➔ */,
    0xfb: 0x2717 /* ✗ */, 0xfd: 0x2612 /* ☒ */, 0xfe: 0x2611 /* ☑ */ },
  'WINGDINGS 2': { 0x4f: 0x2717 /* ✗ */, 0x50: 0x2713 /* ✓ */, 0x51: 0x2612 /* ☒ */, 0x53: 0x2612 /* ☒ */ },
  WEBDINGS: { 0x72: 0x2716 /* ✖ */ },
};

const table = {};
for (const [font, map] of Object.entries(src)) {
  const out = {};
  for (const [code, cp] of Object.entries(map)) if (Number(code) !== cp) out[code] = cp;
  Object.assign(out, OVERRIDES[font] || {});
  table[font] = out;
}
const data = JSON.stringify(table);
const header = '// Tự động sinh bởi scripts/gen-dingbats.cjs — không sửa tay.\n// Dữ liệu từ dingbat-to-unicode (BSD-2-Clause, (c) 2021 Michael Williamson).\n';
const root = path.join(__dirname, '..');
fs.writeFileSync(path.join(root, 'src/dingbats-data.ts'), header + `export const DINGBATS: Record<string, Record<string, number>> = ${data};\n`);
fs.writeFileSync(path.join(root, 'public/dingbats-data.js'), header + `window.DINGBATS_DATA = ${data};\n`);
console.log('OK', Object.fromEntries(Object.entries(table).map(([k, v]) => [k, Object.keys(v).length])));

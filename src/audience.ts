// Tạo câu SQL chọn người nhận cho chiến dịch: danh sách + bộ lọc gửi/không gửi + danh sách chặn.
//
// Cú pháp bộ lọc (mỗi dòng một quy tắc, hoặc phân tách bằng dấu phẩy / chấm phẩy):
//   @gmail.com          -> email thuộc tên miền gmail.com
//   *@*.edu.vn          -> ký tự đại diện: * (nhiều ký tự), ? (1 ký tự)
//   abc@xyz.com         -> đúng email này
//   ten:Nguyễn          -> trường "tên" chứa "Nguyễn" (hoặc bất kỳ cột nào khác: tinh:Hà Nội)
//   vip                 -> từ khóa có trong email hoặc tên
import { HttpError, normKey } from './util';

export interface AudienceSpec {
  list_ids: string;
  exclude_list_ids: string;
  include_rules: string;
  exclude_rules: string;
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const likeEsc = (s: string) => s.replace(/[\\%_]/g, (m) => '\\' + m);
const like = (col: string, pattern: string) => `${col} LIKE ${lit(pattern)} ESCAPE '\\'`;

export function splitRules(text: string): string[] {
  return String(text || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function ruleSql(rule: string, exact: string[]): string | null {
  const r = rule.trim();
  const lower = r.toLowerCase();
  const field = /^([^:=@*?]+?)\s*[:=]\s*(.+)$/.exec(r);
  if (field) {
    const key = normKey(field[1]);
    const val = '%' + likeEsc(field[2].trim()).replace(/\*/g, '%') + '%';
    if (!key) return null;
    if (key === 'email') return like('r.email', val.toLowerCase());
    if (key === 'domain' || key === 'ten_mien') return like('r.email', '%@' + likeEsc(field[2].trim().replace(/^@/, '').toLowerCase()));
    if (['name', 'ten', 'ho_ten', 'hoten', 'ho_va_ten', 'fullname', 'full_name'].includes(key)) return like('r.name', val);
    return like(`json_extract(r.fields, ${lit(`$."${key}"`)})`, val);
  }
  if (lower.startsWith('@')) return like('r.email', '%' + likeEsc(lower));
  if (/[*?]/.test(lower)) return `r.email GLOB ${lit(lower.replace(/[[\]]/g, ''))}`;
  if (lower.includes('@')) {
    exact.push(lower);
    return null;
  }
  const kw = '%' + likeEsc(r) + '%';
  return `(${like('r.email', kw.toLowerCase())} OR ${like('r.name', kw)})`;
}

function rulesSql(text: string): string | null {
  const exact: string[] = [];
  const parts = splitRules(text)
    .map((r) => ruleSql(r, exact))
    .filter((x): x is string => !!x);
  if (exact.length) parts.push(`r.email IN (${exact.map(lit).join(',')})`);
  return parts.length ? `(${parts.join(' OR ')})` : null;
}

function ids(jsonText: string): number[] {
  try {
    const v = JSON.parse(jsonText || '[]');
    return Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  } catch {
    return [];
  }
}

/** Trả về mệnh đề "FROM recipients r WHERE ..." */
export function audienceFrom(spec: AudienceSpec): string {
  const lists = ids(spec.list_ids);
  const excl = ids(spec.exclude_list_ids);
  const where: string[] = [lists.length ? `r.list_id IN (${lists.join(',')})` : '0'];
  where.push('r.email NOT IN (SELECT email FROM suppressions)');
  if (excl.length) where.push(`r.email NOT IN (SELECT email FROM recipients WHERE list_id IN (${excl.join(',')}))`);
  const inc = rulesSql(spec.include_rules);
  if (inc) where.push(inc);
  const exc = rulesSql(spec.exclude_rules);
  if (exc) where.push(`NOT ${exc}`);
  const sql = `FROM recipients r WHERE ${where.join(' AND ')}`;
  if (sql.length > 90000) {
    throw new HttpError(400, 'Bộ lọc quá dài. Với danh sách email lớn cần loại trừ, hãy dùng "Danh sách loại trừ" hoặc "Danh sách chặn".');
  }
  return sql;
}

export function countSql(spec: AudienceSpec): string {
  return `SELECT COUNT(DISTINCT r.email) AS n ${audienceFrom(spec)}`;
}

/** Thêm vào hàng đợi những người chưa có trong hàng đợi (UNIQUE campaign_id+email => tự bỏ trùng) */
export function enqueueSql(campaignId: number, spec: AudienceSpec): string {
  return `INSERT OR IGNORE INTO sends (campaign_id, email, name, fields)
          SELECT ${Number(campaignId)}, r.email, r.name, r.fields ${audienceFrom(spec)} ORDER BY r.id`;
}

/**
 * Đồng bộ hàng đợi chờ gửi với danh sách + bộ lọc hiện tại mà KHÔNG xóa rồi tạo lại cả hàng đợi
 * (mỗi người nhận tạo lại tốn ~5 dòng ghi). Chỉ ghi những dòng thực sự thay đổi:
 *  1. bỏ người chờ gửi không còn trong danh sách/bộ lọc (hoặc vừa bị chặn)
 *  2. cập nhật tên/trường dữ liệu nếu đã sửa trong danh sách
 *  3. thêm người mới
 * Email đã gửi/lỗi/bỏ qua giữ nguyên làm lịch sử.
 */
export function syncQueueSql(campaignId: number, spec: AudienceSpec): string[] {
  const id = Number(campaignId);
  const from = audienceFrom(spec);
  return [
    `DELETE FROM sends WHERE campaign_id = ${id} AND status = 'pending' AND email NOT IN (SELECT r.email ${from})`,
    // Cùng một email ở nhiều danh sách: lấy dòng có id nhỏ nhất (giống INSERT ... ORDER BY r.id)
    `UPDATE sends SET name = a.name, fields = a.fields
       FROM (SELECT r.email AS email, r.name AS name, r.fields AS fields, MIN(r.id) AS first_id ${from} GROUP BY r.email) AS a
      WHERE sends.campaign_id = ${id} AND sends.status = 'pending' AND sends.email = a.email
        AND (sends.name IS NOT a.name OR sends.fields IS NOT a.fields)`,
    enqueueSql(id, spec),
  ];
}

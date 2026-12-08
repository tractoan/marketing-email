// Bộ đếm của chiến dịch (tổng / chờ gửi / đã gửi / lỗi / bỏ qua) lưu sẵn trong bảng campaigns.
// Trang web đọc bộ đếm (1 dòng) thay vì đếm lại toàn bộ nhật ký gửi (hàng nghìn dòng) mỗi lần tự làm mới.
// Vòng gửi cộng/trừ bộ đếm sau mỗi email; các thao tác hàng loạt (bắt đầu, gửi lại...) đếm lại từ đầu.

export interface Stats {
  total: number;
  pending: number;
  sent: number;
  failed: number;
  skipped: number;
}

export function statsOf(c: Record<string, unknown>): Stats {
  return {
    total: Number(c.n_total) || 0,
    pending: Number(c.n_pending) || 0,
    sent: Number(c.n_sent) || 0,
    failed: Number(c.n_failed) || 0,
    skipped: Number(c.n_skipped) || 0,
  };
}

/** Đếm thật từ bảng sends (đọc toàn bộ hàng đợi của chiến dịch — chỉ dùng khi cần) */
export async function countStats(db: D1Database, campaignId: number): Promise<Stats> {
  const { results } = await db
    .prepare('SELECT status, COUNT(*) AS n FROM sends WHERE campaign_id = ? GROUP BY status')
    .bind(campaignId)
    .all<{ status: string; n: number }>();
  const st: Stats = { total: 0, pending: 0, sent: 0, failed: 0, skipped: 0 };
  for (const r of results) {
    if (r.status in st) st[r.status as keyof Stats] = r.n;
    st.total += r.n;
  }
  return st;
}

-- Giảm số dòng đọc/ghi D1 (gói miễn phí giới hạn số dòng đọc và ghi mỗi ngày)

-- 1) Bộ đếm sẵn trên chiến dịch: trang web không phải đếm lại cả nhật ký gửi mỗi lần tự làm mới
ALTER TABLE campaigns ADD COLUMN n_total   INTEGER NOT NULL DEFAULT 0;
ALTER TABLE campaigns ADD COLUMN n_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE campaigns ADD COLUMN n_sent    INTEGER NOT NULL DEFAULT 0;
ALTER TABLE campaigns ADD COLUMN n_failed  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE campaigns ADD COLUMN n_skipped INTEGER NOT NULL DEFAULT 0;

-- 2) Số người nhận của từng danh sách
ALTER TABLE lists ADD COLUMN n INTEGER NOT NULL DEFAULT 0;

-- 3) Email đang chờ gửi không có thời gian gửi: nhật ký tách "đã xử lý" / "chờ gửi" bằng chỉ mục, không phải sắp xếp cả bảng
UPDATE sends SET sent_at = NULL WHERE status = 'pending' AND sent_at IS NOT NULL;

-- 4) Chỉ mục (chiến dịch, thời gian gửi) thay cho chỉ mục chỉ theo thời gian gửi
DROP INDEX IF EXISTS idx_sends_sent_at;
CREATE INDEX idx_sends_done ON sends(campaign_id, sent_at);

-- Tính giá trị ban đầu cho bộ đếm
UPDATE campaigns SET
  n_total   = (SELECT COUNT(*) FROM sends s WHERE s.campaign_id = campaigns.id),
  n_pending = (SELECT COUNT(*) FROM sends s WHERE s.campaign_id = campaigns.id AND s.status = 'pending'),
  n_sent    = (SELECT COUNT(*) FROM sends s WHERE s.campaign_id = campaigns.id AND s.status = 'sent'),
  n_failed  = (SELECT COUNT(*) FROM sends s WHERE s.campaign_id = campaigns.id AND s.status = 'failed'),
  n_skipped = (SELECT COUNT(*) FROM sends s WHERE s.campaign_id = campaigns.id AND s.status = 'skipped');
UPDATE lists SET n = (SELECT COUNT(*) FROM recipients r WHERE r.list_id = lists.id);

-- Cấu hình chung (SMTP, người gửi, giới hạn...)
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Danh sách người nhận
CREATE TABLE lists (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE recipients (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  list_id    INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  email      TEXT NOT NULL,             -- luôn lưu chữ thường
  name       TEXT NOT NULL DEFAULT '',
  fields     TEXT NOT NULL DEFAULT '{}', -- các cột khác (JSON) dùng cho {{ten_cot}}
  created_at INTEGER NOT NULL,
  UNIQUE (list_id, email)                -- không trùng email trong cùng danh sách
);
CREATE INDEX idx_recipients_list  ON recipients(list_id, id);
CREATE INDEX idx_recipients_email ON recipients(email);

-- Danh sách chặn / hủy đăng ký: không bao giờ gửi tới các email này
CREATE TABLE suppressions (
  email      TEXT PRIMARY KEY,
  reason     TEXT NOT NULL DEFAULT 'manual', -- manual | unsubscribe | bounce
  created_at INTEGER NOT NULL
);

-- Chiến dịch gửi
CREATE TABLE campaigns (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT NOT NULL,
  subject          TEXT NOT NULL DEFAULT '',
  html             TEXT NOT NULL DEFAULT '',
  list_ids         TEXT NOT NULL DEFAULT '[]', -- danh sách được gửi
  exclude_list_ids TEXT NOT NULL DEFAULT '[]', -- danh sách loại trừ
  include_rules    TEXT NOT NULL DEFAULT '',   -- bộ lọc: chỉ gửi nếu khớp
  exclude_rules    TEXT NOT NULL DEFAULT '',   -- bộ lọc: không gửi nếu khớp
  delay_min        INTEGER NOT NULL DEFAULT 30, -- giây giữa 2 email (ngẫu nhiên min..max)
  delay_max        INTEGER NOT NULL DEFAULT 60,
  window_start     INTEGER NOT NULL DEFAULT 0,  -- khung giờ gửi (giờ VN), 0..24
  window_end       INTEGER NOT NULL DEFAULT 24,
  status           TEXT NOT NULL DEFAULT 'draft', -- draft | running | paused | completed
  last_error       TEXT,
  next_send_at     INTEGER,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  started_at       INTEGER,
  finished_at      INTEGER
);

-- Hàng đợi gửi của từng chiến dịch (ảnh chụp danh sách sau khi lọc + bỏ trùng)
CREATE TABLE sends (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  fields      TEXT NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | sent | failed | skipped
  attempts    INTEGER NOT NULL DEFAULT 0,
  error       TEXT,
  sent_at     INTEGER,
  UNIQUE (campaign_id, email)
);
CREATE INDEX idx_sends_campaign ON sends(campaign_id, status, id);
CREATE INDEX idx_sends_sent_at  ON sends(sent_at);

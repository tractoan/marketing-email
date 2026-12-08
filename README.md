# Công cụ gửi Email Marketing trên Cloudflare

Công cụ gửi email marketing chạy hoàn toàn trên **Cloudflare Workers**. Mail được gửi qua máy chủ SMTP của bạn (mặc định `mail9234.maychuemail.com`). Có giao diện web để quản lý.

- **Worker** (TypeScript): API + trang hủy đăng ký
- **D1** (SQLite): lưu cấu hình, danh sách người nhận, chiến dịch, nhật ký gửi
- **Durable Object + Alarm**: vòng lặp gửi từng email theo khoảng thời gian đã cấu hình, tiếp tục chạy kể cả khi bạn tắt trình duyệt
- **SMTP qua TCP socket** (`cloudflare:sockets`): hỗ trợ SSL/TLS (465), STARTTLS (587), AUTH PLAIN/LOGIN

## Tính năng

| Nhóm | Chức năng |
|---|---|
| Cấu hình | Máy chủ, cổng, chế độ bảo mật, tài khoản, mật khẩu (mã hóa AES‑GCM khi lưu), tên/email người gửi, Reply‑To, nút **Kiểm tra kết nối** hiện toàn bộ hội thoại SMTP |
| Người nhận | Nhiều danh sách. Nhập từ **Excel (.xlsx/.xls/.ods), CSV, TXT, Word (.docx)** hoặc dán trực tiếp. Thêm, sửa, xóa, tìm kiếm, xuất CSV |
| Phân tích linh hoạt | Tự tìm dòng tiêu đề (bỏ qua các dòng tiêu đề phụ phía trên), cột email, cột tên (kể cả cột "Họ" và "Tên" tách riêng), các cột khác thành biến `{{ten_cot}}`. Nhận được dạng `Tên <email>`, nhiều email trong một ô, `mailto:`, CSV phân tách bằng `,` `;` tab `|`, file mã hóa UTF‑8/UTF‑16/Windows‑1258. Tự sửa lỗi gõ (gmail.con, gmial.com…). Báo số email hợp lệ, số trùng, các dòng lỗi. Có thể tự chọn lại sheet, cột email, cột tên |
| Lọc trùng | Trùng trong file được gộp lại. Trùng trong danh sách bị chặn bằng khóa duy nhất. Trùng giữa nhiều danh sách chỉ gửi 1 lần trong mỗi chiến dịch |
| Bộ lọc | Bộ lọc **chỉ gửi** / **không gửi** theo tên miền, ký tự đại diện, email cụ thể, giá trị cột hoặc từ khóa. Có thể loại trừ cả một danh sách. Có **Danh sách chặn** áp dụng cho mọi chiến dịch |
| Nội dung | Tải lên **Word (.docx)** (giữ định dạng, bảng, ảnh), **TXT**, HTML. Trình soạn thảo trực quan + sửa mã HTML, chèn biến cá nhân hóa, nút bấm, xem trước, gửi thử |
| Ảnh | Chèn ảnh từ máy tính (nút **🖼 Ảnh**, chọn nhiều ảnh cùng lúc), **kéo thả** hoặc **dán (Ctrl+V)**, ảnh trong file Word, hoặc ảnh từ URL. Ảnh được nhúng thẳng vào email (inline CID) nên hiển thị trong Gmail/Outlook mà không cần máy chủ ảnh. Ảnh lớn tự thu nhỏ (rộng tối đa 1200px) và nén; WebP/SVG/BMP tự chuyển sang PNG/JPG; GIF động được giữ nguyên |
| Gửi | Khoảng cách giữa 2 email ngẫu nhiên trong khoảng **từ… đến…** giây, khung giờ gửi (giờ VN), giới hạn email/giờ và email/ngày. Có các nút **Bắt đầu / Tạm dừng / Tiếp tục / Gửi lại từ đầu / Gửi lại email lỗi**. Nhật ký gửi cập nhật trực tiếp |
| An toàn | Đăng nhập bằng mật khẩu quản trị. Có link hủy đăng ký và header `List-Unsubscribe` (one‑click). Email không tồn tại (lỗi 5.1.x) tự vào danh sách chặn. Hệ thống tự tạm dừng khi sai mật khẩu SMTP hoặc khi lỗi 5 lần liên tiếp |

## Triển khai lên Cloudflare

Yêu cầu: tài khoản Cloudflare (gói Free là đủ để bắt đầu) và Node.js 18 trở lên.

```bash
npm install
```

```bash
npx wrangler login
```

**1. Tạo cơ sở dữ liệu D1**

```bash
npx wrangler d1 create email-marketing
```

Lệnh sẽ in ra `database_id`. Mở `wrangler.toml` và thay `00000000-0000-0000-0000-000000000000` bằng ID đó.

**2. Tạo bảng**

```bash
npm run db:migrate
```

**3. Đặt mật khẩu quản trị và khóa bí mật**

```bash
npx wrangler secret put ADMIN_PASSWORD
```

```bash
npx wrangler secret put APP_SECRET
```

- `ADMIN_PASSWORD`: mật khẩu để đăng nhập giao diện web. Hãy đặt mật khẩu mạnh.
- `APP_SECRET`: chuỗi ngẫu nhiên dài, dùng để mã hóa mật khẩu SMTP và ký phiên đăng nhập. Có thể tạo bằng `openssl rand -hex 32`. **Đừng đổi** sau khi đã lưu mật khẩu SMTP; nếu đổi, bạn phải nhập lại mật khẩu SMTP.

**4. Triển khai**

```bash
npm run deploy
```

Wrangler sẽ in ra địa chỉ dạng `https://email-marketing.<tên-bạn>.workers.dev`. Mở địa chỉ đó và đăng nhập.

**5. Cấu hình SMTP** (tab *Cấu hình SMTP*)

- Máy chủ: `mail9234.maychuemail.com`
- Bảo mật **SSL/TLS** với cổng **465**, hoặc **STARTTLS** với cổng **587**
- Tài khoản: địa chỉ email đầy đủ, kèm mật khẩu email
- Bấm **Kiểm tra kết nối**, rồi **Lưu cấu hình**

> ⚠️ Cloudflare **chặn cổng 25**, vì vậy chỉ dùng được cổng 465 hoặc 587. Worker cũng không kết nối được tới máy chủ đang đi qua proxy của Cloudflare (đám mây màu cam). Máy chủ mail thường không đi qua proxy, nên điều này hiếm khi gây vấn đề.

**Cập nhật lên phiên bản mới**

Lấy mã mới, nâng cấp database **trước**, rồi mới triển khai:

```bash
git pull
```

```bash
npm run db:migrate
```

```bash
npm run deploy
```

Nếu triển khai mã mới mà chưa nâng cấp database, giao diện sẽ báo "Database chưa được nâng cấp…". Khi đó chỉ cần chạy `npm run db:migrate`.

## Cách dùng nhanh

1. **Người nhận → + Mới** để tạo danh sách. Bấm **Nhập từ file / dán**, kiểm tra phần xem trước, rồi bấm **Nhập**.
2. **Chiến dịch → + Tạo chiến dịch**:
   - Nhập tiêu đề. Soạn nội dung hoặc **Tải lên Word / TXT**.
   - Chọn danh sách gửi. Nếu cần, thêm bộ lọc rồi bấm **Đếm người nhận**.
   - Đặt khoảng cách giữa các email (khuyến nghị 20–60 giây) và khung giờ gửi.
   - Bấm **Gửi thử** tới email của bạn để kiểm tra, sau đó bấm **▶ Bắt đầu**.
3. Ý nghĩa các nút điều khiển:
   - **Tạm dừng**: dừng ngay sau email đang gửi.
   - **Tiếp tục / Bắt đầu**: gửi tiếp từ chỗ đã dừng. Hàng đợi được cập nhật theo danh sách và bộ lọc hiện tại; người đã nhận sẽ không bị gửi lại. Với chiến dịch đã hoàn thành, nút này chỉ gửi cho người mới được thêm vào danh sách.
   - **Gửi lại từ đầu**: xóa toàn bộ trạng thái và gửi lại cho tất cả mọi người.
   - **Gửi lại email lỗi**: chỉ gửi lại các email đang ở trạng thái *Lỗi*.

### Biến cá nhân hóa

| Biến | Giá trị |
|---|---|
| `{{name}}` | Họ tên đầy đủ |
| `{{ten}}` | Tên gọi (từ cuối của họ tên, ví dụ "Nguyễn Văn An" → "An") |
| `{{email}}` | Email người nhận |
| `{{cong_ty}}`, `{{tinh}}`… | Các cột khác trong file Excel/CSV. Tên cột được bỏ dấu, viết thường và nối bằng `_` |
| `{{ten\|Quý khách}}` | Giá trị mặc định khi người nhận không có dữ liệu |
| `{{unsubscribe_url}}` | Link hủy đăng ký. Nếu nội dung không có biến này, hệ thống tự thêm chân email |

### Cú pháp bộ lọc

Mỗi dòng là một quy tắc. Bạn cũng có thể phân tách các quy tắc bằng `,` hoặc `;`.

| Quy tắc | Ý nghĩa |
|---|---|
| `@gmail.com` | Email thuộc tên miền gmail.com |
| `*@*.edu.vn`, `sale?@*` | Ký tự đại diện: `*` thay cho nhiều ký tự, `?` thay cho 1 ký tự |
| `abc@xyz.com` | Đúng địa chỉ này |
| `tinh:Hà Nội`, `ten:Nguyễn` | Cột chứa giá trị |
| `vip` | Từ khóa có trong email hoặc tên |

Nếu cần loại trừ hàng nghìn email, hãy dùng **Danh sách loại trừ** hoặc **Danh sách chặn**, đừng gõ vào bộ lọc.

## Nội dung từ Word

- **Ký tự đặc biệt**: Word thường gõ ✓ ➢ ▪ ☑ bằng font *Wingdings/Symbol*. Ký tự thật được lưu lại là "ü", "Ø", "§"..., nên người nhận không có font đó sẽ thấy sai. Hệ thống tự đổi chúng sang ký tự Unicode chuẩn ở ba chỗ: khi tải file Word lên, khi dán nội dung, và một lần nữa lúc gửi (nên chiến dịch cũ cũng được sửa).
- **Dán từ Word (Ctrl+V)**: ảnh trong Word được lấy lại từ dữ liệu clipboard. Nếu không lấy được, ảnh bị bỏ và có cảnh báo. Khi đó hãy dùng **Tải lên Word** hoặc nút **🖼 Ảnh**.
- **Ảnh lỗi**: ảnh trỏ tới file trên máy tính (`file:///C:/...`) hoặc có định dạng EMF/WMF/TIFF thì người nhận không xem được. Các ảnh này được tô **viền đỏ** trong trình soạn thảo, và hệ thống sẽ không cho bắt đầu gửi cho tới khi bạn xóa hoặc chèn lại chúng.
- Gạch đầu dòng tự động của Word (danh sách) khi tải file lên sẽ thành dấu chấm tròn thông thường. Nếu muốn dùng dấu ✓, hãy gõ ký tự ✓ vào đầu dòng.
- File `.doc` (Word 97‑2003) không được hỗ trợ. Hãy lưu lại thành `.docx`.

## Lưu ý để email không vào spam

- Tên miền gửi cần có **SPF, DKIM, DMARC** (hỏi nhà cung cấp maychuemail.com nếu chưa có).
- Gửi chậm (20–60 giây/email). Đặt **giới hạn/giờ và /ngày** theo quy định của nhà cung cấp để tránh bị khóa tài khoản.
- Với tài khoản mới, bắt đầu với số lượng nhỏ (vài chục đến vài trăm email/ngày) rồi tăng dần.
- Ảnh tải lên được nhúng trực tiếp vào email. Nên giữ tổng dung lượng email **dưới 1 MB** (hệ thống sẽ cảnh báo khi vượt) và đừng gửi email chỉ có ảnh mà không có chữ. Nếu cần nhiều ảnh lớn, hãy dùng ảnh đã đăng trên mạng (nút **🌐 Ảnh URL**).

## Chạy thử trên máy

```bash
cp .dev.vars.example .dev.vars
```

```bash
npm run db:migrate:local
```

```bash
npm run dev
```

Sau đó mở http://localhost:8787. Bạn có thể dùng một máy chủ SMTP thử (ví dụ `aiosmtpd`, smtp4dev) với chế độ "Không mã hóa".

## Cấu trúc mã nguồn

```
src/index.ts      API (đăng nhập, cấu hình, danh sách, chiến dịch) + trang hủy đăng ký
src/sender.ts     Durable Object: vòng lặp gửi, giới hạn, khung giờ, thử lại, tự tạm dừng
src/smtp.ts       SMTP client trên cloudflare:sockets (SSL/STARTTLS/AUTH)
src/mime.ts       Tạo email MIME (UTF-8, quoted-printable, ảnh nhúng CID)
src/mail.ts       Ghép nội dung, biến cá nhân hóa, chân hủy đăng ký
src/audience.ts   Chuyển bộ lọc thành SQL (chọn người nhận, bỏ trùng, danh sách chặn, đồng bộ hàng đợi)
src/stats.ts      Bộ đếm của chiến dịch (đã gửi / chờ / lỗi / bỏ qua) lưu sẵn để đỡ tốn lượt đọc
src/symbols.ts    Đổi ký tự font Wingdings/Symbol sang Unicode khi gửi
public/wordfix.js Xử lý nội dung từ Word (ký tự ký hiệu, dán kèm ảnh, phát hiện ảnh lỗi)
scripts/gen-dingbats.cjs  Sinh bảng chuyển ký tự (src/dingbats-data.ts, public/dingbats-data.js)
src/util.ts       Mã hóa, chữ ký, chuẩn hóa email
public/           Giao diện web (HTML/CSS/JS thuần, không cần build)
public/parse.js   Bộ phân tích danh sách email linh hoạt (chạy trên trình duyệt)
migrations/       Lược đồ cơ sở dữ liệu D1
```

Thư viện đọc file được đặt sẵn trong `public/vendor/`: SheetJS 0.18.5 để đọc Excel, mammoth 1.13 để đọc Word. Có thể thay SheetJS bằng bản mới hơn từ cdn.sheetjs.com bằng cách thay file `public/vendor/xlsx.full.min.js`.

## Chi phí và giới hạn

Gói **Workers Free** của Cloudflare giới hạn D1 khoảng **100.000 dòng ghi** và **5 triệu dòng đọc** mỗi ngày, tính lại lúc 0h UTC (7h sáng giờ Việt Nam). Số liệu có thể thay đổi, hãy xem trang giá D1 của Cloudflare để biết con số mới nhất. Cloudflare tính theo **số dòng**, và mỗi chỉ mục của bảng cũng được tính thêm một dòng.

Số dòng ghi ước tính khi gửi 1.000 email:

| Việc | Dòng ghi |
|---|---|
| Nhập danh sách 1.000 người (làm một lần, dùng lại được cho nhiều chiến dịch) | ~4.000 |
| Bấm **Bắt đầu**: tạo hàng đợi 1.000 người | ~4.000 |
| Gửi: 4 dòng cho mỗi email | ~4.000 |
| **Tổng** | **~8.000**, hoặc ~12.000 nếu tính cả lúc nhập |

Như vậy gói miễn phí đủ cho khoảng **12.000 email/ngày** với danh sách đã nhập sẵn.

Những việc đã được tối ưu để tiết kiệm hạn mức:

- **Trang web tự làm mới** chỉ đọc bộ đếm lưu sẵn (1 dòng), không đếm lại cả nhật ký. Trang chỉ hỏi máy chủ ngay sau giờ gửi email kế tiếp, và không gọi máy chủ khi tab bị ẩn.
- **Tạm dừng → Tiếp tục** chỉ ghi những người thay đổi (người mới thêm, người bị xóa, tên đã sửa), không tạo lại cả hàng đợi.
- **Gửi lại từ đầu** tốn khoảng 3 dòng ghi cho mỗi người nhận.
- **Nhập lại cùng một file** ở chế độ cập nhật chỉ ghi những người có tên hoặc dữ liệu thay đổi.
- **Giới hạn/giờ, /ngày** không phải đếm lại sau mỗi email.
- **Tìm kiếm trong nhật ký gửi** phải duyệt cả nhật ký của chiến dịch. Trang sẽ không tự tải lại khi ô tìm kiếm đang có chữ.

Khi hết hạn mức ngày, database tạm thời không ghi được:

- Nếu một email **đã gửi đi** nhưng chưa ghi được trạng thái, công cụ nhớ lại người đó và **không gửi trùng**.
- Công cụ tự thử lại sau mỗi 10 phút, và gửi tiếp khi hạn mức được tính lại.

Lưu ý khác:

- Nếu gửi rất nhiều (hàng chục nghìn email/ngày) hoặc danh sách rất lớn, nên dùng gói **Workers Paid** ($5/tháng) để có hạn mức lớn hơn và thêm thời gian CPU.
- Nội dung mỗi email (kể cả ảnh nhúng) tối đa khoảng 1,9 MB.

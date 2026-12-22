# automation

Kết quả benchmark cho App Hub (mảng **Automation**). Mount tại `/api/automation`.
Dữ liệu đến từ CLI `momo-perf` (native-widget) hoặc từ file JSONL tải lên trong Hub.

## Cài đặt

1. Chạy `migrations/001_automation.sql` trong Supabase SQL editor, sau `hub-access/migrations/001_create_hub_access.sql`
   (chạy thử trên môi trường test trước). Chưa chạy thì `/api/automation` trả 503, các project khác vẫn chạy.
   Sau đó chạy `migrations/002_run_content_hash.sql` (chặn gửi trùng file). Phải chạy **trước** khi deploy code có nó,
   nếu không `POST /runs/import` trả 503.
2. Biến môi trường (root `.env` và cấu hình Lambda), không bắt buộc:

   ```dotenv
   HUB_PUBLIC_ORIGIN=https://<domain của App Hub>
   ```

   Khi có biến này, `url` trả cho CLI là link đầy đủ. Khi không có, `url` là path `/automation/runs/<id>` và CLI ghép với
   domain của API, nên trên production (API và Hub khác domain) link sẽ sai.

## API cho Hub (đăng nhập Hub)

Mọi thành viên đang hoạt động gọi được khi mảng `automation` ở trạng thái `live` hoặc `beta`; owner và admin luôn gọi được.
Riêng xoá lần chạy của người khác chỉ dành cho owner và admin.

| Method | Path | Ghi chú |
|---|---|---|
| GET | `/runs?pkg=&plat=&case=&mine=1&limit=50&before=<iso>&stats=1` | Mới nhất trước, `limit` tối đa 200. Có `next` thì gọi tiếp với `before=<next>` và cùng bộ lọc. `mine=1`: chỉ lần chạy của người đang đăng nhập (tải file hoặc gửi bằng token của họ) |
| GET | `/runs/:id?events=1` | Tối đa 20.000 sự kiện hoặc khoảng 4,5 MB, tuỳ mức nào đến trước |
| POST | `/runs/import` `{ jsonl, meta? }` | Cả body tối đa 5 MB, 50.000 dòng. Thiếu `meta` thì đọc từ dòng `"meta":true` trong file. Trả 201 `{ id }`, run đã `done` và có `stats`. Cùng người gửi lại đúng các dòng JSON đó: 409 `{ error, code: "duplicate", id }` với `id` của lần chạy đã có |
| DELETE | `/runs/:id` | Lần chạy của mình; owner và admin: mọi lần chạy |
| GET | `/cli` | Gói `momo-perf` để cài: `{ name, version, size, sha256, data }`, `data` là base64. Chưa có file thì 503 |
| GET / POST `{ name }` | `/tokens` | Chỉ token của mình. Tối đa 5 token còn hạn (quá thì 409), hạn 90 ngày |
| DELETE | `/tokens/:id` | Thu hồi token của mình |

Token đầy đủ chỉ có trong response của `POST /tokens`. Database chỉ giữ SHA-256 và 4 ký tự cuối.

## Cập nhật gói `momo-perf`

Chép file `momo-perf.tgz` mới (đóng gói từ native-widget) đè lên `automation/src/assets/momo-perf.tgz`, rồi khởi động lại server
hoặc deploy lại, vì file được giữ trong bộ nhớ sau lần đọc đầu. `version` lấy từ `package.json` trong file nên không phải sửa code;
nhớ tăng version khi đóng gói. File nên dưới 4 MB vì response của Lambda tối đa 6 MB và base64 làm file to thêm 1/3.

## API cho CLI (`Authorization: Bearer mp_…`)

| Method | Path | Response |
|---|---|---|
| POST | `/ingest/runs` `{ meta, lines?, done? }` | 201 `{ id, url }` |
| POST | `/ingest/runs/:id/lines` `{ lines, done? }` | 200 `{ accepted, dropped }` |

- 401: token thiếu, sai, hết hạn hoặc đã thu hồi. 403: chủ token bị khoá, hết hạn, đã bị gỡ, hoặc mảng đang đóng với thành viên.
- Mỗi lần gửi tối đa 2.000 dòng (413). Dòng sai định dạng, quá 8 KB hoặc vượt 50.000 dòng của lần chạy bị bỏ và đếm vào `dropped`.
- Chỉ token đã tạo lần chạy mới gửi thêm được (404). Lần chạy đã `done` trả 409.
- Gửi tuần tự từng lô. Gửi lại đúng lô vừa rồi (do mất response) nhận lại kết quả cũ, không lưu trùng.
- Lần chạy `running` không có dòng mới trong 30 phút được đọc là `stale`. Có dòng mới thì trở lại `running`.

## Thống kê

Một dòng cho mỗi (`pkg`, `name`). Mẫu là `ms` của mọi `end`, và khoảng thời gian từ điểm bắt đầu đến `mark` có `attrs.begin`.
P50/P90 nội suy tuyến tính, giống `momo-perf report`. Kết quả được lưu khi lần chạy `done`; lần chạy chưa xong thì tính khi đọc.

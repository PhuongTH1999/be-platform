# hub-access

Đăng nhập Google và phân quyền cho App Hub. Mount tại `/api/hub`.

- Tài khoản Google nào cũng đăng nhập được. Chỉ người được owner hoặc admin thêm (hoặc duyệt yêu cầu) mới vào được tool.
- Mỗi người có một vai trò: `owner` (1 người) > `admin` > `member`. Không còn chia quyền theo từng mảng.
- Công cụ (`hub_tools`) hiện với ai có mức ở mảng ≥ `min_level`.

| Việc | Owner | Admin | Thành viên |
|---|---|---|---|
| Vào mảng `live`, `beta` | có | có | có |
| Gửi kết quả benchmark, tạo token, xoá kết quả của mình | có | có | có |
| Vào mảng `planned` (Sắp ra mắt) | có | có | không |
| Xoá kết quả của người khác | có | có | không |
| Thêm, khoá, gỡ thành viên; duyệt yêu cầu | có | có | không |
| Thêm, khoá, gỡ admin; chọn ai là admin | có | không | không |

Tài khoản bị khoá, hết hạn hoặc chưa được thêm không có quyền gì.

Trong API và code, vai trò được đổi ra một mức cho mỗi mảng (`access[moduleId]`, `src/access.js`): owner và admin là `manage`
ở mọi mảng; thành viên là `edit` ở mảng `live` và `beta`, `none` ở mảng `planned`. Đổi `status` của mảng trong `hub_modules`
là mở hoặc đóng mảng đó với mọi thành viên, có hiệu lực ngay.

Bảng `hub_module_access` không còn được đọc hay ghi. Giữ nguyên bảng và dữ liệu để quay lại bản cũ khi cần.
Người được thêm sau thay đổi này không có dòng nào trong bảng, nên nếu quay lại bản cũ thì phải cấp quyền cho họ.

## Cài đặt

1. Chạy `migrations/001_create_hub_access.sql` trong Supabase SQL editor (chạy thử trên môi trường test trước).
   Sau đó `002_miniapp_debug.sql` (bảng phiên debug mini app). `003_open_miniapp.sql` mở mảng Miniapp ở trạng thái beta; trước đó chỉ owner/admin xem trước được.
2. Tạo OAuth client trên Google Cloud Console:
   - Loại **Web application**. Authorized JavaScript origins: domain của frontend và `http://localhost:5173`.
   - OAuth consent screen loại **External** (vì nhận cả email ngoài công ty). Chỉ dùng scope cơ bản `openid email profile`, rồi bấm **Publish app**. Khi còn ở chế độ Testing, chỉ các test user mới đăng nhập được.
3. Thêm biến môi trường vào root `.env` và cấu hình Lambda:

   ```dotenv
   GOOGLE_CLIENT_ID=xxxx.apps.googleusercontent.com
   HUB_SESSION_SECRET=<openssl rand -base64 48>
   HUB_OWNER_EMAIL=phuong.tran18@mservice.com.vn
   ```

   `HUB_OWNER_EMAIL` trở thành owner ở lần đăng nhập đầu tiên. Thiếu `GOOGLE_CLIENT_ID` hoặc `HUB_SESSION_SECRET` thì `/api/hub` trả 503, các project khác vẫn chạy.
4. Lambda Function URL: phần CORS phải cho phép header `Authorization` và `Content-Type`, các method `GET, POST, PUT, PATCH, DELETE`.
5. Frontend: `VITE_GOOGLE_CLIENT_ID` bằng đúng `GOOGLE_CLIENT_ID`.

## API

| Method | Path | Ai gọi được |
|---|---|---|
| POST | `/auth/google` `{ credential }` | Mọi người. Trả `{ token, state, user, access, modules, tools, request }` |
| GET | `/auth/me` | Có token |
| GET | `/modules` | Có token |
| POST / DELETE | `/access-requests` `{ reason?, modules? }`, `/access-requests/mine` | Có token, chưa là thành viên đang hoạt động |
| GET / POST | `/members`, POST `{ emails, hub_role?, expires_at? }` | Owner, admin (chỉ owner thêm được admin) |
| PATCH | `/members/:id` `{ hub_role?, status?, expires_at? }` | Owner (đổi vai trò); owner/admin (trạng thái, hết hạn) |
| PUT | `/members/:id/access/:moduleId` | Đã bỏ. Owner, admin nhận 410 kèm lời nhắc tải lại trang; không ghi gì |
| DELETE | `/members/:id` | Owner, admin (không gỡ được owner, chỉ owner gỡ được admin) |
| GET | `/access-requests` | Owner, admin |
| POST | `/access-requests/:id/approve` `{ expires_at? }`, `/reject` | Owner, admin (yêu cầu của một admin cũ: chỉ owner duyệt được) |
| GET | `/audit?limit=` | Owner, admin |

`state` là `active`, `expired`, `disabled` hoặc `not_member`. Token chỉ chứa danh tính Google. Mỗi request đọc lại quyền từ database, nên gỡ người hoặc đổi quyền có hiệu lực ngay.

- Duyệt yêu cầu luôn cho vai trò `member`, kể cả với admin cũ đã bị khoá hoặc hết hạn. Muốn họ làm admin lại, owner đổi vai trò
  riêng. Nếu owner đã mở khoá người đó trước khi duyệt thì vai trò hiện tại được giữ nguyên.
- Tab App Hub cũ vẫn gửi `access` khi thêm người và khi duyệt: server bỏ qua, trừ khi có mức `none` thì trả 410 và không ghi gì,
  để không ai tưởng người đó đã bị chặn.
- `access` trong `GET /members` tính theo vai trò, kể cả với người bị khoá hoặc hết hạn. Xem `state` để biết họ có đang dùng được không.

### Miniapp › Debug log (`/debug`)

| Method | Path | Ai gọi được |
|---|---|---|
| POST | `/debug/sessions` `{ label? }` | Thành viên đang hoạt động, khi mảng `miniapp` mở. Trả mã ghép nối `ABC-234`, hết hạn sau 4 giờ, tối đa 5 phiên mở mỗi người |
| GET | `/debug/sessions` | Như trên: các phiên còn hạn của mình |
| GET | `/debug/sessions/:code/events?after=<id>` | Chủ phiên, owner, admin. Tối đa 500 sự kiện mỗi lần |
| DELETE | `/debug/sessions/:code` | Chủ phiên, owner, admin |
| POST | `/debug/ingest/:code` `{ events: [{ type, name, at, status, durationMs, data }] }` | Bản dev của mini app, **không cần đăng nhập**: mã ghép nối là thông tin xác thực duy nhất. Tối đa 100 sự kiện mỗi lần, 64 KB mỗi sự kiện, 5.000 sự kiện mỗi phiên |

`type`: `hello` (thông tin máy, app), `nav`, `bridge`, `api`, `render` (Cornerstone), `track`, `log`, `error`.
Mọi request đều bị tính vào rate limit của Lambda (60 request/phút mỗi IP, `MAX_REQUESTS_PER_DAY` cho cả hệ thống), nên mini app gửi theo lô vài giây một lần và Hub hỏi chậm lại khi không có sự kiện mới.

## Khoá API của project khác

```js
import { requireAccess } from '../../hub-access/src/project.js';
router.patch('/packages/:scope/:name/versions/:version', ...requireAccess('cornerstone', 'edit'), handler);
```

`view` và `edit`: mọi thành viên đang hoạt động, khi mảng đang mở. `manage`: chỉ owner và admin.

Chưa áp dụng cho API ghi của `cornerstone-package`: frontend cần gửi token trước, nếu không các nút Sửa ChangeLog sẽ bị lỗi 401.

# hub-access

Đăng nhập Google và phân quyền cho App Hub. Mount tại `/api/hub`.

- Tài khoản Google nào cũng đăng nhập được. Chỉ người owner đã thêm (hoặc đã duyệt yêu cầu) mới vào được tool.
- Vai trò: `owner` (1 người) > `admin` > `member`.
- Quyền theo mảng: `none` < `view` < `edit` < `manage`. Owner và admin có `manage` ở mọi mảng.
- Người có `manage` ở một mảng được cấp `view` / `edit` của mảng đó cho thành viên thường.
- Công cụ (`hub_tools`) hiện với ai có quyền ở mảng ≥ `min_level`.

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
| POST / DELETE | `/access-requests`, `/access-requests/mine` | Có token, chưa là thành viên đang hoạt động |
| GET / POST | `/members` | Owner, admin, người quản lý mảng |
| PATCH | `/members/:id` `{ hub_role?, status?, expires_at? }` | Owner (đổi vai trò); owner/admin (trạng thái, hết hạn) |
| PUT | `/members/:id/access/:moduleId` `{ level }` | Owner, admin, người quản lý mảng đó |
| DELETE | `/members/:id` | Owner, admin (không gỡ được owner, chỉ owner gỡ được admin) |
| GET | `/access-requests` | Owner, admin, người quản lý mảng |
| POST | `/access-requests/:id/approve` `{ access, expires_at? }`, `/reject` | Owner, admin, người quản lý mảng |
| GET | `/audit?limit=` | Owner, admin |

`state` là `active`, `expired`, `disabled` hoặc `not_member`. Token chỉ chứa danh tính Google. Mỗi request đọc lại quyền từ database, nên gỡ người hoặc đổi quyền có hiệu lực ngay.

### Miniapp › Debug log (`/debug`)

| Method | Path | Ai gọi được |
|---|---|---|
| POST | `/debug/sessions` `{ label? }` | Có quyền xem mảng `miniapp`. Trả mã ghép nối `ABC-234`, hết hạn sau 4 giờ, tối đa 5 phiên mở mỗi người |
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

Chưa áp dụng cho API ghi của `cornerstone-package`: frontend cần gửi token trước, nếu không các nút Sửa ChangeLog sẽ bị lỗi 401.

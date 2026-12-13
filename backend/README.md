# Backend

Express 5 + MySQL 8 (`migrations 000–023`). Chạy mọi lệnh dưới đây từ thư mục `backend/`.

## Chạy local lần đầu

1. `npm install`
2. `cp .env.example .env`, rồi đổi `DB_PASSWORD` và `DB_ROOT_PASSWORD` (chỉ dùng trên máy mình, tuyệt đối không commit `.env`).
3. `docker compose up -d --wait`: chạy MySQL 8 (chỉ mở ở `127.0.0.1:3306`).
4. `npm run migrate`: chạy toàn bộ các migration `000`–`022`.
5. Nạp dữ liệu mẫu (chọn 1 trong 2 cách):
   - `npm run seed:users`: tạo 5 khoa phòng (`CARDIOLOGY`, `ONCOLOGY`, `RADIOLOGY`, `PEDIATRICS`, `GENERAL_MEDICINE`) và 16 tài khoản (2 Admin + 14 Staff) **chưa gắn sẵn khóa**, phù hợp nhất để đăng nhập từ trình duyệt và trải nghiệm trọn vẹn luồng thiết lập/sao lưu khóa E2EE.
   - `npm run seed`: tạo 1 Admin, 15 Staff có sẵn cặp khóa dev (lưu ở `data/dev-keys/`) cùng 3 folder mẫu.
6. `npm start`: backend chạy ở `http://localhost:3000` (hoặc cổng khai báo trong `PORT`, ví dụ `PORT=3100`).

## Chế độ xác thực (`AUTH_MODE`)

- **`AUTH_MODE=session` (mặc định, dùng khi nối với Frontend thật):** Xác thực bằng cookie phiên `HttpOnly`, kiểm tra `X-CSRF-Token` trên các phương thức ghi (`POST`/`PUT`/`PATCH`/`DELETE`), và hỗ trợ xác thực lại mật khẩu ngắn hạn (`/api/v1/auth/reauthenticate`) cho thao tác nhạy cảm.
- **`AUTH_MODE=dev` (chỉ phục vụ script CLI / `smoke:documents`):** Tin cậy header `X-Dev-User-Id` trên `127.0.0.1`. Tự động bị từ chối nếu `NODE_ENV=production`.

Ciphertext được lưu trong `data/objects/` (`STORAGE_DRIVER=local`), đi kèm cơ chế đặt chỗ trước khi ghi và hàng đợi dọn dẹp nền (`Pending_Object_Deletion` + `Folder_Deletion_Retry`).

## Lệnh

| Lệnh | Việc |
|---|---|
| `npm test` | Chạy trọn bộ các bài test unit, router, repository, RBAC, rotation và cleanup (không cần MySQL đang mở) |
| `npm run migrate` | Chạy các migration chưa chạy (`000`–`022`, ghi vào `schema_migrations`) |
| `npm run seed:users` | Tạo/cập nhật idempotent 5 khoa phòng và 16 tài khoản bệnh viện mẫu |
| `npm run seed` | Tạo dữ liệu dev kèm khóa mẫu (chỉ chạy một lần trên DB trống) |
| `npm run smoke:documents` | Kiểm tra upload, giải mã và xoay khóa sau khi thêm hoặc thu hồi thành viên trên MySQL (`AUTH_MODE=dev`) |
| `npm run dev:complete-rotations -- <folderId>` | **Chỉ dev.** Hoàn tất rotation job cũ của folder trống |

## Module quản lý và phân phối khóa (KMDM)

KMDM nằm trong `src/kmdm/`. `index.js` là điểm kết nối với Express. Hai nhóm API công khai là `/api/v1/users/me/keys` và `/api/v1/key-rotations`, cùng endpoint retry hiện có.

| Thư mục | Trách nhiệm |
|---|---|
| `keys/` | Đăng ký và tra cứu public key, challenge chứng minh sở hữu, nhận và trả backup đã mã hóa |
| `certificates/` | Kiểm tra X.509, quản lý chứng chỉ theo `key_id` và ghi audit vòng đời chứng chỉ |
| `policy/` | Tính quyền từ membership, kiểm tra chữ ký policy và xác định trạng thái mã hóa của folder |
| `distribution/` | Tìm public key của người nhận và lưu DEK envelope vào cùng giao dịch với bản mã |
| `verification/` | Kiểm tra manifest, chữ ký, ciphertext hash và envelope theo upload/rotation context |
| `rotations/` | Tạo job, quản lý lease, nhận bản mã chờ và kích hoạt bản mã mới khi Owner ký duyệt |

Folder và Document vẫn truy vấn membership hiện tại trước khi cấp quyền. API đọc tài liệu lấy envelope theo membership của người gọi. Trình duyệt giữ private key dạng rõ, tạo DEK và bọc DEK cho người nhận.

## Cấp chứng chỉ ký cho tài khoản demo

1. Dùng tài khoản demo đăng nhập qua web và vào **Security & keys → Set up this device**. Sau khi trình duyệt vượt qua bước chứng minh sở hữu, khóa SIGN trong `User_Key` ở trạng thái `ACTIVE`.
2. Operator chọn đúng `user_id` và `key_id` của khóa SIGN. Có thể lấy hai ID qua truy vấn MySQL bên dưới. Export tạo tệp PEM chỉ chứa public key của khóa SIGN đã đăng ký.
3. Trên máy cấp chứng chỉ, dùng OpenSSL 3.5 với CA nội bộ để ký public key đã export. Giữ file `medshare-ca.key.pem` trên máy cấp. Chuyển tệp CA công khai và chứng chỉ tài khoản sang máy backend.
4. Cấu hình `KMDM_CA_CERT_PATH` trong `backend/.env` trỏ tới tệp CA công khai. Chạy migration `023`, provision chứng chỉ và khởi động lại backend để nạp cấu hình CA.

```sql
SELECT u.email, k.user_id, k.key_id, k.certificate_status
FROM User_Key AS k JOIN `User` AS u ON u.user_id = k.user_id
WHERE u.account_status = 'ACTIVE' AND k.status = 'ACTIVE' AND k.purpose = 'SIGNING';
```

Ví dụ với user ID `12`. Thay ID và tên file tương ứng với từng tài khoản.

```bash
npm run cert:signing -- export 12 <key-id> user-12.pub.pem
```

Tạo CA nội bộ một lần trên máy cấp. OpenSSL sẽ hỏi passphrase bảo vệ khóa CA.

```bash
openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -sha256 -days 365 -subj "/CN=MedShare Demo CA" -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" -keyout medshare-ca.key.pem -out medshare-ca.crt.pem
```

Nội dung tệp `signing-profile.cnf`.

```ini
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid,issuer
```

```bash
openssl x509 -new -force_pubkey user-12.pub.pem -subj "/CN=medshare-user-12" -CA medshare-ca.crt.pem -CAkey medshare-ca.key.pem -extfile signing-profile.cnf -sha256 -days 30 -out user-12.crt.pem
```

Chạy trên máy có quyền vận hành DB của MedShare.

```bash
npm run cert:signing -- provision 12 <key-id> user-12.crt.pem
npm run cert:signing -- invalidate 12 <key-id>
```

Lệnh `invalidate` dùng khi cần chặn chứng chỉ đã cấp. Lệnh lưu trạng thái `INVALIDATED` và sự kiện audit trong cùng giao dịch. Mỗi khóa SIGN có một hồ sơ chứng chỉ để giữ dấu vết cấp và vô hiệu hóa.

Ở chế độ `session`, **Add member**, **Change role** và **Revoke access** cần chứng chỉ hợp lệ của người thực hiện. Chứng chỉ gắn public key với ID tài khoản. Backend kiểm tra quyền Owner từ membership hiện tại của folder. API trả `SIGNING_CA_UNAVAILABLE` khi thiếu cấu hình CA và `SIGNING_CERTIFICATE_REQUIRED` khi người thực hiện chưa provision chứng chỉ. Chế độ `dev` trên loopback vẫn phục vụ smoke test nội bộ bằng khóa dev. Test X.509 sinh chứng chỉ tạm bằng OpenSSL CLI.

Tài liệu OpenSSL [x509](https://docs.openssl.org/3.5/man1/openssl-x509/) và [cấu hình extensions](https://docs.openssl.org/3.5/man5/x509v3_config/).

## Xoay khóa tài liệu & Khôi phục

- Sau khi chạy hết migrations, Owner hoặc Editor có envelope nguồn cho mọi phiên bản có thể nhận job (`claim`), giải mã nguồn, tạo `DEK` mới cho từng phiên bản và stage bản mã kèm envelope cho danh sách thành viên hiện tại.
- Khi toàn bộ phiên bản của generation hiện tại đã `STAGED`, trạng thái chuyển sang chờ Owner duyệt (`WAITING_FOR_OWNER`), kể cả sau khi lease 5 phút của người chuẩn bị hết hạn. Owner có thể gia hạn review lease (`POST /api/v1/key-rotations/:id/review/renew`), đối chiếu bản mã nguồn – đích rồi ký kích hoạt (`commit`).
- Nếu một job ở trạng thái `FAILED`, Owner của folder có thể đưa job về lại `PENDING` qua `POST /api/v1/rotations/:rotationId/retry` (có kiểm tra CSRF và quyền Owner).

## Làm lại DB từ đầu

    docker compose down -v && docker compose up -d --wait && npm run migrate && npm run seed:users

MySQL không rollback được DDL: nếu một migration lỗi giữa chừng, sửa file rồi làm lại DB như trên.

## Tài liệu

- Hướng dẫn chạy full-stack cả dự án: `../README.md`
- Thiết kế Document Management: `../docs/superpowers/specs/2026-11-23-document-management-design.md`
- Các điểm khác ERD, quyết định thiết kế và nhật ký bàn giao PR: `../takenote.md`

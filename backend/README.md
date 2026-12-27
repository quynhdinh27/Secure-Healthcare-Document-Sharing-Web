# Backend

[Tra mã theo chức năng](../docs/medkey/SOURCE-MAP.md) · [Quan hệ giữa các bảng và ví dụ SQL](../docs/medkey/SOURCE-MAP.md#6-database)

Express 5 + MySQL 8 (`migrations 000–024`). Chạy mọi lệnh dưới đây từ thư mục `backend/`.

## KMDM trong Express

[Điểm khởi tạo](src/kmdm/index.js) kết nối danh bạ khóa, chính sách, kiểm tra quyền và điều phối đổi khóa. Khi đóng gói, giữ thư mục [shared](../shared/) ngang cấp với `backend/` để nạp [chính sách dùng chung](../shared/kmdm/folder-role-permissions.mjs). Bản này đã chạy với Node.js 24.14.0, hỗ trợ nạp ES module đồng bộ từ CommonJS.

`GET /api/v1/folders` và `GET /api/v1/folders/:id` nhận `?include=capabilities` để trả quyền theo hồ sơ. Xem [báo cáo, ma trận quyền và bằng chứng](../docs/medkey/KMDM.md).

## Chạy local lần đầu

1. `npm install`
2. `cp .env.example .env`, rồi đổi `DB_PASSWORD` và `DB_ROOT_PASSWORD` (chỉ dùng trên máy mình, tuyệt đối không commit `.env`).
3. `docker compose up -d --wait`: chạy MySQL 8 (chỉ mở ở `127.0.0.1:3306`).
4. `npm run migrate`: chạy toàn bộ các migration `000`–`024`.
5. Nạp dữ liệu mẫu (chọn 1 trong 2 cách):
   - `npm run seed:users`: tạo 5 khoa phòng (`CARDIOLOGY`, `ONCOLOGY`, `RADIOLOGY`, `PEDIATRICS`, `GENERAL_MEDICINE`) và 16 tài khoản (3 Admin và 13 Staff, mỗi nhóm có 1 tài khoản bị vô hiệu hóa) **chưa gắn sẵn khóa**, phù hợp nhất để đăng nhập từ trình duyệt và trải nghiệm trọn vẹn luồng thiết lập/sao lưu khóa E2EE.
   - `npm run seed`: tạo 1 Admin, 15 Staff có sẵn cặp khóa dev (lưu ở `data/dev-keys/`) cùng 3 folder mẫu.
6. `npm start`: backend chạy ở `http://localhost:3000` (hoặc cổng khai báo trong `PORT`, ví dụ `PORT=3100`).

## Đổi tên mẫu trên cơ sở dữ liệu có sẵn

Chạy `npm run rename:demo-users` để xem trước, sau đó `npm run rename:demo-users -- --apply` để đổi các tên mẫu còn nguyên mặc định. Lệnh hỗ trợ cả hai bộ seed. Tên đã sửa thủ công được giữ nguyên. Không cần tạo lại DB hay chạy lại `seed:users`, vì lệnh seed còn cập nhật mật khẩu và quyền. Xem [bảng đối chiếu với mock](../docs/medkey/README.md#tài-khoản-mẫu).

## Chế độ xác thực (`AUTH_MODE`)

- **`AUTH_MODE=session` (mặc định, dùng khi nối với Frontend thật):** Xác thực bằng cookie phiên `HttpOnly`, kiểm tra `X-CSRF-Token` trên các phương thức ghi (`POST`/`PUT`/`PATCH`/`DELETE`), và hỗ trợ xác thực lại mật khẩu ngắn hạn (`/api/v1/auth/reauthenticate`) cho thao tác nhạy cảm.
- **`AUTH_MODE=dev` (chỉ phục vụ script CLI / `smoke:documents`):** Tin cậy header `X-Dev-User-Id` trên `127.0.0.1`. Tự động bị từ chối nếu `NODE_ENV=production`.
- **Chống đoán mật khẩu:** Sau 10 lần sai cho cùng tài khoản từ cùng địa chỉ mạng, API trả 429 `TOO_MANY_ATTEMPTS` trong 15 phút. Đăng nhập và xác thực lại được đếm riêng. Đổi mật khẩu dùng chung số lần với xác thực lại. Người khác trên cùng mạng không bị ảnh hưởng.
- **Đổi mật khẩu:** Nhân viên và admin tự đổi ở trang `/account` qua `POST /api/v1/auth/change-password` với `currentPassword` và `newPassword` (8–128 ký tự). Phiên đang dùng được giữ, các phiên khác bị đăng xuất. Cụm từ khôi phục không đổi.
- **Truyền tệp cùng lúc:** API giữ cả tệp trong RAM khi tải lên và tải xuống, nên [chỉ chạy 12 lượt một lúc](src/transfer-gate.js). Lượt sau tự xếp hàng. API trả 429 `TOO_MANY_CONCURRENT_TRANSFERS` khi một tài khoản có hơn 20 lượt, và 503 `TRANSFERS_BUSY` khi hàng đợi đầy hoặc chờ quá 30 giây.

Môi trường local lưu ciphertext trong `data/objects/` (`STORAGE_DRIVER=local`). Trên AWS, `STORAGE_DRIVER=s3` lưu ciphertext vào bucket riêng tư `S3_BUCKET` tại `AWS_REGION` bằng IAM role của EC2, không cần access key. Cả hai đi kèm cơ chế đặt chỗ trước khi ghi và hàng đợi dọn dẹp nền (`Pending_Object_Deletion` + `Folder_Deletion_Retry`).

## Lệnh

| Lệnh | Việc |
|---|---|
| `npm test` | Chạy trọn bộ **167 bài test** triển khai local, unit, router, repository, RBAC, thiết bị trạm chung, báo lộ khóa, Admin reset password, rotation và cleanup (không cần MySQL đang mở) |
| `npm run migrate` | Chạy các migration chưa chạy (`000`–`024`, ghi vào `schema_migrations`) |
| `npm run seed:users` | Tạo/cập nhật idempotent 5 khoa phòng và 16 tài khoản bệnh viện mẫu |
| `npm run seed` | Tạo dữ liệu dev kèm khóa mẫu (chỉ chạy một lần trên DB trống) |
| `npm run smoke:kmdm` | Cần OpenSSL 3 để tạo và dọn CA thử tạm thời. Kiểm thử chứng chỉ Owner bị thiếu, đã cấp và bị vô hiệu, phiên và phân quyền, từ chối kết quả đổi khóa, tạo lượt mới và dọn bản mã. Lệnh tạo dữ liệu thử, cần `NODE_ENV=test`, database riêng đã migrate có tên kết thúc bằng `_test` và `STORAGE_DIR` riêng. |
| `npm run smoke:documents` | Kiểm tra upload, giải mã và xoay khóa sau khi thêm hoặc thu hồi thành viên trên MySQL (`AUTH_MODE=dev`) |
| `node scripts/copy-objects-to-s3.cjs <thư-mục>` | Đối chiếu tệp mã hóa giữa thư mục local, MySQL và bucket S3 đang cấu hình. Thêm `--apply` để chép tệp còn thiếu lên S3. Không xóa tệp local. |
| `npm run dev:complete-rotations -- <folderId>` | **Chỉ dev.** Hoàn tất rotation job cũ của folder trống |

## Cấp chứng chỉ ký cho tài khoản demo

1. Dùng tài khoản demo đăng nhập qua web và vào **Account & workstations → Set up document access**. Sau khi trình duyệt vượt qua bước chứng minh sở hữu, khóa SIGN trong `User_Key` ở trạng thái `ACTIVE`.
2. Operator chọn đúng `user_id` và `key_id` của khóa SIGN. Có thể lấy hai ID qua truy vấn MySQL bên dưới. Export tạo tệp PEM chỉ chứa public key của khóa SIGN đã đăng ký.
3. Trên máy cấp chứng chỉ, dùng OpenSSL 3.5 với CA nội bộ để ký public key đã export. Giữ file `medshare-ca.key.pem` trên máy cấp. Chuyển tệp CA công khai và chứng chỉ tài khoản sang máy backend.
4. Cấu hình `KMDM_CA_CERT_PATH` trong `backend/.env` trỏ tới tệp CA công khai. Chạy migration `023_add_signing_certificates.sql`, provision chứng chỉ và khởi động lại backend để nạp cấu hình CA.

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
- Owner có thể thử lại tác vụ `FAILED` hoặc từ chối kết quả chờ duyệt sai bằng `POST /api/v1/rotations/:rotationId/retry`. Cả hai đều cần xác thực lại còn hạn và CSRF. Xem [quyền đọc lịch sử, cách từ chối và dọn bản mã cũ](../docs/medkey/KMDM.md).

## Làm lại DB từ đầu

    docker compose down -v && docker compose up -d --wait && npm run migrate && npm run seed:users

MySQL không rollback được DDL: nếu một migration lỗi giữa chừng, sửa file rồi làm lại DB như trên.

## Tài liệu

- Hướng dẫn chạy full-stack cả dự án: `../README.md`
- Thiết kế Document Management: `../docs/superpowers/specs/2026-11-23-document-management-design.md`
- Các điểm khác ERD, quyết định thiết kế và nhật ký bàn giao PR: `../takenote.md`

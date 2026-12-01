# Backend

Express 5 + MySQL 8 (`migrations 000–022`). Chạy mọi lệnh dưới đây từ thư mục `backend/`.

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
| `npm test` | Chạy trọn bộ **76 bài test** unit, router, repository, RBAC, rotation và cleanup (không cần MySQL đang mở) |
| `npm run migrate` | Chạy các migration chưa chạy (`000`–`022`, ghi vào `schema_migrations`) |
| `npm run seed:users` | Tạo/cập nhật idempotent 5 khoa phòng và 16 tài khoản bệnh viện mẫu |
| `npm run seed` | Tạo dữ liệu dev kèm khóa mẫu (chỉ chạy một lần trên DB trống) |
| `npm run smoke:documents` | Kiểm tra upload, giải mã và xoay khóa sau khi thêm hoặc thu hồi thành viên trên MySQL (`AUTH_MODE=dev`) |
| `npm run dev:complete-rotations -- <folderId>` | **Chỉ dev.** Hoàn tất rotation job cũ của folder trống |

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

# MedShare — Secure Healthcare Document Sharing Web

Ứng dụng chia sẻ hồ sơ bệnh án điện tử mã hóa đầu-cuối phía trình duyệt (**Client-Side End-to-End Encrypted Clinical Document Sharing**) dành cho đội ngũ y bác sĩ và quản trị viên bệnh viện.

---

## 1. Kiến trúc & Ranh giới bảo mật (Zero-Knowledge File Boundary)

- **Mã hóa & Ký số tại trình duyệt (`WebCrypto` + `hash-wasm` Argon2id):**
  - **`AES-256-GCM`:** Mã hóa tệp bệnh án và bản ghi tác giả (`AuthorRecord` chứa tên tệp gốc, MIME gốc và `plaintextSha256`) bằng khóa `DEK` độc lập cho từng phiên bản/revision.
  - **`RSA-OAEP-3072` (SHA-256):** Bọc `DEK` riêng biệt cho từng thành viên đang hoạt động trong hồ sơ điều trị (`DEK_Envelope`).
  - **`ECDSA P-256` (SHA-256, RFC 8785 Canonical JSON):** Ký xác thực chính sách thành viên hồ sơ (`Folder Policy`), manifest tài liệu/phiên bản và lệnh kích hoạt xoay khóa (`Rotation Commit`).
  - **`Argon2id`:** Niêm phong bản sao lưu khóa riêng tư bằng cụm mật khẩu khôi phục (`Recovery Passphrase`) trước khi gửi lên máy chủ; máy chủ không bao giờ nhìn thấy khóa riêng tư, `DEK` dạng rõ hay nội dung tệp bệnh án.
- **Phía máy chủ (`Express 5` + `MySQL 8`):**
  - Quản lý phiên đăng nhập bằng cookie `HttpOnly`, kiểm tra `X-CSRF-Token` trên các thao tác ghi và yêu cầu xác thực lại mật khẩu (`Reauthentication`) cho các hành động nhạy cảm (thiết lập khóa, xóa hồ sơ, retry xoay khóa).
  - Xác minh chữ ký `ECDSA` và cấu trúc `DEK_Envelope` ngay khi nhận upload/policy/commit.
  - Quản lý hạn ngạch upload đồng thời (`upload-budget.js`), hàng đợi xóa ciphertext an toàn (`Pending_Object_Deletion` — migration `021`) và tiến trình dọn dẹp hồ sơ nền (`Folder_Deletion_Retry` — migration `022`).

---

## 2. Hướng dẫn chạy Local

### Cách A — Chạy Full-Stack thật (`Vite` + `Express 5` + `MySQL 8`)

1. **Cài đặt thư viện:**
   ```bash
   npm install
   npm --prefix backend install
   ```
2. **Cấu hình biến môi trường (không commit `.env`):**
   ```bash
   cp .env.example .env
   cp backend/.env.example backend/.env
   ```
   - Trong `.env` ở thư mục gốc, đặt `VITE_USE_MOCK=false` và `API_TARGET=http://127.0.0.1:3000` (nếu cổng `3000` trên máy đã bận, đổi `PORT=3100` trong `backend/.env` và `API_TARGET=http://127.0.0.1:3100` trong `.env`).
   - Trong `backend/.env`, cập nhật `DB_PASSWORD` và `DB_ROOT_PASSWORD` dùng nội bộ cho container MySQL local.
3. **Khởi động MySQL 8, chạy migrations (`000`–`022`) và nạp dữ liệu mẫu:**
   ```bash
   cd backend
   docker compose up -d --wait
   npm run migrate
   npm run seed:users   # Tạo 5 khoa phòng + 16 tài khoản để tự trải nghiệm luồng cài đặt khóa E2EE trên trình duyệt
   # Hoặc dùng `npm run seed` nếu muốn tạo sẵn cả cặp khóa dev + 3 folder mẫu
   ```
4. **Chạy Backend và Frontend ở 2 cửa sổ terminal:**
   ```bash
   # Terminal 1 — Backend Express
   npm --prefix backend start

   # Terminal 2 — Frontend Vite (http://localhost:5173)
   npm run dev
   ```

**Tài khoản dev mẫu từ `npm run seed:users` (chỉ dùng cho môi trường local):**
- **Hospital Administrator:** `admin1@hospital.local` / `Admin1#MedShare!`
- **Clinical Staff (Cardiology):** `doctor.cardio1@hospital.local` / `CardioDoc1#MedShare!`
- **Clinical Staff (Cardiology 2):** `doctor.cardio2@hospital.local` / `CardioDoc2#MedShare!`
- **Clinical Staff (Oncology):** `doctor.onco1@hospital.local` / `OncoDoc1#MedShare!`

### Cách B — Chạy nhanh giao diện độc lập không cần Backend (`VITE_USE_MOCK=true`)

Giữ `VITE_USE_MOCK=true` trong `.env` và chạy `npm run dev`. Toàn bộ trạng thái demo và vòng đời khóa WebCrypto thật được lưu trong `IndexedDB` của trình duyệt (có thể chọn nhanh tài khoản demo `riley@hospital.org`, `alex@hospital.org`, `admin@hospital.org` ngay trên trang `/login`).

---

## 3. Bộ kiểm thử tự động & Build

| Lệnh | Mô tả |
|---|---|
| `npm --prefix backend test` | **76 bài test** unit, repository, auth/CSRF/reauth, RBAC, upload manifest, rotation review lease/retry và cleanup worker |
| `npm run test:crypto` | **7 bài test** WebCrypto primitives (`AES-256-GCM`, `RSA-OAEP-3072`, `ECDSA P-256`, `Argon2id`) |
| `npm run test:e2e` | **53 bước kiểm thử** luồng UI + E2EE trọn vòng đời (enrollment, resume/recovery, upload, rotation, revoke, audit, admin) |
| `npm run test:integration` | **3 cụm kiểm thử tích hợp FE ↔ Express** (normalizers, chữ ký byte-for-byte FE/BE, `authEpoch` hủy request cũ khi đổi phiên) |
| `npm test` | Chạy liên tiếp `test:crypto` + `test:e2e` + `test:integration` |
| `npm run build` | Đóng gói bản production frontend qua Vite |

---

## 4. Phạm vi tính năng & Tài liệu tham chiếu

- **Đã tích hợp đầy đủ trên stack thật (`54/60` endpoint FE):** Auth/Session/CSRF/Reauth, Quản trị tài khoản & Khoa phòng, Đăng ký/Sao lưu/Khôi phục khóa thiết bị, Hồ sơ điều trị & Chính sách thành viên ký số, Upload/Download/Preview/Version/Edit/Delete tài liệu E2EE, Xoay khóa thành viên (`Prepare` → `Review lease` → `Owner Commit` / `Owner Retry`), Dọn dẹp đối tượng nền (`021`–`022`) và Nhật ký kiểm toán 3 phạm vi (Cá nhân, Folder Owner, Admin).
- **Các hạng mục chỉ có ở chế độ Mock hoặc ngoài phạm vi local hiện tại:**
  - Danh bạ thiết bị (`GET/POST/DELETE /users/me/devices`) và API tự báo lộ khóa (`POST /users/me/keys/:id/compromise`) hiện mới triển khai ở `mock.js` (UI live tự hiển thị trạng thái fallback an toàn).
  - Lưu trữ đám mây `S3` (local sử dụng `STORAGE_DRIVER=local` tại `backend/data/objects/`).
- **Tài liệu chi tiết:**
  - Hướng dẫn riêng cho Backend: [backend/README.md](backend/README.md)
  - Ghi chú thiết kế, thay đổi so với ERD và nhật ký bàn giao PR: [takenote.md](takenote.md)
  - Đặc tả kỹ thuật Document Management: [docs/superpowers/specs/2026-11-23-document-management-design.md](docs/superpowers/specs/2026-11-23-document-management-design.md)

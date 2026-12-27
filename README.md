# MedKey — Secure Healthcare Document Sharing Web

**[Tra mã nguồn theo chức năng](docs/medkey/SOURCE-MAP.md)** · Từ câu hỏi khi demo, mở thẳng hàm xử lý, API và [sơ đồ database](docs/medkey/SOURCE-MAP.md#6-database). Bắt đầu với [mã hóa file khi upload](src/crypto/documents/encrypt-file-for-upload.js), [giải mã khi tải về](src/crypto/documents/decrypt-and-verify-file.js) hoặc [quyền theo role](shared/kmdm/folder-role-permissions.mjs).

**MedKey trên máy cá nhân.** Chạy `npm run deploy:local` từ thư mục gốc trên Linux để mở bản build tại [127.0.0.1:4180](http://127.0.0.1:4180). Bản này dùng API thật và MySQL riêng với dữ liệu mẫu. Xem [tài khoản, cách sao lưu và kết quả kiểm thử triển khai](docs/medkey/DEPLOY.md).

**MedKey trên AWS.** Xem [hướng dẫn vận hành bằng Terraform](infra/aws/README.md) để lấy URL, kiểm tra dịch vụ, bật hoặc tắt EC2 và sao lưu dữ liệu demo trên AWS Mumbai. EC2 chạy ứng dụng và MySQL, [S3 riêng tư lưu tệp đã mã hóa](infra/aws/README.md#lưu-trữ-theo-proposal).

**MedKey · KMDM.** Mở [báo cáo kỹ thuật và ảnh kiểm thử](docs/medkey/KMDM.md) để đối chiếu quyền Owner, Editor, Viewer và cách khôi phục khóa. Xem [module trong Express](backend/src/kmdm/index.js) và [bảng quyền chung cho backend, giao diện và mock](shared/kmdm/folder-role-permissions.mjs). Khi đóng gói máy chủ, giữ `shared/` cùng cấp với `backend/`. Đã thử với Node.js 24.14.0.

Ứng dụng chia sẻ hồ sơ bệnh án điện tử mã hóa đầu-cuối phía trình duyệt (**Client-Side End-to-End Encrypted Clinical Document Sharing**) được thiết kế như **phân hệ trao đổi hồ sơ lâm sàng bảo mật gắn trong hệ thống quản lý bệnh viện tổng thể (`MedCore HIS`)** dành cho đội ngũ y bác sĩ và quản trị viên bệnh viện.

---

## 1. Kiến trúc Phân hệ HIS & Ranh giới bảo mật (Zero-Knowledge File Boundary)

- **Cổng MedKey** hiển thị [trang giới thiệu](src/pages/MedKeyLanding.jsx) tại `/` và đăng nhập tại `/login`. Nhân viên mở `/folders`, quản trị viên mở `/admin/accounts` nếu không có liên kết đích hợp lệ. [Router](src/App.jsx) chuyển hướng các đường dẫn cũ như `/dashboard` và `/his/*` theo vai trò. Các màn hình HIS mẫu trong mã nguồn chưa kết nối bệnh viện thật.
- **Nâng cấp MySQL** bằng `npm --prefix backend run migrate` sau khi sao lưu. Có 26 tệp từ 000 đến 024. Giữ nguyên cả `023_add_signing_certificates.sql` và `023_complete_devices_compromise_and_sessions.sql` vì bộ chạy dùng tên tệp đầy đủ. Không đổi số hay xóa lịch sử migration trên máy đã chạy một trong hai tệp.
- **Quản lý thành viên** ở chế độ `session` cần [CA công khai và chứng chỉ cho khóa ký của Owner](backend/README.md#cấp-chứng-chỉ-ký-cho-tài-khoản-demo). Xem [cấu hình dịch vụ local](docs/medkey/DEPLOY.md#chứng-chỉ-cho-thao-tác-thành-viên).
- **Mã hóa & Ký số tại trình duyệt (`WebCrypto` + `hash-wasm` Argon2id):**
  - **`AES-256-GCM`:** Mỗi bản mã dùng một khóa `DEK` riêng để mã hóa gói gồm tệp, metadata gốc và `AuthorRecord` đã ký. Bản ghi này chứa `contentSha256` và `metadataSha256`.
  - **`RSA-OAEP-3072` (SHA-256):** Bọc `DEK` riêng biệt cho từng thành viên đang hoạt động trong hồ sơ điều trị (`DEK_Envelope`).
  - **`ECDSA P-256` (SHA-256, RFC 8785 Canonical JSON):** Ký xác thực chính sách thành viên hồ sơ (`Folder Policy`), manifest tài liệu/phiên bản và lệnh kích hoạt xoay khóa (`Rotation Commit`).
  - **`Argon2id`:** Niêm phong bản sao lưu khóa riêng tư bằng cụm mật khẩu khôi phục (`Recovery Passphrase`) trước khi gửi lên máy chủ; máy chủ không bao giờ nhìn thấy khóa riêng tư, `DEK` dạng rõ hay nội dung tệp bệnh án.
- **Phía máy chủ (`Express 5` + `MySQL 8`, migrations `000`–`024`):**
  - Quản lý phiên đăng nhập bằng cookie `HttpOnly`, kiểm tra `X-CSRF-Token` trên các thao tác ghi và yêu cầu xác thực lại mật khẩu (`Reauthentication`) cho các hành động nhạy cảm (thiết lập khóa, báo lộ khóa, thu hồi thiết bị, Admin cấp lại mật khẩu, xóa hồ sơ, retry xoay khóa).
  - Xác minh chữ ký `ECDSA` và cấu trúc `DEK_Envelope` ngay khi nhận upload/policy/commit.
  - Quản lý danh bạ thiết bị trạm làm việc (`User_Device`), quy trình báo lộ khóa tự kích hoạt xoay khóa (`KEY_COMPROMISE` — migration `023`), hạn ngạch upload đồng thời của từng người (`upload-budget.js`), giới hạn tổng số tệp truyền cùng lúc để không cạn RAM (`transfer-gate.js`), hàng đợi xóa ciphertext an toàn (`Pending_Object_Deletion` — migration `021`) và tiến trình dọn dẹp hồ sơ nền (lịch thử lại trong `Folder_Deletion_Operation` theo migration `022`).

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
3. **Khởi động MySQL 8, chạy migrations (`000`–`024`) và nạp dữ liệu mẫu:**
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

Với DB đã có tài khoản mẫu, xem [bảng tên tiếng Việt và cách cập nhật riêng trường tên](docs/medkey/README.md#tài-khoản-mẫu). Chạy `npm --prefix backend run rename:demo-users` để xem trước. Chỉ cần thêm `-- --apply` khi muốn đổi tên trên một DB cũ.

**Tài khoản dev mẫu từ `npm run seed:users` (chỉ dùng cho môi trường local):**
- **Lê Anh Tuấn** · Hospital Administrator · `admin1@hospital.local` / `Admin1#MedShare!`
- **Nguyễn Minh Anh** · Clinical Staff (Cardiology) · `doctor.cardio1@hospital.local` / `CardioDoc1#MedShare!`
- **Võ Thị Bích Ngọc** · Clinical Staff (Cardiology 2) · `doctor.cardio2@hospital.local` / `CardioDoc2#MedShare!`
- **Trần Hoàng Nam** · Clinical Staff (Oncology) · `doctor.onco1@hospital.local` / `OncoDoc1#MedShare!`

### Cách B — Chạy nhanh giao diện độc lập không cần Backend (`VITE_USE_MOCK=true`)

Giữ `VITE_USE_MOCK=true` trong `.env` và chạy `npm run dev`. IndexedDB giữ dữ liệu mock và các bản sao đã mã hóa. Khóa riêng chỉ nằm trong bộ nhớ của tab. Khi tạo khóa lần đầu, đặt cụm từ khôi phục riêng dài 16–256 ký tự. Có thể chọn nhanh tài khoản demo `riley@hospital.org`, `alex@hospital.org`, `admin@hospital.org` ngay trên trang `/login`.

---

## 3. Bộ kiểm thử tự động & Build

| Lệnh | Mô tả |
|---|---|
| `npm --prefix backend test` | **171 bài test** triển khai local, unit, repository, auth/CSRF/reauth, RBAC, thiết bị trạm chung, báo lộ khóa (`KEY_COMPROMISE`), tự đổi mật khẩu, Admin reset mật khẩu, upload manifest, rotation review lease/retry và cleanup worker |
| `npm run test:crypto` | **7 bài test** WebCrypto primitives (`AES-256-GCM`, `RSA-OAEP-3072`, `ECDSA P-256`, `Argon2id`) |
| `npm run test:e2e` | **186 bước kiểm thử** luồng UI + E2EE trọn vòng đời (enrollment, resume/recovery, devices, compromise, đổi và reset mật khẩu, phân quyền hồ sơ, kiểm tra người nhận, upload, rotation, revoke, audit) |
| `npm run test:integration` | **4 cụm kiểm thử tích hợp FE ↔ Express** (normalizers, chữ ký byte-for-byte FE/BE, `authEpoch` hủy request cũ khi đổi phiên) |
| `npm test` | Chạy liên tiếp `test:crypto` + `test:e2e` + `test:integration` |
| `npm run evidence:check` | Đối chiếu các API và số dòng của từng hàm trong bảng tra với mã hiện tại. Dùng `npm run evidence` để tạo lại sau khi cập nhật. |
| `npm run build` | Đóng gói bản production frontend qua Vite (kèm bộ font biến thiên tự host `Mona Sans Variable` & `Geist Mono Variable` trong `public/fonts/`) |

GitHub Actions [chạy các lệnh trên](.github/workflows/test.yml), `npm audit` và `terraform validate` cho mỗi pull request và mỗi lần `main` thay đổi.

---

## 4. Phạm vi tính năng & Tài liệu tham chiếu

- [Bảng bằng chứng theo chức năng](docs/medkey/FUNCTION-EVIDENCE.md) đối chiếu **70 API nghiệp vụ và 2 đường dẫn kiểm tra sức khỏe** với mã FE, Express, MySQL và các bộ test. Số khai báo không đo tỷ lệ đã thử trên MySQL.
- [Hợp đồng KMDM](docs/medkey/KMDM-CONTRACT.md) giải thích khóa theo phiên, khôi phục v1/v2, dữ liệu ký, quyền qua từng lần tham gia hồ sơ, cách kiểm tra người nhận khi tải lên và xoay khóa.
- **Kho tệp mã hóa:** Trên AWS dùng S3 (`STORAGE_DRIVER=s3`). Môi trường local dùng `STORAGE_DRIVER=local` tại `backend/data/objects/`.
- **Tài liệu chi tiết:**
  - Hướng dẫn riêng cho Backend: [backend/README.md](backend/README.md)
  - Ghi chú thiết kế, thay đổi so với ERD và nhật ký bàn giao PR: [takenote.md](takenote.md)
  - Đặc tả kỹ thuật Document Management: [docs/superpowers/specs/2026-11-23-document-management-design.md](docs/superpowers/specs/2026-11-23-document-management-design.md)

# test-qa — Bộ kiểm thử API & Hiệu năng (MedKey)

Thư mục này chứa 2 script kiểm thử độc lập, chạy đa nền tảng (Windows / Linux / macOS) và không cần MySQL đang chạy:

| File | Mục đích |
| --- | --- |
| `api.test.mjs` | Kiểm thử trực tiếp **55 ca HTTP API** trên Express 5 (`AUTH_MODE=session`, cookie, CSRF, 401, RBAC Staff ↔ Admin, validation, Admin CRUD + reauth reset mật khẩu, audit, 404). |
| `perf.bench.mjs` | Đo hiệu năng **E2EE WebCrypto** (`ECDSA P-256`, `RSA-OAEP-3072`, `Argon2id`, `AES-256-GCM` 10 KB → 10 MB, `SHA-256`, luồng `prepareUpload`/`openDocument` 1 MB cho 3 người nhận) và **tải đồng thời HTTP** trên Express 5. |

## Yêu cầu
- Node.js 24+ (hoặc bản Node hỗ trợ WebCrypto + ES modules như cấu hình dự án).
- Đã cài gói ở thư mục gốc và `backend/`:
  ```bash
  npm ci
  npm --prefix backend ci
  ```

## Cách chạy

```bash
# Chạy 55 bài kiểm thử API (exit code khác 0 nếu có lỗi)
node test-qa/api.test.mjs

# Chạy và xuất kết quả JSON vào test-qa/results/api-results.json
node test-qa/api.test.mjs --save

# Chạy benchmark hiệu năng đầy đủ
node test-qa/perf.bench.mjs

# Chạy nhanh để kiểm tra (giảm số vòng lặp) hoặc lưu JSON
node test-qa/perf.bench.mjs --quick
node test-qa/perf.bench.mjs --save
```

Thư mục `results/` đã được bỏ qua trong `.gitignore` để không làm bẩn lịch sử Git khi chạy lại test.

## Ghi chú phạm vi
- Hai script dùng **in-memory repositories** và tài khoản test giả định (`*.test.local`), nên phù hợp để chạy nhanh trên local/CI mà không cần MySQL.
- Để kiểm thử trên MySQL 8 thật, xem `npm --prefix backend run smoke:kmdm` và `npm --prefix backend run smoke:documents`.
- Các bộ test sẵn có của dự án vẫn chạy như cũ: `npm test`, `npm --prefix backend test`, `npm run evidence:check`.

# MedKey · Đối chiếu nhận xét và kết quả thử nghiệm

Mở [bảng tra mã nguồn](SOURCE-MAP.md) để tìm từng hàm từ giao diện đến MySQL, kèm sơ đồ và câu SQL dùng khi demo.

Xem [điểm khác giữa proposal và sản phẩm](PROPOSAL-CHANGES.md), gồm quyết định lưu khóa AES đã mã hóa trong MySQL.

Ngày 12–14/12/2026 · Bản React hiện tại, Express chạy với `AUTH_MODE=session`, MySQL 8.0.46 riêng cho kiểm thử, migrations 000–024. Tất cả tên, mã hồ sơ và tệp dùng trong bài thử đều là dữ liệu mẫu. Nhóm có thể dùng các bước bên dưới để trình bày trên môi trường thử của mình.

## Tình trạng KMDM

**Cập nhật 14/12/2026.** Xem [hợp đồng chữ ký và khôi phục theo tab](KMDM-CONTRACT.md) cùng [bảng bằng chứng 70 API và 2 kiểm tra sức khỏe](FUNCTION-EVIDENCE.md). Tài khoản mới sử dụng cụm từ riêng ngay khi tạo khóa. Đăng xuất hoặc tải lại sẽ khóa quyền dùng khóa trong tab.

**KMDM đã có [module riêng trong Express](../../backend/src/kmdm/index.js).** [Báo cáo và ảnh trình diễn](KMDM.md) mở đầu bằng ma trận quyền, ví dụ đổi Editor thành Viewer và bằng chứng HTTP 403 trên MySQL. [Bảng quyền](../../shared/kmdm/folder-role-permissions.mjs) dùng chung cho máy chủ, mock và giao diện.

**Đã bổ sung khôi phục khóa sau khi đặt lại mật khẩu.** Xem [báo cáo KMDM, hướng dẫn và kết quả sau sửa](KMDM.md). Trên trình duyệt mới đã thử khôi phục bằng mật khẩu gốc sau lần reset đầu và cụm từ riêng sau lần reset thứ hai. Các ảnh và bảng bên dưới ghi lại đợt thử trước khi sửa để đối chiếu.

### Phần BE có thể trình bày về KMDM

Thiết kế hiện hành trong `KDC_SOLUTION.md` và `KMDM_ARCHITECTURE.md` ở thư mục dự án giao cho backend vai trò điều phối. Luồng upload thông thường để trình duyệt tạo khóa mã hóa dữ liệu (DEK). Backend quản lý danh bạ khóa công khai, quyền, các bản DEK đã bọc cho từng người nhận và tiến trình đổi khóa. Nhóm cần phân biệt thiết kế này với phương án KDC giữ bản DEK có thể mở ở máy chủ trong tài liệu lịch sử.

1. **Đăng ký khóa.** [vault.js](../../src/services/vault.js) chuẩn bị cặp khóa ký và cặp khóa mã hóa cho người dùng. [Backend](../../backend/src/kmdm/registry/mysql-key-enrollment-repository.js) kiểm tra câu trả lời cho thử thách chứng minh quyền sở hữu khóa và kiểm tra có backup trước khi kích hoạt. `User_Key` lưu khóa công khai, trạng thái và bản sao lưu đã mã hóa. [Trình duyệt](../../src/crypto/keys/storage.js) chỉ giữ khóa riêng trong bộ nhớ của tab.
2. **Ghi tài liệu.** [verifyRecipientSetAgainstSignedPolicy](../../src/crypto/documents/verify-upload-recipients.js) đối chiếu người nhận với chính sách do Owner ký. [encryptFileForUpload](../../src/crypto/documents/encrypt-file-for-upload.js) tạo DEK, mã hóa nội dung bằng AES-GCM, bọc DEK bằng RSA-OAEP theo từng khóa công khai của người nhận và ký bản mô tả dữ liệu mã hóa. Một tệp có thể có nhiều bản DEK đã bọc, gọi là envelope.
3. **Đọc tài liệu.** [decryptAndVerifyFile](../../src/crypto/documents/decrypt-and-verify-file.js) kiểm tra chữ ký, định danh và giá trị băm, dùng khóa riêng tương ứng để mở envelope rồi giải mã tệp. Trong bài thử, thông tin như tên hiển thị của tài liệu, mã bệnh nhân và mã đợt điều trị vẫn xuất hiện trong truy vấn [tổng quan](../../backend/src/folders/mysql-folder-repository.js). Cần nói rõ phạm vi mã hóa khi thuyết trình.
4. **Đổi quyền.** [FolderMembersPanel](../../src/components/FolderMembersPanel.jsx) gửi thay đổi thành viên. [Client](../../src/services/rotation.js) có quyền và khóa nguồn chuẩn bị bản mã mới. Owner kiểm tra và ký xác nhận. [Backend](../../backend/src/kmdm/rotations/mysql-rotation-repository.js) quản lý tiến trình và chuyển bản mã đang dùng. Việc thu hồi chặn truy cập tiếp theo trong hệ thống. Bản tệp đã tải xuống trước đó vẫn có thể tồn tại ngoài hệ thống.

### Bằng chứng thêm và thu hồi Viewer

Dùng hai tài khoản nhân viên đã đăng nhập ít nhất một lần. Owner tạo hồ sơ, tải lên một ảnh PNG thử, thêm người thứ hai làm Viewer rồi thu hồi quyền. Sau mỗi bước, kiểm tra số envelope gắn với **bản mã đang hoạt động** của cùng một phiên bản tài liệu.

| Bước đã thử | Phiên bản tài liệu | Chính sách | Bản mã hoạt động | Số envelope | Kết quả |
| --- | --- | --- | --- | --- | --- |
| Owner tải tệp lên | v1 | 1 | 1 | 1 | Owner mở và tải về đúng tệp gốc |
| Thêm Viewer | v1 | 2 | 2 | 2 | `ADD_MEMBER` hoàn thành. Viewer mở và tải về đúng tệp gốc. Nút tải lên, sửa và xóa bị khóa |
| Thu hồi Viewer | v1 | 3 | 3 | 1 | `REVOKE_MEMBER` hoàn thành. Owner mở được tệp. Viewer không còn thấy hồ sơ và đường dẫn cũ trả 404 |

Đã so sánh từng byte bằng `cmp`. SHA-256 của tệp gốc và bản Viewer tải về đều là `38c23b133f60e0f8ba60e1627388e4b63e3ff9ab0fb86f6918b598d1d5e7dd5c`. Sau lần đổi quyền cuối, hai bản mã cũ ở trạng thái `SUPERSEDED`. Khi đối chiếu, lọc theo revision `ACTIVE` để tránh đếm cả bản đang chờ duyệt. [Quy trình hiện tại](../../backend/src/kmdm/rotations/retire-revision.js) gỡ envelope cũ khi chuyển sang bản mới.

Truy vấn đối chiếu trên cơ sở dữ liệu thử, truyền `document_id` và `folder_id` của ca thử vào các tham số tương ứng.

```sql
SELECT v.version_number, r.policy_version, r.revision_number, r.status,
       COUNT(e.recipient_user_id) AS envelope_count
FROM Document_Version AS v
JOIN Crypto_Revision AS r ON r.version_id = v.version_id
LEFT JOIN DEK_Envelope AS e ON e.revision_id = r.revision_id
WHERE v.document_id = ?
GROUP BY v.version_number, r.revision_id, r.policy_version, r.revision_number, r.status
ORDER BY v.version_number, r.revision_number;

SELECT policy_version, action, status
FROM Folder_Rotation_Job
WHERE folder_id = ?
ORDER BY policy_version;
```

### Tái hiện lỗi khôi phục trước khi sửa

| Ca thử trên cùng tài khoản Owner và tài liệu | Quan sát |
| --- | --- |
| Trình duyệt mới trước khi reset | Đăng nhập bằng mật khẩu ban đầu, mở được tệp và hiện `Verified` |
| Trình duyệt mới sau khi admin reset | Đăng nhập bằng mật khẩu mới, nhìn thấy thông tin tài liệu nhưng hiện `Unavailable on this workstation` |
| Trình duyệt ban đầu sau khi reset | Đăng nhập bằng cùng mật khẩu mới, khóa cục bộ vẫn mở được tài liệu và hiện `Verified` |

| Máy còn khóa cục bộ | Trình duyệt mới sau khi reset |
| --- | --- |
| [![Mở được tệp trên trình duyệt ban đầu](old-profile.png)](old-profile.png) | [![Không mở được tệp trên trình duyệt mới](after-reset.png)](after-reset.png) |

**Căn cứ trong code.** Mục 6.4 của `KMDM_ARCHITECTURE.md` mô tả một mật khẩu khôi phục riêng. Trong bản chạy trước khi sửa, `deriveSilentBackupPassphrase` dùng mật khẩu đăng nhập và ID người dùng. `bootstrapSessionKeys` đi theo nhánh nhanh nếu đã có khóa trên máy. Khi phải khôi phục, lỗi giải mã backup có thể dẫn đến `MISSING_LOCAL`. [resetPassword](../../backend/src/users/mysql-user-repository.js) cập nhật mật khẩu và thu hồi phiên. Hàm này không bọc lại backup cũ.

**Sau khi sửa.** Vào **Account & workstations → Document access** để mở bản sao bằng mật khẩu lúc tạo khóa hoặc cụm từ riêng. Nên dùng **Set recovery passphrase** khi còn nhớ mật khẩu gốc. Từ 14/12, ứng dụng không còn dùng khóa cũ trong IndexedDB để tự mở tệp. Nếu mất mọi bí mật khôi phục và không còn nguồn khóa hợp lệ, đặt lại mật khẩu không lấy lại được tệp cũ.

## Đối chiếu chức năng với mã nguồn và bảng dữ liệu

Các đường dẫn API dùng tiền tố `/api/v1`. Nhóm có thể mở [danh sách API của FE](../../src/api/endpoints.js) và [các migration](../../backend/migrations/) song song khi trình bày. Bảng sau chỉ ra nơi kiểm tra từng nhóm chức năng. Các ca chạy trực tiếp đã nêu ở trên.

| Chức năng | FE và API tiêu biểu | Bảng chính | Bằng chứng kiểm thử |
| --- | --- | --- | --- |
| Đăng nhập, quản lý phiên | [Login](../../src/pages/Login.jsx), `POST /auth/login` | `User`, `User_Session`, `Department` | [auth-routes](../../backend/test/auth-routes.test.js) |
| Tự đổi mật khẩu | [ProfileCard](../../src/components/ProfileCard.jsx), `POST /auth/change-password` | `User`, `User_Session`, `Audit_Log` | [account-recovery](../../backend/test/account-recovery.test.js) |
| Đăng ký, kích hoạt, backup khóa | [vault](../../src/services/vault.js), `/users/me/keys` | `User_Key`, `Audit_Log` | [key-enrollment](../../backend/test/key-enrollment.test.js) |
| Khôi phục và thay cách bảo vệ bản sao | [DocumentRecovery](../../src/components/DocumentRecovery.jsx), `POST /users/me/keys/reprotect-backups` | `User_Session`, `User_Key`, `Audit_Log` | [kiểm thử ứng dụng](../../test-e2e/password-recovery.mjs), [kiểm thử backend](../../backend/test/key-backup-reprotection.test.js) |
| Thiết bị và báo lộ khóa | [AccountDevices](../../src/pages/AccountDevices.jsx), `/users/me/devices`, `/users/me/keys/:id/compromise` | `User_Device`, `User_Session`, `User_Key`, `Folder_Rotation_Job` | [mysql-key-compromise](../../backend/test/mysql-key-compromise.test.js) |
| Phân quyền theo hồ sơ | [Nút Upload](../../src/pages/FolderDetail.jsx), `GET /folders/:id?include=capabilities` | `Folder_Membership`, `Folder_Policy`, `Folder_Rotation_Job` | [API](../../backend/test/kmdm-access.test.js), [mock](../../test-e2e/kmdm-mock.mjs), [MySQL](../../backend/scripts/smoke-documents.cjs) |
| Tạo và liệt kê hồ sơ | [Folders](../../src/pages/Folders.jsx), `/folders` | `Treatment_Folder`, `Folder_Membership`, `Folder_Policy` | [folders](../../backend/test/folders.test.js) |
| Quản lý thành viên và đổi khóa | [FolderMembersPanel](../../src/components/FolderMembersPanel.jsx), `/folders/:id/members`, `/key-rotations` | `Folder_Policy_Context`, `Folder_Policy`, `Folder_Membership`, `Folder_Rotation_Job` | [mysql-rotation-review](../../backend/test/mysql-rotation-review.test.js) |
| Tải lên, tải xuống và phiên bản | [documents](../../src/services/documents.js), `/folders/:id/upload-contexts`, `/documents/:id/versions` | `Upload_Context`, `Document`, `Document_Version`, `Crypto_Revision`, `DEK_Envelope` | [integration](../../test-fe-be/integration.test.mjs) |
| Tổng quan, tìm kiếm, thông báo, ghi chú | [Dashboard](../../src/pages/Dashboard.jsx), `/dashboard/summary`, `/search`, `/notifications`, `/documents/:id/notes` | `Treatment_Folder`, `Folder_Membership`, `Document`, `User_Notification`, `Document_Note` | [clinical-features](../../backend/test/clinical-features.test.js) |
| Quản trị và lịch sử | [Admin](../../src/pages/admin/), [History](../../src/pages/History.jsx), `/admin/users`, `/audit-events` | `User`, `Department`, `User_Session`, `Audit_Log` | [account-recovery](../../backend/test/account-recovery.test.js), [audit](../../backend/test/audit-and-departments.test.js) |

## Dữ liệu demo và triển khai

### Tài khoản mẫu

Đã đổi tên hiển thị của 16 tài khoản MySQL và 5 tài khoản mock theo [danh sách tên tiếng Việt](../../shared/demo-names.json). Hai môi trường vẫn có email, mã tài khoản và dữ liệu phân quyền riêng. Bảng sau giúp nhóm chọn đúng tên khi chuyển chế độ demo.

| Tên hiển thị | Mock | MySQL (`seed:users`) |
| --- | --- | --- |
| Nguyễn Minh Anh | `riley@hospital.org` | `doctor.cardio1@hospital.local` |
| Trần Hoàng Nam | `alex@hospital.org` | `doctor.onco1@hospital.local` |
| Lê Thu Hà | `jamie@hospital.org` (ngừng hoạt động) | `radiologist1@hospital.local` |
| Võ Thị Bích Ngọc | `sam@hospital.org` | `doctor.cardio2@hospital.local` |
| Lê Anh Tuấn | `admin@hospital.org` | `admin1@hospital.local` |

Dữ liệu mock lưu sẵn trong IndexedDB tự cập nhật khi mở lại ứng dụng. Các tên đã tùy chỉnh được giữ lại. Ảnh thử nghiệm KMDM chụp trước lần đổi tên vẫn ghi tên cũ.

Với MySQL có sẵn trên máy khác, chạy `npm --prefix backend run rename:demo-users` từ thư mục gốc để xem số tài khoản khớp. Thêm `-- --apply` để cập nhật. [Script](../../backend/scripts/rename-demo-users.cjs) chỉ đổi `User.full_name` khi email và tên cũ khớp chính xác. MySQL tự cập nhật `updated_at`. Không chạy lại `seed:users` chỉ để đổi tên vì lệnh seed còn ghi lại mật khẩu, khoa, loại tài khoản và trạng thái.

### Triển khai

**Bản local ngày 13/12/2026** chạy tại [127.0.0.1:4180](http://127.0.0.1:4180) với giao diện đã build, API thật và MySQL riêng. Đã thử phân quyền, ghi chú, thông báo, đọc lại tệp sau khi khởi động lại và khôi phục bản sao lưu vào database tạm.

Xem [cách mở demo, kiểm thử và những việc còn lại khi chuyển lên cloud](DEPLOY.md). Bản này chỉ mở được trên máy đã cài. Bản dùng chung chạy trên AWS từ ngày 27/12/2026, xem [hướng dẫn vận hành](../../infra/aws/README.md).

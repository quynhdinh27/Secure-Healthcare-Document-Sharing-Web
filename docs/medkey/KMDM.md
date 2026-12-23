# MedKey · Quản lý và phân phối khóa (KMDM)

Rà soát và kiểm thử ngày 12–14/12/2026 · React, Express, MySQL 8 · Dữ liệu mẫu

## Tóm tắt để báo cáo nhóm

> MedKey đã tách KMDM thành module trong backend Express. KMDM kiểm tra quyền theo từng hồ sơ, xác minh chữ ký và phân phối khóa. Giao diện dùng kết quả đó để bật hoặc khóa các thao tác. Nếu bác sĩ đang mở trang bị đổi từ Editor xuống Viewer, máy chủ kiểm tra lại khi ghi và từ chối tải lên.
>
> Khi bác sĩ A chia sẻ một tệp cho bác sĩ B, trình duyệt mã hóa tệp bằng một khóa dữ liệu dùng riêng cho bản mã đó. Trình duyệt tạo hai bản bọc của cùng khóa dữ liệu bằng khóa công khai của A và B. Backend kiểm tra quyền, chữ ký, lưu bản mã và phân phối bản bọc đúng người. B dùng khóa riêng của mình để mở bản bọc, sau đó giải mã tệp trên máy.
>
> Reset mật khẩu giúp B đăng nhập lại. Trên trình duyệt mới, B cần lấy lại đúng khóa riêng đã dùng cho các tài liệu cũ. MedKey đã bổ sung luồng khôi phục bằng mật khẩu lúc tạo bản sao hoặc cụm từ khôi phục riêng do B giữ. Việc khôi phục giữ nguyên danh tính khóa và phiên bản tài liệu. Báo lộ khóa là một quy trình riêng. Hệ thống thay khóa bị ảnh hưởng và điều phối mã hóa lại các tài liệu liên quan.

## Cập nhật ngày 14/12/2026

- [Khóa theo tab, hợp đồng chữ ký và kiểm tra người nhận](KMDM-CONTRACT.md) mô tả bản đang chạy. Tài khoản mới dùng cụm từ riêng từ lần thiết lập đầu tiên. Tài khoản cũ vẫn mở được bản sao v1.
- [Bằng chứng từng chức năng](FUNCTION-EVIDENCE.md) nối 69 API nghiệp vụ và 2 kiểm tra sức khỏe với mã nguồn và bộ test liên quan.

### Chứng chỉ ký của Owner

Bản tích hợp giữ xác minh X.509 cho các thay đổi thành viên ở chế độ phiên. Xem [dữ liệu ký và luồng chứng chỉ](KMDM-CONTRACT.md) cùng [cách cấu hình](DEPLOY.md#chứng-chỉ-cho-thao-tác-thành-viên). Các ảnh demo đã chụp trước khi ghép X.509. Phần kiểm thử chứng chỉ dùng `smoke:kmdm` với MySQL và CA tạm riêng.

### Lịch sử phiên khóa

[Quy tắc dùng chung](../../shared/kmdm/folder-role-permissions.mjs) và [truy vấn phía máy chủ](../../backend/src/kmdm/session-coordinator.js) tách hai thao tác. Các đường dẫn bên dưới dùng tiền tố `/api/v1`.

| API | Owner | Editor | Viewer |
| --- | --- | --- | --- |
| `GET /folders/:id/key-sessions/current` | 200 | 200 | 200 |
| `GET /folders/:id/key-sessions` | 200 | 403 | 403 |

Áp dụng cho thành viên đang hoạt động trong đúng thư mục. Việc xem lịch sử phiên bản tài liệu vẫn theo quyền đọc tài liệu. Đã đối chiếu trên [mock](../../test-e2e/kmdm-mock.mjs) và [MySQL với đăng nhập bằng phiên](../../backend/scripts/smoke-kmdm.cjs).

### Owner từ chối bản mã chờ duyệt

1. Chọn **Sync access**. Trình duyệt đối chiếu bản nguồn với bản chờ duyệt trước khi ký. Khi phát hiện một bản chờ duyệt không khớp, Owner thấy **Reject update**. Nếu lỗi do mất kết nối hoặc thiếu khóa trên thiết bị, xử lý lỗi đó trước khi thử lại.
2. Chọn **Reject update**, ghi lý do ngắn gọn, tránh thông tin bệnh nhân. Nhấn **Reject and requeue** và xác thực lại. [Giao diện](../../src/components/RotationAction.jsx) giữ nguyên dữ liệu nếu người dùng hủy.
3. [Backend](../../backend/src/kmdm/rotations/rotation-work-router.js) kiểm tra phiên, CSRF, xác thực lại còn hạn, quyền Owner, chính sách và lượt xử lý hiện tại. Yêu cầu từ chối chứa `generation`, `rejectedItemIds` và `reason`. Nhật ký chỉ ghi số lượng và mã băm của quyết định cùng thông tin thao tác. Lý do dạng văn bản không được lưu trong nhật ký.
4. [Giao dịch MySQL](../../backend/src/kmdm/rotations/mysql-rotation-repository.js) hủy tất cả kết quả chờ duyệt của lượt đó vì chữ ký duyệt bao trùm toàn bộ lượt. Bản đang hoạt động và phiên bản tài liệu được giữ nguyên. Tác vụ quay về `PENDING`. Chọn **Sync access** lần nữa để tạo lượt mới và xác minh lại. Chữ ký cũ không thể kích hoạt lượt mới.

Cả `POST /rotations/:id/retry` và `POST /key-rotations/:id/retry` dùng cùng bộ kiểm tra. **Retry sync** cho tác vụ `FAILED` vẫn dùng yêu cầu rỗng kèm xác thực lại. [Hợp đồng dữ liệu](../../shared/kmdm/rotation-retry.mjs) và [kiểm thử từ chối, phát lại, lỗi giao dịch](../../backend/test/rotation-rejection.test.js).

### Dọn bản mã đã thay thế

[Khi Owner ký duyệt thành công](../../backend/src/kmdm/rotations/retire-revision.js), hệ thống chuyển bản mã cũ sang `SUPERSEDED`, ghi khóa định danh tệp cũ vào `Pending_Object_Deletion` và xóa các `DEK_Envelope` cũ trong cùng giao dịch. Giữ `Document_Version`, chữ ký, bản mô tả đã ký và các thông tin đối chiếu của `Crypto_Revision`. [Tiến trình nền](../../backend/src/folders/folder-cleanup-worker.js) xóa tệp sau khi giao dịch hoàn tất. Khi thiết bị lưu trữ lỗi, yêu cầu được giữ lại và thử lại sau. `COMPLETED` xác nhận đã đổi khóa thành công. Việc dọn tệp có thể hoàn tất muộn hơn.

Với dữ liệu tạo trước bản sửa, [công cụ kiểm tra bản thay thế](../../backend/scripts/retire-superseded.cjs) kiểm tra chính sách, chữ ký, danh sách người nhận, kích thước và SHA-256 của bản đang hoạt động. Từ thư mục gốc, chạy `node backend/scripts/retire-superseded.cjs` để xem số liệu cho database đã cấu hình. Chỉ thêm `--apply` khi đã xác định đúng database, kho tệp và có bản sao lưu. Bản demo local dùng cấu hình riêng tại `~/.local/share/medkey/local/app.env`. Không cần thay đổi lược đồ MySQL 000–024. Công cụ không xóa các bản sao lưu.

### Kết quả xác minh

| Môi trường | Kết quả ngày 14/12 |
| --- | --- |
| Bộ kiểm thử | `npm --prefix backend test` đạt 149 bài. `npm test` đạt 7 bài mật mã, 180 bước E2E và 3 bài tích hợp. |
| MySQL thử nghiệm | `npm --prefix backend run smoke:kmdm` và `smoke:documents` đều đạt. Đã thử từ chối sai quyền, thiếu xác thực lại, sai lượt, lặp yêu cầu, tạo lượt mới, kiểm tra chữ ký cũ và tải lại hai phiên bản sau khi thêm và thu hồi thành viên. |
| Chrome trên bản sao demo | Mô phỏng lỗi khi đọc bản chờ duyệt. Owner từ chối, xác thực lại và đồng bộ lượt 2 thành công. Owner và Editor tải được tệp trùng từng byte với bản gốc. |
| Thử lỗi dọn tệp | Mô phỏng ba lần xóa thất bại. Hàng đợi vẫn giữ tệp, đặt thời điểm thử lại và chỉ dọn bản đã thay thế khi thử lại thành công. |
| Bản local đã cập nhật | 1 tệp đã thay thế và 1 bản bọc khóa cũ đã được dọn. Còn 1 tệp hoạt động với 2 bản bọc khóa, hàng đợi trống. Viewer mở được tài liệu ở trạng thái Verified, tải về đúng tệp và thấy 1 ghi chú. Mã băm đối chiếu 13 bảng, bản bọc đang hoạt động và tệp hiện hành khớp trước và sau. |

## 1. KMDM quyết định quyền như thế nào?

**Nhận xét của nhóm.** Trước đây, quy tắc phân quyền nằm trong router thư mục, giao diện và mock. Người xem code phải lần theo nhiều nơi để biết vì sao Viewer thấy nút Upload bị khóa. Bản cập nhật ngày 13/12 đưa phần điều phối vào [điểm khởi tạo KMDM](../../backend/src/kmdm/index.js) trong Express, theo mục 3 và mục 7 của `KMDM_ARCHITECTURE.md`. KMDM dùng chung giao dịch MySQL với chức năng đang ghi. Nhóm có thể chạy bằng server hiện tại.

### Vì sao Viewer vẫn mở được tệp?

Quyền gắn với từng hồ sơ. Cùng một bác sĩ có thể làm Owner ở hồ sơ A và Viewer ở hồ sơ B. KMDM dựa vào `Folder_Membership` để biết người đó có thể làm gì, rồi kiểm tra trạng thái đổi khóa. Một Viewer có bản bọc DEK dành cho mình để đọc tài liệu. Để ghi phiên bản mới, máy chủ còn yêu cầu vai trò Owner hoặc Editor và chữ ký hợp lệ.

| Thao tác trong hồ sơ | Owner | Editor | Viewer |
| --- | --- | --- | --- |
| Đọc, tải về khi có bản bọc khóa hợp lệ | Có | Có | Có |
| Xem trạng thái phiên khóa hiện tại | Có | Có | Có |
| Xem lịch sử phiên khóa | Có | Không | Không |
| Tải tệp mới, thêm phiên bản | Có | Có | Không |
| Sửa tên hồ sơ hoặc thông tin tài liệu, thêm ghi chú | Có | Có | Không |
| Xóa ghi chú | Bất kỳ | Của mình | Không |
| Xóa tài liệu, xóa hồ sơ, quản lý thành viên, xem nhật ký hồ sơ | Có | Không | Không |
| Chuẩn bị đổi khóa nếu có nguồn và được giao tác vụ | Có | Có | Không |
| Ký duyệt kết quả hoặc thử lại tác vụ thất bại | Có | Không | Không |

Bảng áp dụng cho nhân viên đang hoạt động, tư cách thành viên `ACTIVE` và hồ sơ sẵn sàng. Admin quản trị tài khoản và theo dõi tình trạng công việc, không tự được mở tài liệu. Trong lúc đổi khóa, quyền mở, tải lên và xóa tài liệu tạm bị khóa. Owner vẫn có thể xử lý thành viên. Khi chuẩn bị hoặc duyệt kết quả, hệ thống kiểm tra thêm trạng thái tác vụ, phiên xử lý và chữ ký tương ứng.

### Theo dấu nút Upload

1. **Đọc quyền.** [Giao diện](../../src/api/endpoints.js) gọi `GET /api/v1/folders/:id?include=capabilities`. [Router](../../backend/src/folders/folder-router.js) lấy tư cách thành viên theo người dùng đã đăng nhập. [KMDM](../../backend/src/kmdm/folder-access.js) dùng [bảng quyền](../../shared/kmdm/folder-role-permissions.mjs) và trạng thái hồ sơ để trả 13 giá trị đúng hoặc sai. API danh sách cũng hỗ trợ tham số này. Client cũ bỏ qua tham số vẫn nhận cấu trúc cũ.
2. **Hiển thị.** [Bộ xử lý quyền](../../src/utils/permissions.js) kết hợp giới hạn máy chủ với quy tắc dùng chung. [Trang hồ sơ](../../src/pages/FolderDetail.jsx) khóa nút khi `canUpload=false`. [Trang tải lên](../../src/pages/UploadDocument.jsx) kiểm tra lại khi mở liên kết trực tiếp. [Mock](../../src/api/mock.js) dùng cùng bảng quyền. Trình duyệt còn kiểm tra khóa trên thiết bị.
3. **Thực thi.** Khi xin ngữ cảnh tải lên và khi ghi tệp, [repository tài liệu](../../backend/src/documents/mysql-document-repository.js) khóa dòng hồ sơ và thành viên bằng `FOR UPDATE` rồi gọi `hasFolderPermission`. Backend không dùng vai trò hay cờ quyền từ trình duyệt làm căn cứ cấp quyền. Nếu Editor bị hạ xuống Viewer sau khi đã mở trang, thao tác ghi sẽ bị từ chối. Giao diện cập nhật khi tải lại dữ liệu hồ sơ.
4. **Phân phối.** [Bộ chọn người nhận](../../backend/src/kmdm/folder-recipients.js) lấy khóa công khai đang hoạt động theo thành viên, đối chiếu danh sách với ngữ cảnh đã cấp. [Bộ xác minh](../../backend/src/kmdm/verify-document-manifest.js) kiểm tra chữ ký và bản mô tả. [Bộ phân phối](../../backend/src/kmdm/dek-envelopes.js) ghi từng `DEK_Envelope`, khi đọc chỉ trả bản bọc khớp người dùng, lần tham gia và khóa của họ.

### Bằng chứng trên Chrome và MySQL 8

Dùng hai tài khoản thử trên Express ở chế độ phiên đăng nhập, MySQL riêng với migration 000–024. Phần ghi chú và thông báo cần migration `024_create_clinical_features.sql`. Việc tách KMDM không tạo migration mới. Nguyễn Minh Anh tạo hồ sơ `KMDM`, tải lên `Test.png`, thêm Võ Thị Bích Ngọc làm Editor rồi đổi thành Viewer.

| Bước | Kết quả đã quan sát |
| --- | --- |
| Editor | Có thể chọn Upload và sửa thông tin. Nút xóa và nhật ký hồ sơ bị khóa. |
| Cùng người dùng sau khi đổi sang Viewer | API trả `canOpenDocument=true`, `canUpload=false`, `canUploadVersion=false`. Tệp cũ hiện `Verified`. Cả hai đường dẫn tải mới và thêm phiên bản đều dừng ở thông báo yêu cầu quyền Editor hoặc Owner. |
| Gọi trực tiếp bằng phiên Viewer | `POST /folders/:id/upload-contexts` với `NEW_DOCUMENT` và `NEW_VERSION`, `GET /audit-events?folderId=…` và `POST /documents/:id/notes` đều trả `403 FORBIDDEN`. Owner tạo, đọc, xóa ghi chú và xem được nhật ký trên cùng hồ sơ. |
| Đối chiếu MySQL | `Folder_Rotation_Job` có `ADD_MEMBER` cho chính sách 2 và `CHANGE_ROLE` cho chính sách 3, cả hai đều `COMPLETED`. Tài liệu vẫn là v1. Có hai bản mã `SUPERSEDED` và một bản mã `ACTIVE` với hai bản bọc khóa. Nhật ký có hai sự kiện `ROTATION_COMMITTED`. |

| Owner trên hồ sơ | Viewer trên cùng hồ sơ |
| --- | --- |
| [![Quyền Owner](kmdm-owner.png)](kmdm-owner.png) | [![Quyền Viewer](kmdm-viewer.png)](kmdm-viewer.png) |

| Viewer mở trực tiếp trang tải lên | Viewer đọc bản đã xác minh |
| --- | --- |
| [![Đường dẫn tải lên](kmdm-no-upload.png)](kmdm-no-upload.png) | [![Viewer đọc tài liệu](kmdm-verified.png)](kmdm-verified.png) |

### Đối chiếu module với cơ sở dữ liệu

| Phần KMDM | Điểm vào | Dữ liệu cần kiểm tra |
| --- | --- | --- |
| Danh bạ khóa | [Đăng ký và khôi phục](../../backend/src/kmdm/registry/mysql-key-enrollment-repository.js), [tra cứu](../../backend/src/kmdm/registry/mysql-key-directory.js) | `User_Key`, `User_Session` và `Audit_Log`. |
| Quyền và chính sách | [Thay đổi thành viên](../../backend/src/kmdm/folder-membership-changes.js), [xác minh chữ ký Owner](../../backend/src/kmdm/verify-folder-policy.js) | `Folder_Membership`, `Folder_Policy_Context`, `Folder_Policy`. Việc thay đổi và tạo tác vụ dùng chung giao dịch. |
| Trạng thái, điều phối và ký duyệt | [Phiên khóa](../../backend/src/kmdm/session-coordinator.js), [điều kiện nhận việc](../../backend/src/kmdm/rotations/leases.js), [ghi kết quả](../../backend/src/kmdm/rotations/mysql-rotation-repository.js) | `Folder_Rotation_Job`, `Document_Version` và `Crypto_Revision`. |
| Tải lên và phân phối | [Chọn người nhận](../../backend/src/kmdm/folder-recipients.js), [kiểm tra chữ ký](../../backend/src/kmdm/verify-document-manifest.js), [phân phối](../../backend/src/kmdm/dek-envelopes.js) | `Upload_Context`, `User_Key`, `Crypto_Revision` và `DEK_Envelope`. |
| Nhật ký | [Dịch vụ audit dùng chung](../../backend/src/audit/audit-service.js), [quyền xem](../../backend/src/audit/audit-router.js) | `Audit_Log`, lọc theo tư cách hiện tại trong `Folder_Membership` khi xem nhật ký hồ sơ. |

**Cách chạy lại.** Từ thư mục gốc, dùng `npm --prefix backend test` cho [kiểm thử API và hạ quyền](../../backend/test/kmdm-access.test.js), `npm run test:e2e` cho [kiểm thử mock](../../test-e2e/kmdm-mock.mjs) và giao diện. [Kịch bản MySQL](../../backend/scripts/smoke-documents.cjs) chạy bằng `npm --prefix backend run smoke:documents` trên DB thử đã migrate. Kịch bản này tạo dữ liệu mới, dùng xác thực dev nội bộ và kiểm tra thêm việc thu hồi quyền qua hai phiên bản tài liệu.

## 2. Phân công và bằng chứng

| Phần | Người trình bày cần giải thích | Mã nguồn và dữ liệu đối chiếu |
| --- | --- | --- |
| **Frontend** | Trình duyệt tạo hai cặp khóa, kiểm tra người nhận, ký, mã hóa, giải mã và khôi phục. | [vault.js](../../src/services/vault.js), [enrollment.js](../../src/crypto/keys/enrollment.js), [mã hóa](../../src/crypto/documents/encrypt-file-for-upload.js), [giải mã](../../src/crypto/documents/decrypt-and-verify-file.js), [DocumentRecovery.jsx](../../src/components/DocumentRecovery.jsx). Khóa riêng chỉ tồn tại trong bộ nhớ của tab. |
| **Backend** | API xác thực người dùng, kiểm tra bằng chứng sở hữu khóa, quyền trên hồ sơ và chữ ký. Backend điều phối việc phân phối khóa và đổi khóa. | [API khóa](../../backend/src/kmdm/registry/keys-router.js), [kiểm tra bản sao](../../backend/src/kmdm/registry/key-backup.js), [kho khóa](../../backend/src/kmdm/registry/mysql-key-enrollment-repository.js), [tài liệu](../../backend/src/documents/mysql-document-repository.js), [đổi khóa](../../backend/src/kmdm/rotations/mysql-rotation-repository.js). |
| **Data** | Chỉ ra tài khoản nào sở hữu khóa nào, thành viên nào nhận được bản bọc của từng bản mã và sự kiện nào làm thay đổi dữ liệu. | `User`, `User_Session`, `User_Key`, `Folder_Membership`, `Folder_Policy`, `Document_Version`, `Crypto_Revision`, `DEK_Envelope`, `Folder_Rotation_Job` và `Audit_Log`. Xem [các migration](../../backend/migrations/). |
| **Kiểm thử** | Dùng trình duyệt sạch để tái hiện lỗi, so sánh tệp trước và sau, đối chiếu mã khóa và các lần đổi khóa. | [Luồng reset và khôi phục](../../test-e2e/password-recovery.mjs), [giao dịch và chữ ký backend](../../backend/test/key-backup-reprotection.test.js), [kiểm tra liên thông](../../test-fe-be/integration.test.mjs). |

## 3. KMDM hoạt động ra sao

**Vai trò của KDC trong thiết kế này.** Máy chủ là đầu mối quản lý danh bạ khóa công khai, quyền và việc chuyển bản bọc khóa. Trình duyệt tạo và sử dụng khóa dữ liệu dạng rõ trong luồng tài liệu thông thường. Nhóm nên mô tả đây là phân phối khóa theo người nhận. Hệ thống không có khóa tổng ở máy chủ để mở mọi tệp.

| Thành phần | Mục đích | Nơi giữ |
| --- | --- | --- |
| `SIGN` · ECDSA P-256, SHA-256 | Ký các thông tin cần xác thực như chính sách, bản mô tả tài liệu và yêu cầu thay bản sao. | Khóa riêng ở trình duyệt, khóa công khai và bản sao khóa riêng đã mã hóa trong `User_Key`. |
| `ENC` · RSA-OAEP 3072, SHA-256 | Khóa công khai bọc khóa dữ liệu cho người nhận. Khóa riêng mở bản bọc tương ứng. | Cùng cơ chế lưu như `SIGN`, dùng một cặp khóa riêng biệt. |
| DEK · AES-256-GCM | Mã hóa nội dung. Mỗi lần tạo bản mã mới sinh DEK mới. | Trình duyệt xử lý DEK dạng rõ. `DEK_Envelope` lưu từng bản bọc gắn người nhận và mã khóa. |
| Khóa bảo vệ bản sao | Argon2id dẫn xuất khóa AES-256-GCM từ bí mật khôi phục và salt riêng. | `User_Key.encrypted_backup` chứa bản mã, thông số dẫn xuất, salt, nonce và thông tin ràng buộc. |

### Từ đăng ký đến đọc tài liệu

1. **Đăng ký.** Trình duyệt tạo `SIGN` và `ENC`. Backend cấp thử thách có thời hạn. Trình duyệt ký thử thách hoặc giải mã giá trị thử tương ứng. Khóa chuyển từ `PENDING_VERIFICATION` sang `ACTIVE` sau khi có bản sao và bằng chứng hợp lệ. Xem [key-challenges.js](../../backend/src/kmdm/registry/key-challenges.js).
2. **Tải lên.** Owner hoặc Editor lấy ngữ cảnh tải lên. `verifyRecipientSetAgainstSignedPolicy` kiểm tra danh sách người nhận theo chính sách Owner đã ký. [encryptFileForUpload](../../src/crypto/documents/encrypt-file-for-upload.js) mã hóa nội dung, bọc DEK riêng cho từng người và ký bản mô tả chứa định danh cùng các giá trị băm. Backend kiểm tra lại quyền, khóa và chữ ký trước khi ghi.
3. **Đọc.** Backend kiểm tra thành viên còn hiệu lực và trả bản mã cùng bản bọc của chính người yêu cầu. [decryptAndVerifyFile](../../src/crypto/documents/decrypt-and-verify-file.js) kiểm tra các định danh, chữ ký và giá trị băm, mở DEK bằng khóa `ENC` tương ứng, giải mã rồi kiểm tra nội dung. Bản mã nằm trong kho tệp. Cơ sở dữ liệu vẫn chứa một số thông tin như tiêu đề, mã bệnh nhân và mã đợt điều trị.
4. **Thêm, thu hồi hoặc đổi quyền.** Backend ghi chính sách mới và điều phối công việc đổi khóa. Owner hoặc Editor có nguồn giải mã chuẩn bị bản mã và các bản bọc mới. Owner kiểm tra rồi ký duyệt. Bản mã cũ chuyển sang `SUPERSEDED`, bản mới thành `ACTIVE`, còn `Document_Version` giữ nguyên. Nếu thiếu khóa, máy thực hiện hoặc xác nhận của Owner, công việc có thể chờ ở `WAITING_FOR_KEY`, `WAITING_FOR_CLIENT` hoặc `WAITING_FOR_OWNER`. Xem [rotation.js](../../src/services/rotation.js) và [thử nghiệm thêm, thu hồi Viewer](README.md#bằng-chứng-thêm-và-thu-hồi-viewer).

## 4. Nguyên nhân và bản sửa sau reset

[Hàm resetPassword](../../backend/src/users/mysql-user-repository.js) thay giá trị băm mật khẩu và thu hồi phiên. Bản sao tự động v1 được tạo từ mật khẩu lúc thiết lập khóa và ID người dùng qua HKDF-SHA-256, sau đó qua Argon2id. Vì vậy, nhập mật khẩu mới sau reset dẫn đến khóa giải mã bản sao khác. Bản cũ từng giữ khóa trong IndexedDB. Bản hiện tại bỏ qua khóa lưu cũ khi đăng nhập. Trước bản sửa, trình duyệt mới dừng ở `MISSING_LOCAL` mà thiếu đường khôi phục cho nhân viên.

### Cách sử dụng

| Tình trạng | Cách xử lý |
| --- | --- |
| Tài khoản mới | Chọn **Set up document access**. Nhập mật khẩu hiện tại rồi đặt và xác nhận cụm từ khôi phục riêng. Cất cụm từ trước khi tiếp tục. |
| Đang dùng v1 và chưa reset | Vào **Account & workstations → Document access → Set recovery passphrase**. Chọn **Current password (never reset)** nếu mật khẩu chưa thay đổi. Đặt một cụm từ riêng dài 16–256 ký tự và cất trong trình quản lý mật khẩu. |
| Đã reset, còn nhớ mật khẩu lúc tạo khóa | Đăng nhập với mật khẩu mới. Chọn **Restore document access**. Nhập mật khẩu hiện tại ở ô đầu, chọn **Original password (before reset)** và nhập mật khẩu lúc tạo bản sao ở ô dưới. Nếu đã reset nhiều lần, mật khẩu ngay trước lần reset gần nhất có thể không đúng. |
| Đã đặt cụm từ riêng | Trên máy mới, chọn **Restore document access**, xác thực bằng mật khẩu hiện tại rồi nhập cụm từ riêng. Không cần nhớ mật khẩu đăng nhập cũ. Chọn **Return to your work** để quay lại tài liệu nếu mở từ liên kết cảnh báo. |
| Từng dùng cụm từ thủ công ở bản cũ | Chọn **Existing recovery passphrase** rồi nhập cụm từ cũ. Có thể chuyển sang v2 sau khi mở được bản sao. |
| Còn máy cũ, quên bí mật mở bản sao | Giữ nguyên dữ liệu trình duyệt đó. Bản mới sẽ không dùng lại khóa riêng trong IndexedDB. Cần đánh giá nguồn khóa còn lại trước khi đổi thiết bị hoặc xóa dữ liệu. |
| Mất mọi nguồn khóa hợp lệ | Admin chỉ có thể đặt lại đăng nhập. Nếu không ai còn mở được bản mã và không còn bản sao mở được, không thể giải mã tài liệu cũ. |

**Với tài khoản cũ, chuyển sang v2 là tùy chọn.** Chỉ chọn **Restore document access** sẽ giữ cách bảo vệ hiện có. Chọn **Set recovery passphrase** để thay cách bảo vệ cả hai bản sao, kể cả trong lúc lấy lại quyền truy cập. Sau khi chuyển, trình duyệt mới cần cụm từ riêng. Muốn đổi cụm từ, dùng **Change recovery passphrase** và nhập cụm từ hiện tại. Việc đổi này không vô hiệu hóa những khóa đã lưu trên máy khác.

### Bằng chứng trên trình duyệt

| Sau đăng nhập trên máy mới | Khôi phục bằng cụm từ riêng | Cùng tài liệu sau khôi phục |
| --- | --- | --- |
| [![Trình duyệt thiếu khóa](need-recovery.png)](need-recovery.png) | [![Hộp khôi phục](recovery-modal.png)](recovery-modal.png) | [![Tệp đã xác minh](restored.png)](restored.png) |

## 5. API khôi phục và điều kiện ghi

Các đường dẫn dưới đây dùng tiền tố `/api/v1`. Xem [endpoints.js](../../src/api/endpoints.js) và [recoverDocumentAccess](../../src/services/vault.js).

1. `POST /auth/reauthenticate` chỉ nhận **mật khẩu đăng nhập hiện tại**. Trình duyệt lấy danh sách khóa từ `GET /users/me/keys` và lấy từng bản sao bằng `GET /users/me/keys/:keyId/backup`. Trường `backupFormat` giúp chọn đúng cách mở. Ở v2, ứng dụng bỏ qua thao tác tự thử mật khẩu đăng nhập cho cặp khóa dùng cụm từ riêng.
2. Trình duyệt mở bản sao tại chỗ bằng [backup.js](../../src/crypto/keys/backup.js). Argon2id dùng 64 MiB, 3 vòng, mức song song 4, đầu ra 32 byte. AES-GCM xác thực cả phần đầu chứa định dạng, người dùng, mã khóa, mục đích và dấu vân tay khóa công khai. Trình duyệt kiểm tra lại cặp khóa bằng ký và xác minh thử với `SIGN`, mã hóa và giải mã thử với `ENC`.
3. **Chỉ khôi phục** sẽ kiểm tra lại danh bạ trước khi lưu khóa. Hai khóa riêng được nhập ở chế độ không cho xuất và đưa vào [bộ nhớ của tab](../../src/crypto/keys/storage.js) cùng lúc. Nếu phiên thay đổi hoặc một bản sao không hợp lệ trong lúc kiểm tra, luồng dừng trước khi ghi cặp khóa.
4. **Đặt hoặc đổi cụm từ riêng** sẽ mã hóa lại cùng dữ liệu khóa riêng với salt và nonce mới. Trình duyệt mở thử cả hai bản sao mới, rồi dùng `SIGN` ký yêu cầu gắn với người dùng, mã khóa và SHA-256 của các bản sao cũ và mới. `POST /users/me/keys/reprotect-backups` nhận hai bản sao đã mã hóa, giá trị băm trước thay đổi và chữ ký. Mật khẩu gốc dùng để mở bản sao, cụm từ khôi phục và các khóa riêng dạng rõ không nằm trong yêu cầu này.
5. Backend kiểm tra CSRF, phiên và xác thực lại gần đây. Khi đã khóa các dòng tài khoản và phiên trong giao dịch MySQL, backend kiểm tra lại trạng thái, chữ ký, đúng hai khóa `ACTIVE` và bản sao hiện tại. Nếu một phiên khác đã thay bản sao, API trả `409 KEY_BACKUP_CONFLICT`. Hai cập nhật `User_Key.encrypted_backup` và sự kiện `KEY_BACKUPS_REPROTECTED` trong `Audit_Log` cùng thành công hoặc cùng hoàn tác. `PUT /users/me/keys/:keyId/backup` vẫn chỉ dành cho khóa đang đăng ký.
6. Khi máy chủ đã lưu bản sao mới, hãy dùng cụm từ mới để mở khóa trong phiên tiếp theo. Nếu mất kết nối khi gửi, tải lại trạng thái trước khi thử lại.

**Khi nào phát sinh khóa mới?** Khôi phục đủ hai khóa đang hoạt động giữ nguyên cả hai mã khóa. Nếu đăng ký bị gián đoạn hoặc một khóa đã bị báo lộ, luồng kiểm tra khóa còn hoạt động trước khi đăng ký phần còn thiếu. Nếu có công việc đổi khóa đang chờ, **Restore previous key** có thể khôi phục khóa nguồn đủ điều kiện vào vùng `rotation-source`. Cụm từ mới chỉ bảo vệ hai khóa đang hoạt động. Khóa nguồn cũ có thể cần bí mật cũ cho đến khi hoàn tất đổi khóa.

## 6. Kết quả kiểm thử bản sửa

**Thử trực tiếp ngày 12/12.** Chrome với các hồ sơ trình duyệt tách biệt, React kết nối Express ở chế độ `session`, MySQL 8 riêng chạy migration 000–024. Dùng tài khoản thử từ `seed:users` để trình duyệt tự tạo khóa. Tài liệu mẫu `Test.png` lấy từ `public/apple-touch-icon.png`. Các mã khóa dưới đây chỉ ghi 8 ký tự đầu từ lần chạy này.

| Bước | Quan sát |
| --- | --- |
| Tạo hồ sơ và tải tệp trước reset | Tệp v1 hiện `Verified`. |
| Admin reset lần 1, trình duyệt B sạch | Mật khẩu mới đăng nhập được. Nhập cùng mật khẩu đó để mở bản sao cũ bị từ chối. Nhập mật khẩu gốc khôi phục thành công, tải về đúng tệp. |
| Đặt cụm từ riêng trên B | MySQL có hai bản sao v2 ở trạng thái `ACTIVE`, một sự kiện `KEY_BACKUPS_REPROTECTED`, tổng cộng hai lần đăng ký và kích hoạt khóa. |
| Admin reset lần 2, trình duyệt C sạch | Khôi phục bằng mật khẩu hiện tại và cụm từ riêng. Tệp hiện `Verified`, tải về đúng từng byte. Trình duyệt ban đầu đăng nhập lại vẫn mở được. Phiên bản 1, bản mã 1, một envelope gắn với `6c6bd59f`. |
| **Ca riêng** sau khi báo lộ khóa mã hóa | Trên trình duyệt sạch, khôi phục `SIGN`, đăng ký `ENC` thay thế, khôi phục khóa nguồn rồi chạy **Sync access**. `SIGN` vẫn là `64be3858`. `ENC` cũ `6c6bd59f` thành `COMPROMISED`, `ENC` mới `a0106f29` thành `ACTIVE`. Tài liệu vẫn v1. Bản mã 1 thành `SUPERSEDED`, bản mã 2 thành `ACTIVE`. Tệp vẫn đúng từng byte. |

`cmp` xác nhận cả ba tệp tải về trùng tệp gốc. SHA-256 chung là `38c23b133f60e0f8ba60e1627388e4b63e3ff9ab0fb86f6918b598d1d5e7dd5c`.

**Kiểm thử tự động ngày 13/12.** Tại thư mục gốc, `npm test` đạt 7 kiểm thử mật mã, 163 kiểm tra luồng ứng dụng với API và IndexedDB mô phỏng cùng WebCrypto thật, 3 kiểm thử tích hợp. `npm --prefix backend test` đạt 130 kiểm thử, trong đó 6 bài tập trung vào giao dịch thay bản sao. `npm run build` thành công. Các ca âm gồm sai mật khẩu, sai cụm từ, phiên hết hiệu lực, bản sao bị sửa, sai chữ ký, gửi lại yêu cầu cũ, lỗi ghi khóa thứ hai và lỗi ghi nhật ký. Các ca lỗi giao dịch dùng MySQL mô phỏng.

Để minh họa trên dữ liệu thử, truyền mã người dùng và mã tài liệu tương ứng. Các truy vấn này không lấy nội dung khóa hoặc bản sao.

```sql
SELECT purpose, status, LEFT(key_id, 8) AS key_prefix,
       JSON_UNQUOTE(JSON_EXTRACT(encrypted_backup, '$.format')) AS backup_format
FROM User_Key WHERE user_id = ?;

SELECT action_type, result, COUNT(*) AS event_count
FROM Audit_Log
WHERE actor_id = ? AND action_type IN
      ('KEY_REGISTERED', 'KEY_ACTIVATED', 'KEY_BACKUPS_REPROTECTED')
GROUP BY action_type, result;

SELECT v.version_number, r.revision_number, r.status,
       LEFT(e.recipient_key_id, 8) AS recipient_key_prefix
FROM Document_Version v
JOIN Crypto_Revision r ON r.version_id = v.version_id
LEFT JOIN DEK_Envelope e ON e.revision_id = r.revision_id
WHERE v.document_id = ?
ORDER BY r.revision_number;
```

## 7. Giới hạn thiết kế cần báo lại

- **Phạm vi chuyển đổi.** Nhân viên mới dùng bản sao v2. Nhân viên cũ có thể chuyển khi còn nhớ bí mật cũ. Tài khoản dev đã có khóa nhưng thiếu bản sao cần được kiểm tra riêng.
- **Máy dùng chung.** Đăng xuất, đổi tài khoản hoặc tải lại trang làm mất tham chiếu khóa trong tab. Dữ liệu IndexedDB từ bản cũ chỉ được dọn theo từng mã khóa sau khi mở và kiểm tra bản sao tương ứng. [Hướng dẫn chuyển đổi và giới hạn](KMDM-CONTRACT.md).
- **Ranh giới tin cậy.** V1 vẫn phụ thuộc vào mật khẩu mà máy chủ nhận khi đăng nhập. V2 tách bí mật bản sao khỏi mật khẩu đăng nhập, nhưng cả hai vẫn phụ thuộc vào tính toàn vẹn của mã web, thiết bị và danh bạ khóa công khai. Máy chủ kiểm tra được chữ ký cùng cấu trúc bản sao. Việc chứng minh bản sao giải mã được nằm ở trình duyệt. Xem thêm [hướng dẫn OWASP về quản lý và bảo vệ khóa](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html#key-management).
- **Mất khóa và thu hồi.** Nếu còn Owner hoặc Editor mở được nguồn, nhóm có thể đánh giá quy trình cấp lại quyền và đổi khóa theo chính sách. Bản sửa này chưa cung cấp một quy trình tự động cứu tài khoản khi mất hết bí mật. Đổi quyền cũng không thu hồi được bản rõ người nhận đã lưu ngoài hệ thống.

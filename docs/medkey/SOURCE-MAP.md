# MedKey • Tra mã nguồn theo chức năng

**Mã hóa file khi upload ở đâu?** Mở [`src/crypto/documents/encrypt-file-for-upload.js`](../../src/crypto/documents/encrypt-file-for-upload.js) → [`encryptFileForUpload`](../../src/crypto/documents/encrypt-file-for-upload.js#L29). Trong hàm này, [`encryptAesGcm`](../../src/crypto/primitives/aes-gcm.js#L9) mã hóa nội dung. Vòng lặp `for (const recipient of context.recipients)` ngay bên dưới bọc khóa cho từng người.

| Câu hỏi khi demo | Mở ngay | Tìm theo tên file trong VS Code |
| --- | --- | --- |
| Bấm Upload thì chạy từ đâu? | [`submit`](../../src/pages/UploadDocument.jsx#L102) → [`uploadEncryptedFile`](../../src/services/documents.js#L49) | `UploadDocument.jsx`, `services/documents.js` |
| Ai được phép upload, xóa hoặc mời người khác? | [`roles`](../../shared/kmdm/folder-role-permissions.mjs#L8) → [`hasFolderPermission`](../../shared/kmdm/folder-role-permissions.mjs#L32) | `folder-role-permissions.mjs` |
| Đổi role ở đâu? | [`signedChange`](../../src/components/FolderMembersPanel.jsx#L50) → [`commitMemberChange`](../../backend/src/kmdm/folder-membership-changes.js#L87) | `FolderMembersPanel.jsx`, `folder-membership-changes.js` |
| Ai kiểm tra chữ ký Owner? | [`verifyFolderPolicy`](../../backend/src/kmdm/verify-folder-policy.js#L23) | `verify-folder-policy.js` |
| Ai kiểm tra chữ ký tài liệu? | [`verifyDocumentUpload`](../../backend/src/kmdm/verify-document-manifest.js#L105) | `verify-document-manifest.js` |
| File và khóa được lưu ở đâu? | [`put`](../../backend/src/storage/s3-object-storage.js#L16) trên AWS hoặc [`put`](../../backend/src/storage/local-object-storage.js#L16) ở máy local → [`publishVersion`](../../backend/src/documents/mysql-document-repository.js#L131) → [`storeVerifiedEnvelopes`](../../backend/src/kmdm/dek-envelopes.js#L24) | `s3-object-storage.js`, `local-object-storage.js`, `mysql-document-repository.js`, `dek-envelopes.js` |
| Tải xuống và giải mã ở đâu? | [`openVersion`](../../src/services/documents.js#L120) → [`decryptAndVerifyFile`](../../src/crypto/documents/decrypt-and-verify-file.js#L22) | `decrypt-and-verify-file.js` |
| Thu hồi thành viên rồi đổi khóa thế nào? | [`runRotation`](../../src/services/rotation.js#L169) → [`commitRotationAsOwner`](../../src/services/rotation.js#L371) | `services/rotation.js` |
| Bảng nào liên kết người dùng, folder và file? | [Sơ đồ và câu SQL](#6-database) | `backend/migrations/` |

**Cách tra.** Nhấn `Ctrl+P` để mở file, `Ctrl+Shift+O` để tìm hàm trong file. Trên GitHub, bấm tên hàm để tới đúng dòng. Khi có tên API, tìm trong [bảng 69 API và 2 đường dẫn kiểm tra dịch vụ](FUNCTION-EVIDENCE.md) để mở handler Express và bộ test.

**Phạm vi.** Các bước dưới đây dùng API thật (`VITE_USE_MOCK=false`) và tài khoản nhân viên đăng nhập bằng phiên. [App.jsx](../../src/App.jsx) gắn màn hình, [endpoints.js](../../src/api/endpoints.js) khai báo API, [`request`](../../src/api/client.js#L82) chọn chế độ gọi và [server.js](../../backend/src/server.js) gắn router. Các đường dẫn nghiệp vụ bên dưới đã lược tiền tố `/api/v1`.

- Với `VITE_USE_MOCK=true`, [`prepareUpload`](../../src/crypto/mock/upload.js#L6) dùng [giao thức mock](../../src/crypto/mock/) và [mock.js](../../src/api/mock.js). Khi demo Express, tìm trong `src/crypto/documents/`.
- Thư mục [crypto/](../../crypto/) ở gốc giữ code tương thích cũ. [Test đăng ký khóa](../../backend/test/key-enrollment.test.js) còn dùng nó. Ứng dụng React import từ [src/crypto/](../../src/crypto/).

## 1. Upload và mã hóa file

| Bước | Chỗ dừng trong code | Điều cần chỉ ra |
| --- | --- | --- |
| 1. Chọn tài liệu | [`submit`](../../src/pages/UploadDocument.jsx#L102) → [`uploadNewDocument`](../../src/services/documents.js#L39) hoặc [`uploadNewVersion`](../../src/services/documents.js#L43) | Cùng dùng [`uploadEncryptedFile`](../../src/services/documents.js#L49). Phiên bản mới gửi thêm `documentId` và `baseVersionId`. |
| 2. Xin phép | `POST /folders/:id/upload-contexts` → [`issueUploadContext`](../../backend/src/documents/mysql-document-repository.js#L85) → [`resolveRecipients`](../../backend/src/kmdm/folder-recipients.js#L6) | Server kiểm tra membership, role, trạng thái folder, khóa ký và khóa của người nhận. `Upload_Context` lưu các ID cấp trước, phiên bản policy và danh sách người nhận tại thời điểm đó. |
| 3. Kiểm tra danh sách | `GET /folders/:id/policies/:version` → [`findPolicyForUser`](../../backend/src/kmdm/session-coordinator.js#L82) → [`verifyRecipientSetAgainstSignedPolicy`](../../src/crypto/documents/verify-upload-recipients.js#L45) | Trình duyệt xác minh chữ ký Owner, đối chiếu thành viên đủ điều kiện và kiểm tra khóa công khai trước khi mã hóa. |
| 4. Đóng gói nội dung | [`signFileAuthorRecord`](../../src/crypto/documents/encrypt-file-for-upload.js#L12) → [`packContainer`](../../src/crypto/documents/author-record.js#L15) | Tác giả ký các giá trị băm của nội dung và metadata. Trình duyệt đóng gói file, metadata gốc và bản ghi tác giả. |
| 5. Mã hóa và ký | [`encryptFileForUpload`](../../src/crypto/documents/encrypt-file-for-upload.js#L29) → [`generateDek`](../../src/crypto/primitives/aes-gcm.js#L2) → [`encryptAesGcm`](../../src/crypto/primitives/aes-gcm.js#L9) | AES-256-GCM mã hóa gói dữ liệu với khóa DEK mới. RSA-OAEP bọc DEK theo từng khóa người nhận. [`signCanonicalPayload`](../../src/crypto/primitives/ecdsa.js#L26) ký manifest bằng ECDSA. |
| 6. Gửi file | `POST /folders/:id/documents` hoặc `POST /documents/:id/versions` → [`publish`](../../backend/src/documents/document-router.js#L203) | Hai trường multipart là `metadata` và `ciphertext`. Router so hash và kích thước, đăng ký dọn dẹp dự phòng rồi ghi bản mã vào kho file. |
| 7. Ghi database | [`publishVersion`](../../backend/src/documents/mysql-document-repository.js#L131) → [`verifyDocumentUpload`](../../backend/src/kmdm/verify-document-manifest.js#L105) → [`storeVerifiedEnvelopes`](../../backend/src/kmdm/dek-envelopes.js#L24) | Kiểm tra lại quyền, context, chữ ký, danh sách người nhận và bản bọc khóa. Ghi phiên bản, bản mã và envelope trong giao dịch, cập nhật `current_version_id` và `consumed_at`. |

**Phần server nhìn thấy.** Tên hiển thị, loại tài liệu, MIME, mã bệnh nhân và mã đợt điều trị vẫn có trong dữ liệu nghiệp vụ. File gốc và bản ghi tác giả nằm trong bản mã. Server nhận DEK đã bọc cho từng người. [Kiểm thử FE và BE](../../test-fe-be/integration.test.mjs) đối chiếu chữ ký và dữ liệu giải mã giữa hai phía.

**Nếu hai người cùng upload phiên bản mới.** [`publishVersion`](../../backend/src/documents/mysql-document-repository.js#L131) khóa dòng `Document` và so `current_version_id` với `baseVersionId`. Khi một người đã cập nhật trước, request dựa trên bản cũ nhận `VERSION_CONFLICT`. Context đã dùng trả `CONTEXT_USED`. Khi policy hoặc danh sách người nhận thay đổi, server có thể trả `FOLDER_NOT_READY` hoặc `CONTEXT_STALE`.

## 2. Mở, tải xuống và quản lý phiên bản

1. [DocumentDetails.jsx](../../src/pages/DocumentDetails.jsx) gọi [`openVersion`](../../src/services/documents.js#L120) để xem. Nút tải gọi [`download`](../../src/pages/DocumentDetails.jsx#L267) → [`downloadVersion`](../../src/services/documents.js#L194). Cả hai dùng [`fetchBundle`](../../src/services/documents.js#L100) để lấy `GET /versions/:id/manifest` rồi `GET /versions/:id/content?revisionId=…`.
2. [`findReadableRevision`](../../backend/src/documents/mysql-document-repository.js#L323) kiểm tra membership, quyền mở và trạng thái folder. [`envelopeJoin`](../../backend/src/kmdm/dek-envelopes.js#L4) nối bản mã với đúng người, đúng lần tham gia và đúng khóa. [`readRevisionEvidence`](../../backend/src/kmdm/dek-envelopes.js#L47) trả manifest, chữ ký, thông tin khóa công khai và bản bọc DEK của người gọi.
3. [`decryptAndVerifyFile`](../../src/crypto/documents/decrypt-and-verify-file.js#L22) đối chiếu các ID, chữ ký manifest, hash của envelope và ciphertext. [`loadRecipientKey`](../../src/crypto/keys/storage.js#L40) lấy khóa riêng tại tab. Trình duyệt mở DEK bằng RSA-OAEP, gọi [`decryptAesGcm`](../../src/crypto/primitives/aes-gcm.js#L13) rồi kiểm tra bản ghi tác giả. Khi kết quả là `partial` hay `legacy`, [`downloadVersion`](../../src/services/documents.js#L194) chờ xác nhận lưu.

| Thao tác | Giao diện | Backend và bảng |
| --- | --- | --- |
| Xem lịch sử và so sánh | [`VersionHistory`](../../src/pages/VersionHistory.jsx#L17), [`CompareVersions`](../../src/pages/CompareVersions.jsx#L421) | [`listVersionsForUser`](../../backend/src/documents/mysql-document-repository.js#L384) đọc `Document_Version`. Hai khung so sánh mở từng bản qua `openVersion`. |
| Sửa tiêu đề, phân loại | [`save`](../../src/pages/DocumentDetails.jsx#L852) | [`updateMetadata`](../../backend/src/documents/mysql-document-repository.js#L233) cập nhật `Document`. |
| Xóa tài liệu | [`remove`](../../src/pages/DocumentDetails.jsx#L361) | [`removeDocument`](../../backend/src/documents/mysql-document-repository.js#L254) kiểm tra quyền Owner, gỡ liên kết phiên bản và xếp hàng dọn file qua `Pending_Object_Deletion`. |
| Thêm hoặc xóa ghi chú | [`submitNote`](../../src/pages/DocumentDetails.jsx#L311), [`deleteNote`](../../src/pages/DocumentDetails.jsx#L339) | [`createDocumentNote`](../../backend/src/clinical/mysql-clinical-repository.js#L377) và [`deleteDocumentNote`](../../backend/src/clinical/mysql-clinical-repository.js#L459). `Document_Note.body` là văn bản trong MySQL, nằm ngoài gói mã hóa file. |

## 3. Folder, thành viên và phân quyền

**Role gắn với ai?** Với cùng một `user_id`, hai `folder_id` có thể trả về hai role khác nhau. Backend lấy người dùng từ phiên, tìm `Folder_Membership` còn `ACTIVE` rồi gọi [`hasFolderPermission`](../../shared/kmdm/folder-role-permissions.mjs#L32) với hành động cần kiểm tra. `User.account_type` phân biệt `STAFF` và `ADMIN`. Khoa phòng chỉ là thông tin tổ chức.

| Cần tìm | Chức năng trong code |
| --- | --- |
| Danh sách và chi tiết folder | [`Folders`](../../src/pages/Folders.jsx#L35) → [`listForUser`](../../backend/src/folders/mysql-folder-repository.js#L209). [`FolderContent`](../../src/pages/FolderDetail.jsx#L51) → [`findForUser`](../../backend/src/folders/mysql-folder-repository.js#L217). |
| Tạo folder | [`submit`](../../src/pages/Folders.jsx#L270) → [`signFolderCreation`](../../src/crypto/keys/sign-folder-policy.js#L4) → `POST /folders` → [`createForOwner`](../../backend/src/folders/mysql-folder-repository.js#L167). [`verifyInitialFolderPolicy`](../../backend/src/kmdm/verify-folder-policy.js#L9) kiểm tra chữ ký. Một giao dịch tạo `Treatment_Folder`, membership `OWNER` và `Folder_Policy` v1. |
| Đổi tên, mô tả | [`save`](../../src/pages/FolderDetail.jsx#L411) → `PATCH /folders/:id` → [`updateForUser`](../../backend/src/folders/mysql-folder-repository.js#L103). |
| Xóa folder | [`remove`](../../src/pages/FolderDetail.jsx#L145) → [`beginFolderDeletion`](../../backend/src/folders/mysql-folder-repository.js#L51) thu hồi quyền, tạo `Folder_Deletion_Operation`. [`executeFolderDeletion`](../../backend/src/folders/folder-cleanup-worker.js#L62) dọn file và tài liệu, giữ dòng folder và lịch sử. [`FolderDeletionProgress`](../../src/components/FolderDeletionProgress.jsx#L35) theo dõi `GET /operations/:id`. |
| Bật, tắt nút trên giao diện | [`presentFolder`](../../backend/src/kmdm/folder-access.js#L28) tạo phản hồi API. [`getFolderCapabilities`](../../src/utils/permissions.js#L41) kiểm tra các thao tác khả dụng. Server kiểm tra lại khi nhận yêu cầu. |

| Hành động theo [bảng quyền dùng chung](../../shared/kmdm/folder-role-permissions.mjs) | Owner | Editor | Viewer |
| --- | :---: | :---: | :---: |
| Đọc folder, mở và tải file | Có | Có | Có |
| Upload file, thêm phiên bản, sửa metadata, đổi tên folder | Có | Có | — |
| Thêm ghi chú, xóa ghi chú của mình | Có | Có | — |
| Xóa ghi chú của người khác, xóa tài liệu hoặc folder | Có | — | — |
| Quản lý thành viên, xem hoạt động folder và lịch sử phiên khóa | Có | — | — |
| Chuẩn bị bản mã mới khi xoay khóa | Có | Có | — |
| Ký duyệt hoặc yêu cầu làm lại | Có | — | — |

Đây là quyền theo role. Khi mở file, server còn kiểm tra [`isFolderReady`](../../backend/src/kmdm/session-coordinator.js#L40) và envelope. Trình duyệt cần mở được khóa riêng tương ứng. [Test quyền](../../backend/test/kmdm-access.test.js) và [test tài liệu trên MySQL](../../backend/scripts/smoke-documents.cjs) minh họa các điều kiện này.

### Thêm thành viên, đổi quyền và thu hồi

1. Tại tab Members, [`signedChange`](../../src/components/FolderMembersPanel.jsx#L50) gọi `POST /folders/:id/policy-contexts`. [`createPolicyContext`](../../backend/src/kmdm/folder-membership-changes.js#L5) tạo danh sách đề xuất kèm phiên bản, nonce và hạn dùng. Khi thêm, dùng `userId`. Khi đổi hoặc thu hồi, dùng `membershipId`.
2. [`signMembershipChange`](../../src/crypto/keys/sign-folder-policy.js#L21) ký nội dung đề xuất. [Các API thành viên](../../src/api/endpoints.js) gửi `POST /folders/:id/members` để thêm, `PATCH` hoặc `DELETE /folders/:id/members/:membershipId` để sửa hoặc thu hồi.
3. [`applyMemberChange`](../../backend/src/folders/folder-router.js#L243) chuyển yêu cầu cho [`commitMemberChange`](../../backend/src/kmdm/folder-membership-changes.js#L87). Server đối chiếu Owner, lần tham gia, hạn dùng và phiên bản policy. [`verifyFolderPolicy`](../../backend/src/kmdm/verify-folder-policy.js#L23) kiểm tra chữ ký và chứng chỉ Owner trong chế độ session. Khi thêm, server còn kiểm tra tài khoản và khóa của người nhận.
4. [`writeMemberChange`](../../backend/src/kmdm/folder-membership-changes.js#L60) sửa membership. Cùng giao dịch, server ghi `Folder_Policy` mới, đánh dấu context đã dùng và gọi [`queueMysqlFolderRotation`](../../backend/src/kmdm/rotations/mysql-folder-rotation-queue.js#L25). Cả ba thao tác đều tạo job. Folder rỗng hoàn tất ngay.

**Vì sao đọc lại policy cần `signingKeyId`?** Khi Owner ký kèm mã khóa, [API đọc policy](../../backend/src/kmdm/session-coordinator.js) phải trả đúng mã đã lưu trong `Folder_Policy.signed_policy`. Thiếu trường này, trình duyệt sẽ dựng lại nội dung khác với bản đã ký và dừng upload. [Kiểm thử tích hợp](../../test-fe-be/integration.test.mjs) kiểm tra cả policy mới và policy cũ vốn được ký khi chưa có mã khóa.

**Ba bảng và một file quy định quyền.** `Folder_Membership` cho biết ai đang tham gia. `Folder_Policy` lưu danh sách đã ký theo phiên bản. `Folder_Policy_Context` lưu đề xuất chờ Owner ký. Quy tắc role được phép làm gì nằm trong `shared/kmdm/folder-role-permissions.mjs`. Schema hiện tại không có bảng `Role_Permission`.

## 4. Xoay khóa sau khi đổi thành viên

| Giai đoạn | Điểm vào | Thay đổi dữ liệu |
| --- | --- | --- |
| Bắt đầu | [`settleRotationTransparently`](../../src/components/FolderMembersPanel.jsx#L17) hoặc [`go`](../../src/components/RotationAction.jsx#L70) → [`runRotation`](../../src/services/rotation.js#L169) | [`claimRotation`](../../backend/src/kmdm/rotations/leases.js#L35) kiểm tra quyền và điều kiện nhận việc. `Folder_Rotation_Job` ghi người thực hiện, thời hạn và `generation` của lượt xử lý. |
| Chuẩn bị | [`openLiveRotationEvidence`](../../src/services/rotation.js#L141) → [`encryptFileForUpload`](../../src/crypto/documents/encrypt-file-for-upload.js#L29) với `sourceManifest` | Owner hoặc Editor mở nguồn và mã hóa lại, giữ nguyên gói dữ liệu bên trong. [`stageItem`](../../backend/src/kmdm/rotations/mysql-rotation-repository.js#L385) lưu `Crypto_Revision` ở trạng thái `STAGED` cùng các envelope mới. |
| Owner duyệt | [`commitRotationAsOwner`](../../src/services/rotation.js#L371) → [`signRotationCommit`](../../src/crypto/rotation/sign-rotation-commit.js#L3) → [`commit`](../../backend/src/kmdm/rotations/mysql-rotation-repository.js#L448) | Client kiểm tra bản nguồn và bản chờ duyệt. Server chuyển bản cũ sang `SUPERSEDED`, bản mới sang `ACTIVE`. [`retireSupersededPayload`](../../backend/src/kmdm/rotations/retire-revision.js#L4) xóa envelope cũ và đưa file cũ vào hàng đợi dọn dẹp. |
| Từ chối hoặc thử lại | [`rejectStagedRotation`](../../src/services/rotation.js#L58), [`retryFailedRotation`](../../src/services/rotation.js#L54) → [`rejectStaged`](../../backend/src/kmdm/rotations/mysql-rotation-repository.js#L156), [`retryFailed`](../../backend/src/kmdm/rotations/mysql-rotation-repository.js#L152) | Giữ bản nguồn khi chưa duyệt, dùng `generation` để phân biệt lượt cũ với lượt mới. |

**Version và revision khác nhau thế nào?** Sửa nội dung rồi upload tạo `Document_Version` mới. Thêm người xem có thể làm bản mã của V1 chuyển từ revision 1 sang 2 nhưng vẫn là V1. [`folderCryptoState`](../../backend/src/kmdm/session-coordinator.js#L5) có thể trả `WAITING_FOR_OWNER` khi job trong DB vẫn là `IN_PROGRESS` và đã chuẩn bị đủ bản. Thu hồi chặn yêu cầu tiếp theo trong hệ thống. Bản người dùng đã tải về trước đó vẫn có thể tồn tại.

## 5. Tài khoản, khóa và chức năng hỗ trợ

| Chức năng | Trình duyệt | Express, MySQL |
| --- | --- | --- |
| Đăng nhập, phiên, đăng xuất | [`submit`](../../src/pages/Login.jsx#L83) → [`login`](../../src/auth/AuthContext.jsx#L88), [`logout`](../../src/auth/AuthContext.jsx#L123) | [`login`](../../backend/src/auth/auth-service.js#L86) → [`findByEmailWithAuth`](../../backend/src/users/mysql-user-repository.js#L67) → [`createSession`](../../backend/src/auth/mysql-session-repository.js#L3). [`authenticate`](../../backend/src/auth/auth-middleware.js#L42) đọc phiên, [`requireCsrf`](../../backend/src/auth/auth-middleware.js#L57) kiểm tra CSRF. |
| Tự đổi mật khẩu | [`submit`](../../src/components/ProfileCard.jsx#L43) → `POST /auth/change-password` | [`changePassword`](../../backend/src/auth/auth-service.js#L263) kiểm tra mật khẩu hiện tại → [`changePassword`](../../backend/src/users/mysql-user-repository.js#L274) cập nhật `User`, giữ phiên đang dùng và thu hồi các `User_Session` khác trong cùng giao dịch. |
| Thiết lập khóa trên `/account` | [`submit`](../../src/components/DocumentRecovery.jsx#L100) → [`initializeDocumentAccess`](../../src/services/vault.js#L212) → [`setupKeysLocked`](../../src/services/vault.js#L112). [`beginKeyEnrollment`](../../src/crypto/keys/enrollment.js#L13) tạo cặp khóa, [`encryptBackup`](../../src/crypto/keys/backup.js#L33) mã hóa bản sao. | Trên `User_Key`, [`register`](../../backend/src/kmdm/registry/mysql-key-enrollment-repository.js#L175) → [`saveBackup`](../../backend/src/kmdm/registry/mysql-key-enrollment-repository.js#L208) → [`activate`](../../backend/src/kmdm/registry/mysql-key-enrollment-repository.js#L303). [`verifyKeyChallenge`](../../backend/src/kmdm/registry/key-challenges.js#L76) kiểm tra bằng chứng sở hữu khóa. |
| Mở lại khóa trong tab | [`recoverDocumentAccess`](../../src/services/vault.js#L413) → [`restorePrivateKey`](../../src/crypto/keys/enrollment.js#L89) → [`saveRecoveredKeys`](../../src/crypto/keys/storage.js#L28) | [`getBackup`](../../backend/src/kmdm/registry/mysql-key-enrollment-repository.js#L221) lấy `User_Key.encrypted_backup`. Tab giữ khóa riêng trong bộ nhớ. [`clearClientAuthState`](../../src/api/client.js#L16) gọi [`clearSessionKeys`](../../src/crypto/keys/storage.js#L18) khi kết thúc phiên. |
| Đăng ký, thu hồi thiết bị | [`register`](../../src/pages/AccountDevices.jsx#L185), [`confirmRevokeDevice`](../../src/pages/AccountDevices.jsx#L49) | [`registerDevice`](../../backend/src/devices/mysql-device-repository.js#L32), [`revokeDevice`](../../backend/src/devices/mysql-device-repository.js#L64) xử lý `User_Device` và `User_Session`. |
| Báo lộ khóa | [`ReportLostDeviceModal`](../../src/pages/AccountDevices.jsx#L217) → `POST /users/me/keys/:id/compromise` | [`compromise`](../../backend/src/kmdm/registry/mysql-key-enrollment-repository.js#L268) đánh dấu khóa và thu hồi phiên. [`queueCompromiseRotations`](../../backend/src/kmdm/registry/mysql-key-enrollment-repository.js#L65) tạo job cho các folder bị ảnh hưởng bởi khóa mã hóa. |
| Trang chủ, tìm kiếm, thông báo | [`Dashboard`](../../src/pages/Dashboard.jsx#L16), [`GlobalSearchModal`](../../src/components/GlobalSearchModal.jsx#L13), [`NotificationsPopover`](../../src/components/NotificationsPopover.jsx#L11) | [`getDashboardSummary`](../../backend/src/folders/mysql-folder-repository.js#L243), [`globalSearch`](../../backend/src/clinical/mysql-clinical-repository.js#L175) và [`listNotifications`](../../backend/src/clinical/mysql-clinical-repository.js#L259) lọc dữ liệu theo người dùng. |
| Nhật ký | [`History`](../../src/pages/History.jsx#L56) cho nhân viên, [`FolderActivityPanel`](../../src/components/FolderActivityPanel.jsx#L12) cho Owner, [`AdminAuditLog`](../../src/pages/admin/AdminAuditLog.jsx#L16) và [`AdminSecurityLog`](../../src/pages/admin/AdminSecurityLog.jsx#L17) cho Admin | `GET /audit-events` → [`listEventsPage`](../../backend/src/audit/audit-service.js#L205) → [`query`](../../backend/src/audit/mysql-audit-repository.js#L60) trên `Audit_Log`. [Router](../../backend/src/audit/audit-router.js) kiểm tra phạm vi. |
| Quản trị tài khoản | [`CreateAccount`](../../src/pages/admin/Accounts.jsx#L164), [`AccountDetails`](../../src/pages/admin/AccountDetails.jsx#L12) và [`ResetPassword`](../../src/pages/admin/AccountDetails.jsx#L144) | [`createUser`](../../backend/src/users/mysql-user-repository.js#L212), [`updateUserStatus`](../../backend/src/users/mysql-user-repository.js#L366), [`resetPassword`](../../backend/src/users/mysql-user-repository.js#L257). Đặt lại mật khẩu thu hồi các phiên. Khóa tài liệu vẫn dùng cơ chế khôi phục riêng. |
| Thống kê quản trị | [`AdminOverview`](../../src/pages/admin/AdminOverview.jsx#L218) | [`computeMysqlAnalytics`](../../backend/src/admin/admin-analytics-router.js#L114) tổng hợp tài khoản, khoa, sự kiện và tác vụ xoay khóa. |

## 6. Database

Đã đối chiếu [26 migration](../../backend/migrations/) với MySQL 8.0.46 trên database thử. Có **20 bảng nghiệp vụ và 41 ràng buộc khóa ngoại**, không tính bảng theo dõi `schema_migrations`. Sơ đồ rút gọn dưới đây chỉ vẽ các khóa ngoại dùng khi giải thích quyền và file. Ký hiệu chân quạ là phía nhiều bản ghi. Đường nối tới `rotation_id` là tùy chọn vì lần upload đầu tiên chưa có tác vụ xoay khóa.

```mermaid
erDiagram
    User ||--o{ Folder_Membership : user_id
    Treatment_Folder ||--o{ Folder_Membership : folder_id
    Treatment_Folder ||--o{ Folder_Policy : folder_id
    Folder_Policy ||--o{ Folder_Rotation_Job : "folder_id, policy_version"
    Treatment_Folder ||--o{ Document : folder_id
    Document ||--o{ Document_Version : document_id
    Document_Version ||--o{ Crypto_Revision : version_id
    Folder_Rotation_Job |o--o{ Crypto_Revision : rotation_id
    Crypto_Revision ||--o{ DEK_Envelope : revision_id
    Folder_Membership ||--o{ DEK_Envelope : recipient_membership_id
    User ||--o{ User_Key : user_id
    User_Key ||--o{ DEK_Envelope : recipient_key_id
    User ||--o{ DEK_Envelope : recipient_user_id
```

| Khi cần giải thích | Bảng và khóa nối | Điều dễ nhầm |
| --- | --- | --- |
| Danh tính và thiết bị | [`User`](../../backend/migrations/016_alter_user_auth.sql) → `Department` qua `department_id`. `User_Session.user_id` và `User_Device.user_id` cùng trỏ về `User`. [`User_Session.device_id`](../../backend/migrations/023_complete_devices_compromise_and_sessions.sql) có thể trống. | `patient_ref` và `episode_ref` trên [`Treatment_Folder`](../../backend/migrations/001_create_treatment_folder.sql) là mã tham chiếu dạng chuỗi. Không có FK đến bảng bệnh nhân hay đợt khám trong module. |
| Ai có quyền? | [`Folder_Membership`](../../backend/migrations/002_create_folder_membership.sql) nối `User` và `Treatment_Folder` theo quan hệ nhiều–nhiều. `granted_by` và `revoked_by` cũng trỏ về `User`. | Chỉ mục duy nhất giới hạn tối đa một membership `ACTIVE` cho mỗi cặp user–folder và một Owner `ACTIVE` cho mỗi folder. Code tạo folder thêm Owner đầu tiên. |
| Quyền thay đổi thế nào? | [`Folder_Policy_Context`](../../backend/migrations/004_create_folder_policy_context.sql) trỏ tới `owner_membership_id`. `Folder_Rotation_Job` dùng FK kép `(folder_id, policy_version)` tới [`Folder_Policy`](../../backend/migrations/003_create_folder_policy.sql). | [Migration 023](../../backend/migrations/023_complete_devices_compromise_and_sessions.sql) cho phép nhiều job trên cùng một policy khi có sự cố khóa. Mỗi lần đổi role tạo phiên bản policy mới. |
| Xin phép upload | [`Upload_Context`](../../backend/migrations/014_create_upload_context.sql) có hai FK là `user_id` và `folder_id`. | ID tài liệu, phiên bản và revision có thể được cấp trước khi có dòng dữ liệu. Backend kiểm tra các giá trị và danh sách người nhận khi ghi. |
| Bản nào mới nhất? | [`Document`](../../backend/migrations/010_create_document.sql) → `Treatment_Folder`. [`Document_Version.document_id`](../../backend/migrations/011_create_document_version.sql) → `Document`. Chiều ngược lại dùng `Document.current_version_id` → `Document_Version.version_id`. | `base_version_id` trỏ về phiên bản trước. `original_uploader_id` lưu tác giả upload đầu tiên. Quyền xóa tài liệu hiện thuộc Owner. |
| File nằm ở đâu? | [`Crypto_Revision.version_id`](../../backend/migrations/012_create_crypto_revision.sql) → `Document_Version`. [`rotation_id`](../../backend/migrations/020_track_staged_crypto_revisions.sql) có thể trống. Mỗi version có tối đa một revision `ACTIVE`. | `storage_object_key` chỉ đến file trong kho đối tượng, là S3 trên AWS và thư mục `STORAGE_DIR` ở máy local. `policy_version` ở đây cần kết hợp với folder của tài liệu khi tra policy, không có FK trực tiếp tới `Folder_Policy`. |
| Người nào mở được khóa? | [`DEK_Envelope`](../../backend/migrations/013_create_dek_envelope.sql) trỏ tới revision, user, membership và [`User_Key`](../../backend/migrations/009_create_user_key.sql). `wrapped_dek` chứa DEK đã bọc. | `User_Key.purpose` là `SIGNING` hoặc `ENCRYPTION`. Bản sao khóa riêng đã mã hóa nằm ở [`User_Key.encrypted_backup`](../../backend/migrations/019_add_user_key_enrollment.sql). |
| Ghi chú và thông báo | [`Document_Note`](../../backend/migrations/024_create_clinical_features.sql) trỏ về `Document` theo cặp `(document_id, folder_id)`. `User_Notification` có FK tới người nhận và người thực hiện. | Xóa tài liệu sẽ xóa ghi chú liên quan. Mã folder và tài liệu trên thông báo là tham chiếu logic. |
| Sau khi xóa | [`Folder_Deletion_Operation`](../../backend/migrations/008_create_folder_deletion_operation.sql) trỏ tới folder và người yêu cầu. [Migration 022](../../backend/migrations/022_add_folder_deletion_retry.sql) thêm số lần thử và lịch thử lại. | [`Pending_Object_Deletion`](../../backend/migrations/021_create_pending_object_deletion.sql) và [`Audit_Log`](../../backend/migrations/018_create_audit_log.sql) giữ thông tin cần dùng sau khi xóa, không ràng buộc FK đến dữ liệu đã bị xóa. |

### Câu SQL để trình bày

**Vì sao đã biết user rồi vẫn cần membership?** `user_id` xác định tài khoản. `membership_id` xác định một lần tham gia folder. Trong ca thử trên Chrome, Owner đổi quyền của user 12 từ Editor thành Viewer, thu hồi rồi thêm lại làm Editor. Sau lần xoay khóa cuối, MySQL lưu hai dòng cho cùng tài khoản trong cùng folder.

| `user_id` | `membership_id` | `role` | `status` | Bản bọc khóa ở revision 4 của V1 và V2 |
| --- | --- | --- | --- | --- |
| 12 | 13 | VIEWER | REVOKED | Không có |
| 12 | 14 | EDITOR | ACTIVE | Mỗi phiên bản có một bản bọc khóa trỏ tới membership 14 |

Điều kiện `m.status = 'ACTIVE'` chọn lần tham gia hiện tại. Điều kiện `e.recipient_membership_id = m.membership_id` bảo đảm bản bọc khóa thuộc đúng lần tham gia đó, kể cả khi bản bọc cũ vẫn còn trong quá trình chuyển đổi.

Trên DB thử, truy vấn sau liệt kê người có envelope khớp phiên bản hiện tại. Nó minh họa phép nối. Khi xử lý một yêu cầu thật, [`findReadableRevision`](../../backend/src/documents/mysql-document-repository.js#L323) còn giới hạn người đang đăng nhập, phiên bản được yêu cầu và trạng thái folder.

```sql
SELECT m.user_id, m.membership_id, m.role, d.document_id,
       v.version_number, r.revision_number, k.purpose, k.status AS key_status
FROM Document AS d
JOIN Document_Version AS v
  ON v.document_id = d.document_id AND v.version_id = d.current_version_id
JOIN Crypto_Revision AS r
  ON r.version_id = v.version_id AND r.status = 'ACTIVE'
JOIN Folder_Membership AS m
  ON m.folder_id = d.folder_id AND m.status = 'ACTIVE'
JOIN DEK_Envelope AS e
  ON e.revision_id = r.revision_id
 AND e.recipient_user_id = m.user_id
 AND e.recipient_membership_id = m.membership_id
JOIN User_Key AS k
  ON k.key_id = e.recipient_key_id AND k.user_id = m.user_id
 AND k.purpose = 'ENCRYPTION' AND k.status IN ('ACTIVE', 'RETIRED')
ORDER BY d.document_id, m.user_id;
```

Trong ca [smoke:kmdm](../../backend/scripts/smoke-kmdm.cjs), sau khi Owner duyệt, cùng một tài liệu có ba dòng cho Owner, Editor và Viewer. Cả ba cùng ở version 1, revision 2. Mỗi người có một bản bọc khóa riêng. [Ca thêm và thu hồi](../../backend/scripts/smoke-documents.cjs) kiểm tra cả quyền tải file sau khi đổi thành viên.

### Ca kiểm tra trước buổi demo

Đã thử ngày 23/12/2026 trên Chrome và qua các hàm frontend chạy trong Node.js, với phiên đăng nhập Express, MySQL 8 và kho file local. Trên Chrome, hai file PNG tải về trước và sau khi đổi quyền, thu hồi rồi thêm lại thành viên đều khớp từng byte với bản gốc. Owner cần [chứng chỉ khóa ký](../../backend/README.md#cấp-chứng-chỉ-ký-cho-tài-khoản-demo) và cả hai tài khoản cần có khóa đang hoạt động.

1. Owner tạo folder, thêm một Editor, upload V1 rồi upload V2. Mở lại từng phiên bản và đối chiếu nội dung gốc.
2. Đổi Editor thành Viewer, thu hồi, sau đó thêm lại làm Editor. Với mỗi thay đổi, đợi tác vụ xoay khóa hoàn tất trước khi mở lại V1 và V2.
3. Đối chiếu `membership_id` của người được thêm lại. Trong lần thử, cả hai phiên bản đều khớp nội dung ban đầu sau mỗi đợt xoay khóa. Hai envelope của người được thêm lại cùng trỏ tới membership mới. Câu SQL phía trên chỉ trả phiên bản hiện tại. Để xem tất cả phiên bản, bỏ điều kiện `AND v.version_id = d.current_version_id`.

## 7. Đối chiếu tên cũ và cập nhật tài liệu

| Tên trong ghi chú cũ | Vị trí hiện tại |
| --- | --- |
| `src/services/backend-crypto.js` → `prepareBackendUpload`, `openBackendDocument` | [`encryptFileForUpload`](../../src/crypto/documents/encrypt-file-for-upload.js#L29) và [`decryptAndVerifyFile`](../../src/crypto/documents/decrypt-and-verify-file.js#L22) |
| `src/components/FolderParts.jsx` | [`FolderMembersPanel`](../../src/components/FolderMembersPanel.jsx#L43), [`FolderActivityPanel`](../../src/components/FolderActivityPanel.jsx#L12), [`KeySessionBanner`](../../src/components/KeySessionBanner.jsx#L8) |
| `shared/kmdm/policy.mjs`, `access-policy.js`, `policy/folder-permissions.js` | [Quyền theo role](../../shared/kmdm/folder-role-permissions.mjs) và [kiểm tra, trả quyền trong Express](../../backend/src/kmdm/folder-access.js) |
| `membership-policy.js`, `policy-signatures.js` | [Thay đổi thành viên](../../backend/src/kmdm/folder-membership-changes.js) và [xác minh chữ ký Owner](../../backend/src/kmdm/verify-folder-policy.js) |
| `manifest.js`, `recipients.js`, `distribution.js` trong backend | [Xác minh manifest](../../backend/src/kmdm/verify-document-manifest.js), [chọn người nhận](../../backend/src/kmdm/folder-recipients.js), [đọc và ghi envelope](../../backend/src/kmdm/dek-envelopes.js) |
| `rotations/routes.js`, `rotations/rotation-router.js` | [Gắn các API rotation](../../backend/src/kmdm/rotations/mount-rotation-routes.js) và [xử lý từng việc](../../backend/src/kmdm/rotations/rotation-work-router.js) |

Khi đổi tên hoặc di chuyển hàm, sửa tên hoặc đường dẫn tương ứng trong file này. Chạy `npm run evidence` từ gốc repo để cập nhật số dòng của các liên kết dạng tên hàm kèm `#L` và [chỉ mục API](FUNCTION-EVIDENCE.md). Chạy `npm run evidence:check` để phát hiện đường dẫn bị thiếu, liên kết hàm sai định dạng hoặc lệch dòng. Lệnh này kiểm tra mã nguồn. Các lệnh chạy test và build nằm trong [README](../../README.md).

# MedKey · Hợp đồng KMDM đang chạy

**14/12/2026 · React, Express và MySQL 8 sau migration 024**

Khi báo cáo, nhóm có thể dùng [bảng bằng chứng từng API](FUNCTION-EVIDENCE.md) để đi từ hàm FE đến router, mã xử lý dữ liệu và bộ test. Tài liệu này mô tả dữ liệu thực tế của API. Định dạng chữ ký của mock được tách riêng bên dưới.

## 1. Máy dùng chung và khôi phục

| Tình huống | Hành vi cần thấy |
| --- | --- |
| Nhân viên chưa có khóa | Đăng nhập xong, chọn **Set up document access**. Xác thực lại và đặt cụm từ riêng dài 16–256 ký tự, khác mật khẩu hiện tại. Có thể hủy để dùng các chức năng không cần khóa rồi tiếp tục trong **Account & workstations**. |
| Đã có bản sao v2 | Chọn **Unlock document access**. Mật khẩu hiện tại xác thực với máy chủ. Cụm từ riêng được dùng trong trình duyệt để mở bản sao. Chỉ nhập mật khẩu đăng nhập sẽ không mở được tài liệu. |
| Đã có bản sao v1 | Đăng nhập bằng mật khẩu lúc tạo khóa vẫn tự mở được bản sao tương thích. Sau reset, dùng **Original password (before reset)** hoặc **Existing recovery passphrase** theo cách tạo bản sao cũ. Dùng **Set recovery passphrase** để chuyển sang v2 mà giữ nguyên cặp khóa. |
| Đăng xuất, đổi tài khoản hoặc ứng dụng nhận phản hồi phiên hết hiệu lực | Xóa tham chiếu đến khóa ký, giải mã và nguồn xoay khóa. Khi thay đổi đăng nhập hoặc đăng xuất, ứng dụng dùng BroadcastChannel báo cho các tab dùng chung cookie. Mock dùng phiên riêng theo tab. |
| Tải lại trang hoặc mở tab mới | Phiên đăng nhập có thể còn hiệu lực. Tab cần mở khóa lại. Sau khi giải mã thành công, màn hình đang xem được cập nhật. |
| Đang đổi khóa sau sự cố | **Restore previous key** mở bản sao cũ vào phạm vi `rotation-source`. Bản sao này có thể cần bí mật trước đó. Khi hoàn tất các đợt đổi khóa liên quan, client bỏ tham chiếu khóa nguồn. |

**Vị trí giữ khóa.** [Vault](../../src/services/vault.js) tạo khóa, trả lời thử thách và mở bản sao. [Bộ nhớ từng tab](../../src/crypto/keys/storage.js) chỉ nhận khóa riêng không cho phép xuất. [API client](../../src/api/client.js) tăng số phiên khi đổi trạng thái xác thực. Nếu phiên thay đổi trong lúc khôi phục, kết quả cũ bị loại trước khi đưa vào bộ nhớ. [AuthContext](../../src/auth/AuthContext.jsx) quản lý việc kết thúc phiên và thông báo giữa các tab.

**Chuyển từ phiên bản cũ.** Ứng dụng không đọc khóa riêng đã lưu trong IndexedDB để tự mở khóa. Sau khi xác minh được bản sao tương ứng, ứng dụng xóa các mục cũ của đúng người và mã khóa, gồm cả phạm vi xoay khóa. Nếu trình duyệt chặn dọn dẹp, ứng dụng ghi cảnh báo và thử lại vào lần mở khóa tới. Khóa chưa xác minh, tài khoản khác và thiết bị khác có thể vẫn còn dữ liệu cũ. Giữ lại trình duyệt cũ nếu nghi ngờ đó là bản duy nhất. Việc bỏ tham chiếu trong JavaScript không bảo đảm xóa vật lý bộ nhớ hay thu hồi tệp đã tải về.

**Phạm vi tương thích.** `User_Key.encrypted_backup` tiếp tục hỗ trợ v1 và v2. Không có chuyển đổi hàng loạt. Việc reset chỉ thay mật khẩu và thu hồi phiên. Nếu mất mọi bí mật khôi phục và nguồn khóa hợp lệ, admin không thể lấy lại bản rõ. Các đồng nghiệp giả được tạo tự động trong mock dùng bản sao mẫu v1 theo thông tin đăng nhập demo. Cơ chế này chỉ áp dụng cho dữ liệu thử.

## 2. Trường được ký và trường được kiểm tra trong MySQL

[Bộ ký FE](../../src/crypto/primitives/ecdsa.js) và [bộ xác minh BE](../../backend/src/kmdm/signature.js) dùng JSON chuẩn hóa, ECDSA P-256 với SHA-256 và chữ ký 64 byte dạng `r || s` mã hóa base64url. Đổi khóa, tải tệp và chính sách có giá trị `purpose` riêng.

| Thao tác | Nội dung chữ ký | Căn cứ |
| --- | --- | --- |
| Tạo hồ sơ | `INITIAL_FOLDER_POLICY`, `folder` gồm `folderId, name, patientRef, treatmentReference`, `ownerId`, `policyVersion = 1` và `members` gồm đúng Owner. | [verify-folder-policy](../../backend/src/kmdm/verify-folder-policy.js) |
| Thay đổi thành viên | `FOLDER_MEMBERSHIP_CHANGE`, `signingKeyId` của Owner và toàn bộ `context` gồm `contextId, folderId, ownerId, action, target, expectedPolicyVersion, nonce, expiresAt, proposedPolicy`. Danh sách đề xuất gồm các cặp `userId, role`. Thêm người dùng `target.userId`. Đổi quyền hoặc thu hồi dùng `target.membershipId`. | [folder-membership-changes](../../backend/src/kmdm/folder-membership-changes.js) và [Folder_Policy_Context](../../backend/src/folders/mysql-folder-repository.js) |
| Tải tài liệu hoặc phiên bản mới | `DOCUMENT_VERSION_UPLOAD` cùng các trường manifest phía dưới. Mỗi người nhận được ký bằng `userId, keyId, wrappedDekSha256`. | [verify-document-manifest](../../backend/src/kmdm/verify-document-manifest.js) |
| Chuẩn bị bản mã thay thế | `DOCUMENT_ROTATION_RESULT` cùng các trường manifest, thêm `generation, sourceRevisionId, sourceManifestSha256`. Giữ nguyên `authorRecordSha256`. | [rotation](../../src/services/rotation.js) |
| Owner duyệt đổi khóa | `DOCUMENT_ROTATION_COMMIT`, `rotationId, generation, folderId, policyVersion, actorUserId, signerKeyId` và `results` gồm `itemId, revisionId, manifestSha256`. | [mysql-rotation-repository](../../backend/src/kmdm/rotations/mysql-rotation-repository.js) |
| Đổi cụm từ khôi phục | `medkey/reprotect-backups/v1`, `userId` và hai mục `keyId, previousSha256, nextSha256` sắp theo mã khóa. | [key-backup](../../backend/src/kmdm/registry/key-backup.js) |

**Chứng chỉ ký của Owner.** Khi thêm hoặc đổi quyền, gửi `signingKeyId` trong JSON. Khi thu hồi, gửi qua `X-Signing-Key-Id`. Trong chế độ `session`, [bộ xác minh](../../backend/src/kmdm/verify-folder-policy.js) kiểm tra chứng chỉ X.509 của khóa SIGN đang hoạt động, định danh Owner và chữ ký trên ngữ cảnh. Chính sách cũ thiếu `signingKeyId` vẫn đọc được. Xem [cách cấp và vô hiệu hóa chứng chỉ](../../backend/README.md#cấp-chứng-chỉ-ký-cho-tài-khoản-demo).

**Manifest được ký** gồm `purpose, contextId, folderId, documentId, versionId, revisionId, versionNumber, baseVersionId, policyVersion, actorUserId, signerKeyId, aead, ciphertextSha256, ciphertextSize, authorRecordSha256, recipients`. Trường `aead` chứa `alg` và `nonce`. Bản ghi tác giả nằm trong tệp mã hóa, gồm các mã tài liệu, phiên bản, tác giả, khóa ký, phiên bản chính sách và hash nội dung, metadata. FE ký bản ghi với `author-record/v1`.

**Điểm khác so với đề xuất ngày 10/11.** Express kiểm tra phiên bản chính sách. API chưa áp dụng chuỗi `previousPolicyHash` hoặc trường `keyRegistryRevision` trong manifest. `membershipId` xác định một lần tham gia hồ sơ. KMDM lưu giá trị đó cùng `userId, keyId, fingerprint` trong `Upload_Context.recipients`. Khi ghi, [repository](../../backend/src/documents/mysql-document-repository.js) đọc lại danh sách hiện tại và [so khớp](../../backend/src/kmdm/folder-recipients.js) theo thứ tự người nhận, mã người dùng, lần tham gia và mã khóa. Người vừa bị thu hồi rồi được thêm lại có lần tham gia mới, nên ngữ cảnh cũ hết hiệu lực. [Bộ phân phối](../../backend/src/kmdm/dek-envelopes.js) lấy mã lần tham gia từ ngữ cảnh đã xác minh để lưu vào `DEK_Envelope` và kiểm tra lại khi đọc.

**Dữ liệu gắn với bản mã.** FE tạo AAD từ JSON chuẩn hóa gồm `purpose = DOCUMENT_VERSION_UPLOAD` và `folderId, documentId, versionId, revisionId`. Nhãn RSA-OAEP dùng JSON chuẩn hóa gồm `purpose = DEK_ENVELOPE`, cùng bốn mã trên và `recipientKeyId`. Bản bọc gửi lên gồm `userId, keyId, wrappedDek`. Hash được tính trên 384 byte sau giải mã base64url.

## 3. Mock và API thật

[Mock](../../src/api/mock.js) dùng `membershipId, recipientEncryptionKeyId, envelopeHash` trong chữ ký và [kiểm tra hash cả bản bọc](../../src/crypto/mock/envelope.js). API thật dùng định dạng ở mục 2. Hai định dạng không thể dùng thay nhau. Các quy tắc nghiệp vụ đã đối chiếu gồm những trường hợp sau.

| Ca kiểm tra | Kết quả yêu cầu |
| --- | --- |
| Đề nghị phiên bản mới cho tài liệu của thư mục khác | `404 DOCUMENT_NOT_FOUND`, không cấp ngữ cảnh |
| Phiên bản gốc cũ | `409 VERSION_CONFLICT` |
| Gửi ngữ cảnh sang tài liệu khác hoặc thao tác khác | `409 CONTEXT_NOT_FOUND` |
| Trùng hoặc thiếu người nhận, tráo khóa hoặc bản bọc | `422 RECIPIENTS_MISMATCH`. Yêu cầu sai không ghi bản mã và không tiêu thụ ngữ cảnh hợp lệ. |
| Bản bọc hợp lệ đủ mỗi người một lần | Tải lên thành công, người có quyền giải mã được và Owner có thể duyệt xoay khóa. |

## 4. Kết quả ngày 14/12/2026

| Môi trường | Kết quả quan sát |
| --- | --- |
| Mã nguồn sau tích hợp X.509 | Build API thật và mock đều đạt. 149 kiểm thử backend, 7 kiểm thử WebCrypto, 180 bước kiểm thử ứng dụng với mock và 3 kiểm thử tích hợp Express đều đạt. |
| MySQL 8 thử nghiệm tách riêng | Hai lệnh `smoke:kmdm` và `smoke:documents` đạt. Thử chứng chỉ thiếu, hợp lệ và bị vô hiệu, 3 vai trò, từ chối lượt xoay khóa, chặn yêu cầu duyệt cũ, cấp lại bản bọc, chặn tải sai thư mục và bản bọc sai. Sau khi từ chối bản bọc, cùng ngữ cảnh vẫn dùng được cho yêu cầu hợp lệ. |
| Chrome và tài khoản thử nghiệm v2 | Chặn xác nhận không khớp, tạo cặp khóa, tải lại để khóa tab, từ chối cụm từ sai, mở được bằng cụm từ đúng, đăng xuất ở tab thứ hai đưa tab đầu về trang đăng nhập. Đăng nhập lại yêu cầu cụm từ riêng. Không có cơ sở dữ liệu chứa khóa trong hồ sơ trình duyệt mới. |
| [Bản local](http://127.0.0.1:4180) và tài khoản cũ v1 | Owner và Viewer thấy `Verified` trên `MedKey-demo.png`. Hai tệp tải về trùng từng byte với tệp nguồn trước cập nhật. Viewer thấy một ghi chú và một thông báo chưa đọc. Tải phiên bản, chỉnh sửa, xóa và thêm ghi chú đều bị khóa với Viewer. |
| Bảo toàn dữ liệu demo | Đã kiểm tra bản sao SQL và kho tệp trước cập nhật. Giá trị băm tổng hợp của 13 bảng, các bản bọc còn hiệu lực và nội dung tệp mã hóa giống nhau trước và sau khi triển khai, kể cả sau khi thử qua UI. Tệp tài khoản mẫu không đổi. Phiên đăng nhập và nhật ký hoạt động nằm ngoài phép so sánh này. |

Các bước trên không bao gồm kiểm thử từng API trên MySQL hoặc kiểm thử môi trường cloud.

## Cách kiểm tra lại

- `npm run evidence:check` đối chiếu khai báo FE với đường dẫn router, bảng trong migration và đường dẫn bộ test. [Chỉ mục](FUNCTION-EVIDENCE.md) đánh dấu riêng hai API phiên khóa chưa thấy màn hình gọi trực tiếp.
- `npm test` chạy WebCrypto, kịch bản mock và tích hợp Express. Xem [vòng đời khóa theo tab](../../test-e2e/session-keys.mjs), [reset và khôi phục](../../test-e2e/password-recovery.mjs), [kiểm tra người nhận](../../test-e2e/recipient-contract.mjs) và [đối chiếu chữ ký FE với BE](../../test-fe-be/integration.test.mjs).
- `npm --prefix backend test` kiểm tra [nội dung chữ ký và lần tham gia](../../backend/test/kmdm-contract.test.js), [các trường manifest](../../backend/test/document-manifest.test.js) và các luồng backend khác.
- Trên MySQL thử nghiệm riêng đã migrate, `NODE_ENV=test`, tên DB kết thúc bằng `_test` và thư mục tệp riêng, chạy `npm --prefix backend run smoke:kmdm` rồi `npm --prefix backend run smoke:documents`. Các lệnh tạo dữ liệu. [Kịch bản KMDM](../../backend/scripts/smoke-kmdm.cjs) kiểm tra quyền, từ chối bản mã, duyệt lại và dọn bản cũ. [Kịch bản tài liệu](../../backend/scripts/smoke-documents.cjs) kiểm tra sai thư mục, trùng người nhận, tráo khóa, giải mã, phiên bản và đổi thành viên.

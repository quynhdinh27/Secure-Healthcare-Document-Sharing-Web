# Khóa AES đã mã hóa lưu ở đâu?

**Quyết định ngày 27/12/2026: lưu trong MySQL, ở bảng `DEK_Envelope`.** S3 chỉ lưu tệp đã mã hóa. Code đã làm đúng như vậy. Câu chữ trong bản Word của Project Proposal đã được sửa cùng ngày.

## Phần bị lệch

Các tài liệu đều thống nhất tệp mã hóa nằm trên S3. Chúng chỉ khác nhau ở khóa AES đã mã hóa. Hai dòng Project Proposal dưới đây trích từ bản trước khi sửa.

| Nguồn | Nguyên văn | Nơi lưu khóa |
| --- | --- | --- |
| Project Proposal, mục 4.1, Option 1 | "Cloud storage: stores encrypted files (and encrypted AES keys)" | S3 |
| Project Proposal, mục 5.3 | "Amazon S3: Stores the encrypted files, encrypted AES keys, and SHA-256 hashes." | S3 |
| Prototype (bản 1), mục 6 | "The encrypted AES key is stored in the MySQL database together with the document metadata." | MySQL |
| System Design | "Backend stores ciphertext in private object storage and metadata/envelopes in MySQL" | MySQL |
| Code | [`DEK_Envelope.wrapped_dek`](../../backend/migrations/013_create_dek_envelope.sql) | MySQL |

## Vì sao chọn MySQL

| Tiêu chí | MySQL (đã chọn) | S3 |
| --- | --- | --- |
| Tải tài liệu lên | Khóa của mọi người nhận và thông tin phiên bản được [ghi trong cùng một giao dịch](../../backend/src/documents/mysql-document-repository.js). Lỗi ở bước nào thì hủy tất cả. | Khóa và thông tin phiên bản nằm ở hai hệ thống, có thể chỉ ghi được một nửa. |
| Gỡ thành viên | Khi đổi khóa xong, [khóa cũ bị xóa cùng lúc](../../backend/src/kmdm/rotations/retire-revision.js) với việc chuyển sang bản mã mới. | Phải xóa thêm nhiều tệp khóa và xử lý trường hợp xóa sót. |
| Mỗi người chỉ nhận khóa của mình | [Truy vấn](../../backend/src/kmdm/dek-envelopes.js) đối chiếu khóa với người dùng và lần tham gia hồ sơ hiện tại. Khóa ngoại chặn dữ liệu mồ côi. | Backend phải tự đối chiếu tên tệp với quyền trong MySQL. |
| Mức bảo mật của khóa | Khóa đã được bọc bằng khóa công khai của người nhận. Máy chủ không mở được. | Tương đương. |

Điểm cần lưu ý: khôi phục tài liệu cần cả tệp trên S3 và bản sao lưu MySQL. Mất toàn bộ khóa trong MySQL thì tệp trên S3 không giải mã được. Khóa đã xóa khỏi MySQL vẫn còn trong các bản sao lưu cho đến khi bản đó hết hạn.

## Đã sửa trong Project Proposal

Mục 4.1, Option 1:

> Database: stores users' information, public keys, file metadata, sharing permissions, and encrypted AES keys.
>
> Cloud storage: stores encrypted files.

Mục 5.3:

> Amazon S3: Stores the encrypted files and their SHA-256 hashes. Encrypted AES keys are stored in the MySQL database on EC2. Plaintext files are not stored on S3.

Mục 5.2.3 giữ các bảng so sánh và kết luận AES + ElGamal, thêm một câu về sản phẩm:

> In the implementation, RSA-OAEP is used instead of ElGamal because it is supported directly by the Web Crypto API in browsers.

Mục 5.3 cũng được bổ sung sơ đồ, các bước triển khai lên AWS, bảo mật, sao lưu, kết quả kiểm thử và giới hạn hiện tại.

## Điểm còn khác giữa Prototype (bản 1) và sản phẩm

Hai điểm này đã được chốt trong tài liệu thiết kế sau đó, nhưng Prototype chưa được sửa. Nên cập nhật hoặc nêu rõ khi trình bày.

| Chủ đề | Prototype (bản 1) | Sản phẩm | Tài liệu đã chốt |
| --- | --- | --- | --- |
| Bọc khóa AES | ElGamal | RSA-OAEP-3072 với SHA-256 | System Design: "ElGamal is not used in this version." |
| Phạm vi chia sẻ | Quyền theo từng tài liệu | Vai trò Owner, Editor, Viewer theo hồ sơ | BRD, BO-02: "folder-level roles" |

## Trả lời ngắn khi được hỏi

"Proposal ban đầu dự kiến đặt khóa đã mã hóa cùng tệp trên S3. Khi thiết kế chi tiết, nhóm chuyển khóa sang MySQL để thêm, gỡ thành viên và đổi khóa trong một giao dịch. Tệp trên S3 vẫn là bản mã, và máy chủ không mở được khóa."

# Chạy MedKey trên máy cá nhân

Bản cập nhật ngày 14/12/2026 mở tại [http://127.0.0.1:4180](http://127.0.0.1:4180). Chỉ máy này truy cập được. Dữ liệu mẫu, khóa và tệp của bản chạy thử tách khỏi môi trường phát triển. Không có tài nguyên cloud nào được tạo.

## Mở bản demo

1. Mở [trang đăng nhập](http://127.0.0.1:4180/login) bằng Chrome trên máy đã triển khai. Địa chỉ `localhost:4180` sẽ chuyển về `127.0.0.1:4180` để trình duyệt dùng cùng nguồn cho cookie phiên.
2. Tra mật khẩu ban đầu trong `~/.local/share/medkey/local/accounts.txt`. Tệp này chứa mật khẩu đọc được, chỉ dành cho chủ tài khoản Linux. Giữ riêng và tránh đưa tệp lên Git hoặc chụp trong lúc trình bày.
3. Trên máy đã kiểm thử, đăng nhập bằng `doctor.cardio1@hospital.local` để mở thư mục **MedKey · Kiểm tra lưu trữ** với quyền Owner. Thử lại với `doctor.cardio2@hospital.local` để xem quyền Viewer trên cùng tài liệu **MedKey-demo.png**. Có thể dùng `admin1@hospital.local` để xem trang quản trị.
4. Với tài khoản chưa có khóa, chọn **Set up document access** và lưu cụm từ riêng trong trình quản lý mật khẩu. Mỗi tab cần mở khóa riêng. Sau khi tải lại trang, nhập lại thông tin theo [hướng dẫn khôi phục](KMDM-CONTRACT.md). Các tài khoản đã có bản sao v1 vẫn dùng được cách đăng nhập cũ.

Khi triển khai mới, chương trình chỉ tạo 5 khoa và 16 tài khoản mẫu nếu cả bảng `User` và `Department` đều trống. Mỗi tài khoản có mật khẩu ngẫu nhiên riêng. Tệp trên liệt kê các tài khoản đang hoạt động lúc khởi tạo. Thư mục và tệp minh họa được tạo qua giao diện khi kiểm thử trên máy này.

## Vận hành

Các lệnh chạy từ thư mục gốc dự án trên Linux. Cần Node.js 24 trong PATH của terminal và systemd người dùng, npm, Docker có Compose v2, Bash, OpenSSL, curl, flock, tar và gzip. Cần truy cập được các gói npm và image `mysql:8.0` hoặc đã tải chúng về máy. Hai cổng `4180` và `33306` dành riêng cho bản này.

| Mục đích | Lệnh |
| --- | --- |
| Cài lần đầu hoặc cập nhật từ mã nguồn đang có | `npm run deploy:local` |
| Kiểm tra giao diện, API, phiên ẩn danh và CSRF | `npm run check:local` |
| Xem nhật ký gần nhất | `journalctl --user -u medkey-local.service -n 40 --no-pager` |
| Xem MySQL | `bash deploy/local-db.sh ps` |
| Sao lưu trước khi cập nhật | `npm run backup:local` |
| Tạm dừng web rồi dừng database demo | `systemctl --user stop medkey-local.service && bash deploy/local-db.sh stop mysql` |
| Mở lại bản đã cài | `bash deploy/local-db.sh up -d --wait --wait-timeout 130 && systemctl --user start medkey-local.service` |

[Script triển khai](../../deploy/local.sh) tạo bản build từ các tệp hiện có, kể cả tệp chưa commit. Script cài gói theo lockfile, bỏ qua `.env` của dự án, tắt mock, đóng gói cả `shared/kmdm` rồi áp dụng các migration còn thiếu. Nó chuyển liên kết `current` sang bản mới và kiểm tra bằng [smoke test](../../deploy/smoke.mjs). Nếu kiểm tra thất bại sau khi chuyển, script thử quay lại bản ứng dụng trước đó. **Thay đổi SQL đã áp dụng vẫn còn.** Sao lưu trước khi đổi schema.

Web chạy bằng [systemd người dùng](../../deploy/medkey-local.service) và tự khởi động khi đăng nhập. MySQL dùng `restart: unless-stopped`. Để tắt tự khởi động web, dùng `systemctl --user disable --now medkey-local.service`. Lần chạy `deploy:local` thành công tiếp theo sẽ bật lại. Dừng MySQL bằng lệnh `stop` để giữ volume.

## Chứng chỉ cho thao tác thành viên

Từ bản tích hợp X.509, `AUTH_MODE=session` yêu cầu chứng chỉ của Owner khi thêm, đổi quyền hoặc thu hồi thành viên. `/health/ready` chỉ xác nhận hạ tầng, chưa kiểm tra quyền ký của từng người dùng.

1. Sao lưu trước khi cập nhật. Bộ chạy dùng tên đầy đủ trong `schema_migrations`. Bản tích hợp có 26 tệp, gồm cả `023_add_signing_certificates.sql` và `023_complete_devices_compromise_and_sessions.sql`. Máy đã có 024 vẫn cần chạy migration chứng chỉ nếu thiếu.
2. Tạo `~/.local/share/medkey/local/signing-ca.env` với dòng `KMDM_CA_CERT_PATH=/duong/dan/tuyet/doi/ca-cong-khai.pem`. Thay đường dẫn bằng tệp PEM công khai mà dịch vụ đọc được. Giữ khóa riêng CA tại máy cấp. Script triển khai ghi lại `app.env`, nên cấu hình CA nằm ở tệp riêng.
3. Sau khi Owner đăng ký khóa, thực hiện [quy trình cấp chứng chỉ](../../backend/README.md#cấp-chứng-chỉ-ký-cho-tài-khoản-demo) cho đúng khóa SIGN. Với bản local, chạy CLI từ source của bản tương ứng, nạp cả `app.env` và `signing-ca.env` của dịch vụ vào môi trường CLI trước khi chạy để trỏ đúng database `medkey_local`. Tránh dùng nhầm `backend/.env` của môi trường phát triển.
4. Khởi động lại bằng `systemctl --user restart medkey-local.service` khi đổi cấu hình CA. Kiểm tra thêm thành viên bằng Owner trên hồ sơ thử. Nếu chưa cấu hình CA, thay đổi thành viên trả `503 SIGNING_CA_UNAVAILABLE`. Chứng chỉ thiếu hoặc bị vô hiệu trả `422`.

## Luồng dữ liệu và cách kiểm tra

- Khi phát triển, [Vite](../../vite.config.js) chuyển tiếp yêu cầu đến Express. Khi triển khai, [Express trên cổng 4180](../../backend/src/local-release.js) phục vụ trực tiếp bản React đã build, API và đường dẫn mở thẳng vào thư mục. Cookie phiên của bản demo có tên riêng. KMDM vẫn chạy trong backend và dùng chung bảng quyền với frontend.
- [MySQL riêng](../../deploy/mysql.local.yaml) lắng nghe tại `127.0.0.1:33306`, dùng schema `medkey_local` và volume `medkey-local_mysql-data`. Database phát triển ở cổng `3306`. Các tệp đã mã hóa nằm trong `~/.local/share/medkey/local/objects`, bên ngoài thư mục phục vụ web và các bản build.
- [Liveness](http://127.0.0.1:4180/health/live) cho biết API có phản hồi. [Readiness](http://127.0.0.1:4180/health/ready) kiểm tra kết nối MySQL, tên migration trong `schema_migrations` và việc tạo, ghi, xóa tệp thử trong kho lưu trữ. Nếu nhận `503`, kiểm tra container, nhật ký dịch vụ và quyền ghi thư mục `objects`.
- [Lệnh sao lưu](../../deploy/backup-local.sh) tạm dừng dịch vụ web của bản demo để lấy SQL và tệp cùng thời điểm, rồi mở lại nếu dịch vụ đang chạy. Thư mục `~/.local/share/medkey/local/backups/` chứa từng bộ `database.sql.gz`, `objects.tar.gz` và `SHA256SUMS`. Chạy `sha256sum -c SHA256SUMS` trong thư mục của bộ sao lưu để đối chiếu. Giữ riêng các tệp cấu hình, mật khẩu và thông tin khôi phục khóa. Bản sao lưu này không bao gồm các tệp `.env`, `accounts.txt` hay dữ liệu trình duyệt.

## Kết quả kiểm thử ngày 13/12/2026

| Tình huống | Kết quả quan sát |
| --- | --- |
| Build với Node.js 24.14.0 và MySQL 8.0.46 | Đủ 25 migration từ 000 đến 024. Mở trực tiếp liên kết tài liệu thành công. API không tồn tại trả JSON 404. |
| Owner tải tệp, chia sẻ và thêm ghi chú | Viewer thấy hai thông báo, đọc được ghi chú và tải tệp. Các nút tải phiên bản, sửa, xóa và thêm ghi chú bị khóa với Viewer. |
| Dừng MySQL và khởi động lại cả hai dịch vụ | Khi MySQL dừng, liveness trả 200 và readiness trả 503. Sau khi mở lại, tệp tải về trùng từng byte với bản gốc. |
| Triển khai lại và đăng nhập ở trình duyệt mới | Không áp dụng lại migration. Mật khẩu mẫu và các tệp mã hóa giữ nguyên. Viewer vẫn đọc được tệp đã xác minh. Admin mở được danh sách tài khoản. |
| Khôi phục thử vào MySQL tạm biệt lập | Đối chiếu khớp 10 bảng và toàn bộ thư mục tệp mã hóa với dữ liệu trước khi triển khai lại. |
| Bộ kiểm thử dự án | `npm --prefix backend test` đạt 139 bài. `npm test` đạt 7 bài mã hóa, 163 trường hợp E2E của bộ test và 3 bài tích hợp. |

Mười bảng đối chiếu gồm `User`, `Department`, `User_Key`, `Folder_Membership`, `Document`, `Document_Note`, `User_Notification`, `DEK_Envelope`, `Crypto_Revision` và `schema_migrations`. Phép thử phục hồi dùng database tạm trống và giải nén tệp ở thư mục riêng.

## Những điểm cần xử lý khi chuyển lên cloud

| Hạng mục | Trên máy này | Việc cần làm trước khi mở cho nhóm |
| --- | --- | --- |
| Đóng gói | Docker gặp lỗi DNS khi tải image Node. Chuyển tiếp cổng Docker cho MySQL cũng bị ngắt nên dùng Node trên Linux và MySQL trong container với `network_mode: host` giới hạn ở loopback. | Kiểm tra lại trên máy đích với mạng riêng giữa API và database. Đóng gói đủ frontend, backend, migration và `shared/kmdm` từ phiên bản mã nguồn nhóm đã chốt. |
| Địa chỉ và phiên | Máy chủ chỉ nhận địa chỉ local đã định. | Dùng tên miền HTTPS, cấu hình host, origin và cookie tương ứng. Kiểm thử lại đăng nhập, khôi phục khóa trên origin mới, chia sẻ và tải tệp. |
| Lưu trữ | Bản này dùng `STORAGE_DRIVER=local`. Database, tệp và bản sao lưu cùng nằm trên máy này. | Dùng `STORAGE_DRIVER=s3` cho tệp như [bản AWS](../../infra/aws/README.md#lưu-trữ-theo-proposal). Tách MySQL khỏi vòng đời ứng dụng. Sao lưu độc lập ngoài máy, diễn tập khôi phục và theo dõi dung lượng. |
| Vận hành | Web phụ thuộc phiên người dùng và Docker trên máy. Bản sao lưu được tạo theo yêu cầu. | Quản lý bí mật và tài khoản riêng cho môi trường đích, giám sát dịch vụ, lên lịch sao lưu và thử phương án quay lui khi migration lỗi. |

Các kết quả trên chỉ xác nhận môi trường thử với dữ liệu mẫu. Bản công khai trên AWS và kết quả thử nhiều người dùng cùng lúc nằm ở [hướng dẫn vận hành AWS](../../infra/aws/README.md).

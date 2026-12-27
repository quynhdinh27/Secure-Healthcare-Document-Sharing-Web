# Vận hành MedKey trên AWS Mumbai

Đây là môi trường demo cho dữ liệu giả lập. Trình duyệt kết nối HTTPS với Nginx trên Elastic IP. Nginx phục vụ React và chuyển tiếp `/api`, `/health` tới Node.js trên `127.0.0.1:3000`. API dùng socket MySQL trên cùng máy. MySQL nằm trên ổ gốc EBS mã hóa. Tệp đã mã hóa từ trình duyệt nằm trong bucket S3 riêng tư. Nếu EC2 gặp sự cố, demo có thể gián đoạn nhưng tệp trên S3 vẫn còn.

## Lưu trữ theo proposal

| Yêu cầu | Cách thực hiện |
| --- | --- |
| S3 lưu ciphertext, MySQL trên EC2 lưu metadata và khóa đã bọc | Trình duyệt mã hóa bằng AES-256-GCM trước khi gửi. API ghi ciphertext vào bucket `documents`. `DEK_Envelope` và metadata ở MySQL. |
| Bucket riêng tư, truy cập qua backend | Chặn mọi truy cập public. Chỉ API đọc và ghi tệp, sau khi kiểm tra phiên đăng nhập và quyền trong hồ sơ. Trình duyệt không gọi thẳng S3. |
| Không phụ thuộc AWS KMS | Khóa do ứng dụng quản lý. S3 chỉ mã hóa thêm ở lớp lưu trữ bằng SSE-S3 (AES256). |
| Kiểm tra toàn vẹn bằng SHA-256 | API gửi SHA-256 kèm tệp. S3 từ chối nếu nội dung khác và giữ mã băm cùng tệp. |
| Tải lại tài liệu và khôi phục database | Tệp đã xóa còn khôi phục được 7 ngày. Bản sao lưu MySQL hằng đêm được gửi lên bucket `backups` và giữ 30 ngày. |

[document-storage.tf](document-storage.tf) quản lý hai bucket và quyền của EC2. EC2 dùng thông tin xác thực tạm thời từ IAM role nên không lưu access key. Role này đọc, ghi và xóa được tệp trong `documents`, nhưng không xóa được phiên bản cũ. Với `backups`, role chỉ thêm được bản mới, không đọc hay xóa được.

## Kiểm tra môi trường đang chạy

Dùng Bash từ **thư mục gốc repo** với Terraform từ 1.10 đến dưới 2.0, AWS CLI v2 và Node.js 24. Profile `medkey` phải thuộc tài khoản AWS của **project**. Khi phiên hết hạn, chạy `aws login --profile medkey`.

```bash
export AWS_PROFILE=medkey AWS_REGION=ap-south-1
aws sts get-caller-identity --query Account --output text
terraform -chdir=infra/aws init -backend-config=medkey.backend.hcl
terraform -chdir=infra/aws validate
terraform -chdir=infra/aws plan
terraform -chdir=infra/aws output
url=$(terraform -chdir=infra/aws output -raw url)
node deploy/smoke.mjs "$url"
```

Mở `<url>/login`. Nhân viên mở **Account → Restore document access**, nhập lại mật khẩu đăng nhập và cụm từ khôi phục của chính tài khoản, rồi chọn **Restore access**. Giữ nguyên tab và vào **Folders → MedKey Demo**. Tài khoản Admin quản lý người dùng. Khóa được mở trong từng tab, cần khôi phục lại sau khi tải lại trang.

## Bật hoặc tắt EC2

1. Trong `infra/aws/terraform.tfvars` ở máy vận hành, đặt `power_state = "stopped"` để dừng hoặc `power_state = "running"` để bật. Lưu thay đổi để lần apply sau giữ đúng trạng thái.
2. Chạy `terraform -chdir=infra/aws plan -out=power.tfplan`. Khi chuyển trạng thái, chỉ `aws_ec2_instance_state.power` được thay đổi tại chỗ. Nếu thấy thay thế hay xóa tài nguyên, dừng lại và kiểm tra tài khoản, state và biến đầu vào.
3. Chạy `terraform -chdir=infra/aws apply power.tfplan` sau khi xem kế hoạch. Khi bật lại, đợi MySQL, API và Nginx sẵn sàng rồi chạy lại smoke test ở trên.

**Dừng EC2 giữ lại IP và ổ đĩa.** Đừng dùng `terraform destroy` để tắt máy. EC2 bật chống chấm dứt (`disable_api_termination`) và ổ gốc được giữ lại nếu máy bị chấm dứt (`delete_on_termination = false`). Khi chủ động bỏ hẳn môi trường, cần tự xóa ổ này để không bị tính tiền tiếp.

Ước tính cho 730 giờ/tháng theo [bảng giá EC2 và EBS Mumbai](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonEC2/current/ap-south-1/index.csv) và [giá IPv4 công cộng](https://aws.amazon.com/vpc/pricing/) ngày 28/12/2026, trước credit, thuế, S3 và lưu lượng phát sinh.

| Tài nguyên | Chạy cả tháng | Dừng cả tháng |
| --- | ---: | ---: |
| EC2 Linux c7i-flex.large, 2 vCPU và 4 GB RAM | 61,90 USD | 0 USD |
| EBS gp3 20 GiB | 1,82 USD | 1,82 USD |
| Elastic IP | 3,65 USD | 3,65 USD |
| Tổng theo đơn giá chưa làm tròn | **67,37 USD** | **5,47 USD** |

**Hết credit thì tài khoản đóng.** Theo [AWS](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html), Free Plan kết thúc khi hết credit hoặc sau 6 tháng, tùy mốc nào đến trước. Khi đó tài khoản tự đóng và mất quyền truy cập dữ liệu, trừ khi nâng lên Paid Plan trong 90 ngày. Với 120 USD credit, máy này chạy liên tục được khoảng 54 ngày. Tắt máy khi không dùng để kéo dài.

Từ 27/12/2026 trở về trước máy là `t3.small` (2 GB RAM, tổng 21,83 USD/tháng). Muốn đổi loại máy, sửa `instance_type` trong [main.tf](main.tf), xem plan rồi apply. Kế hoạch phải là cập nhật tại chỗ. IP và ổ đĩa giữ nguyên, trang web ngắt khoảng nửa phút. Free Plan chỉ cho dùng các loại máy trong `aws ec2 describe-instance-types --filters Name=free-tier-eligible,Values=true`.

Chủ tài khoản theo dõi số dư và hạn credit trong Billing. Cấu hình này không tự nâng gói AWS.

## Phạm vi Terraform và trạng thái dùng chung

- [main.tf](main.tf) quản lý EC2, ổ gốc, SSH public key, security group, Elastic IP, liên kết IP và [trạng thái nguồn](https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/ec2_instance_state). Subnet có sẵn được đọc qua data source. Cổng 80 phục vụ ACME và chuyển hướng sang HTTPS. Cổng 443 mở cho demo. SSH giới hạn một IPv4 `/32`.
- [state-storage.tf](state-storage.tf) quản lý bucket S3 riêng, bật versioning, mã hóa AES256 và chặn public. [backend.tf](backend.tf) dùng khóa ghi S3 với state `medkey/mumbai/terraform.tfstate`. Bucket này chỉ chứa Terraform state và khóa.
- Khi chuyển máy, nhận riêng hai tệp `infra/aws/terraform.tfvars` và `infra/aws/medkey.backend.hcl` từ người quản lý. Tệp đầu chứa `project_account_id`, `subnet_id`, `ami_id`, `ssh_public_key`, `ssh_cidr` và `power_state`. Tệp sau chỉ định `bucket = "medkey-tfstate-<project-account-id>-ap-south-1"`. Giữ nguyên backend đang dùng. Bộ lệnh trên giả định bucket đã được tạo và state đã được chuyển lên S3.
- Nếu mạng của người vận hành thay đổi, cập nhật `ssh_cidr` sang địa chỉ công cộng mới kèm `/32`, xem plan và chỉ áp dụng thay đổi rule SSH dự kiến. Thay `ssh_public_key` trong tfvars không đổi `authorized_keys` trên máy hiện có. Giữ khóa SSH riêng, khóa riêng CA, mật khẩu, tệp plan và state ngoài Git.

## Tự phục hồi, cập nhật và giới hạn truy cập

- **Máy treo.** [monitoring.tf](monitoring.tf) khởi động lại EC2 khi kiểm tra hệ điều hành lỗi 3 phút liên tiếp. Máy đang dừng không bị bật lại.
- **Bản vá bảo mật.** Ubuntu tự cài hằng ngày. Khi bản vá cần khởi động lại, máy tự làm lúc 02:30 giờ Việt Nam theo [cấu hình này](../../deploy/aws/apt-auto-reboot.conf). Trang web ngắt khoảng một phút.
- **Cảnh báo.** Khi máy treo hoặc 26 giờ không có bản sao lưu mới trên S3, [monitoring.tf](monitoring.tf) gửi tin vào SNS topic `medkey-demo-mumbai-alerts`. Budget `medkey-monthly` báo khi chi phí tháng, tính trước credit, được dự báo hoặc đã vượt 75 USD. Người nhận nằm ở `alert_emails = ["..."]` trong `terraform.tfvars`, không đưa vào Git. Sau khi apply, mỗi người phải bấm link xác nhận AWS gửi tới email. Danh sách trống thì không ai nhận được cảnh báo.
- **Dùng chung wifi.** Nginx giới hạn theo địa chỉ IP công cộng, nên cả lớp dùng chung một mức. Mức trong [nginx.conf.in](../../deploy/aws/nginx.conf.in) đã thử với 40 người đăng nhập và mở tài liệu trong 10 giây. Việc đoán mật khẩu được chặn riêng theo từng tài khoản trong API.
- **Bộ nhớ.** Mỗi lượt tải lên hoặc tải xuống giữ cả tệp trong RAM. API [chỉ chạy 12 lượt một lúc](../../backend/src/transfer-gate.js), các lượt sau xếp hàng. Trên máy thử, 40 lượt tải tệp 25 MB cùng lúc dùng cao nhất khoảng 470 MB RAM, so với 1.090 MB khi chưa có giới hạn. [Dịch vụ](../../deploy/aws/medkey.service) cũng bị giới hạn 2 GB để không kéo MySQL dừng theo.
- **SSH.** Chỉ tài khoản `ubuntu` đăng nhập được bằng khóa, theo [cấu hình này](../../deploy/aws/sshd-medkey.conf). Tài khoản root bị chặn.

## Sao lưu và cập nhật ứng dụng

Các lệnh sau dành cho máy vận hành Linux có khóa SSH và `known_hosts` đã xác minh. Biến `ops` trỏ tới thư mục riêng có `sshkey`, `known_hosts` và `MedKey-login.txt`. Đặt thủ công biến này nếu máy có nhiều thư mục triển khai.

```bash
umask 077
ops=$(find "$HOME/.local/share/medkey" -maxdepth 1 -type d -name 'aws-mumbai.*')
test -f "$ops/sshkey" && test -s "$ops/known_hosts"
ip=${url#https://}
ssh_opts=(-i "$ops/sshkey" -o IdentitiesOnly=yes -o "UserKnownHostsFile=$ops/known_hosts" -o StrictHostKeyChecking=yes -o BatchMode=yes)
ssh "${ssh_opts[@]}" "ubuntu@$ip" 'systemctl is-active nginx mysql medkey medkey-tls.timer'
```

[Sao lưu](../../deploy/aws/backup.sh) lấy bản SQL nhất quán trong khi API vẫn chạy. Lệnh dưới đây lưu thêm một bản tệp mã hóa từ S3 về máy vận hành.

```bash
(
  set -euo pipefail
  mkdir -p "$ops/backups"
  dest=$(mktemp -d "$ops/backups/$(date -u +%Y%m%dT%H%M%S).XXXXXXXX")
  ssh -T "${ssh_opts[@]}" "ubuntu@$ip" 'sudo -n bash -s' < deploy/aws/backup.sh |
    tar -xf - -C "$dest"
  (cd "$dest" && sha256sum -c SHA256SUMS)
  aws s3 sync --only-show-errors "s3://$(terraform -chdir=infra/aws output -raw documents_bucket)" "$dest/objects"
  echo "$dest"
)
```

EC2 cũng tự sao lưu MySQL lúc 02:00 giờ Việt Nam qua `medkey-backup.timer`. Bảy bản mới nhất nằm ở `/var/backups/medkey` và mỗi bản được [gửi lên S3](../../deploy/aws/upload-backup.cjs). Xem lần chạy gần nhất bằng `sudo journalctl -u medkey-backup -n 20`. S3 và EC2 cùng một tài khoản AWS, nên cần thêm bản sao ở ngoài.

[pull-backup.sh](../../deploy/aws/pull-backup.sh) tự lấy database và mọi tệp mã hóa về máy vận hành lúc 12:00 mỗi ngày, hoặc ngay khi mở máy nếu lỡ giờ. Bảy bản mới nhất nằm ở `$ops/daily`. Tệp không đổi được dùng chung giữa các bản nên không tốn thêm chỗ. Nếu 3 ngày liền không lấy được, máy hiện thông báo. Lỗi hay gặp là địa chỉ mạng đã đổi, khi đó cập nhật `ssh_cidr`.

```bash
bash deploy/aws/pull-backup.sh "$ops"             # lấy một bản ngay
bash deploy/aws/pull-backup.sh "$ops" --install   # bật lịch hằng ngày
systemctl --user list-timers medkey-pull-backup.timer
systemctl --user disable --now medkey-pull-backup.timer   # tắt lịch
```

Bảo vệ tệp SQL như dữ liệu riêng tư. Khi kiểm tra phục hồi, dùng MySQL 8 riêng với schema trống. Kiểm tra `SHA256SUMS` rồi nạp `database.sql.gz`. Trỏ các biến `DB_*` tới MySQL này, đặt `STORAGE_DRIVER=s3`, `S3_BUCKET` và `AWS_REGION`, rồi chạy lệnh sau để đối chiếu kích thước và SHA-256 của từng tệp với S3. Kết quả đạt khi `failed` và `toCopy` đều bằng 0. Thư mục đầu vào có thể là `$dest/objects`.

```bash
node backend/scripts/copy-objects-to-s3.cjs "$dest/objects"
```

Nếu tệp trên S3 bị mất, thêm `--apply` để chép lại từ thư mục đó. Bản sao không chứa mật khẩu hệ điều hành, `api.env`, khóa riêng CA hay cụm từ khôi phục.

[Bản build](../../deploy/aws/build.sh) lấy toàn bộ mã từ commit đã chọn bằng `git archive`. Commit phải có thư mục `deploy/aws` và hỗ trợ `S3_BUCKET` trong [cấu hình backend](../../backend/src/config.js). Để thử thay đổi chưa commit, thay revision bằng `WORKTREE`, mã phát hành khi đó là mã tree của Git. Dùng Node.js 24, npm, Bash và tar trên Linux x86_64.

```bash
rev=$(git rev-parse --verify 'HEAD^{commit}')
MEDKEY_RUN_TESTS=1 bash deploy/aws/build.sh "$ip" "$ops/release.tgz" "$rev"
```

Sau khi kiểm thử và sao lưu thành công, chuyển gói lên EC2. [Trình cài đặt](../../deploy/aws/install.sh) chạy migration, đổi liên kết `/opt/medkey/current` và khởi động lại dịch vụ. Nếu bản mới lỗi, kiểm tra log rồi chỉ quay về bản đã chạy tốt và tương thích schema. Đổi liên kết không hoàn tác migration.

```bash
(
  set -euo pipefail
  rel="/opt/medkey/releases/${rev:0:12}-$(date -u +%Y%m%d%H%M%S)"
  (cd "$ops" && sha256sum release.tgz > release.sha256)
  scp "${ssh_opts[@]}" "$ops/release.tgz" "$ops/release.sha256" "ubuntu@$ip:"
  ssh "${ssh_opts[@]}" "ubuntu@$ip" "sha256sum -c release.sha256 &&
    sudo mkdir '$rel' && sudo tar -xzf release.tgz -C '$rel' &&
    sudo flock -n /run/medkey-maintenance.lock bash '$rel/deploy/aws/install.sh' '$ip' '$rel'"
  node deploy/smoke.mjs "$url"
)
```

## Cấp chứng chỉ ký cho tài khoản mới

Owner cần chứng chỉ ký trước khi thêm, đổi quyền hoặc gỡ thành viên. Khi chưa có, giao diện báo liên hệ người vận hành. Sau khi người dùng đăng nhập và hoàn tất **Account → Set up document access**, chạy lệnh sau trên máy giữ khóa CA. Xác nhận danh tính người dùng qua kênh riêng trước khi nhập `yes`.

```bash
bash deploy/aws/issue-certificate.sh "$ops" "$ip" <email-tài-khoản>
```

[Script](../../deploy/aws/issue-certificate.sh) dùng `issuer.key` và `signing-ca.pem` trong thư mục `ops`. Khóa riêng CA không rời máy này. Chứng chỉ có hạn 190 ngày.

## Khi cần xử lý sự cố

- **HTTPS sau khi dừng máy lâu**. [Chứng chỉ IP ngắn hạn](https://letsencrypt.org/2026/03/11/shorter-certs-certbot/) được kiểm tra hai lần mỗi ngày và sau khởi động. Nếu hết hạn, giữ cổng 80 hoạt động và chạy `sudo systemctl start medkey-tls.service` trên EC2. Xem `sudo journalctl -u medkey-tls.service -n 40`. Không bỏ kiểm tra TLS ở trình duyệt.
- **API trả 503**. Chạy `sudo journalctl -u medkey -n 40`, `sudo systemctl status mysql` và `df -h /` trên EC2. `/health/ready` kiểm tra MySQL, migration và kết nối tới bucket `documents`. Nếu lỗi liên quan tới S3, kiểm tra IAM role gắn với EC2. Chứng chỉ ký của từng người dùng được kiểm tra riêng khi thay đổi thành viên.
- **Cài lại máy**. Terraform quản lý hạ tầng. [bootstrap.sh](../../deploy/aws/bootstrap.sh) chỉ dành cho Ubuntu 24.04 x86_64 mới đã nhận IP và mở cổng 80, chạy với quyền root cùng tham số IP. Script tạo 2 GB swap, cài Node, MySQL, Nginx và Certbot, bao gồm bước chấp nhận điều khoản Let's Encrypt. Cần cài chứng chỉ CA công khai tại `/etc/medkey/signing-ca.pem` và tạo thư mục `/opt/medkey/releases` trước khi cài ứng dụng. Lần cài đầu, truyền thêm hai tên bucket từ `terraform output` cho `install.sh`. Giữ khóa riêng của CA ở máy cấp. Khôi phục dữ liệu hoặc cấp tài khoản và [chứng chỉ ký](../../backend/README.md#cấp-chứng-chỉ-ký-cho-tài-khoản-demo) riêng cho môi trường mới.

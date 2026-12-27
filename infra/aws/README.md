# Vận hành MedKey trên AWS Mumbai

Đây là môi trường demo cho dữ liệu giả lập. Trình duyệt kết nối HTTPS với Nginx trên Elastic IP. Nginx phục vụ React và chuyển tiếp `/api`, `/health` tới Node.js trên `127.0.0.1:3000`. API dùng socket MySQL trên cùng máy. MySQL và tệp mã hóa ở `/var/lib/medkey/objects` cùng nằm trên ổ gốc EBS mã hóa. Nếu EC2 gặp sự cố, toàn bộ demo có thể gián đoạn.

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

Ước tính cho 730 giờ/tháng theo [bảng giá EC2 và EBS Mumbai](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonEC2/current/ap-south-1/index.csv) và [giá IPv4 công cộng](https://aws.amazon.com/vpc/pricing/) ngày 27/12/2026, trước credit, thuế, S3 và lưu lượng phát sinh.

| Tài nguyên | Chạy cả tháng | Dừng cả tháng |
| --- | ---: | ---: |
| EC2 Linux t3.small, CPU credits Standard | 16,35 USD | 0 USD |
| EBS gp3 20 GiB | 1,82 USD | 1,82 USD |
| Elastic IP | 3,65 USD | 3,65 USD |
| Tổng theo đơn giá chưa làm tròn | **21,83 USD** | **5,47 USD** |

Chủ tài khoản theo dõi số dư và hạn credit trong Billing. Cấu hình này không tự nâng gói AWS.

## Phạm vi Terraform và trạng thái dùng chung

- [main.tf](main.tf) quản lý EC2, ổ gốc, SSH public key, security group, Elastic IP, liên kết IP và [trạng thái nguồn](https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/ec2_instance_state). Subnet có sẵn được đọc qua data source. Cổng 80 phục vụ ACME và chuyển hướng sang HTTPS. Cổng 443 mở cho demo. SSH giới hạn một IPv4 `/32`.
- [state-storage.tf](state-storage.tf) quản lý bucket S3 riêng, bật versioning, mã hóa AES256 và chặn public. [backend.tf](backend.tf) dùng khóa ghi S3 với state `medkey/mumbai/terraform.tfstate`. Bucket chỉ chứa Terraform state và khóa. Sao lưu database và tài liệu theo hướng dẫn bên dưới.
- Khi chuyển máy, nhận riêng hai tệp `infra/aws/terraform.tfvars` và `infra/aws/medkey.backend.hcl` từ người quản lý. Tệp đầu chứa `project_account_id`, `subnet_id`, `ami_id`, `ssh_public_key`, `ssh_cidr` và `power_state`. Tệp sau chỉ định `bucket = "medkey-tfstate-<project-account-id>-ap-south-1"`. Giữ nguyên backend đang dùng. Bộ lệnh trên giả định bucket đã được tạo và state đã được chuyển lên S3.
- Nếu mạng của người vận hành thay đổi, cập nhật `ssh_cidr` sang địa chỉ công cộng mới kèm `/32`, xem plan và chỉ áp dụng thay đổi rule SSH dự kiến. Thay `ssh_public_key` trong tfvars không đổi `authorized_keys` trên máy hiện có. Giữ khóa SSH riêng, khóa riêng CA, mật khẩu, tệp plan và state ngoài Git.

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

[Sao lưu](../../deploy/aws/backup.sh) tạm dừng API khi lấy bản SQL và tệp mã hóa đồng bộ, sau đó bật lại nếu trước đó API đang chạy. Thực hiện vào lúc không có người dùng đang thao tác.

```bash
(
  set -euo pipefail
  mkdir -p "$ops/backups"
  dest=$(mktemp -d "$ops/backups/$(date -u +%Y%m%dT%H%M%S).XXXXXXXX")
  ssh -T "${ssh_opts[@]}" "ubuntu@$ip" 'sudo -n bash -s' < deploy/aws/backup.sh |
    tar -xf - -C "$dest"
  (cd "$dest" && sha256sum -c SHA256SUMS)
  echo "$dest"
)
```

EC2 cũng tự sao lưu lúc 02:00 giờ Việt Nam qua `medkey-backup.timer`, giữ 7 bản mới nhất ở `/var/backups/medkey`. API dừng vài giây trong lúc sao lưu. Các bản này nằm cùng ổ đĩa với dữ liệu gốc nên vẫn cần định kỳ lấy bản sao về máy bằng lệnh trên. Xem lần chạy gần nhất bằng `sudo journalctl -u medkey-backup -n 20`.

Giữ bản sao ngoài EC2 và bảo vệ tệp SQL như dữ liệu riêng tư. Khi kiểm tra phục hồi, dùng MySQL 8 riêng với schema trống. Kiểm tra `SHA256SUMS` trước khi nạp `database.sql.gz` và giải nén `objects.tar.gz` vào thư mục riêng. Đối chiếu `schema_migrations`, `Folder_Membership` và khả năng giải mã tệp mẫu. Bản sao không chứa mật khẩu hệ điều hành, `api.env`, khóa riêng CA hay cụm từ khôi phục.

[Bản build](../../deploy/aws/build.sh) lấy toàn bộ mã từ commit đã chọn bằng `git archive`. Commit phải có thư mục `deploy/aws` và biến `DB_SOCKET` trong [cấu hình backend](../../backend/src/config.js). Để thử thay đổi chưa commit, thay revision bằng `WORKTREE`, mã phát hành khi đó là mã tree của Git. Dùng Node.js 24, npm, Bash và tar trên Linux x86_64.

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
- **API trả 503**. Chạy `sudo journalctl -u medkey -n 40`, `sudo systemctl status mysql` và `df -h /` trên EC2. `/health/ready` kiểm tra MySQL, migration và quyền ghi vào thư mục objects. Chứng chỉ ký của từng người dùng được kiểm tra riêng khi thay đổi thành viên.
- **Cài lại máy**. Terraform quản lý hạ tầng. [bootstrap.sh](../../deploy/aws/bootstrap.sh) chỉ dành cho Ubuntu 24.04 x86_64 mới đã nhận IP và mở cổng 80, chạy với quyền root cùng tham số IP. Script tạo 2 GB swap, cài Node, MySQL, Nginx và Certbot, bao gồm bước chấp nhận điều khoản Let's Encrypt. Cần cài chứng chỉ CA công khai tại `/etc/medkey/signing-ca.pem` và tạo thư mục `/opt/medkey/releases` trước khi cài ứng dụng. Giữ khóa riêng của CA ở máy cấp. Khôi phục dữ liệu hoặc cấp tài khoản và [chứng chỉ ký](../../backend/README.md#cấp-chứng-chỉ-ký-cho-tài-khoản-demo) riêng cho môi trường mới.

# HLAS

Historical Land Appraisal System là hệ thống WebGIS hỗ trợ chuyên viên đối chiếu địa chính năm 1997, 2014 và ba lớp quy hoạch trong phạm vi một phường. Hệ thống hướng tới tra cứu có nguồn, phân tích không gian và hỗ trợ chuyên viên đọc, đối soát hồ sơ. Phạm vi nghiệp vụ được mô tả trong [SRS v1.1](docs/HLAS_SRS_v1.1_Rut_gon.md).

Phiên bản nền tảng hiện có Health API và màn hình trạng thái Backend, PostgreSQL, PostGIS. Đây là luồng để kiểm tra môi trường trước khi phát triển nghiệp vụ. Các chức năng tài khoản, GIS và AI thuộc những giai đoạn sau.

## Kiến trúc và thư mục

HLAS dùng **Monorepo** để quản lý Backend, Frontend và tài liệu trong cùng một Git repository. **Modular Monolith** là cách tổ chức Backend thành các module theo chức năng và chạy trong một ứng dụng Spring Boot. Hiện chức năng Backend nằm trong package `health`. React chạy riêng ở môi trường phát triển và gọi Backend qua HTTP.

| Thư mục | Nội dung |
| --- | --- |
| `backend/` | Spring Boot, Maven Wrapper, cấu hình datasource, Flyway và test Backend. |
| `frontend/` | React, TypeScript, Vite và test Vitest. Màn hình trạng thái nằm trong `src/features/health/`. |
| `docs/` | SRS và tài liệu dự án đã được duyệt. |
| `.github/workflows/` | Quy trình build và test trên GitHub Actions. |

## Môi trường phát triển

- Git và JDK 21. Chạy `git --version`, `java -version` để kiểm tra. Maven Wrapper của repo tải Maven 3.9.15 khi cần. Lần chạy đầu có thể cần truy cập kho gói.
- Node.js **24.22.3 LTS** cho Frontend. Kiểm tra `node --version` và `npm.cmd --version`. Môi trường nghiệm thu trên Windows dùng npm 11.19.0.
- Máy chủ PostgreSQL có PostGIS tương thích. Môi trường đã nghiệm thu dùng **PostgreSQL 18.7 và PostGIS 3.6.2**. Dùng DBeaver hoặc `psql` để quản trị và kiểm tra. Lệnh `psql --version` xác nhận công cụ dòng lệnh có sẵn trong terminal.
- IntelliJ IDEA nếu muốn chạy và debug Backend trong IDE. Hướng dẫn dòng lệnh dưới đây dùng PowerShell.

Backend dùng Spring Boot 4.1.3, Spring Security, JDBC, JPA và Flyway. Frontend dùng React 19.3.1, TypeScript 6.0.3 và Vite 8.4.0. Phiên bản dependency cụ thể được khai báo trong cấu hình build và lockfile.

## Clone repository

Trong đợt INIT-04, sau khi nhánh review xuất hiện trên GitHub, dùng các lệnh sau. Khi nền tảng đã hợp nhất vào nhánh chung, chọn nhánh do nhóm thống nhất.

```powershell
git clone https://github.com/khoalaska/HLAS.git
Set-Location HLAS
git switch feature/project-foundation
git status --short --branch
```

Các lệnh bên dưới dùng đường dẫn tương đối từ thư mục clone. Trên Windows, đường dẫn ngắn, không dấu giúp tránh lỗi mã hóa đường dẫn từng gặp khi build bằng IntelliJ.

## Chuẩn bị PostgreSQL và PostGIS

| Database | Mục đích |
| --- | --- |
| `hlas_db` | Phát triển ứng dụng trên máy cục bộ. |
| `hlas_test` | Kiểm thử tích hợp, chỉ dùng dữ liệu kiểm thử. |

### 1. Kiểm tra cụm PostgreSQL và tạo database khi cần

Kết nối vào database `postgres` bằng tài khoản quản trị của cụm. Trong DBeaver, kiểm tra tên database trên kết nối. Có thể dùng `psql -X -W -h localhost -p 5432 -U postgres -d postgres` nếu cụm dùng tài khoản quản trị mặc định.

```sql
SELECT rolname, rolcanlogin
FROM pg_roles
WHERE rolname = 'hlas_user';

SELECT datname
FROM pg_database
WHERE datname IN ('hlas_db', 'hlas_test');
```

Tạo role sau nếu chưa tồn tại. Role đăng nhập của ứng dụng dùng quyền thông thường.

```sql
CREATE ROLE hlas_user LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
```

Đặt mật khẩu mới bằng `\password hlas_user` trong **phiên psql của tài khoản quản trị**. Đây là lệnh riêng của psql và sẽ hỏi mật khẩu tại máy. Với role đã có, dùng thông tin xác thực đã được cấp. Không ghi mật khẩu vào SQL, README hoặc cấu hình chia sẻ.

Chạy từng câu `CREATE DATABASE` cần thiết một cách riêng biệt với Auto-commit bật trong DBeaver. Tái sử dụng database đã tồn tại sau khi xác nhận đó là môi trường đúng mục đích.

```sql
CREATE DATABASE hlas_db;
CREATE DATABASE hlas_test;
GRANT CONNECT ON DATABASE hlas_db, hlas_test TO hlas_user;
```

### 2. Tạo schema và bật PostGIS ở từng database đích

Mở kết nối quản trị vào `hlas_db`, sau đó lặp lại mục này với `hlas_test`. Trong DBeaver, chọn đúng database trên kết nối rồi xác nhận bằng truy vấn. PostGIS phải được cài trên máy chủ PostgreSQL.

```sql
SELECT current_database();
SELECT to_regnamespace('hlas') AS application_schema;

SELECT default_version, installed_version
FROM pg_available_extensions
WHERE name = 'postgis';
```

Trong database mới, tạo schema nếu còn thiếu và bật extension.

```sql
CREATE SCHEMA hlas AUTHORIZATION hlas_user;
CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;
```

Flyway quản lý `hlas` và dùng schema đã có sẵn. PostGIS được đặt ở `public`. Nếu extension đã tồn tại, kiểm tra schema của nó bằng truy vấn dưới đây. Nếu vị trí hoặc quyền hiện có khác dự kiến, trao đổi với người quản lý database trước khi thay đổi.

```sql
SELECT n.nspname AS extension_schema, e.extversion
FROM pg_extension e
JOIN pg_namespace n ON n.oid = e.extnamespace
WHERE e.extname = 'postgis';

SELECT has_schema_privilege('hlas_user', 'hlas', 'USAGE') AS can_use_schema,
       has_schema_privilege('hlas_user', 'hlas', 'CREATE') AS can_create_in_schema;
```

Kết nối lại bằng chính `hlas_user` vào database cần chạy. Đổi `hlas_db` thành `hlas_test` khi kiểm thử tích hợp.

```powershell
psql -X -W -h localhost -p 5432 -U hlas_user -d hlas_db
```

```sql
SELECT current_database(), current_user, public.postgis_lib_version();
```

Kết quả phải có tên database đã chọn, tài khoản `hlas_user` và phiên bản PostGIS. Với cấu hình Flyway mặc định, bảng `hlas.flyway_schema_history` có thể được tạo khi Backend khởi động. Nền tảng hiện chưa có script migration nghiệp vụ.

## Cấu hình và chạy Backend

Spring Boot thay các placeholder trong [application.properties](backend/src/main/resources/application.properties) bằng biến môi trường của tiến trình Java khi khởi động. Cấu hình hiện tại không tự nạp file `.env`.

| Biến | Giá trị |
| --- | --- |
| `HLAS_DB_URL` | `jdbc:postgresql://localhost:5432/hlas_db`. Dùng `hlas_test` ở cuối URL cho kiểm thử tích hợp. |
| `HLAS_DB_USERNAME` | `hlas_user` |
| `HLAS_DB_PASSWORD` | Mật khẩu cục bộ của tài khoản ứng dụng. |

### Chạy bằng IntelliJ IDEA

1. Mở thư mục gốc của bản clone. Nếu IDE chưa nạp Maven, nhấp phải vào [POM Backend](backend/pom.xml) và chọn **Add as Maven Project**.
2. Chọn Project SDK là JDK 21. Trong **Run → Edit Configurations**, tạo cấu hình loại **Application** tên `HLAS Backend`. Chọn main class `com.hlas.HlasApplication`, classpath của module Maven `hlas` và JDK 21.
3. Trong cấu hình `HLAS Backend`, mở **Environment variables** và khai báo đủ `HLAS_DB_URL`, `HLAS_DB_USERNAME`, `HLAS_DB_PASSWORD`. Để **Store as project file** ở trạng thái bỏ chọn để giữ cấu hình ở máy cục bộ, rồi bấm **OK**.
4. Trên thanh công cụ IntelliJ, chọn `HLAS Backend` trong danh sách cấu hình và bấm **Run**. IntelliJ sẽ truyền ba biến môi trường từ cấu hình đã chọn vào tiến trình Backend.

### Chạy bằng PowerShell

Mở terminal riêng tại thư mục gốc. Đoạn lệnh đọc mật khẩu qua lời nhắc ẩn và xóa biến mật khẩu khi Backend dừng.

```powershell
Set-Location backend
$env:HLAS_DB_URL = 'jdbc:postgresql://localhost:5432/hlas_db'
$env:HLAS_DB_USERNAME = 'hlas_user'
$hlasPassword = Read-Host 'Mật khẩu database của hlas_user' -AsSecureString
try {
    $env:HLAS_DB_PASSWORD = [System.Net.NetworkCredential]::new('', $hlasPassword).Password
    .\mvnw.cmd -B spring-boot:run
} finally {
    Remove-Item Env:HLAS_DB_PASSWORD -ErrorAction SilentlyContinue
    $hlasPassword.Dispose()
}
```

Kiểm tra log Flyway về schema `hlas` và log Backend lắng nghe cổng `8080`. Ví dụ trên chạy với `hlas_db`. Hãy dùng URL `hlas_test` khi thực hiện một lượt kiểm thử tích hợp.

## Chạy Frontend và kiểm tra kết nối

Từ **terminal thứ hai** tại thư mục gốc, chạy các lệnh sau. `npm ci` tạo lại `node_modules` từ lockfile, phù hợp với một bản clone mới.

```powershell
Set-Location frontend
npm.cmd ci
npm.cmd run dev
```

Mở [HLAS local](http://127.0.0.1:5173/). Vite chuyển tiếp `/api` từ `5173` sang Backend `8080`. Khi cả hai đang chạy, kiểm tra trực tiếp và qua proxy.

```powershell
curl.exe -i http://127.0.0.1:8080/api/health
curl.exe -i http://127.0.0.1:5173/api/health
```

HTTP `200` với `backend`, `database`, `postgis` đều `UP` nghĩa là hệ thống sẵn sàng. Nút **Kiểm tra lại kết nối** gọi lại API. Dừng hai tiến trình phát triển bằng `Ctrl+C` trong terminal đã dùng để chạy chúng hoặc nút Stop của IntelliJ.

## Build và kiểm thử

| Thành phần | Thư mục | Lệnh PowerShell |
| --- | --- | --- |
| Backend | `backend` | `.\mvnw.cmd -B verify` |
| Frontend | `frontend` | `npm.cmd ci`, `npm.cmd run typecheck`, `npm.cmd run lint`, `npm.cmd run test`, `npm.cmd run build` |

Ở phiên bản nền tảng, Backend có 5 ca MockMvc và Frontend có 23 ca Vitest. Các bộ test này dùng giả lập. Khi kiểm thử PostgreSQL, Flyway và PostGIS thật, dùng `hlas_test` với cấu hình Flyway mặc định. Đối chiếu schema `hlas`, PostGIS ở `public` và HTTP `200` từ cả hai cổng. Sau khi Backend chạy trên `hlas_test`, có thể dùng `SELECT to_regclass('hlas.flyway_schema_history');` để xác nhận vị trí bảng lịch sử.

GitHub Actions chạy hai job độc lập cho Backend và Frontend khi push lên `main` hoặc `feature/**`, hay khi mở hoặc cập nhật pull request vào `main` hoặc `feature/project-initialization`. CI chạy các bước build/test trên runner GitHub và không cần mật khẩu database.

## Quy trình đóng góp

1. Chọn nhánh nền đã thống nhất. Sau khi thao tác Git được duyệt, cập nhật tham chiếu từ `origin` và tạo nhánh riêng theo nhiệm vụ, ví dụ `feature/parcel-analysis`.
2. Xác nhận phạm vi file với nhóm. Các file dùng chung như cấu hình build, migration và CI cần được review theo quy trình nhóm.
3. Chạy những kiểm tra phù hợp, xem `git status --short` và `git diff`. Stage theo đường dẫn cụ thể bằng `git add -- <file>` rồi kiểm tra `git diff --cached` và `git diff --cached --check`.
4. Tạo commit một mục đích và mở pull request theo nhánh đích đã thống nhất. Mô tả thay đổi, test đã chạy và lỗi còn lại để người khác có thể review.
5. Giữ file quy tắc cục bộ, mật khẩu, cấu hình IDE, dữ liệu địa chính, hồ sơ và bản sao lưu ngoài commit. Lưu dữ liệu thật ngoài repository. Các thư mục gốc `data/`, `storage/`, `backups/` được Git bỏ qua. Kiểm tra diff đã stage để bắt file bị đặt nhầm vị trí.

Kiểm tra lỗ hổng dependency là lượt rà soát riêng. Dùng `npm.cmd audit` cho cây npm và có thể xem riêng runtime bằng `npm.cmd audit --omit=dev`. Với Maven, dùng `.\mvnw.cmd -B dependency:tree` để xác định đường kéo dependency vào, rồi quét bằng công cụ đã được nhóm duyệt. Báo cáo phiên bản và ảnh hưởng trước khi sửa dependency.

### Bàn giao Foundation cho Linh

Sau khi PR Foundation được merge vào `main`, Linh kiểm tra bản clone của mình bằng `git status --short`. Nếu working tree sạch, cập nhật `main` rồi tạo nhánh Authentication từ mốc Foundation đã hợp nhất.

```powershell
git switch main
git pull --ff-only origin main
git switch -c feature/authentication
```

Linh phụ trách Authentication, Authorization, quản lý hồ sơ, tài liệu, giao diện dùng chung và xuất PDF. Khoa phụ trách kiến trúc, database nghiệp vụ, GIS, AI, thẩm định và tích hợp. Hai thành viên thống nhất phạm vi file dùng chung trước khi chỉnh sửa.

## Lỗi thường gặp

| Dấu hiệu | Cách kiểm tra |
| --- | --- |
| `File not runnable` | Kiểm tra POM đã được nạp, lớp khởi động thuộc module Backend và IDE dùng JDK 21. |
| `InvalidPathException` có ký tự `?` | Kiểm tra cửa sổ IntelliJ và classpath đang trỏ tới đúng bản clone. Mở lại clone trong đường dẫn ngắn, không dấu nếu IDE làm hỏng ký tự đường dẫn. |
| Maven báo `Access is denied` | Kiểm tra tiến trình có quyền đọc JDK và quyền ghi thư mục làm việc, cache Maven. Dựa vào đường dẫn trong lỗi để xử lý. |
| Thiếu placeholder `HLAS_DB_*` hoặc lỗi xác thực `28P01` | Kiểm tra biến môi trường trong đúng cấu hình Run hoặc terminal. Xác minh tài khoản bằng kết nối `psql` đã nêu. |
| Flyway báo thiếu schema hoặc quyền | Xác nhận đúng database, schema `hlas` tồn tại và `hlas_user` có quyền phù hợp. Với bảng lịch sử đã có, kiểm tra quyền truy cập bảng đó. |
| Backend trả HTTP `503` | Nếu `database` là `DOWN`, kiểm tra kết nối PostgreSQL. Nếu chỉ `postgis` là `DOWN`, kiểm tra extension và schema `public` trong database đích. |
| Vite trả HTTP `502` | Thử gọi Backend trực tiếp ở `8080`. Nếu Backend chưa chạy, xem lỗi khởi động từ Java hoặc Flyway. |
| Cổng `8080` hoặc `5173` đã được dùng | Dùng `Get-NetTCPConnection -State Listen -LocalPort 8080,5173` để xác định tiến trình. Dừng phiên phát triển do mình mở trước khi chạy thêm. |

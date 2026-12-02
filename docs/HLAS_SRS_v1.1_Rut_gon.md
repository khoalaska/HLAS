# Requirement & Design Specification

**Historical Land Appraisal System (HLAS)**

Hệ thống WebGIS hỗ trợ thẩm định địa chính đa thời kỳ và AI

**Version: 1.1 - Draft**

– November 2026 –

# Record of Changes

| **Version** | **Date** | **A\* M, D** | **In charge** | **Change Description** |
| --- | --- | --- | --- | --- |
| V1.0 |     | A   |     | Khởi tạo tài liệu. |
| V1.1 |     | M   |     | Rút gọn chức năng, màn hình và quy tắc. |
|     |     |     |     |     |

\*A - Added; M - Modified; D - Deleted.

# Contents

**I. Overview**

1\. User Requirements

1.1 Context Diagram

1.2 Actor

1.3 Use Cases

1.4 Swimlane diagram

2\. Overall Functionalities

2.1 Screens Flow

2.2 Screen Descriptions

2.3 Screen Authorization

2.4 Non-UI Functions

3\. System High Level Design

3.1 Database Design

3.2 Code Packages

4\. Non-functional Requirements

5\. Experimental Evaluation

**II. Requirement Specifications**

1\. Tài khoản

2\. Quản trị

3\. Dữ liệu GIS và tra cứu

4\. Thẩm định

5\. Hồ sơ và AI

**III. Design Specifications**

1\. Common Feature

2\. Admin Feature

3\. Appraisal Specialist Feature

**IV. Appendix**

3\. Business Rules

# I. Overview

## 1\. User Requirements

HLAS hỗ trợ chuyên viên đối chiếu thửa đất qua hai thời kỳ 1997, 2014 và ba lớp quy hoạch trên địa bàn một phường. Người dùng nhập tọa độ hoặc hồ sơ, xem kết quả trên bản đồ, kiểm tra chứng cứ và xuất phiếu phân tích. Dữ liệu được bổ sung dần trong quá trình sử dụng.

Dữ liệu hiện có: bản đồ scan 1997; AutoCAD địa chính 2014 và ba bản đồ quy hoạch; Excel mục kê 2014; PDF mục kê, địa chính 1997. Một số tài liệu mờ hoặc viết tay. Hệ tọa độ, điểm khống chế, quyết định quy hoạch và bộ đối chứng cần khảo sát thêm.

Bản thử nghiệm tập trung vào tra cứu, phân tích bản đồ, đọc và đối soát hồ sơ, bổ sung dữ liệu có kiểm tra. Chưa phát triển chatbot tự do, tự tìm hồ sơ bên ngoài, tự ghép mốc bằng AI hoặc tự kết luận pháp lý. Có thể mở rộng các chức năng này sau khi phần lõi ổn định.

### 1.1 Context Diagram

### 1.2 Actor

| **ID** | **Actor** | **Description** |
| --- | --- | --- |
| 1   | Admin | Quản lý tài khoản, nhập nguồn dữ liệu, chuẩn hóa bản đồ và vận hành hệ thống. |
| 2   | Chuyên viên thẩm định | Tra cứu bản đồ, xử lý hồ sơ, xác minh chứng cứ, đóng góp và duyệt dữ liệu theo quyền. |

### 1.3 Use Cases

#### a. Diagram(s)

#### b. Descriptions

| **ID** | **Feature** | **Use Case** | **Use Case Description** |
| --- | --- | --- | --- |
| UC-01 | Tài khoản | Đăng nhập | Đăng nhập bằng tài khoản do Admin cấp. |
| UC-02 | Tài khoản | Quản lý phiên và mật khẩu | Đổi mật khẩu hoặc đăng xuất. |
| UC-03 | Quản trị | Quản lý tài khoản | Tạo, tìm kiếm, cập nhật, khóa tài khoản và cấp lại mật khẩu. |
| UC-04 | Quản trị | Nhập dữ liệu nguồn | Lưu bản gốc và nhập bản đồ, sổ mục kê đã chuẩn hóa vào kho dữ liệu. |
| UC-05 | Dữ liệu GIS | Hiệu chỉnh và cập nhật bản đồ | Tạo phiên bản bản đồ 1997 đã nắn chỉnh từ các điểm được xác minh. |
| UC-06 | Dữ liệu GIS | Bổ sung điểm khống chế | Bổ sung và xác minh cặp điểm tương ứng giữa bản đồ 1997 và bản đồ tham chiếu. |
| UC-07 | Tra cứu | Tra cứu bản đồ và thửa đất | Xem hai lớp địa chính, ba lớp quy hoạch và nguồn thông tin từng thửa. |
| UC-08 | Tra cứu | Tìm hồ sơ và chứng cứ | Tìm thông tin trong kho nội bộ và mở nguồn gốc. |
| UC-09 | Dữ liệu GIS | Bổ sung và duyệt dữ liệu | Bổ sung thuộc tính, hồ sơ, quan hệ thửa; kiểm tra và công bố dữ liệu nháp. |
| UC-10 | Thẩm định | Quản lý hồ sơ thẩm định | Tạo, tìm kiếm và tiếp tục xử lý hồ sơ. |
| UC-11 | Thẩm định | Dựng thửa và phân tích bản đồ | Dựng thửa từ tọa độ, tìm thửa lịch sử và tính giao cắt quy hoạch. |
| UC-12 | Thẩm định | Lập và xuất phiếu phân tích | Tổng hợp kết quả và chứng cứ để chuyên viên sử dụng khi thẩm định. |
| UC-13 | Hồ sơ và AI | Tải hồ sơ và gắn nguồn | Tải PDF, ảnh và gắn tài liệu chứng minh cho thông tin địa chính. |
| UC-14 | Hồ sơ và AI | AI đọc và kiểm tra dữ liệu | Đọc PDF/ảnh, trích xuất thông tin và cho phép chuyên viên sửa, xác nhận. |
| UC-15 | Hồ sơ và AI | Đối soát và đề xuất bổ sung | Phát hiện khác biệt, thông tin còn thiếu và gợi ý nội dung cần xác minh. |

### 1.4 Swimlane diagram

## 2\. Overall Functionalities

### 2.1 Screens Flow

### 2.2 Screen Descriptions

| **ID** | **Feature** | **Screen** | **Description** |
| --- | --- | --- | --- |
| SCR-01 | Tài khoản | Đăng nhập và tài khoản | Đăng nhập, đổi mật khẩu, đăng xuất. |
| SCR-02 | Quản trị | Quản lý tài khoản | Tìm, tạo, sửa, khóa và cấp lại mật khẩu. |
| SCR-03 | Quản trị | Kho dữ liệu | Nhập dữ liệu, kiểm tra lớp và tạo phiên bản bản đồ hiệu chỉnh. |
| SCR-04 | Tra cứu | Bản đồ | Xem năm lớp bản đồ và thông tin có nguồn. |
| SCR-05 | Dữ liệu GIS | Điểm khống chế | Chọn điểm trên hai bản đồ, gửi và kiểm tra đề xuất. |
| SCR-06 | Thẩm định | Danh sách hồ sơ | Tạo, tìm và mở hồ sơ đang xử lý. |
| SCR-07 | Thẩm định | Chi tiết hồ sơ | Một trang làm việc: bản đồ, tọa độ, kết quả lịch sử, quy hoạch, phiếu. |
| SCR-08 | Hồ sơ và AI | Tài liệu và đọc AI | Tải tài liệu, xem bản gốc và sửa kết quả AI ngay cạnh tài liệu. |
| SCR-09 | Hồ sơ và AI | Đối soát và tìm chứng cứ | Xem cảnh báo đối soát và tìm tài liệu trong cùng trang hồ sơ. |
| SCR-10 | Dữ liệu GIS | Duyệt dữ liệu | Kiểm tra nguồn và công bố dữ liệu đóng góp hoặc phiên bản mới. |

### 2.3 Screen Authorization

| **Screen** | **Admin** | **Chuyên viên thẩm định** |
| --- | --- | --- |
| SCR-01 - Đăng nhập và tài khoản | X   | X   |
| SCR-02 - Quản lý tài khoản | X   |     |
| SCR-03 - Kho dữ liệu | X   |     |
| SCR-04 - Bản đồ |     | X   |
| SCR-05 - Điểm khống chế |     | X   |
| SCR-06 - Danh sách hồ sơ |     | X   |
| SCR-07 - Chi tiết hồ sơ |     | X   |
| SCR-08 - Tài liệu và đọc AI |     | X   |
| SCR-09 - Đối soát và tìm chứng cứ |     | X   |
| SCR-10 - Duyệt dữ liệu |     | X   |

X: được sử dụng màn hình. Hệ thống kiểm tra quyền đối với từng hồ sơ và tài liệu. Cần ít nhất hai tài khoản chuyên viên để thử nghiệm duyệt độc lập.

### 2.4 Non-UI Functions

| **#** | **Feature** | **Non-UI Function** | **Description** |
| --- | --- | --- | --- |
| 1   | Tài khoản | Xác thực và phân quyền | Kiểm tra phiên, vai trò và quyền hồ sơ; băm mật khẩu. |
| 2   | Dữ liệu | Kiểm tra và lưu tệp | Kiểm tra định dạng, dung lượng, mã kiểm tra tệp; giữ bản gốc. |
| 3   | Dữ liệu | Nhập GIS và Excel | Kiểm tra CRS, hình học, khóa số tờ/số thửa; tách bản ghi lỗi. |
| 4   | GIS | Hiệu chỉnh bản đồ | Lưu thông số QGIS/GDAL, điểm dùng và sai số độc lập. |
| 5   | GIS | Dựng và giao cắt thửa | Kiểm tra polygon, chuyển hệ tọa độ và tính giao cắt bằng PostGIS. |
| 6   | Hồ sơ | Đọc tài liệu | Lấy chữ từ PDF hoặc OCR; AI trích xuất trường và nguồn. |
| 7   | Hồ sơ | Đối soát và tìm kiếm | So sánh theo quy tắc; tìm nguồn trong phạm vi quyền. |
| 8   | Dữ liệu | Duyệt và tạo phiên bản | Kiểm tra quyền, nguồn, xung đột; giữ bản cũ. |
| 9   | Thẩm định | Xuất PDF | Lưu kết quả, phiên bản nguồn và nhận xét trong phiếu. |
| 10  | Vận hành | Nhật ký và sao lưu | Ghi thay đổi, duyệt, xuất phiếu; sao lưu DB và file bằng công cụ vận hành. |

## 3\. System High Level Design

Web chạy trên máy cá nhân hoặc mạng LAN. Frontend React, TypeScript, OpenLayers; backend Java Spring Boot; PostgreSQL/PostGIS. QGIS/GDAL chuẩn hóa bản đồ. Spring AI kết nối Ollama và OCR nội bộ nếu đáp ứng chất lượng. File gốc lưu ngoài cơ sở dữ liệu. Không cần thuê máy chủ cho bản thử nghiệm.

### 3.1 Database Design

#### a. Database Schema

#### b. Table Descriptions

| **No** | **Table** | **Description** |
| --- | --- | --- |
| 1   | users | Tên đăng nhập, mật khẩu đã băm, vai trò, trạng thái. |
| 2   | source_files | Tệp gốc, nơi lưu, mã kiểm tra, loại, nguồn và phạm vi quyền. |
| 3   | datasets | Lớp bản đồ và các phiên bản; năm, CRS, phạm vi, hiệu lực, sai số, tệp nguồn, trạng thái công bố. |
| 4   | parcel_versions | Polygon thửa theo phiên bản lớp, số tờ, số thửa, diện tích tính. |
| 5   | planning_zones | Polygon vùng quy hoạch theo lớp, mã loại đất, nguồn. |
| 6   | attribute_records | Thông tin mục kê, địa chính theo thời kỳ; giá trị gốc, giá trị xác minh, thửa liên quan. |
| 7   | evidence_links | Liên kết thông tin/hồ sơ với tài liệu, trang/vùng hoặc sheet/dòng. |
| 8   | control_points | Cặp điểm ảnh và tọa độ tham chiếu, nguồn, mục đích, trạng thái, người duyệt. |
| 9   | parcel_relations | Quan hệ ứng viên hoặc đã xác minh giữa các phiên bản thửa; loại quan hệ, nguồn, hồ sơ. |
| 10  | appraisal_cases | Mã hồ sơ, người phụ trách, quyền truy cập, trạng thái, ghi chú. |
| 11  | case_inputs | Tọa độ đầu vào theo phiên bản, CRS, polygon và nguồn trích lục. |
| 12  | analysis_results | Lần phân tích, phiên bản đầu vào/lớp, kết quả giao cắt, diện tích, tỷ lệ và cảnh báo. |
| 13  | extracted_fields | Tài liệu, chữ OCR theo trang, vùng nguồn, mô hình, giá trị đọc được, giá trị sửa và trạng thái xác minh. |
| 14  | findings | Cảnh báo đối soát, hai nguồn, nhận xét và trạng thái. |
| 15  | contributions | Đề xuất dữ liệu hoặc phiên bản, trước/sau, nguồn, người gửi/duyệt, trạng thái. |
| 16  | appraisal_reports | Phiếu, phiên bản kết quả và nguồn, người xác nhận, file PDF. |
| 17  | audit_logs | Người thao tác, thời gian, đối tượng, hành động và kết quả. |

Tên bảng là thiết kế logic. Mỗi phiên bản dữ liệu có mã riêng. Chỉ mục không gian dùng cho polygon; tệp gốc và phiên bản phiếu không bị ghi đè.

### 3.2 Code Packages

| **No** | **Package** | **Description** |
| --- | --- | --- |
| 1   | auth | Tài khoản và phân quyền. |
| 2   | gis | Lớp bản đồ, điểm khống chế, truy vấn không gian. |
| 3   | document | Tài liệu, nguồn và dữ liệu trích xuất. |
| 4   | ai  | OCR, AI và tìm kiếm nội bộ. |
| 5   | appraisal | Hồ sơ, phân tích, đối soát và phiếu. |
| 6   | data | Nhập, duyệt và quản lý phiên bản dữ liệu. |
| 7   | common | Cấu hình, lưu trữ, xử lý lỗi và nhật ký. |

## 4\. Non-functional Requirements

| **ID** | **Category** | **Requirement** |
| --- | --- | --- |
| NFR-01 | Dễ sử dụng | Giao diện tiếng Việt, bản đồ có chú giải; thao tác chính nằm trong một hồ sơ, thông báo lỗi dễ hiểu. |
| NFR-02 | Hiệu năng | Tải bản đồ theo vùng; mục tiêu tra cứu thửa trong 2 giây, phân tích trong 5 giây trên bộ mẫu, không tính OCR. Đo lại trên máy thử nghiệm. |
| NFR-03 | Bảo mật | Phân quyền ở máy chủ; mật khẩu băm; giới hạn quyền xem và xuất tài liệu; không công khai DB/AI. |
| NFR-04 | Toàn vẹn | Giữ tệp gốc, nguồn và phiên bản kết quả; lỗi xử lý không làm mất dữ liệu. |
| NFR-05 | Khả dụng | Khi AI lỗi vẫn tra cứu, nhập tay và đối soát được. Tác vụ dài có trạng thái. |
| NFR-06 | Lưu trữ | Tách file và DB; sao lưu đồng bộ, kiểm tra phục hồi bằng công cụ vận hành. |
| NFR-07 | Triển khai | Chạy localhost/LAN; AI nội bộ nếu đủ phần cứng; không bắt buộc Internet lúc trình diễn khi tài nguyên đã có sẵn. |
| NFR-08 | Bảo vệ dữ liệu | Chỉ sử dụng hồ sơ được phép; ẩn danh khi công bố kết quả nghiên cứu. |

## 5\. Experimental Evaluation

Dự kiến thử nghiệm 1-2 tờ bản đồ, 50-100 thửa, 30-50 trang hồ sơ và 10-20 điểm đối chiếu nếu đủ dữ liệu. Đo trên cùng máy, giữ riêng tập đối chứng. Số lượng và ngưỡng là đề xuất, chưa phải kết quả thực tế. Không cần xây màn hình quản lý thử nghiệm riêng; lưu dữ liệu đo bằng bảng kết quả và nhật ký.

| **ID** | **Experiment** | **Method & Evaluation** |
| --- | --- | --- |
| EXP-01 | Nhập CAD và Excel | Đo tỷ lệ polygon hợp lệ và tỷ lệ ghép đúng số tờ/số thửa với mẫu kiểm tra. |
| EXP-02 | Nắn chỉnh 1997 | So sánh các nhóm điểm khống chế; đo RMSE và sai số lớn nhất trên điểm kiểm tra độc lập. Không mặc định thêm điểm sẽ tốt hơn. |
| EXP-03 | Ghép thửa lịch sử | So sánh chồng lấn đơn thuần với kết quả có chứng cứ; đo tỷ lệ tìm đúng, Precision/Recall nếu đủ đối chứng. Nếu thiếu chứng cứ pháp lý, chỉ đánh giá tương ứng không gian. |
| EXP-04 | Giao cắt quy hoạch | So sánh diện tích và tỷ lệ với kết quả GIS kiểm tra độc lập, cùng CRS và lớp. |
| EXP-05 | AI và đối soát | So sánh nhập tay với OCR/AI trên chữ in, scan mờ, viết tay. Đo trường đọc đúng, cảnh báo đúng/sai và thời gian gồm sửa lỗi. |

# II. Requirement Specifications

## 1\. Tài khoản

### 1.1 UC-01 - Đăng nhập

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-01 - Đăng nhập |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Admin; Chuyên viên thẩm định | **Secondary Actors:** |     |
| **Trigger:** | Mở ứng dụng. |     |     |
| **Description:** | Đăng nhập bằng tài khoản do Admin cấp. |     |     |
| **Preconditions:** | Tài khoản đã được cấp và chưa bị khóa. |     |     |
| **Postconditions:** | Người dùng vào đúng trang làm việc. |     |     |
| **Normal Flow** | 1\. Nhập tên đăng nhập và mật khẩu.  <br>2\. Hệ thống kiểm tra tài khoản.  <br>3\. Mở trang làm việc theo quyền. |     |     |
| **Alternative Flows:** | Nếu dùng mật khẩu tạm, yêu cầu đổi mật khẩu. |     |     |
| **Exceptions:** | Sai thông tin hoặc tài khoản bị khóa: thông báo và không đăng nhập. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Hằng ngày |     |     |
| **Business Rules:** | BR-C-01, BR-C-02, BR-UI-01 |     |     |
| **Other Information:** | SCR-01 |     |     |
| **Assumptions:** |     |     |     |

### 1.2 UC-02 - Quản lý phiên và mật khẩu

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-02 - Quản lý phiên và mật khẩu |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Admin; Chuyên viên thẩm định | **Secondary Actors:** |     |
| **Trigger:** | Mở menu tài khoản. |     |     |
| **Description:** | Đổi mật khẩu hoặc đăng xuất. |     |     |
| **Preconditions:** | Đã đăng nhập. |     |     |
| **Postconditions:** | Mật khẩu được cập nhật hoặc phiên kết thúc. |     |     |
| **Normal Flow** | 1\. Chọn Đổi mật khẩu.  <br>2\. Nhập mật khẩu cũ và mật khẩu mới, xác nhận.  <br>3\. Hệ thống kiểm tra và lưu mật khẩu mới. |     |     |
| **Alternative Flows:** | Chọn Đăng xuất: kết thúc phiên, về màn hình đăng nhập. |     |     |
| **Exceptions:** | Mật khẩu cũ sai hoặc mật khẩu mới không hợp lệ: không thay đổi. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Khi cần |     |     |
| **Business Rules:** | BR-C-01, BR-C-02 |     |     |
| **Other Information:** | SCR-01 |     |     |
| **Assumptions:** |     |     |     |

## 2\. Quản trị

### 2.1 UC-03 - Quản lý tài khoản

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-03 - Quản lý tài khoản |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Admin | **Secondary Actors:** |     |
| **Trigger:** | Mở Quản lý tài khoản. |     |     |
| **Description:** | Tạo, tìm kiếm, cập nhật, khóa tài khoản và cấp lại mật khẩu. |     |     |
| **Preconditions:** | Đã đăng nhập với quyền Admin. |     |     |
| **Postconditions:** | Tài khoản được lưu; thay đổi quyền có hiệu lực. |     |     |
| **Normal Flow** | 1\. Tìm hoặc chọn tạo tài khoản.  <br>2\. Nhập tên, tên đăng nhập, vai trò và trạng thái.  <br>3\. Lưu thông tin; cấp mật khẩu tạm khi tạo hoặc cấp lại. |     |     |
| **Alternative Flows:** | Có thể khóa hoặc mở khóa tài khoản hiện có. |     |     |
| **Exceptions:** | Tên đăng nhập trùng hoặc thao tác làm mất Admin cuối cùng: không lưu. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Theo nhu cầu |     |     |
| **Business Rules:** | BR-C-01, BR-C-02, BR-AE-01 |     |     |
| **Other Information:** | SCR-02 |     |     |
| **Assumptions:** |     |     |     |

### 2.2 UC-04 - Nhập dữ liệu nguồn

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-04 - Nhập dữ liệu nguồn |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Admin | **Secondary Actors:** |     |
| **Trigger:** | Mở Kho dữ liệu. |     |     |
| **Description:** | Lưu bản gốc và nhập bản đồ, sổ mục kê đã chuẩn hóa vào kho dữ liệu. |     |     |
| **Preconditions:** | Có nguồn được phép sử dụng; đã chuẩn hóa CAD/scan bằng QGIS khi cần. |     |     |
| **Postconditions:** | Bộ dữ liệu nháp được lưu cùng nguồn và kết quả kiểm tra. |     |     |
| **Normal Flow** | 1\. Chọn loại dữ liệu và thời kỳ; tải tệp gốc hoặc chọn tệp đã lưu.  <br>2\. Khai báo nguồn, phạm vi, hệ tọa độ và thông tin quy hoạch nếu có.  <br>3\. Nhập lớp GIS đã chuẩn hóa hoặc Excel mục kê; xem trước các bản ghi.  <br>4\. Hệ thống kiểm tra hình học, số tờ/số thửa, trùng lặp và bản ghi không ghép được.  <br>5\. Lưu bản nháp và chuyển chuyên viên kiểm tra. |     |     |
| **Alternative Flows:** | PDF 1997 có thể lưu trước và trích xuất ở UC-14; scan chưa định vị chỉ lưu nguồn. |     |     |
| **Exceptions:** | Tệp lỗi, không rõ hệ tọa độ hoặc hình học sai: không công bố lớp lỗi; hiển thị lý do. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Theo nhu cầu |     |     |
| **Business Rules:** | BR-C-03, BR-C-04, BR-C-05, BR-C-06, BR-AE-02 |     |     |
| **Other Information:** | SCR-03 |     |     |
| **Assumptions:** |     |     |     |

### 2.3 UC-05 - Hiệu chỉnh và cập nhật bản đồ

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-05 - Hiệu chỉnh và cập nhật bản đồ |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Admin | **Secondary Actors:** |     |
| **Trigger:** | Chọn tờ bản đồ cần hiệu chỉnh. |     |     |
| **Description:** | Tạo phiên bản bản đồ 1997 đã nắn chỉnh từ các điểm được xác minh. |     |     |
| **Preconditions:** | Có bản scan, bản đồ tham chiếu đã kiểm tra và đủ điểm phù hợp. |     |     |
| **Postconditions:** | Phiên bản nháp có thông số, điểm sử dụng và sai số; bản gốc còn nguyên. |     |     |
| **Normal Flow** | 1\. Chọn các điểm đã được duyệt để nắn chỉnh.  <br>2\. Dùng QGIS/GDAL tạo bản đồ hiệu chỉnh và nhập kết quả vào hệ thống.  <br>3\. Ghi thuật toán, danh sách điểm, sai số ở điểm kiểm tra độc lập.  <br>4\. Nếu cần tính giao cắt 1997, nhập polygon đã số hóa trên phiên bản này.  <br>5\. Gửi chuyên viên kiểm tra tại UC-09. |     |     |
| **Alternative Flows:** | Nếu mới có raster, chỉ hiển thị để tham khảo; chưa tính diện tích giao cắt thửa. |     |     |
| **Exceptions:** | Thiếu điểm, sai hệ tọa độ hoặc kết quả không hợp lệ: giữ bản đang dùng, báo lỗi. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Theo nhu cầu |     |     |
| **Business Rules:** | BR-C-03, BR-C-04, BR-C-07, BR-F-02, BR-CP-01, BR-AE-02 |     |     |
| **Other Information:** | SCR-03 |     |     |
| **Assumptions:** |     |     |     |

## 3\. Dữ liệu GIS và tra cứu

### 3.1 UC-06 - Bổ sung điểm khống chế

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-06 - Bổ sung điểm khống chế |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Chuyên viên thẩm định | **Secondary Actors:** |     |
| **Trigger:** | Mở mục Điểm khống chế trên bản đồ. |     |     |
| **Description:** | Bổ sung và xác minh cặp điểm tương ứng giữa bản đồ 1997 và bản đồ tham chiếu. |     |     |
| **Preconditions:** | Có bản scan và lớp tham chiếu đã kiểm tra tọa độ. |     |     |
| **Postconditions:** | Điểm được lưu chờ duyệt hoặc đã duyệt; chưa tự đổi bản đồ. |     |     |
| **Normal Flow** | 1\. Chọn cùng một vị trí trên hai bản đồ.  <br>2\. Ghi nguồn chứng minh, mô tả mốc và mục đích dùng điểm.  <br>3\. Gửi điểm để kiểm tra.  <br>4\. Chuyên viên khác có quyền xem nguồn, xác nhận hoặc từ chối. |     |     |
| **Alternative Flows:** | Chưa đủ căn cứ: lưu nháp, bổ sung sau. |     |     |
| **Exceptions:** | Điểm trùng, ngoài phạm vi hoặc không xác định được vị trí: báo lỗi. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Theo nhu cầu |     |     |
| **Business Rules:** | BR-C-07, BR-C-09, BR-CP-01, BR-AE-03 |     |     |
| **Other Information:** | SCR-05 |     |     |
| **Assumptions:** |     |     |     |

### 3.2 UC-07 - Tra cứu bản đồ và thửa đất

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-07 - Tra cứu bản đồ và thửa đất |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Chuyên viên thẩm định | **Secondary Actors:** |     |
| **Trigger:** | Mở Bản đồ. |     |     |
| **Description:** | Xem hai lớp địa chính, ba lớp quy hoạch và nguồn thông tin từng thửa. |     |     |
| **Preconditions:** | Có ít nhất một lớp được công bố cho sử dụng. |     |     |
| **Postconditions:** | Hiển thị kết quả tra cứu; không thay đổi dữ liệu. |     |     |
| **Normal Flow** | 1\. Bật hoặc tắt lớp theo thời kỳ, điều chỉnh độ trong suốt.  <br>2\. Tìm theo số tờ, số thửa, năm hoặc chọn vị trí trên bản đồ.  <br>3\. Chọn thửa để xem diện tích, loại đất, người sử dụng đất được ghi nhận.  <br>4\. Mở tài liệu nguồn của thông tin cần kiểm tra. |     |     |
| **Alternative Flows:** | Lớp 1997 mới có raster: xem ảnh, không chọn polygon chưa số hóa. |     |     |
| **Exceptions:** | Không có dữ liệu hoặc không có quyền: thông báo rõ. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Hằng ngày |     |     |
| **Business Rules:** | BR-C-02, BR-F-01, BR-F-02, BR-UI-02, BR-UI-03 |     |     |
| **Other Information:** | SCR-04 |     |     |
| **Assumptions:** |     |     |     |

### 3.3 UC-08 - Tìm hồ sơ và chứng cứ

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-08 - Tìm hồ sơ và chứng cứ |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Chuyên viên thẩm định | **Secondary Actors:** |     |
| **Trigger:** | Mở ô tìm kiếm hồ sơ. |     |     |
| **Description:** | Tìm thông tin trong kho nội bộ và mở nguồn gốc. |     |     |
| **Preconditions:** | Có quyền đối với dữ liệu cần tìm. |     |     |
| **Postconditions:** | Trả kết quả có nguồn, không sửa dữ liệu. |     |     |
| **Normal Flow** | 1\. Nhập từ khóa, số tờ, số thửa hoặc chọn năm, loại tài liệu.  <br>2\. Hệ thống tìm trong dữ liệu thuộc tính và nội dung tài liệu đã xử lý.  <br>3\. Mở kết quả, trang nguồn và thông tin thửa liên quan. |     |     |
| **Alternative Flows:** | Nếu chưa có nội dung OCR, vẫn tìm theo thông tin tài liệu; không có kết quả thì cho đổi bộ lọc. |     |     |
| **Exceptions:** | Không đủ quyền: không hiển thị thông tin hạn chế. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Thường xuyên |     |     |
| **Business Rules:** | BR-C-02, BR-C-06, BR-F-04, BR-UI-04 |     |     |
| **Other Information:** | SCR-09 |     |     |
| **Assumptions:** |     |     |     |

### 3.4 UC-09 - Bổ sung và duyệt dữ liệu

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-09 - Bổ sung và duyệt dữ liệu |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Chuyên viên thẩm định | **Secondary Actors:** |     |
| **Trigger:** | Mở mục Duyệt dữ liệu hoặc gửi bổ sung từ hồ sơ. |     |     |
| **Description:** | Bổ sung thuộc tính, hồ sơ, quan hệ thửa; kiểm tra và công bố dữ liệu nháp. |     |     |
| **Preconditions:** | Người gửi có nguồn chứng minh; người duyệt có quyền và khác người gửi. |     |     |
| **Postconditions:** | Dữ liệu được duyệt vào kho chung hoặc trả lại kèm lý do. |     |     |
| **Normal Flow** | 1\. Nhập thông tin cần bổ sung hoặc chọn phiên bản nháp; đính kèm nguồn và gửi duyệt.  <br>2\. Người duyệt xem dữ liệu cũ, dữ liệu mới, tài liệu nguồn và cảnh báo trùng/sai.  <br>3\. Chuyên viên có quyền kiểm tra và chọn duyệt hoặc từ chối.  <br>4\. Hệ thống ghi người duyệt, ngày, lý do; nếu duyệt, công bố phiên bản phù hợp. |     |     |
| **Alternative Flows:** | Có thể yêu cầu bổ sung chứng cứ; phiên bản cũ và phiếu đã lập vẫn được giữ. |     |     |
| **Exceptions:** | Thiếu nguồn, xung đột chưa xử lý hoặc tự duyệt: không công bố. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Theo nhu cầu |     |     |
| **Business Rules:** | BR-C-03, BR-C-06, BR-C-09, BR-AE-02, BR-AE-03 |     |     |
| **Other Information:** | SCR-10 |     |     |
| **Assumptions:** |     |     |     |

## 4\. Thẩm định

### 4.1 UC-10 - Quản lý hồ sơ thẩm định

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-10 - Quản lý hồ sơ thẩm định |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Chuyên viên thẩm định | **Secondary Actors:** |     |
| **Trigger:** | Mở Hồ sơ thẩm định. |     |     |
| **Description:** | Tạo, tìm kiếm và tiếp tục xử lý hồ sơ. |     |     |
| **Preconditions:** | Đã đăng nhập và có quyền nghiệp vụ. |     |     |
| **Postconditions:** | Hồ sơ có mã, người phụ trách, trạng thái và ghi chú. |     |     |
| **Normal Flow** | 1\. Tạo hồ sơ mới hoặc tìm hồ sơ theo mã, số thửa hay trạng thái.  <br>2\. Nhập tên hồ sơ, thông tin nhận diện thửa nếu biết và nội dung cần đối chiếu.  <br>3\. Lưu và mở trang xử lý hồ sơ. |     |     |
| **Alternative Flows:** | Có thể lưu nháp khi chưa đủ tài liệu; mở lại để tiếp tục. |     |     |
| **Exceptions:** | Không có quyền hoặc hồ sơ đã hoàn tất: không sửa trực tiếp. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Hằng ngày |     |     |
| **Business Rules:** | BR-C-02, BR-C-08, BR-AE-04 |     |     |
| **Other Information:** | SCR-06 |     |     |
| **Assumptions:** |     |     |     |

### 4.2 UC-11 - Dựng thửa và phân tích bản đồ

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-11 - Dựng thửa và phân tích bản đồ |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Chuyên viên thẩm định | **Secondary Actors:** |     |
| **Trigger:** | Chọn Phân tích bản đồ trong hồ sơ. |     |     |
| **Description:** | Dựng thửa từ tọa độ, tìm thửa lịch sử và tính giao cắt quy hoạch. |     |     |
| **Preconditions:** | Có hồ sơ và các lớp phù hợp; biết hệ tọa độ đầu vào. |     |     |
| **Postconditions:** | Kết quả gắn với hồ sơ, phiên bản tọa độ và lớp đã dùng. |     |     |
| **Normal Flow** | 1\. Nhập hoặc dán bảng điểm góc theo thứ tự; có thể dùng tọa độ AI đã xác minh.  <br>2\. Kiểm tra hệ tọa độ, thứ tự điểm và hình học; hiển thị thửa để xác nhận.  <br>3\. Tìm các thửa 1997 và 2014 giao với thửa mục tiêu; hiển thị diện tích, tỷ lệ và nguồn.  <br>4\. Tính giao cắt riêng với từng lớp quy hoạch, hiển thị loại đất, phần chưa phủ và cảnh báo.  <br>5\. Chuyên viên kiểm tra kết quả; nếu có chứng cứ, xác nhận quan hệ lịch sử hoặc ghi chưa rõ. |     |     |
| **Alternative Flows:** | Nếu chỉ có một điểm, tìm thửa trong lớp hiện có thay vì tự dựng ranh giới. Lớp 1997 chưa có polygon: chỉ xem ảnh đã định vị. |     |     |
| **Exceptions:** | Tọa độ sai, polygon tự cắt hoặc lớp chưa đủ điều kiện: không tính phần đó; báo rõ. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Hằng ngày |     |     |
| **Business Rules:** | BR-C-04, BR-C-08, BR-F-01, BR-F-02, BR-F-03, BR-CP-02, BR-CP-03, BR-UI-03 |     |     |
| **Other Information:** | SCR-07 |     |     |
| **Assumptions:** |     |     |     |

### 4.3 UC-12 - Lập và xuất phiếu phân tích

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-12 - Lập và xuất phiếu phân tích |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Chuyên viên thẩm định | **Secondary Actors:** |     |
| **Trigger:** | Chọn Xuất phiếu trong hồ sơ. |     |     |
| **Description:** | Tổng hợp kết quả và chứng cứ để chuyên viên sử dụng khi thẩm định. |     |     |
| **Preconditions:** | Có kết quả phân tích hoặc ghi rõ nội dung chưa đủ dữ liệu. |     |     |
| **Postconditions:** | Phiếu PDF có mã, phiên bản, nguồn, cảnh báo và người xác nhận. |     |     |
| **Normal Flow** | 1\. Xem lại tọa độ, lịch sử, quy hoạch, cảnh báo và tài liệu.  <br>2\. Ghi nhận xét, phần còn thiếu và xác nhận kết quả.  <br>3\. Hệ thống lưu phiên bản phiếu, xuất PDF; hoàn tất hồ sơ khi xuất thành công. |     |     |
| **Alternative Flows:** | Có thể xem trước hoặc lưu nháp; cần sửa sau hoàn tất thì tạo phiên bản mới. |     |     |
| **Exceptions:** | Lỗi xuất PDF: giữ dữ liệu đã lưu, cho xuất lại; không mất hồ sơ. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Thường xuyên |     |     |
| **Business Rules:** | BR-C-08, BR-F-03, BR-F-04, BR-AE-04, BR-UI-05 |     |     |
| **Other Information:** | SCR-07 |     |     |
| **Assumptions:** |     |     |     |

## 5\. Hồ sơ và AI

### 5.1 UC-13 - Tải hồ sơ và gắn nguồn

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-13 - Tải hồ sơ và gắn nguồn |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Chuyên viên thẩm định | **Secondary Actors:** |     |
| **Trigger:** | Chọn Thêm tài liệu trong hồ sơ. |     |     |
| **Description:** | Tải PDF, ảnh và gắn tài liệu chứng minh cho thông tin địa chính. |     |     |
| **Preconditions:** | Có quyền xử lý hồ sơ và tài liệu. |     |     |
| **Postconditions:** | Tệp gốc và liên kết nguồn được lưu. |     |     |
| **Normal Flow** | 1\. Chọn PDF hoặc ảnh, loại tài liệu và nguồn cung cấp.  <br>2\. Hệ thống kiểm tra tệp và lưu bản gốc.  <br>3\. Chọn trang hoặc vùng chứa thông tin; gắn với hồ sơ, thửa hoặc trường dữ liệu.  <br>4\. Mở lại nguồn để kiểm tra. |     |     |
| **Alternative Flows:** | Tài liệu chưa đọc được vẫn lưu và đánh dấu; tài liệu có thể gửi bổ sung kho chung tại UC-09. |     |     |
| **Exceptions:** | Tệp không hợp lệ, quá giới hạn hoặc không có quyền: từ chối. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Hằng ngày |     |     |
| **Business Rules:** | BR-C-02, BR-C-03, BR-C-06, BR-UI-04 |     |     |
| **Other Information:** | SCR-08 |     |     |
| **Assumptions:** |     |     |     |

### 5.2 UC-14 - AI đọc và kiểm tra dữ liệu

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-14 - AI đọc và kiểm tra dữ liệu |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Chuyên viên thẩm định | **Secondary Actors:** |     |
| **Trigger:** | Chọn Đọc tài liệu bằng AI. |     |     |
| **Description:** | Đọc PDF/ảnh, trích xuất thông tin và cho phép chuyên viên sửa, xác nhận. |     |     |
| **Preconditions:** | Có tài liệu được phép xử lý; OCR/AI đã cấu hình. |     |     |
| **Postconditions:** | Giá trị đã xác nhận được lưu cùng nguồn; giá trị chưa rõ không được dùng như dữ liệu đúng. |     |     |
| **Normal Flow** | 1\. Chọn tài liệu hoặc trang cần đọc.  <br>2\. Hệ thống lấy chữ có sẵn hoặc OCR, dùng AI trích xuất số tờ, số thửa, tên, diện tích, loại đất và tọa độ nếu có.  <br>3\. Hiển thị dữ liệu đọc được cạnh tài liệu gốc.  <br>4\. Chuyên viên sửa lỗi, xác nhận trường đúng hoặc đánh dấu không đọc được.  <br>5\. Lưu dữ liệu đã xác nhận và nguồn tương ứng. |     |     |
| **Alternative Flows:** | Nếu AI chậm, lỗi hoặc chữ viết tay quá mờ, cho phép nhập tay và gắn nguồn. |     |     |
| **Exceptions:** | Không có quyền hoặc tệp hỏng: dừng xử lý; không tạo dữ liệu đã xác minh. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Thường xuyên |     |     |
| **Business Rules:** | BR-C-02, BR-C-06, BR-C-10, BR-AE-05, BR-UI-04 |     |     |
| **Other Information:** | SCR-08 |     |     |
| **Assumptions:** |     |     |     |

### 5.3 UC-15 - Đối soát và đề xuất bổ sung

#### a. Functional Description

|     |     |     |     |
| --- | --- | --- | --- |
| **UC ID and Name:** | UC-15 - Đối soát và đề xuất bổ sung |     |     |
| **Created By:** |     | **Date Created:** |     |
| **Primary Actor:** | Chuyên viên thẩm định | **Secondary Actors:** |     |
| **Trigger:** | Chọn Đối soát trong hồ sơ. |     |     |
| **Description:** | Phát hiện khác biệt, thông tin còn thiếu và gợi ý nội dung cần xác minh. |     |     |
| **Preconditions:** | Có dữ liệu đã xác nhận hoặc kết quả phân tích phù hợp. |     |     |
| **Postconditions:** | Danh sách cảnh báo, nguồn và nhận xét được lưu. |     |     |
| **Normal Flow** | 1\. Chọn tài liệu và dữ liệu cần đối chiếu.  <br>2\. Hệ thống so sánh số tờ, số thửa, tên, diện tích và loại đất theo đúng thời kỳ; kiểm tra nguồn và khác biệt.  <br>3\. Hiển thị giá trị hai bên, nguồn và lý do cần kiểm tra.  <br>4\. AI có thể diễn giải hoặc gợi ý tài liệu cần tìm; nếu có danh mục kiểm tra đã duyệt thì dùng danh mục đó.  <br>5\. Chuyên viên xác nhận cảnh báo, ghi nhận cần bổ sung hoặc giải thích khác biệt. |     |     |
| **Alternative Flows:** | Không tìm thấy tài liệu: ghi chưa tìm thấy, không kết luận không tồn tại. AI lỗi: vẫn hiển thị kết quả đối soát theo quy tắc. |     |     |
| **Exceptions:** | Thiếu dữ liệu để so sánh: đánh dấu chưa đủ căn cứ; không tự suy diễn. |     |     |
| **Priority:** | Cao |     |     |
| **Frequency of Use:** | Thường xuyên |     |     |
| **Business Rules:** | BR-C-10, BR-F-03, BR-F-04, BR-AE-05, BR-UI-05 |     |     |
| **Other Information:** | SCR-09 |     |     |
| **Assumptions:** |     |     |     |

# III. Design Specifications

Các bảng mô tả trường hiển thị và thao tác dữ liệu. Hình giao diện để trống. C: tạo; R: đọc; U: cập nhật; D: xóa. Dữ liệu chứng cứ không xóa vật lý trong bản thử nghiệm.

## 1\. Common Feature

### SCR-01 - Đăng nhập và tài khoản

##### UI Design

| **Field Name** | **Field Type** | **Description** |
| --- | --- | --- |
| Tên đăng nhập | Text box | Bắt buộc. |
| Mật khẩu | Password | Che ký tự. |
| Mật khẩu cũ/mới | Password | Chỉ hiện khi đổi mật khẩu. |
| Đăng nhập / Lưu / Đăng xuất | Button | Thực hiện thao tác tương ứng. |

##### UC Specification

UC-01, UC-02

##### Database Access

| **Table** | **CRUD** | **Description** |
| --- | --- | --- |
| users | R, U | Xác thực và đổi mật khẩu. |
| audit_logs | C   | Ghi thao tác. |

## 2\. Admin Feature

### SCR-02 - Quản lý tài khoản

##### UI Design

| **Field Name** | **Field Type** | **Description** |
| --- | --- | --- |
| Tìm kiếm | Text box | Theo tên hoặc tên đăng nhập. |
| Danh sách | Table | Tên, vai trò, trạng thái. |
| Thông tin tài khoản | Form | Tên, tên đăng nhập, vai trò, trạng thái. |
| Lưu / Khóa / Cấp lại mật khẩu | Button | Cập nhật theo quyền Admin. |

##### UC Specification

UC-03

##### Database Access

| **Table** | **CRUD** | **Description** |
| --- | --- | --- |
| users | C, R, U | Quản lý tài khoản. |
| audit_logs | C   | Ghi thay đổi quyền và trạng thái. |

### SCR-03 - Kho dữ liệu

##### UI Design

| **Field Name** | **Field Type** | **Description** |
| --- | --- | --- |
| Loại dữ liệu, năm | Select | 1997, 2014 hoặc một trong ba lớp quy hoạch. |
| Tệp nguồn / Tệp đã chuẩn hóa | File upload | CAD, scan, Excel, PDF; GeoPackage/GeoTIFF đã xử lý khi phù hợp. |
| Thông tin nguồn | Form | Tên nguồn, phạm vi, CRS; quyết định và hiệu lực nếu có. |
| Kết quả kiểm tra | Table | Bản ghi hợp lệ, lỗi, không ghép được. |
| Phiên bản hiệu chỉnh | Form | Thuật toán, điểm sử dụng, sai số kiểm tra, tệp kết quả. |
| Lưu / Gửi duyệt | Button | Lưu nháp, không công bố trực tiếp. |

##### UC Specification

UC-04, UC-05

##### Database Access

| **Table** | **CRUD** | **Description** |
| --- | --- | --- |
| source_files | C, R | Lưu và đọc nguồn. |
| datasets | C, R, U | Quản lý các phiên bản lớp. |
| parcel_versions / planning_zones | C, R | Nhập hình học. |
| attribute_records | C, R | Nhập thuộc tính. |
| control_points | R   | Đọc điểm đã duyệt. |
| contributions / audit_logs | C   | Gửi duyệt và ghi nhật ký. |

## 3\. Appraisal Specialist Feature

### SCR-04 - Bản đồ

##### UI Design

| **Field Name** | **Field Type** | **Description** |
| --- | --- | --- |
| Lớp bản đồ | Checkbox / Slider | Bật tắt, độ trong suốt. |
| Số tờ, số thửa, năm | Search form | Tìm theo bộ bản đồ. |
| Bản đồ | Map | Phóng to, chọn vị trí, chọn thửa. |
| Thông tin thửa | Panel | Tên ghi nhận, diện tích, loại đất, năm, trạng thái. |
| Xem nguồn | Link | Mở tài liệu và vị trí thông tin. |

##### UC Specification

UC-07

##### Database Access

| **Table** | **CRUD** | **Description** |
| --- | --- | --- |
| datasets / parcel_versions / planning_zones | R   | Đọc lớp đã công bố. |
| attribute_records / evidence_links / source_files | R   | Đọc thuộc tính và nguồn. |

### SCR-05 - Điểm khống chế

##### UI Design

| **Field Name** | **Field Type** | **Description** |
| --- | --- | --- |
| Tờ bản đồ, lớp tham chiếu | Select | Chọn cặp lớp. |
| Hai vị trí tương ứng | Map | Chọn điểm ảnh và tọa độ tham chiếu. |
| Nguồn, ghi chú, mục đích | Form | Điểm nắn chỉnh hoặc điểm kiểm tra. |
| Danh sách điểm | Table | Trạng thái, nguồn, sai số nếu có. |
| Gửi / Duyệt / Từ chối | Button | Duyệt theo quyền và không tự duyệt. |

##### UC Specification

UC-06

##### Database Access

| **Table** | **CRUD** | **Description** |
| --- | --- | --- |
| datasets / source_files | R   | Đọc bản đồ và nguồn. |
| control_points | C, R, U | Ghi và kiểm tra điểm. |
| audit_logs | C   | Ghi thao tác duyệt. |

### SCR-06 - Danh sách hồ sơ

##### UI Design

| **Field Name** | **Field Type** | **Description** |
| --- | --- | --- |
| Tìm kiếm | Text box | Mã hồ sơ, số thửa. |
| Trạng thái | Select | Nháp, đang xử lý, hoàn tất. |
| Danh sách hồ sơ | Table | Mã, tên, người phụ trách, trạng thái. |
| Tên, nội dung | Form | Thông tin tạo hoặc sửa hồ sơ. |
| Tạo / Mở / Lưu | Button | Thao tác trong phạm vi quyền. |

##### UC Specification

UC-10

##### Database Access

| **Table** | **CRUD** | **Description** |
| --- | --- | --- |
| appraisal_cases | C, R, U | Quản lý hồ sơ. |
| audit_logs | C   | Ghi thay đổi. |

### SCR-07 - Chi tiết hồ sơ

##### UI Design

| **Field Name** | **Field Type** | **Description** |
| --- | --- | --- |
| Tọa độ và hệ tọa độ | Table / Select | Thứ tự đỉnh, X, Y; kiểm tra trước khi dựng. |
| Bản đồ thửa mục tiêu | Map | Xem ranh giới và lớp chồng lấn. |
| Kết quả lịch sử | Table | Ứng viên, diện tích giao cắt, nguồn, trạng thái quan hệ. |
| Kết quả quy hoạch | Table | Từng lớp, loại đất, diện tích, tỷ lệ và vùng thiếu dữ liệu. |
| Nhận xét | Text area | Nội dung đã xác minh và phần còn thiếu. |
| Phân tích / Xem nguồn / Xuất phiếu | Button | Thực hiện phân tích và tạo PDF. |

##### UC Specification

UC-11, UC-12

##### Database Access

| **Table** | **CRUD** | **Description** |
| --- | --- | --- |
| appraisal_cases | R, U | Lưu trạng thái. |
| case_inputs / analysis_results | C, R | Lưu đầu vào và kết quả theo phiên bản. |
| datasets / parcel_versions / planning_zones | R   | Truy vấn không gian. |
| attribute_records / evidence_links / source_files | R   | Tra cứu nguồn. |
| parcel_relations | C, R, U | Xác nhận quan hệ có chứng cứ trong hồ sơ. |
| findings | R   | Đọc cảnh báo. |
| appraisal_reports / audit_logs | C, R | Lưu phiếu và nhật ký. |

### SCR-08 - Tài liệu và đọc AI

##### UI Design

| **Field Name** | **Field Type** | **Description** |
| --- | --- | --- |
| Tệp, loại, nguồn | File upload / Form | PDF hoặc ảnh được phép xử lý. |
| Tài liệu | PDF / Image viewer | Mở đúng trang/vùng. |
| Kết quả đọc | Table | Trường, giá trị đọc được, giá trị sửa, trạng thái. |
| Đọc AI / Nhập tay / Xác nhận | Button | Chỉ lưu dữ liệu đã kiểm tra làm kết quả xác minh. |
| Gắn nguồn / Gửi bổ sung | Button | Liên kết trường với nguồn; gửi kho chung nếu cần. |

##### UC Specification

UC-13, UC-14

##### Database Access

| **Table** | **CRUD** | **Description** |
| --- | --- | --- |
| source_files | C, R | Lưu, mở tài liệu. |
| extracted_fields | C, R, U | Lưu kết quả đọc và xác nhận. |
| evidence_links | C, R | Gắn nguồn. |
| appraisal_cases | R   | Kiểm tra hồ sơ. |
| contributions / audit_logs | C   | Gửi bổ sung và ghi nhật ký. |

### SCR-09 - Đối soát và tìm chứng cứ

##### UI Design

| **Field Name** | **Field Type** | **Description** |
| --- | --- | --- |
| Bộ lọc tìm kiếm | Search form | Từ khóa, số tờ, số thửa, năm, loại tài liệu. |
| Kết quả tìm | Table | Nguồn, trang, nội dung phù hợp. |
| Cảnh báo | Table | Hai giá trị, nguồn, khác biệt, trạng thái. |
| Nội dung cần bổ sung | Text area | Đề xuất của hệ thống và nhận xét chuyên viên. |
| Đối soát / Xem nguồn / Lưu | Button | Chạy kiểm tra và lưu kết quả. |

##### UC Specification

UC-15, UC-08

##### Database Access

| **Table** | **CRUD** | **Description** |
| --- | --- | --- |
| source_files / evidence_links / attribute_records | R   | Tìm tài liệu, thuộc tính và nguồn. |
| extracted_fields / analysis_results / parcel_relations | R   | Đọc nội dung đã xử lý và dữ liệu đã xác minh. |
| findings | C, R, U | Lưu cảnh báo và nhận xét. |

### SCR-10 - Duyệt dữ liệu

##### UI Design

| **Field Name** | **Field Type** | **Description** |
| --- | --- | --- |
| Danh sách đề xuất | Table | Loại, người gửi, ngày, trạng thái. |
| Thông tin bổ sung | Form | Đối tượng, giá trị mới, nguồn và ghi chú. |
| Thông tin trước/sau | Panel | Giá trị cũ, mới, nguồn và cảnh báo. |
| Lý do | Text area | Bắt buộc khi từ chối. |
| Gửi / Duyệt / Từ chối | Button | Chỉ chuyên viên khác người gửi được duyệt. |

##### UC Specification

UC-09

##### Database Access

| **Table** | **CRUD** | **Description** |
| --- | --- | --- |
| contributions | C, R, U | Gửi, xem và quyết định đề xuất. |
| datasets / attribute_records / parcel_relations | R, U | Công bố phiên bản hoặc thông tin đã duyệt. |
| source_files / evidence_links | R   | Kiểm tra nguồn. |
| audit_logs | C   | Ghi quyết định. |

# IV. Appendix

## 3\. Business Rules

### 3.1 Constraint

| **ID** | **Category** | **Rule Definition** |
| --- | --- | --- |
| BR-C-01 | Constraint | Tên đăng nhập duy nhất; chỉ có hai vai trò Admin và Chuyên viên thẩm định. Mật khẩu không lưu dạng rõ. |
| BR-C-02 | Constraint | Kiểm tra quyền ở máy chủ đối với mọi thao tác, hồ sơ và tệp. Admin không mặc nhiên có quyền xác minh nghiệp vụ. |
| BR-C-03 | Constraint | Giữ nguyên tài liệu gốc; hiệu chỉnh và cập nhật tạo phiên bản mới, có nguồn và lịch sử. |
| BR-C-04 | Constraint | Chỉ tính toán trên hình học hợp lệ, có hệ tọa độ xác định và cùng hệ tham chiếu phù hợp. |
| BR-C-05 | Constraint | Số tờ và số thửa phải đi kèm bộ bản đồ, thời kỳ; không dùng số thửa đơn lẻ làm khóa xuyên năm. |
| BR-C-06 | Constraint | Thông tin xác minh phải có nguồn. Tệp tải lên được kiểm tra định dạng, dung lượng và quyền sử dụng. |
| BR-C-07 | Constraint | Điểm khống chế phải có căn cứ, phân biệt điểm nắn chỉnh và điểm kiểm tra; chỉ dùng điểm đã duyệt. |
| BR-C-08 | Constraint | Hồ sơ hoàn tất không sửa trực tiếp; thay đổi đầu vào hoặc lớp cần chạy lại phân tích và lập phiên bản phiếu mới. |
| BR-C-09 | Constraint | Không tự duyệt đóng góp của mình. Dữ liệu chưa duyệt không được công bố vào kho dùng chung. |
| BR-C-10 | Constraint | AI không tự ghi đè dữ liệu xác minh, không tự chạy truy vấn ghi DB và không đưa ra kết luận pháp lý. |

### 3.2 Facts

| **ID** | **Category** | **Rule Definition** |
| --- | --- | --- |
| BR-F-01 | Facts | Diện tích ghi trong hồ sơ khác với diện tích tính từ polygon; hiển thị riêng hai giá trị. |
| BR-F-02 | Facts | Raster 1997 chưa số hóa chỉ dùng để xem; lớp chưa đủ điều kiện hoặc chưa phủ không đồng nghĩa không giao cắt. |
| BR-F-03 | Facts | Chồng lấn không gian không chứng minh chuyển quyền, tách/hợp thửa hay ranh giới pháp lý. |
| BR-F-04 | Facts | Không tìm thấy tài liệu không có nghĩa tài liệu không tồn tại. Thiếu thông tin không mặc nhiên là vi phạm. |

### 3.3 Computation

| **ID** | **Category** | **Rule Definition** |
| --- | --- | --- |
| BR-CP-01 | Computation | RMSE vị trí bằng căn bậc hai của trung bình bình phương sai số khoảng cách tại các điểm kiểm tra độc lập; ghi số điểm và đơn vị mét. |
| BR-CP-02 | Computation | Diện tích giao cắt tính bằng diện tích phần giao của polygon trên hệ tọa độ phẳng phù hợp; tỷ lệ bằng diện tích giao chia diện tích hình học thửa mục tiêu nhân 100%. |
| BR-CP-03 | Computation | Tính riêng từng lớp quy hoạch và từng thời kỳ. Cảnh báo vùng thiếu phủ hoặc vùng chồng nhau; không cộng tỷ lệ thành kết luận sai. |

### 3.4 Action Enablers

| **ID** | **Category** | **Rule Definition** |
| --- | --- | --- |
| BR-AE-01 | Action Enablers | Khi tài khoản bị khóa hoặc quyền thay đổi, các phiên liên quan phải bị thu hồi hoặc kiểm tra lại; không khóa Admin cuối cùng. |
| BR-AE-02 | Action Enablers | Khi dữ liệu nhập hoặc hiệu chỉnh hợp lệ, tạo bản nháp; chỉ công bố sau khi chuyên viên duyệt. |
| BR-AE-03 | Action Enablers | Khi gửi đề xuất, lưu người gửi, nguồn và giá trị trước/sau; duyệt hoặc từ chối phải ghi người duyệt và lý do phù hợp. |
| BR-AE-04 | Action Enablers | Khi hoàn tất hồ sơ, lưu phiếu cùng phiên bản đầu vào, kết quả và chứng cứ; chỉ hoàn tất khi tạo phiếu thành công. |
| BR-AE-05 | Action Enablers | Khi AI lỗi hoặc không đọc được, cho nhập tay; đối soát theo quy tắc vẫn hoạt động. Chỉ dùng danh mục hồ sơ bổ sung đã được kiểm tra nếu có. |

### 3.5 Interface

| **ID** | **Category** | **Rule Definition** |
| --- | --- | --- |
| BR-UI-01 | Interface | Che mật khẩu, thông báo lỗi đăng nhập chung và yêu cầu đăng nhập lại khi hết phiên. |
| BR-UI-02 | Interface | Bản đồ có tên lớp, năm, chú giải và điều chỉnh độ trong suốt; trạng thái không chỉ thể hiện bằng màu. |
| BR-UI-03 | Interface | Hiển thị trạng thái xác minh, sai số nếu có, vùng thiếu dữ liệu; phân biệt diện tích ghi nhận và diện tích tính. |
| BR-UI-04 | Interface | Kết quả AI và thông tin thửa mở được tài liệu nguồn theo trang/vùng hoặc sheet/dòng; nếu chưa rõ phải ghi rõ. |
| BR-UI-05 | Interface | Cảnh báo và phiếu có nguồn, phần chưa xác minh, nhận xét và người xác nhận; dùng ngôn ngữ hỗ trợ thẩm định, không kết luận thay cơ quan có thẩm quyền. |
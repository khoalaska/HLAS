CREATE TABLE hlas.source_files (
    id uuid CONSTRAINT pk_source_files PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    original_name varchar(255) NOT NULL,
    storage_key text NOT NULL,
    mime_type varchar(100) NOT NULL,
    size_bytes bigint NOT NULL,
    sha256 varchar(64) NOT NULL,
    document_type varchar(80) NOT NULL,
    file_kind varchar(20) NOT NULL,
    scope_type varchar(30) NOT NULL,
    document_status varchar(30) NOT NULL DEFAULT 'RECEIVED',
    document_date date,
    page_count integer,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_source_files_storage_key UNIQUE (storage_key),
    CONSTRAINT fk_source_files_created_by FOREIGN KEY (created_by)
        REFERENCES hlas.users(id) ON DELETE RESTRICT,
    CONSTRAINT ck_source_files_name CHECK (btrim(original_name) <> ''),
    CONSTRAINT ck_source_files_storage_key CHECK (btrim(storage_key) <> ''),
    CONSTRAINT ck_source_files_mime CHECK (btrim(mime_type) <> ''),
    CONSTRAINT ck_source_files_size CHECK (size_bytes > 0),
    CONSTRAINT ck_source_files_sha256 CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_source_files_document_type CHECK (btrim(document_type) <> ''),
    CONSTRAINT ck_source_files_kind CHECK (file_kind IN ('ORIGINAL', 'DERIVED')),
    CONSTRAINT ck_source_files_scope CHECK (scope_type IN ('BASE', 'CASE', 'RESTRICTED')),
    CONSTRAINT ck_source_files_status CHECK (
        document_status IN ('RECEIVED', 'DRAFT', 'REVIEWED', 'REVOKED')
    ),
    CONSTRAINT ck_source_files_page_count CHECK (page_count IS NULL OR page_count > 0)
);

CREATE TABLE hlas.source_regions (
    id uuid CONSTRAINT pk_source_regions PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    source_file_id uuid NOT NULL,
    locator_type varchar(30) NOT NULL,
    locator jsonb NOT NULL,
    raw_text text,
    extraction_method varchar(30) NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_source_regions_source_file FOREIGN KEY (source_file_id)
        REFERENCES hlas.source_files(id) ON DELETE RESTRICT,
    CONSTRAINT fk_source_regions_created_by FOREIGN KEY (created_by)
        REFERENCES hlas.users(id) ON DELETE RESTRICT,
    CONSTRAINT ck_source_regions_locator_type CHECK (
        locator_type IN ('PDF_REGION', 'IMAGE_REGION', 'EXCEL_CELL', 'CAD_ENTITY', 'FILE')
    ),
    CONSTRAINT ck_source_regions_locator_version CHECK (
        (jsonb_typeof(locator) = 'object' AND locator -> 'v' = '1'::jsonb) IS TRUE
    ),
    CONSTRAINT ck_source_regions_extraction_method CHECK (
        extraction_method IN ('PARSER', 'OCR', 'AI_VISION', 'MANUAL')
    )
);

CREATE INDEX idx_source_regions_source_file ON hlas.source_regions (source_file_id);

-- Giữ định danh và nội dung nguồn, chỉ cho chuyển trạng thái có kiểm soát.
CREATE FUNCTION hlas.guard_source_file() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, hlas
AS $$
BEGIN
    IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
        RAISE EXCEPTION 'Không được xóa vật lý nguồn tài liệu'
            USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.document_status IS DISTINCT FROM 'RECEIVED' THEN
            RAISE EXCEPTION 'Nguồn tài liệu mới phải ở trạng thái RECEIVED'
                USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    IF (to_jsonb(NEW) - 'document_status') IS DISTINCT FROM (to_jsonb(OLD) - 'document_status') THEN
        RAISE EXCEPTION 'Tạo nguồn mới thay vì sửa định danh hoặc metadata nguồn'
            USING ERRCODE = '23514';
    END IF;

    IF NEW.document_status IS NOT DISTINCT FROM OLD.document_status THEN
        RETURN NEW;
    END IF;

    IF (
        (OLD.document_status = 'RECEIVED' AND NEW.document_status IN ('DRAFT', 'REVIEWED', 'REVOKED'))
        OR (OLD.document_status = 'DRAFT' AND NEW.document_status IN ('REVIEWED', 'REVOKED'))
        OR (OLD.document_status = 'REVIEWED' AND NEW.document_status = 'REVOKED')
    ) IS NOT TRUE THEN
        RAISE EXCEPTION 'Chuyển trạng thái nguồn tài liệu không hợp lệ'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_source_file
BEFORE INSERT OR UPDATE OR DELETE ON hlas.source_files
FOR EACH ROW EXECUTE FUNCTION hlas.guard_source_file();

CREATE TRIGGER trg_guard_source_files_truncate
BEFORE TRUNCATE ON hlas.source_files
FOR EACH STATEMENT EXECUTE FUNCTION hlas.guard_source_file();

-- Vùng bao chuẩn hóa phải có diện tích dương.
CREATE FUNCTION hlas.validate_source_bbox(bounds jsonb) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, hlas
AS $$
DECLARE
    left_edge numeric;
    top_edge numeric;
    right_edge numeric;
    bottom_edge numeric;
BEGIN
    IF jsonb_typeof(bounds) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Vùng bao phải là mảng tọa độ'
            USING ERRCODE = '23514';
    END IF;

    IF jsonb_array_length(bounds) <> 4 OR EXISTS (
        SELECT 1
        FROM jsonb_array_elements(bounds) AS component(value)
        WHERE jsonb_typeof(component.value) IS DISTINCT FROM 'number'
    ) THEN
        RAISE EXCEPTION 'Vùng bao phải có đúng bốn tọa độ số'
            USING ERRCODE = '23514';
    END IF;

    left_edge := (bounds ->> 0)::numeric;
    top_edge := (bounds ->> 1)::numeric;
    right_edge := (bounds ->> 2)::numeric;
    bottom_edge := (bounds ->> 3)::numeric;

    IF left_edge < 0 OR top_edge < 0 OR right_edge > 1 OR bottom_edge > 1
        OR left_edge >= right_edge OR top_edge >= bottom_edge THEN
        RAISE EXCEPTION 'Vùng bao phải nằm trong khoảng 0 đến 1 và có diện tích dương'
            USING ERRCODE = '23514';
    END IF;
END;
$$;

-- Giữ vị trí bất biến để các liên kết lịch sử luôn mở đúng bản gốc.
CREATE FUNCTION hlas.guard_source_region() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, hlas
AS $$
DECLARE
    origin_kind varchar(20);
    origin_page_count integer;
    page_number numeric;
    entity_handles jsonb;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'Tạo vùng nguồn mới thay vì sửa hoặc xóa vùng cũ'
            USING ERRCODE = '23514';
    END IF;

    SELECT f.file_kind, f.page_count
    INTO origin_kind, origin_page_count
    FROM hlas.source_files AS f
    WHERE f.id = NEW.source_file_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Không tìm thấy file gốc của vùng nguồn'
            USING ERRCODE = '23503';
    END IF;

    IF origin_kind <> 'ORIGINAL' THEN
        RAISE EXCEPTION 'Vùng nguồn phải trỏ tới file gốc'
            USING ERRCODE = '23514';
    END IF;

    CASE NEW.locator_type
        WHEN 'PDF_REGION' THEN
            IF jsonb_typeof(NEW.locator -> 'page') IS DISTINCT FROM 'number' THEN
                RAISE EXCEPTION 'Vị trí PDF phải có số trang'
                    USING ERRCODE = '23514';
            END IF;

            page_number := (NEW.locator ->> 'page')::numeric;
            IF page_number < 1 OR page_number > 2147483647 OR page_number <> trunc(page_number)
                OR (origin_page_count IS NOT NULL AND page_number > origin_page_count) THEN
                RAISE EXCEPTION 'Số trang PDF không hợp lệ'
                    USING ERRCODE = '23514';
            END IF;

            IF NEW.locator ? 'bbox' THEN
                PERFORM hlas.validate_source_bbox(NEW.locator -> 'bbox');
            END IF;

        WHEN 'IMAGE_REGION' THEN
            PERFORM hlas.validate_source_bbox(NEW.locator -> 'bbox');

        WHEN 'EXCEL_CELL' THEN
            IF jsonb_typeof(NEW.locator -> 'sheet') IS DISTINCT FROM 'string'
                OR btrim(NEW.locator ->> 'sheet') = ''
                OR jsonb_typeof(NEW.locator -> 'range') IS DISTINCT FROM 'string'
                OR (NEW.locator ->> 'range') !~ '^[A-Za-z]{1,3}[1-9][0-9]{0,6}(:[A-Za-z]{1,3}[1-9][0-9]{0,6})?$' THEN
                RAISE EXCEPTION 'Vị trí Excel phải có tên sheet và địa chỉ ô hoặc dải ô'
                    USING ERRCODE = '23514';
            END IF;

        WHEN 'CAD_ENTITY' THEN
            entity_handles := NEW.locator -> 'entity_handles';
            IF jsonb_typeof(entity_handles) IS DISTINCT FROM 'array' THEN
                RAISE EXCEPTION 'Vị trí CAD phải có danh sách mã thực thể'
                    USING ERRCODE = '23514';
            END IF;

            IF jsonb_array_length(entity_handles) = 0 OR EXISTS (
                SELECT 1
                FROM jsonb_array_elements(entity_handles) AS handle(value)
                WHERE jsonb_typeof(handle.value) IS DISTINCT FROM 'string'
                    OR (handle.value #>> '{}') !~ '^[0-9A-Fa-f]+$'
            ) THEN
                RAISE EXCEPTION 'Danh sách thực thể CAD phải có mã thập lục phân hợp lệ'
                    USING ERRCODE = '23514';
            END IF;

        WHEN 'FILE' THEN
            IF NEW.locator IS DISTINCT FROM '{"v":1}'::jsonb THEN
                RAISE EXCEPTION 'Tham chiếu cả file chỉ chứa phiên bản locator'
                    USING ERRCODE = '23514';
            END IF;

        ELSE
            RAISE EXCEPTION 'Loại vị trí nguồn không hợp lệ'
                USING ERRCODE = '23514';
    END CASE;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_source_region
BEFORE INSERT OR UPDATE OR DELETE ON hlas.source_regions
FOR EACH ROW EXECUTE FUNCTION hlas.guard_source_region();

CREATE TRIGGER trg_guard_source_regions_truncate
BEFORE TRUNCATE ON hlas.source_regions
FOR EACH STATEMENT EXECUTE FUNCTION hlas.guard_source_region();

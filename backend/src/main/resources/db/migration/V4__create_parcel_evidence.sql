-- Thuộc tính xác minh theo nguồn, không xác nhận quyền sử dụng đất.
CREATE TABLE hlas.attribute_definitions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code varchar(80) NOT NULL,
    display_name varchar(255) NOT NULL,
    value_type varchar(30) NOT NULL,
    unit varchar(20),
    description text,
    active boolean NOT NULL DEFAULT true,
    CONSTRAINT uq_attribute_definitions_code UNIQUE (code),
    CONSTRAINT chk_attribute_definitions_code CHECK (code = btrim(code) AND code <> ''),
    CONSTRAINT chk_attribute_definitions_name CHECK (btrim(display_name) <> ''),
    CONSTRAINT chk_attribute_definitions_type CHECK (
        value_type IN ('TEXT', 'DECIMAL', 'INTEGER', 'BOOLEAN', 'DATE', 'REFERENCE', 'OBJECT')
    )
);

CREATE TABLE hlas.attribute_records (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    definition_id uuid NOT NULL REFERENCES hlas.attribute_definitions(id) ON DELETE RESTRICT,
    parcel_version_id uuid NOT NULL REFERENCES hlas.parcel_versions(id) ON DELETE RESTRICT,
    value jsonb NOT NULL,
    raw_value text,
    assertion_type varchar(30) NOT NULL,
    status varchar(30) NOT NULL DEFAULT 'DRAFT',
    valid_from date,
    valid_to date,
    supersedes_id uuid,
    evidence_revision bigint NOT NULL DEFAULT 0,
    created_by uuid NOT NULL REFERENCES hlas.users(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    verified_by uuid REFERENCES hlas.users(id) ON DELETE RESTRICT,
    verified_at timestamptz,
    CONSTRAINT uq_attribute_records_subject UNIQUE (id, parcel_version_id, definition_id),
    CONSTRAINT fk_attribute_records_predecessor
        FOREIGN KEY (supersedes_id, parcel_version_id, definition_id)
        REFERENCES hlas.attribute_records(id, parcel_version_id, definition_id)
        MATCH SIMPLE ON DELETE RESTRICT,
    CONSTRAINT chk_attribute_records_value CHECK (value <> 'null'::jsonb),
    CONSTRAINT chk_attribute_records_assertion CHECK (
        assertion_type IN ('DOCUMENT_RECORDED', 'APPLICANT_DECLARED', 'SPECIALIST_NOTE', 'COMPUTED', 'ASSESSMENT')
    ),
    CONSTRAINT chk_attribute_records_status CHECK (
        status IN ('DRAFT', 'PENDING_REVIEW', 'VERIFIED', 'REJECTED', 'REVOKED')
    ),
    CONSTRAINT chk_attribute_records_period CHECK (
        valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from
    ),
    CONSTRAINT chk_attribute_records_predecessor CHECK (supersedes_id IS NULL OR supersedes_id <> id),
    CONSTRAINT chk_attribute_records_revision CHECK (evidence_revision >= 0),
    CONSTRAINT chk_attribute_records_review CHECK (
        (status IN ('VERIFIED', 'REVOKED')
            AND verified_by IS NOT NULL AND verified_at IS NOT NULL AND verified_at >= created_at)
        OR (status IN ('DRAFT', 'PENDING_REVIEW', 'REJECTED')
            AND verified_by IS NULL AND verified_at IS NULL)
    )
);

CREATE TABLE hlas.evidence_links (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    attribute_record_id uuid NOT NULL REFERENCES hlas.attribute_records(id) ON DELETE RESTRICT,
    source_region_id uuid NOT NULL REFERENCES hlas.source_regions(id) ON DELETE RESTRICT,
    relation_type varchar(30) NOT NULL,
    status varchar(30) NOT NULL DEFAULT 'DRAFT',
    created_by uuid NOT NULL REFERENCES hlas.users(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    verified_by uuid REFERENCES hlas.users(id) ON DELETE RESTRICT,
    verified_at timestamptz,
    CONSTRAINT uq_evidence_links_region UNIQUE (attribute_record_id, source_region_id, relation_type),
    CONSTRAINT chk_evidence_links_relation CHECK (relation_type IN ('SUPPORTS', 'CONTRADICTS', 'CONTEXT')),
    CONSTRAINT chk_evidence_links_status CHECK (status IN ('DRAFT', 'VERIFIED', 'REJECTED')),
    CONSTRAINT chk_evidence_links_review CHECK (
        (status = 'VERIFIED'
            AND verified_by IS NOT NULL AND verified_at IS NOT NULL AND verified_at >= created_at)
        OR (status IN ('DRAFT', 'REJECTED') AND verified_by IS NULL AND verified_at IS NULL)
    )
);

-- Mỗi bản cũ có tối đa một bản đính chính từng được xác minh.
CREATE UNIQUE INDEX uq_attribute_records_verified_successor
    ON hlas.attribute_records (supersedes_id)
    WHERE supersedes_id IS NOT NULL AND verified_at IS NOT NULL;

CREATE INDEX idx_attribute_records_parcel_definition
    ON hlas.attribute_records (parcel_version_id, definition_id);

CREATE INDEX idx_evidence_links_source_region
    ON hlas.evidence_links (source_region_id);

CREATE FUNCTION hlas.guard_parcel_attribute_definition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF ROW(NEW.id, NEW.code, NEW.value_type, NEW.unit)
        IS DISTINCT FROM ROW(OLD.id, OLD.code, OLD.value_type, OLD.unit) THEN
        RAISE EXCEPTION 'Đổi ý nghĩa thuộc tính cần tạo mã định nghĩa mới' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_parcel_attribute_definition
BEFORE UPDATE ON hlas.attribute_definitions
FOR EACH ROW EXECUTE FUNCTION hlas.guard_parcel_attribute_definition();

CREATE FUNCTION hlas.guard_parcel_attribute_record()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    expected_type varchar(30);
    actual_type text;
    value_text text;
    type_matches boolean;
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.verified_at IS NOT NULL THEN
            RAISE EXCEPTION 'Không xóa lịch sử thuộc tính đã xác minh' USING ERRCODE = '23514';
        END IF;
        RETURN OLD;
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.status IS DISTINCT FROM 'DRAFT' OR NEW.evidence_revision IS DISTINCT FROM 0::bigint THEN
            RAISE EXCEPTION 'Thuộc tính mới phải bắt đầu ở bản nháp' USING ERRCODE = '23514';
        END IF;

        -- Chỉ nối tới bản đã từng xác minh để tránh vòng đính chính.
        IF NEW.supersedes_id IS NOT NULL AND NOT EXISTS (
            SELECT 1
            FROM hlas.attribute_records AS predecessor
            WHERE predecessor.id = NEW.supersedes_id
                AND predecessor.verified_at IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Bản được đính chính phải từng được xác minh' USING ERRCODE = '23514';
        END IF;
    ELSE
        IF ROW(NEW.id, NEW.parcel_version_id, NEW.definition_id, NEW.supersedes_id, NEW.created_by, NEW.created_at)
            IS DISTINCT FROM
            ROW(OLD.id, OLD.parcel_version_id, OLD.definition_id, OLD.supersedes_id, OLD.created_by, OLD.created_at) THEN
            RAISE EXCEPTION 'Không đổi chủ thể hoặc quan hệ đính chính của thuộc tính' USING ERRCODE = '23514';
        END IF;

        IF OLD.verified_at IS NOT NULL THEN
            IF NEW IS NOT DISTINCT FROM OLD THEN
                RETURN NEW;
            END IF;
            IF OLD.status = 'VERIFIED' AND NEW.status = 'REVOKED'
                AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status') THEN
                RETURN NEW;
            END IF;
            RAISE EXCEPTION 'Tạo bản đính chính thay vì sửa nội dung đã xác minh' USING ERRCODE = '23514';
        END IF;

        IF NEW.evidence_revision IS DISTINCT FROM OLD.evidence_revision THEN
            IF NEW.evidence_revision IS DISTINCT FROM OLD.evidence_revision + 1
                OR (to_jsonb(NEW) - 'evidence_revision') IS DISTINCT FROM
                    (to_jsonb(OLD) - 'evidence_revision') THEN
                RAISE EXCEPTION 'Số hiệu chứng cứ chỉ tăng riêng từng bước' USING ERRCODE = '23514';
            END IF;
            RETURN NEW;
        END IF;

        IF NEW.status IS DISTINCT FROM OLD.status AND NOT COALESCE(
            (OLD.status = 'DRAFT' AND NEW.status IN ('PENDING_REVIEW', 'VERIFIED', 'REJECTED'))
            OR (OLD.status = 'PENDING_REVIEW' AND NEW.status IN ('DRAFT', 'VERIFIED', 'REJECTED'))
            OR (OLD.status = 'REJECTED' AND NEW.status = 'DRAFT'),
            false
        ) THEN
            RAISE EXCEPTION 'Chuyển trạng thái thuộc tính không hợp lệ' USING ERRCODE = '23514';
        END IF;
    END IF;

    SELECT definition.value_type
    INTO expected_type
    FROM hlas.attribute_definitions AS definition
    WHERE definition.id = NEW.definition_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Không tìm thấy định nghĩa thuộc tính' USING ERRCODE = '23503';
    END IF;

    actual_type := jsonb_typeof(NEW.value);
    value_text := NEW.value #>> '{}';
    type_matches := CASE expected_type
        WHEN 'TEXT' THEN actual_type = 'string'
        WHEN 'DECIMAL' THEN actual_type = 'number'
        WHEN 'INTEGER' THEN CASE
            WHEN actual_type = 'number' THEN trunc(value_text::numeric) = value_text::numeric
            ELSE false
        END
        WHEN 'BOOLEAN' THEN actual_type = 'boolean'
        WHEN 'DATE' THEN actual_type = 'string'
            AND value_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
            AND pg_input_is_valid(value_text, 'date')
        WHEN 'REFERENCE' THEN actual_type = 'string' AND btrim(value_text) <> ''
        WHEN 'OBJECT' THEN actual_type = 'object'
        ELSE false
    END;

    IF type_matches IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Giá trị không khớp định nghĩa thuộc tính' USING ERRCODE = '23514';
    END IF;

    IF NEW.status = 'VERIFIED' THEN
        -- Giữ khóa chia sẻ trên nguồn hỗ trợ trong lúc xác minh.
        PERFORM 1
        FROM hlas.evidence_links AS link
        JOIN hlas.source_regions AS region ON region.id = link.source_region_id
        JOIN hlas.source_files AS source_file ON source_file.id = region.source_file_id
        WHERE link.attribute_record_id = NEW.id
            AND link.relation_type = 'SUPPORTS'
            AND link.status = 'VERIFIED'
            AND region.locator_type <> 'FILE'
            AND source_file.file_kind = 'ORIGINAL'
            AND source_file.scope_type = 'BASE'
            AND source_file.document_status = 'REVIEWED'
        ORDER BY source_file.id
        LIMIT 1
        FOR SHARE OF source_file;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Thiếu chứng cứ hỗ trợ hợp lệ từ vị trí trong bản gốc' USING ERRCODE = '23514';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_parcel_attribute_record
BEFORE INSERT OR UPDATE OR DELETE ON hlas.attribute_records
FOR EACH ROW EXECUTE FUNCTION hlas.guard_parcel_attribute_record();

CREATE FUNCTION hlas.guard_parcel_evidence_link()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    record_id uuid;
    region_type varchar(30);
BEGIN
    IF TG_OP = 'DELETE' THEN
        record_id := OLD.attribute_record_id;
    ELSE
        record_id := NEW.attribute_record_id;
        IF TG_OP = 'UPDATE' THEN
            IF ROW(NEW.id, NEW.attribute_record_id, NEW.created_by, NEW.created_at)
                IS DISTINCT FROM ROW(OLD.id, OLD.attribute_record_id, OLD.created_by, OLD.created_at) THEN
                RAISE EXCEPTION 'Không chuyển liên kết sang thuộc tính khác' USING ERRCODE = '23514';
            END IF;

            IF OLD.status = 'VERIFIED' AND NEW.status = 'VERIFIED' AND NEW IS DISTINCT FROM OLD THEN
                RAISE EXCEPTION 'Đưa liên kết về nháp trước khi chỉnh chứng cứ đã duyệt' USING ERRCODE = '23514';
            END IF;
        ELSIF NEW.status IS DISTINCT FROM 'DRAFT' THEN
            RAISE EXCEPTION 'Liên kết mới phải bắt đầu ở bản nháp' USING ERRCODE = '23514';
        END IF;
    END IF;

    -- Ghi hàng cha để tuần tự hóa sửa liên kết và xác minh thuộc tính.
    UPDATE hlas.attribute_records
    SET evidence_revision = evidence_revision + 1
    WHERE id = record_id AND status IN ('DRAFT', 'PENDING_REVIEW');

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Chỉ chỉnh chứng cứ khi thuộc tính đang là bản nháp hoặc chờ duyệt'
            USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;

    SELECT region.locator_type
    INTO region_type
    FROM hlas.source_regions AS region
    WHERE region.id = NEW.source_region_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Không tìm thấy vị trí nguồn của chứng cứ' USING ERRCODE = '23503';
    END IF;

    IF region_type = 'FILE' AND NEW.relation_type IS DISTINCT FROM 'CONTEXT' THEN
        RAISE EXCEPTION 'Liên kết cả file chỉ dùng làm bối cảnh' USING ERRCODE = '23514';
    END IF;

    IF NEW.status = 'VERIFIED' THEN
        PERFORM 1
        FROM hlas.source_regions AS region
        JOIN hlas.source_files AS source_file ON source_file.id = region.source_file_id
        WHERE region.id = NEW.source_region_id
            AND source_file.file_kind = 'ORIGINAL'
            AND source_file.scope_type = 'BASE'
            AND source_file.document_status = 'REVIEWED'
        FOR SHARE OF source_file;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Nguồn của liên kết chưa đủ điều kiện duyệt' USING ERRCODE = '23514';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_parcel_evidence_link
BEFORE INSERT OR UPDATE OR DELETE ON hlas.evidence_links
FOR EACH ROW EXECUTE FUNCTION hlas.guard_parcel_evidence_link();

CREATE FUNCTION hlas.reject_parcel_evidence_truncate()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    RAISE EXCEPTION 'Không xóa hàng loạt lịch sử thuộc tính và chứng cứ' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER trg_reject_truncate_attribute_records
BEFORE TRUNCATE ON hlas.attribute_records
FOR EACH STATEMENT EXECUTE FUNCTION hlas.reject_parcel_evidence_truncate();

CREATE TRIGGER trg_reject_truncate_evidence_links
BEFORE TRUNCATE ON hlas.evidence_links
FOR EACH STATEMENT EXECUTE FUNCTION hlas.reject_parcel_evidence_truncate();

-- View phản ánh hiệu lực chứng cứ; quyền truy cập do Backend kiểm tra.
CREATE VIEW hlas.current_verified_parcel_attributes
WITH (security_invoker = true)
AS
SELECT
    attribute.id,
    attribute.parcel_version_id,
    attribute.definition_id,
    attribute.value,
    attribute.assertion_type,
    attribute.valid_from,
    attribute.valid_to,
    attribute.verified_by,
    attribute.verified_at,
    attribute.supersedes_id
FROM hlas.attribute_records AS attribute
WHERE attribute.status = 'VERIFIED'
    AND EXISTS (
        SELECT 1
        FROM hlas.evidence_links AS link
        JOIN hlas.source_regions AS region ON region.id = link.source_region_id
        JOIN hlas.source_files AS source_file ON source_file.id = region.source_file_id
        WHERE link.attribute_record_id = attribute.id
            AND link.relation_type = 'SUPPORTS'
            AND link.status = 'VERIFIED'
            AND region.locator_type <> 'FILE'
            AND source_file.file_kind = 'ORIGINAL'
            AND source_file.scope_type = 'BASE'
            AND source_file.document_status = 'REVIEWED'
    )
    AND NOT EXISTS (
        SELECT 1
        FROM hlas.attribute_records AS successor
        WHERE successor.supersedes_id = attribute.id
            AND successor.verified_at IS NOT NULL
    );

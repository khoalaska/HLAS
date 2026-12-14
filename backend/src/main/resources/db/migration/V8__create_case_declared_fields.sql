-- Lưu khai báo theo hồ sơ, tách khỏi thuộc tính địa chính tra cứu.
CREATE TABLE hlas.case_declared_fields (
    case_id uuid NOT NULL REFERENCES hlas.appraisal_cases (id) ON DELETE RESTRICT,
    field_key varchar(30) NOT NULL,
    text_value varchar(255),
    area_m2 numeric,
    source_document_id uuid,
    source_file_id uuid,
    source_region_id uuid,

    CONSTRAINT pk_case_declared_fields PRIMARY KEY (case_id, field_key),
    CONSTRAINT ck_case_declared_field_value CHECK (
        (field_key IN ('LAND_USER', 'LAND_TYPE') AND text_value IS NOT NULL AND btrim(text_value) <> '' AND area_m2 IS NULL)
        OR (field_key = 'DECLARED_AREA_M2' AND text_value IS NULL AND area_m2 IS NOT NULL
            AND area_m2 > 0 AND area_m2 < 'Infinity'::numeric)
    ),
    -- Mỗi vùng nguồn phải thuộc đúng tệp gốc đã gắn với hồ sơ.
    CONSTRAINT ck_case_declared_field_source CHECK (
        num_nonnulls(source_document_id, source_file_id, source_region_id) IN (0, 3)
    ),
    CONSTRAINT fk_case_declared_field_document FOREIGN KEY (source_document_id, case_id, source_file_id)
        REFERENCES hlas.case_documents (id, case_id, source_file_id) ON DELETE RESTRICT,
    CONSTRAINT fk_case_declared_field_region FOREIGN KEY (source_region_id, source_file_id)
        REFERENCES hlas.source_regions (id, source_file_id) ON DELETE RESTRICT
);

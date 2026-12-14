-- Giữ nguyên kết quả trích xuất đã dùng và lịch sử chuyên viên xác nhận.
CREATE TABLE hlas.case_document_ocr_runs (
    document_id uuid NOT NULL,
    case_id uuid NOT NULL,
    source_file_id uuid NOT NULL,
    case_revision bigint NOT NULL CHECK (case_revision > 0),
    original_batches jsonb NOT NULL CHECK (jsonb_typeof(original_batches) = 'array'),
    PRIMARY KEY (document_id, case_revision),
    FOREIGN KEY (document_id, case_id, source_file_id)
        REFERENCES hlas.case_documents (id, case_id, source_file_id) ON DELETE RESTRICT
);

CREATE TABLE hlas.case_extraction_reviews (
    case_id uuid NOT NULL REFERENCES hlas.appraisal_cases (id) ON DELETE RESTRICT,
    case_revision bigint NOT NULL CHECK (case_revision > 0),
    field_key varchar(30) NOT NULL CHECK (field_key IN (
        'SHEET_NUMBER', 'PARCEL_NUMBER', 'LAND_USER', 'LAND_TYPE', 'DECLARED_AREA_M2', 'COORDINATES'
    )),
    previous_value text,
    confirmed_value text NOT NULL CHECK (btrim(confirmed_value) <> ''),
    confirmed_by uuid NOT NULL REFERENCES hlas.users (id) ON DELETE RESTRICT,
    confirmed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (case_id, case_revision, field_key)
);

CREATE TABLE hlas.case_extraction_review_evidence (
    case_id uuid NOT NULL,
    case_revision bigint NOT NULL,
    field_key varchar(30) NOT NULL,
    document_id uuid NOT NULL,
    source_file_id uuid NOT NULL,
    source_region_id uuid NOT NULL,
    original_value text NOT NULL,
    PRIMARY KEY (case_id, case_revision, field_key, source_region_id),
    FOREIGN KEY (case_id, case_revision, field_key)
        REFERENCES hlas.case_extraction_reviews (case_id, case_revision, field_key) ON DELETE RESTRICT,
    FOREIGN KEY (document_id, case_id, source_file_id)
        REFERENCES hlas.case_documents (id, case_id, source_file_id) ON DELETE RESTRICT,
    FOREIGN KEY (source_region_id, source_file_id)
        REFERENCES hlas.source_regions (id, source_file_id) ON DELETE RESTRICT
);

CREATE TRIGGER case_document_ocr_runs_immutable BEFORE UPDATE OR DELETE ON hlas.case_document_ocr_runs
    FOR EACH ROW EXECUTE FUNCTION hlas.prevent_case_history_change();
CREATE TRIGGER case_extraction_reviews_immutable BEFORE UPDATE OR DELETE ON hlas.case_extraction_reviews
    FOR EACH ROW EXECUTE FUNCTION hlas.prevent_case_history_change();
CREATE TRIGGER case_extraction_review_evidence_immutable BEFORE UPDATE OR DELETE ON hlas.case_extraction_review_evidence
    FOR EACH ROW EXECUTE FUNCTION hlas.prevent_case_history_change();

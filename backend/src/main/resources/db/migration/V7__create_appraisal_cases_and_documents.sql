-- Dùng khóa ghép để ràng buộc tệp và vùng nguồn ngay tại cơ sở dữ liệu.
ALTER TABLE hlas.source_files ADD CONSTRAINT uq_source_files_scope_kind UNIQUE (id, scope_type, file_kind);
ALTER TABLE hlas.source_regions ADD CONSTRAINT uq_source_regions_file UNIQUE (id, source_file_id);

CREATE SEQUENCE hlas.appraisal_case_code_seq AS bigint;

CREATE TABLE hlas.appraisal_cases (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    code varchar(30) NOT NULL DEFAULT ('HLAS-' || nextval('hlas.appraisal_case_code_seq'::regclass)),
    owner_id uuid NOT NULL REFERENCES hlas.users (id) ON DELETE RESTRICT,
    title varchar(255) NOT NULL CHECK (btrim(title) <> ''),
    notes text CHECK (char_length(notes) <= 10000),
    sheet_number varchar(30) CHECK (sheet_number IS NULL OR btrim(sheet_number) <> ''),
    parcel_number varchar(30) CHECK (parcel_number IS NULL OR btrim(parcel_number) <> ''),
    status varchar(20) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'IN_PROGRESS')),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
    active_map_version_id uuid REFERENCES hlas.dataset_versions (id) ON DELETE RESTRICT,
    selected_parcel_version_id uuid REFERENCES hlas.parcel_versions (id) ON DELETE RESTRICT,
    current_input_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_appraisal_case_code UNIQUE (code),
    CONSTRAINT ck_appraisal_case_time CHECK (updated_at >= created_at)
);

CREATE INDEX ix_appraisal_cases_owner_page ON hlas.appraisal_cases (owner_id, created_at DESC, id DESC);

CREATE TABLE hlas.case_documents (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    case_id uuid NOT NULL REFERENCES hlas.appraisal_cases (id) ON DELETE RESTRICT,
    source_file_id uuid NOT NULL UNIQUE,
    scope_type varchar(30) GENERATED ALWAYS AS ('CASE'::varchar(30)) STORED,
    file_kind varchar(20) GENERATED ALWAYS AS ('ORIGINAL'::varchar(20)) STORED,
    provider varchar(255) NOT NULL CHECK (btrim(provider) <> ''),
    created_by uuid NOT NULL REFERENCES hlas.users (id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_case_document_file UNIQUE (id, case_id, source_file_id),
    CONSTRAINT fk_case_document_origin FOREIGN KEY (source_file_id, scope_type, file_kind)
        REFERENCES hlas.source_files (id, scope_type, file_kind) ON DELETE RESTRICT
);

CREATE INDEX ix_case_documents_case ON hlas.case_documents (case_id, created_at, id);

CREATE TABLE hlas.case_inputs (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    case_id uuid NOT NULL REFERENCES hlas.appraisal_cases (id) ON DELETE RESTRICT,
    version integer NOT NULL CHECK (version >= 1),
    dataset_version_id uuid NOT NULL,
    srid integer NOT NULL CHECK (srid > 0),
    axis_order varchar(25) NOT NULL CHECK (axis_order IN ('NORTH_EAST', 'EAST_NORTH', 'LONGITUDE_LATITUDE')),
    original_points jsonb NOT NULL,
    source_geometry public.geometry(Polygon) NOT NULL,
    display_geometry public.geometry(Polygon, 4326) NOT NULL,
    source_document_id uuid,
    source_file_id uuid,
    source_region_id uuid,
    created_by uuid NOT NULL REFERENCES hlas.users (id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_case_input_version UNIQUE (case_id, version),
    CONSTRAINT uq_case_input_owner UNIQUE (id, case_id),
    CONSTRAINT fk_case_input_crs FOREIGN KEY (dataset_version_id, srid)
        REFERENCES hlas.dataset_versions (id, srid) ON DELETE RESTRICT,
    CONSTRAINT ck_case_input_points CHECK (
        CASE WHEN jsonb_typeof(original_points) = 'array' THEN jsonb_array_length(original_points) BETWEEN 3 AND 2000
             ELSE false END
    ),
    CONSTRAINT ck_case_input_geometry CHECK (
        public.ST_SRID(source_geometry) = srid AND NOT public.ST_IsEmpty(source_geometry)
        AND public.ST_IsValid(source_geometry) AND NOT public.ST_IsEmpty(display_geometry)
        AND public.ST_IsValid(display_geometry)
    ),
    CONSTRAINT ck_case_input_source CHECK (
        num_nonnulls(source_document_id, source_file_id, source_region_id) IN (0, 3)
    ),
    CONSTRAINT fk_case_input_document FOREIGN KEY (source_document_id, case_id, source_file_id)
        REFERENCES hlas.case_documents (id, case_id, source_file_id) ON DELETE RESTRICT,
    CONSTRAINT fk_case_input_region FOREIGN KEY (source_region_id, source_file_id)
        REFERENCES hlas.source_regions (id, source_file_id) ON DELETE RESTRICT
);

ALTER TABLE hlas.appraisal_cases ADD CONSTRAINT fk_appraisal_case_current_input
    FOREIGN KEY (current_input_id, id) REFERENCES hlas.case_inputs (id, case_id) ON DELETE RESTRICT;

CREATE TABLE hlas.appraisal_case_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    case_id uuid NOT NULL REFERENCES hlas.appraisal_cases (id) ON DELETE RESTRICT,
    actor_id uuid NOT NULL REFERENCES hlas.users (id) ON DELETE RESTRICT,
    event_type varchar(30) NOT NULL CHECK (event_type IN (
        'CASE_CREATED', 'CASE_UPDATED', 'DOCUMENT_ADDED', 'DOCUMENT_REGION_ADDED'
    )),
    case_revision bigint NOT NULL CHECK (case_revision >= 1),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ix_appraisal_case_events_case ON hlas.appraisal_case_events (case_id, id);

-- Giữ bản tọa độ đã lưu và nhật ký để truy xuất được lịch sử.
CREATE FUNCTION hlas.prevent_case_history_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, hlas AS $$
BEGIN
    RAISE EXCEPTION 'Không thể sửa hoặc xóa lịch sử hồ sơ' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER trg_case_input_history BEFORE UPDATE OR DELETE OR TRUNCATE ON hlas.case_inputs
    FOR EACH STATEMENT EXECUTE FUNCTION hlas.prevent_case_history_change();
CREATE TRIGGER trg_appraisal_case_event_history BEFORE UPDATE OR DELETE OR TRUNCATE ON hlas.appraisal_case_events
    FOR EACH STATEMENT EXECUTE FUNCTION hlas.prevent_case_history_change();

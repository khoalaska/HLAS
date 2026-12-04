-- Tách bộ bản đồ, phiên bản nội dung và nguồn gốc của từng phiên bản.
CREATE TABLE hlas.datasets (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    code varchar(50) NOT NULL,
    name varchar(255) NOT NULL,
    dataset_type varchar(30) NOT NULL,
    reference_year smallint,
    description text,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_datasets_code UNIQUE (code),
    CONSTRAINT ck_datasets_labels CHECK (code <> '' AND code = btrim(code) AND btrim(name) <> ''),
    CONSTRAINT ck_datasets_type CHECK (dataset_type IN ('CADASTRAL', 'PLANNING')),
    CONSTRAINT ck_datasets_year CHECK (
        (dataset_type <> 'CADASTRAL' OR reference_year IS NOT NULL)
        AND (reference_year IS NULL OR reference_year BETWEEN 1800 AND 2200)
    )
);

CREATE TABLE hlas.dataset_versions (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    dataset_id uuid NOT NULL REFERENCES hlas.datasets (id) ON DELETE RESTRICT,
    version_number integer NOT NULL,
    parent_version_id uuid,
    status varchar(30) NOT NULL DEFAULT 'DRAFT',
    content_revision bigint NOT NULL DEFAULT 0,
    source_crs text,
    srid integer REFERENCES public.spatial_ref_sys (srid) ON DELETE RESTRICT,
    crs_verified_by uuid REFERENCES hlas.users (id) ON DELETE RESTRICT,
    crs_verified_at timestamptz,
    area_calculation_approved boolean NOT NULL DEFAULT false,
    valid_from date,
    valid_to date,
    quality_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_by uuid NOT NULL REFERENCES hlas.users (id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    published_by uuid REFERENCES hlas.users (id) ON DELETE RESTRICT,
    published_at timestamptz,
    CONSTRAINT uq_dataset_versions_number UNIQUE (dataset_id, version_number),
    CONSTRAINT uq_dataset_versions_dataset UNIQUE (id, dataset_id),
    CONSTRAINT uq_dataset_versions_srid UNIQUE (id, srid),
    CONSTRAINT fk_dataset_versions_parent FOREIGN KEY (parent_version_id, dataset_id)
        REFERENCES hlas.dataset_versions (id, dataset_id) ON DELETE RESTRICT,
    CONSTRAINT ck_dataset_versions_parent CHECK (
        (version_number = 1 AND parent_version_id IS NULL)
        OR (version_number > 1 AND parent_version_id IS NOT NULL AND parent_version_id <> id)
    ),
    CONSTRAINT ck_dataset_versions_status CHECK (
        status IN ('DRAFT', 'VALIDATED', 'PUBLISHED', 'ARCHIVED')
    ),
    CONSTRAINT ck_dataset_versions_revision CHECK (content_revision >= 0),
    CONSTRAINT ck_dataset_versions_crs CHECK (
        (srid IS NULL AND crs_verified_by IS NULL AND crs_verified_at IS NULL)
        OR (srid IS NOT NULL AND srid > 0 AND source_crs IS NOT NULL AND btrim(source_crs) <> ''
            AND crs_verified_by IS NOT NULL AND crs_verified_at IS NOT NULL)
    ),
    CONSTRAINT ck_dataset_versions_verified_crs CHECK (
        (status = 'DRAFT' AND NOT area_calculation_approved) OR srid IS NOT NULL
    ),
    CONSTRAINT ck_dataset_versions_dates CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_to >= valid_from),
    CONSTRAINT ck_dataset_versions_metadata CHECK (jsonb_typeof(quality_metadata) = 'object'),
    CONSTRAINT ck_dataset_versions_publication CHECK (
        (status IN ('DRAFT', 'VALIDATED') AND published_by IS NULL AND published_at IS NULL)
        OR (status IN ('PUBLISHED', 'ARCHIVED') AND published_by IS NOT NULL
            AND published_at IS NOT NULL AND published_at >= created_at)
    )
);

CREATE TABLE hlas.dataset_sources (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    dataset_version_id uuid NOT NULL REFERENCES hlas.dataset_versions (id) ON DELETE RESTRICT,
    source_file_id uuid NOT NULL REFERENCES hlas.source_files (id) ON DELETE RESTRICT,
    source_role varchar(30) NOT NULL,
    processing_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    CONSTRAINT uq_dataset_sources_file_role UNIQUE (dataset_version_id, source_file_id, source_role),
    CONSTRAINT ck_dataset_sources_role CHECK (source_role IN ('ORIGINAL', 'PROCESSED', 'LEGAL_DECISION')),
    CONSTRAINT ck_dataset_sources_metadata CHECK (jsonb_typeof(processing_metadata) = 'object')
);

CREATE TABLE hlas.map_sheets (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    dataset_version_id uuid NOT NULL REFERENCES hlas.dataset_versions (id) ON DELETE RESTRICT,
    sheet_number varchar(30) NOT NULL,
    sheet_code varchar(80),
    map_scale integer,
    srid integer,
    footprint public.geometry(MultiPolygon),
    source_file_id uuid NOT NULL REFERENCES hlas.source_files (id) ON DELETE RESTRICT,
    source_region_id uuid REFERENCES hlas.source_regions (id) ON DELETE RESTRICT,
    raster_file_id uuid REFERENCES hlas.source_files (id) ON DELETE RESTRICT,
    CONSTRAINT uq_map_sheets_number UNIQUE (dataset_version_id, sheet_number),
    CONSTRAINT uq_map_sheets_version UNIQUE (id, dataset_version_id),
    CONSTRAINT fk_map_sheets_srid FOREIGN KEY (dataset_version_id, srid)
        REFERENCES hlas.dataset_versions (id, srid) ON DELETE RESTRICT,
    CONSTRAINT ck_map_sheets_number CHECK (sheet_number <> '' AND sheet_number = btrim(sheet_number)),
    CONSTRAINT ck_map_sheets_scale CHECK (map_scale IS NULL OR map_scale > 0),
    CONSTRAINT ck_map_sheets_geometry CHECK (
        footprint IS NULL OR (srid IS NOT NULL AND public.ST_SRID(footprint) = srid
            AND NOT public.ST_IsEmpty(footprint) AND public.ST_IsValid(footprint))
    )
);

CREATE TABLE hlas.parcels (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    dataset_id uuid NOT NULL REFERENCES hlas.datasets (id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_parcels_dataset UNIQUE (id, dataset_id)
);

CREATE TABLE hlas.parcel_versions (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    parcel_id uuid NOT NULL,
    dataset_id uuid NOT NULL,
    dataset_version_id uuid NOT NULL,
    map_sheet_id uuid NOT NULL,
    parcel_number varchar(30) NOT NULL,
    srid integer,
    geometry public.geometry(MultiPolygon),
    computed_area numeric,
    geometry_status varchar(30) NOT NULL DEFAULT 'NOT_DIGITIZED',
    source_region_id uuid REFERENCES hlas.source_regions (id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_parcel_versions_parcel UNIQUE (parcel_id, dataset_version_id),
    CONSTRAINT uq_parcel_versions_number UNIQUE (dataset_version_id, map_sheet_id, parcel_number),
    CONSTRAINT fk_parcel_versions_parcel FOREIGN KEY (parcel_id, dataset_id)
        REFERENCES hlas.parcels (id, dataset_id) ON DELETE RESTRICT,
    CONSTRAINT fk_parcel_versions_dataset FOREIGN KEY (dataset_version_id, dataset_id)
        REFERENCES hlas.dataset_versions (id, dataset_id) ON DELETE RESTRICT,
    CONSTRAINT fk_parcel_versions_sheet FOREIGN KEY (map_sheet_id, dataset_version_id)
        REFERENCES hlas.map_sheets (id, dataset_version_id) ON DELETE RESTRICT,
    CONSTRAINT fk_parcel_versions_srid FOREIGN KEY (dataset_version_id, srid)
        REFERENCES hlas.dataset_versions (id, srid) ON DELETE RESTRICT,
    CONSTRAINT ck_parcel_versions_number CHECK (parcel_number <> '' AND parcel_number = btrim(parcel_number)),
    CONSTRAINT ck_parcel_versions_status CHECK (geometry_status IN ('NOT_DIGITIZED', 'CANDIDATE', 'VERIFIED')),
    CONSTRAINT ck_parcel_versions_geometry CHECK (
        (geometry_status = 'NOT_DIGITIZED' AND geometry IS NULL AND computed_area IS NULL)
        OR (geometry_status IN ('CANDIDATE', 'VERIFIED') AND geometry IS NOT NULL
            AND srid IS NOT NULL AND public.ST_SRID(geometry) = srid
            AND NOT public.ST_IsEmpty(geometry) AND public.ST_IsValid(geometry))
    ),
    CONSTRAINT ck_parcel_versions_verified_source CHECK (
        geometry_status <> 'VERIFIED' OR source_region_id IS NOT NULL
    ),
    CONSTRAINT ck_parcel_versions_area CHECK (
        computed_area IS NULL OR (computed_area > 0 AND computed_area < 'Infinity'::numeric)
    )
);

CREATE TABLE hlas.planning_zones (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    dataset_version_id uuid NOT NULL,
    zone_code varchar(50) NOT NULL,
    zone_name varchar(255) NOT NULL,
    land_use_code varchar(50),
    srid integer NOT NULL,
    geometry public.geometry(MultiPolygon) NOT NULL,
    source_region_id uuid REFERENCES hlas.source_regions (id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_planning_zones_srid FOREIGN KEY (dataset_version_id, srid)
        REFERENCES hlas.dataset_versions (id, srid) ON DELETE RESTRICT,
    CONSTRAINT ck_planning_zones_labels CHECK (
        btrim(zone_code) <> '' AND btrim(zone_name) <> ''
        AND (land_use_code IS NULL OR btrim(land_use_code) <> '')
    ),
    CONSTRAINT ck_planning_zones_geometry CHECK (
        public.ST_SRID(geometry) = srid
        AND NOT public.ST_IsEmpty(geometry) AND public.ST_IsValid(geometry)
    )
);

-- Giữ khóa nghiệp vụ ổn định để phiên bản cũ luôn có cùng ý nghĩa.
CREATE FUNCTION hlas.guard_dataset_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, hlas AS $$
BEGIN
    IF (NEW.id, NEW.code, NEW.dataset_type, NEW.reference_year, NEW.created_at)
        IS DISTINCT FROM (OLD.id, OLD.code, OLD.dataset_type, OLD.reference_year, OLD.created_at) THEN
        RAISE EXCEPTION 'Định danh bộ bản đồ không được thay đổi' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_dataset_identity BEFORE UPDATE ON hlas.datasets
FOR EACH ROW EXECUTE FUNCTION hlas.guard_dataset_identity();

CREATE FUNCTION hlas.guard_parcel_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, hlas AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND NEW IS DISTINCT FROM OLD THEN
        RAISE EXCEPTION 'Định danh thửa trong bộ bản đồ không được thay đổi' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' AND EXISTS (
        SELECT 1 FROM hlas.datasets d WHERE d.id = NEW.dataset_id AND d.dataset_type <> 'CADASTRAL'
    ) THEN
        RAISE EXCEPTION 'Thửa chỉ thuộc bộ dữ liệu địa chính' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_parcel_identity BEFORE INSERT OR UPDATE ON hlas.parcels
FOR EACH ROW EXECUTE FUNCTION hlas.guard_parcel_identity();

-- Khóa các nguồn đã đăng ký theo thứ tự cố định trước khi kiểm tra công bố.
CREATE FUNCTION hlas.assert_gis_snapshot_ready(target_version uuid, target_dataset uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, hlas AS $$
DECLARE
    target_type varchar(30);
BEGIN
    SELECT dataset_type INTO target_type FROM hlas.datasets WHERE id = target_dataset;

    PERFORM file.id
    FROM hlas.source_files file
    WHERE file.id IN (
        SELECT source_file_id FROM hlas.dataset_sources WHERE dataset_version_id = target_version
    )
    ORDER BY file.id
    FOR SHARE;

    IF NOT EXISTS (
        SELECT 1 FROM hlas.dataset_sources
        WHERE dataset_version_id = target_version AND source_role = 'ORIGINAL'
    ) OR EXISTS (
        SELECT 1 FROM hlas.dataset_sources ds
        JOIN hlas.source_files f ON f.id = ds.source_file_id
        WHERE ds.dataset_version_id = target_version
          AND (f.scope_type <> 'BASE' OR f.document_status <> 'REVIEWED'
               OR (ds.source_role = 'PROCESSED' AND f.file_kind <> 'DERIVED')
               OR (ds.source_role <> 'PROCESSED' AND f.file_kind <> 'ORIGINAL'))
    ) THEN
        RAISE EXCEPTION 'Phiên bản cần bản gốc và các nguồn nền đã được duyệt' USING ERRCODE = '23514';
    END IF;

    IF (target_type = 'CADASTRAL' AND NOT EXISTS (
        SELECT 1 FROM hlas.map_sheets WHERE dataset_version_id = target_version
    )) OR (target_type = 'PLANNING' AND NOT EXISTS (
        SELECT 1 FROM hlas.planning_zones WHERE dataset_version_id = target_version
    )) THEN
        RAISE EXCEPTION 'Phiên bản chưa có tờ bản đồ hoặc vùng quy hoạch cần thiết' USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM (
            SELECT source_region_id, source_file_id AS expected_file_id
            FROM hlas.map_sheets WHERE dataset_version_id = target_version
            UNION ALL
            SELECT source_region_id, NULL::uuid
            FROM hlas.parcel_versions WHERE dataset_version_id = target_version
            UNION ALL
            SELECT source_region_id, NULL::uuid
            FROM hlas.planning_zones WHERE dataset_version_id = target_version
        ) item
        LEFT JOIN hlas.source_regions r ON r.id = item.source_region_id
        WHERE r.id IS NULL OR r.locator_type = 'FILE'
           OR (item.expected_file_id IS NOT NULL AND item.expected_file_id <> r.source_file_id)
           OR NOT EXISTS (
               SELECT 1 FROM hlas.dataset_sources ds
               WHERE ds.dataset_version_id = target_version AND ds.source_file_id = r.source_file_id
                 AND ds.source_role = 'ORIGINAL'
           )
    ) OR EXISTS (
        SELECT 1 FROM hlas.map_sheets sheet
        WHERE sheet.dataset_version_id = target_version AND sheet.raster_file_id IS NOT NULL
          AND NOT EXISTS (
              SELECT 1 FROM hlas.dataset_sources ds
              WHERE ds.dataset_version_id = target_version AND ds.source_file_id = sheet.raster_file_id
                AND ds.source_role IN ('ORIGINAL', 'PROCESSED')
          )
    ) THEN
        RAISE EXCEPTION 'Đối tượng bản đồ phải truy xuất được tới nguồn của đúng phiên bản' USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
        SELECT 1 FROM hlas.parcel_versions
        WHERE dataset_version_id = target_version AND geometry_status = 'CANDIDATE'
    ) OR EXISTS (
        SELECT 1 FROM hlas.planning_zones
        WHERE dataset_version_id = target_version AND land_use_code IS NULL
    ) THEN
        RAISE EXCEPTION 'Còn hình học thửa chưa xác minh hoặc vùng chưa có mã loại đất' USING ERRCODE = '23514';
    END IF;
END;
$$;

-- Chỉ công bố sau khi chốt nháp, và chỉ đổi trạng thái khi lưu trữ bản đã công bố.
CREATE FUNCTION hlas.guard_dataset_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, hlas AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status <> 'DRAFT' THEN
            RAISE EXCEPTION 'Chỉ được xóa phiên bản nháp' USING ERRCODE = '23514';
        END IF;
        RETURN OLD;
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'DRAFT' OR NEW.content_revision <> 0 THEN
            RAISE EXCEPTION 'Phiên bản mới phải bắt đầu ở trạng thái nháp' USING ERRCODE = '23514';
        END IF;
        IF NEW.parent_version_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM hlas.dataset_versions parent
            WHERE parent.id = NEW.parent_version_id AND parent.dataset_id = NEW.dataset_id
              AND parent.version_number < NEW.version_number
        ) THEN
            RAISE EXCEPTION 'Phiên bản cha phải cũ hơn và thuộc cùng bộ bản đồ' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    IF (NEW.id, NEW.dataset_id, NEW.version_number, NEW.parent_version_id, NEW.created_by, NEW.created_at)
        IS DISTINCT FROM
        (OLD.id, OLD.dataset_id, OLD.version_number, OLD.parent_version_id, OLD.created_by, OLD.created_at) THEN
        RAISE EXCEPTION 'Không được đổi định danh hoặc quan hệ cha của phiên bản' USING ERRCODE = '23514';
    END IF;

    IF OLD.status = 'PUBLISHED' AND NEW.status = 'ARCHIVED'
        AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status') THEN
        RETURN NEW;
    END IF;

    IF OLD.status = 'DRAFT' AND NEW.status = 'DRAFT' THEN
        IF (NEW.source_crs, NEW.srid) IS DISTINCT FROM (OLD.source_crs, OLD.srid)
            AND (EXISTS (
                SELECT 1 FROM hlas.map_sheets
                WHERE dataset_version_id = OLD.id AND footprint IS NOT NULL
            ) OR EXISTS (
                SELECT 1 FROM hlas.parcel_versions
                WHERE dataset_version_id = OLD.id AND geometry IS NOT NULL
            ) OR EXISTS (
                SELECT 1 FROM hlas.planning_zones WHERE dataset_version_id = OLD.id
            )) THEN
            RAISE EXCEPTION 'Cần gỡ hình học nháp trước khi đổi hệ tọa độ' USING ERRCODE = '23514';
        END IF;
        IF (OLD.area_calculation_approved AND NOT NEW.area_calculation_approved AND EXISTS (
            SELECT 1 FROM hlas.parcel_versions
            WHERE dataset_version_id = OLD.id AND computed_area IS NOT NULL
        )) OR NEW.content_revision < OLD.content_revision THEN
            RAISE EXCEPTION 'Không được bỏ điều kiện tính diện tích đã lưu hoặc lùi số hiệu nội dung' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    IF (OLD.status = 'DRAFT' AND NEW.status = 'VALIDATED')
        OR (OLD.status = 'VALIDATED' AND NEW.status = 'PUBLISHED') THEN
        IF (to_jsonb(NEW) - ARRAY['status', 'published_by', 'published_at'])
            IS DISTINCT FROM
            (to_jsonb(OLD) - ARRAY['status', 'published_by', 'published_at']) THEN
            RAISE EXCEPTION 'Tách việc sửa nội dung khỏi thao tác duyệt' USING ERRCODE = '23514';
        END IF;
        PERFORM hlas.assert_gis_snapshot_ready(OLD.id, OLD.dataset_id);
        RETURN NEW;
    END IF;

    IF OLD.status = 'VALIDATED' AND NEW.status = 'DRAFT'
        AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status') THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Chuyển trạng thái phiên bản không hợp lệ hoặc nội dung đã khóa' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER trg_guard_dataset_version BEFORE INSERT OR UPDATE OR DELETE ON hlas.dataset_versions
FOR EACH ROW EXECUTE FUNCTION hlas.guard_dataset_version();

-- Ghi lên hàng phiên bản để tranh chấp sửa con và công bố cùng tạo xung đột ghi.
CREATE FUNCTION hlas.guard_gis_snapshot_child() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, hlas AS $$
DECLARE
    target_version uuid;
    target_dataset uuid;
    approved_srid integer;
    allow_area boolean;
    area_from_geometry numeric;
BEGIN
    IF TG_OP = 'TRUNCATE' THEN
        RAISE EXCEPTION 'Không được làm rỗng hàng loạt dữ liệu phiên bản' USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'DELETE' THEN
        target_version := OLD.dataset_version_id;
    ELSE
        target_version := NEW.dataset_version_id;
        IF TG_OP = 'UPDATE' AND (NEW.id, NEW.dataset_version_id) IS DISTINCT FROM (OLD.id, OLD.dataset_version_id) THEN
            RAISE EXCEPTION 'Không được chuyển hàng con sang phiên bản khác hoặc đổi định danh' USING ERRCODE = '23514';
        END IF;
    END IF;

    UPDATE hlas.dataset_versions
    SET content_revision = content_revision + 1
    WHERE id = target_version AND status = 'DRAFT'
    RETURNING dataset_id, srid, area_calculation_approved
    INTO target_dataset, approved_srid, allow_area;

    IF NOT FOUND THEN
        IF EXISTS (SELECT 1 FROM hlas.dataset_versions WHERE id = target_version) THEN
            RAISE EXCEPTION 'Chỉ được sửa hàng con của phiên bản nháp' USING ERRCODE = '23514';
        END IF;
        RAISE EXCEPTION 'Phiên bản của hàng con không tồn tại' USING ERRCODE = '23503';
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;

    IF TG_TABLE_NAME = 'dataset_sources' THEN
        IF NOT EXISTS (
            SELECT 1 FROM hlas.source_files f
            WHERE f.id = NEW.source_file_id AND f.scope_type = 'BASE'
              AND ((NEW.source_role = 'PROCESSED' AND f.file_kind = 'DERIVED')
                OR (NEW.source_role <> 'PROCESSED' AND f.file_kind = 'ORIGINAL'))
        ) THEN
            RAISE EXCEPTION 'Vai trò nguồn không khớp nguồn nền gốc hoặc dẫn xuất' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'map_sheets' THEN
        IF NOT EXISTS (
            SELECT 1 FROM hlas.source_files f
            WHERE f.id = NEW.source_file_id AND f.file_kind = 'ORIGINAL' AND f.scope_type = 'BASE'
        ) THEN
            RAISE EXCEPTION 'Tờ bản đồ phải trỏ tới tệp gốc của nguồn nền' USING ERRCODE = '23514';
        END IF;
        IF NEW.source_region_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM hlas.source_regions r
            WHERE r.id = NEW.source_region_id AND r.source_file_id = NEW.source_file_id
        ) THEN
            RAISE EXCEPTION 'Vị trí nguồn của tờ phải nằm trên đúng tệp gốc' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'parcel_versions' THEN
        IF NEW.geometry_status = 'VERIFIED' THEN
            PERFORM f.id FROM hlas.source_regions r
            JOIN hlas.source_files f ON f.id = r.source_file_id
            JOIN hlas.dataset_sources ds ON ds.source_file_id = f.id
            WHERE r.id = NEW.source_region_id AND r.locator_type <> 'FILE'
              AND ds.dataset_version_id = target_version AND ds.source_role = 'ORIGINAL'
              AND f.file_kind = 'ORIGINAL' AND f.scope_type = 'BASE' AND f.document_status = 'REVIEWED'
            FOR SHARE OF f;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Hình học xác minh cần vị trí trên nguồn gốc đã duyệt' USING ERRCODE = '23514';
            END IF;
        END IF;

        IF NEW.computed_area IS NOT NULL THEN
            IF NOT allow_area OR approved_srid IS NULL OR NEW.geometry IS NULL
                OR NEW.srid IS DISTINCT FROM approved_srid
                OR public.ST_SRID(NEW.geometry) IS DISTINCT FROM approved_srid THEN
                RAISE EXCEPTION 'Chỉ tính diện tích khi hình học dùng CRS đã duyệt cho mét vuông' USING ERRCODE = '23514';
            END IF;
            IF public.ST_IsEmpty(NEW.geometry) OR NOT public.ST_IsValid(NEW.geometry) THEN
                RAISE EXCEPTION 'Không tính diện tích từ hình học rỗng hoặc không hợp lệ' USING ERRCODE = '23514';
            END IF;
            area_from_geometry := public.ST_Area(NEW.geometry)::numeric;
            IF area_from_geometry IS NULL OR area_from_geometry <= 0
                OR area_from_geometry >= 'Infinity'::numeric
                OR NEW.computed_area IS DISTINCT FROM area_from_geometry THEN
                RAISE EXCEPTION 'Diện tích lưu phải lấy từ hình học bằng PostGIS' USING ERRCODE = '23514';
            END IF;
        END IF;
    ELSIF TG_TABLE_NAME = 'planning_zones' AND NOT EXISTS (
        SELECT 1 FROM hlas.datasets d WHERE d.id = target_dataset AND d.dataset_type = 'PLANNING'
    ) THEN
        RAISE EXCEPTION 'Vùng quy hoạch phải thuộc bộ dữ liệu quy hoạch' USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_dataset_sources BEFORE INSERT OR UPDATE OR DELETE ON hlas.dataset_sources
FOR EACH ROW EXECUTE FUNCTION hlas.guard_gis_snapshot_child();
CREATE TRIGGER trg_guard_map_sheets BEFORE INSERT OR UPDATE OR DELETE ON hlas.map_sheets
FOR EACH ROW EXECUTE FUNCTION hlas.guard_gis_snapshot_child();
CREATE TRIGGER trg_guard_parcel_versions BEFORE INSERT OR UPDATE OR DELETE ON hlas.parcel_versions
FOR EACH ROW EXECUTE FUNCTION hlas.guard_gis_snapshot_child();
CREATE TRIGGER trg_guard_planning_zones BEFORE INSERT OR UPDATE OR DELETE ON hlas.planning_zones
FOR EACH ROW EXECUTE FUNCTION hlas.guard_gis_snapshot_child();

CREATE TRIGGER trg_keep_dataset_versions BEFORE TRUNCATE ON hlas.dataset_versions
FOR EACH STATEMENT EXECUTE FUNCTION hlas.guard_gis_snapshot_child();
CREATE TRIGGER trg_keep_dataset_sources BEFORE TRUNCATE ON hlas.dataset_sources
FOR EACH STATEMENT EXECUTE FUNCTION hlas.guard_gis_snapshot_child();
CREATE TRIGGER trg_keep_map_sheets BEFORE TRUNCATE ON hlas.map_sheets
FOR EACH STATEMENT EXECUTE FUNCTION hlas.guard_gis_snapshot_child();
CREATE TRIGGER trg_keep_parcel_versions BEFORE TRUNCATE ON hlas.parcel_versions
FOR EACH STATEMENT EXECUTE FUNCTION hlas.guard_gis_snapshot_child();
CREATE TRIGGER trg_keep_planning_zones BEFORE TRUNCATE ON hlas.planning_zones
FOR EACH STATEMENT EXECUTE FUNCTION hlas.guard_gis_snapshot_child();

-- Tra cứu vùng theo phiên bản và lọc dữ liệu không gian theo vùng nhìn.
CREATE INDEX idx_planning_zones_version ON hlas.planning_zones (dataset_version_id);
CREATE INDEX idx_map_sheets_footprint ON hlas.map_sheets USING gist (footprint) WHERE footprint IS NOT NULL;
CREATE INDEX idx_parcel_versions_geometry ON hlas.parcel_versions USING gist (geometry) WHERE geometry IS NOT NULL;
CREATE INDEX idx_planning_zones_geometry ON hlas.planning_zones USING gist (geometry);

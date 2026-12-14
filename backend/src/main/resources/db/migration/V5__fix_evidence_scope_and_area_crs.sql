-- Khóa ghi trong lúc đối chiếu dữ liệu và thay thế quy tắc cũ.
SET LOCAL lock_timeout = '5s';

LOCK TABLE hlas.dataset_versions, hlas.dataset_sources, hlas.parcel_versions,
    hlas.attribute_records, hlas.evidence_links, hlas.source_files, hlas.source_regions
    IN SHARE MODE;

-- Đọc đơn vị tuyến tính của hệ chiếu, tách khỏi đơn vị góc của CRS nền.
CREATE FUNCTION hlas.crs_has_metre_axes(definition text)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT
SET search_path = pg_catalog
AS $$
DECLARE
    wkt text := regexp_replace(definition, '[[:space:]]+', '', 'g');
    metre_factor text := '1(\.0+)?';
    wkt1_axis_pair text := '(,AXIS\["[^"]+",(EAST|WEST)\],AXIS\["[^"]+",(NORTH|SOUTH)\])?';
    wkt2_unit text := 'LENGTHUNIT\["[^"]+",' || metre_factor || '(,ID\["EPSG",9001\])?\]';
BEGIN
    IF wkt ~* '^PROJCS\[' THEN
        -- WKT1 đặt đơn vị chung của hai trục ở cấp ngoài cùng, sau phép chiếu.
        RETURN wkt ~* (',UNIT\["[^"]+",' || metre_factor
            || '(,AUTHORITY\["EPSG","9001"\])?\]' || wkt1_axis_pair
            || '(,AUTHORITY\["[^"]+","[^"]+"\])?\]$');
    END IF;

    -- WKT2 phải khai báo riêng đơn vị của cả hai trục ngang.
    RETURN wkt ~* '^PROJCRS\['
        AND wkt ~* (',CS\[Cartesian,2\],AXIS\["[^"]+",(east|west),(ORDER\[1\],)?'
            || wkt2_unit || '\],AXIS\["[^"]+",(north|south),(ORDER\[2\],)?'
            || wkt2_unit || '\](,|\])');
END;
$$;

-- Dùng cùng phép kiểm tra cho dữ liệu cũ và diện tích ghi sau V5.
CREATE FUNCTION hlas.parcel_area_rejection_reason(
    snapshot_srid integer,
    area_approved boolean,
    version_metadata jsonb,
    parcel_srid integer,
    parcel_geometry public.geometry,
    stored_area numeric
)
RETURNS text
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog
AS $$
DECLARE
    review jsonb := version_metadata -> 'area_crs_review';
    bounds_key text;
    degree_bounds double precision[];
    planar_bounds double precision[];
    local_srs record;
    authority_srs record;
    authority_west double precision;
    authority_south double precision;
    authority_east double precision;
    authority_north double precision;
    approved_planar_extent public.geometry;
    approved_geographic_extent public.geometry;
    area_from_geometry numeric;
BEGIN
    IF stored_area IS NULL THEN
        RETURN NULL;
    END IF;

    IF area_approved IS DISTINCT FROM true OR snapshot_srid IS NULL
        OR parcel_srid IS DISTINCT FROM snapshot_srid OR parcel_geometry IS NULL
        OR public.ST_SRID(parcel_geometry) IS DISTINCT FROM snapshot_srid THEN
        RETURN 'Hình học phải dùng đúng CRS đã xác minh và đã duyệt tính diện tích';
    END IF;

    IF public.ST_IsEmpty(parcel_geometry) OR NOT public.ST_IsValid(parcel_geometry) THEN
        RETURN 'Không tính diện tích từ hình học rỗng hoặc không hợp lệ';
    END IF;

    IF jsonb_typeof(review) IS DISTINCT FROM 'object'
        OR jsonb_typeof(review -> 'srid') IS DISTINCT FROM 'number'
        OR jsonb_typeof(review -> 'reference') IS DISTINCT FROM 'string'
        OR btrim(review ->> 'reference') = ''
        OR jsonb_typeof(review -> 'definition_sha256') IS DISTINCT FROM 'string'
        OR (review ->> 'definition_sha256') !~ '^[a-f0-9]{64}$'
        OR jsonb_typeof(review -> 'bounds_wgs84') IS DISTINCT FROM 'array'
        OR jsonb_typeof(review -> 'bounds_projected') IS DISTINCT FROM 'array' THEN
        RETURN 'Thiếu hoặc sai cấu trúc hồ sơ duyệt CRS trong quality_metadata';
    END IF;

    IF (review ->> 'srid')::numeric IS DISTINCT FROM snapshot_srid::numeric THEN
        RETURN 'Hồ sơ duyệt diện tích phải xác định đúng SRID của phiên bản';
    END IF;

    FOREACH bounds_key IN ARRAY ARRAY['bounds_wgs84', 'bounds_projected'] LOOP
        IF jsonb_array_length(review -> bounds_key) <> 4 OR EXISTS (
            SELECT 1
            FROM jsonb_array_elements(review -> bounds_key) AS item(value)
            WHERE jsonb_typeof(item.value) IS DISTINCT FROM 'number'
                OR pg_input_is_valid(item.value #>> '{}', 'double precision') IS DISTINCT FROM true
        ) THEN
            RETURN 'Phạm vi duyệt CRS phải có bốn tọa độ hữu hạn theo thứ tự tây, nam, đông, bắc';
        END IF;
    END LOOP;

    SELECT array_agg((item.value #>> '{}')::double precision ORDER BY item.position)
    INTO degree_bounds
    FROM jsonb_array_elements(review -> 'bounds_wgs84') WITH ORDINALITY AS item(value, position);

    SELECT array_agg((item.value #>> '{}')::double precision ORDER BY item.position)
    INTO planar_bounds
    FROM jsonb_array_elements(review -> 'bounds_projected') WITH ORDINALITY AS item(value, position);

    IF degree_bounds[1] < -180 OR degree_bounds[3] > 180
        OR degree_bounds[2] < -90 OR degree_bounds[4] > 90
        OR degree_bounds[1] >= degree_bounds[3] OR degree_bounds[2] >= degree_bounds[4]
        OR planar_bounds[1] >= planar_bounds[3] OR planar_bounds[2] >= planar_bounds[4] THEN
        RETURN 'Tọa độ phạm vi duyệt CRS không hợp lệ';
    END IF;

    SELECT registry.auth_name, registry.auth_srid, registry.srtext, registry.proj4text,
        encode(sha256(convert_to(jsonb_build_array(
            registry.srid, registry.auth_name, registry.auth_srid, registry.srtext, registry.proj4text
        )::text, 'UTF8')), 'hex') AS definition_hash
    INTO local_srs
    FROM public.spatial_ref_sys AS registry
    WHERE registry.srid = snapshot_srid;

    IF NOT FOUND OR local_srs.auth_name IS NULL OR local_srs.auth_srid IS NULL
        OR local_srs.definition_hash IS DISTINCT FROM review ->> 'definition_sha256'
        OR hlas.crs_has_metre_axes(local_srs.srtext) IS DISTINCT FROM true
        OR local_srs.proj4text IS NULL OR btrim(local_srs.proj4text) = '' THEN
        RETURN 'Định nghĩa CRS cục bộ phải khớp hồ sơ duyệt và là hệ chiếu dùng mét';
    END IF;

    SELECT authority.auth_name, authority.auth_srid, authority.srtext,
        authority.proj4text, authority.point_sw, authority.point_ne
    INTO authority_srs
    FROM public.postgis_srs(local_srs.auth_name, local_srs.auth_srid::text) AS authority;

    IF NOT FOUND OR upper(authority_srs.auth_name) IS DISTINCT FROM upper(local_srs.auth_name)
        OR authority_srs.auth_srid IS DISTINCT FROM local_srs.auth_srid::text
        OR hlas.crs_has_metre_axes(authority_srs.srtext) IS DISTINCT FROM true
        OR authority_srs.proj4text IS NULL OR btrim(authority_srs.proj4text) = ''
        OR (upper(local_srs.auth_name) = 'EPSG' AND local_srs.auth_srid = 3857)
        OR authority_srs.srtext ~* 'Pseudo[ -]?Mercator'
        OR regexp_replace(regexp_replace(btrim(local_srs.proj4text), '[[:space:]]+', ' ', 'g'),
            ' \+type=crs$', '') IS DISTINCT FROM
            regexp_replace(regexp_replace(btrim(authority_srs.proj4text), '[[:space:]]+', ' ', 'g'),
            ' \+type=crs$', '') THEN
        RETURN 'Định nghĩa CRS không khớp PROJ hoặc không phù hợp để tính diện tích';
    END IF;

    IF public.ST_GeometryType(authority_srs.point_sw) IS DISTINCT FROM 'ST_Point'
        OR public.ST_GeometryType(authority_srs.point_ne) IS DISTINCT FROM 'ST_Point' THEN
        RETURN 'PROJ không cung cấp phạm vi áp dụng tin cậy cho CRS';
    END IF;

    authority_west := public.ST_X(authority_srs.point_sw);
    authority_south := public.ST_Y(authority_srs.point_sw);
    authority_east := public.ST_X(authority_srs.point_ne);
    authority_north := public.ST_Y(authority_srs.point_ne);

    IF (authority_west BETWEEN -180 AND 180 AND authority_east BETWEEN -180 AND 180
        AND authority_south BETWEEN -90 AND 90 AND authority_north BETWEEN -90 AND 90
        AND authority_west <= degree_bounds[1] AND authority_south <= degree_bounds[2]
        AND authority_east >= degree_bounds[3] AND authority_north >= degree_bounds[4]) IS NOT TRUE THEN
        RETURN 'Địa bàn đã duyệt nằm ngoài phạm vi áp dụng của CRS theo PROJ';
    END IF;

    approved_planar_extent := public.ST_MakeEnvelope(
        planar_bounds[1], planar_bounds[2], planar_bounds[3], planar_bounds[4], snapshot_srid
    );

    -- Chỉ chuyển khung đã duyệt để đối chiếu hai phạm vi, giữ nguyên hình học thửa.
    BEGIN
        approved_geographic_extent := public.ST_Transform(approved_planar_extent, 4326);
    EXCEPTION WHEN data_exception OR internal_error THEN
        RETURN 'Không chuyển được khung phẳng đã duyệt sang phạm vi WGS84';
    END;

    IF public.ST_CoveredBy(approved_geographic_extent, public.ST_MakeEnvelope(
        degree_bounds[1], degree_bounds[2], degree_bounds[3], degree_bounds[4], 4326
    )) IS DISTINCT FROM true THEN
        RETURN 'Phạm vi phẳng đã duyệt không nằm trong phạm vi WGS84 của cùng hồ sơ';
    END IF;

    IF public.ST_CoveredBy(parcel_geometry, approved_planar_extent) IS DISTINCT FROM true THEN
        RETURN 'Hình học thửa nằm ngoài phạm vi tọa độ phẳng đã duyệt';
    END IF;

    area_from_geometry := public.ST_Area(parcel_geometry)::numeric;
    IF area_from_geometry IS NULL OR area_from_geometry <= 0
        OR area_from_geometry >= 'Infinity'::numeric
        OR stored_area IS DISTINCT FROM area_from_geometry THEN
        RETURN 'Diện tích lưu phải khớp diện tích mét vuông tính từ hình học bằng PostGIS';
    END IF;

    RETURN NULL;
END;
$$;


-- Báo riêng lịch sử và lỗi đang ảnh hưởng chứng cứ hoặc diện tích.
DO $preflight$
DECLARE
    historical_link_count bigint;
    invalid_active_link_count bigint;
    invalid_active_link_ids uuid[];
    attributes_losing_support_count bigint;
    attributes_losing_support_ids uuid[];
    invalid_area_count bigint;
    invalid_area_ids uuid[];
    invalid_area_example text;
BEGIN
    WITH out_of_scope AS MATERIALIZED (
        SELECT link.id,
            (link.status <> 'REJECTED' AND (
                attribute.status IN ('DRAFT', 'PENDING_REVIEW')
                OR (link.status = 'VERIFIED'
                    AND source_file.document_status = 'REVIEWED'
                    AND EXISTS (
                        SELECT 1
                        FROM hlas.current_verified_parcel_attributes AS current_attribute
                        WHERE current_attribute.id = attribute.id
                    ))
            )) AS affects_current_data
        FROM hlas.evidence_links AS link
        JOIN hlas.attribute_records AS attribute ON attribute.id = link.attribute_record_id
        JOIN hlas.parcel_versions AS parcel ON parcel.id = attribute.parcel_version_id
        JOIN hlas.source_regions AS region ON region.id = link.source_region_id
        JOIN hlas.source_files AS source_file ON source_file.id = region.source_file_id
        WHERE source_file.file_kind <> 'ORIGINAL' OR source_file.scope_type <> 'BASE'
            OR NOT EXISTS (
                SELECT 1 FROM hlas.dataset_sources AS registration
                WHERE registration.dataset_version_id = parcel.dataset_version_id
                    AND registration.source_file_id = source_file.id
                    AND registration.source_role IN ('ORIGINAL', 'LEGAL_DECISION')
            )
    )
    SELECT count(*) FILTER (WHERE NOT affects_current_data),
        count(*) FILTER (WHERE affects_current_data),
        ARRAY(SELECT id FROM out_of_scope WHERE affects_current_data ORDER BY id LIMIT 5)
    INTO historical_link_count, invalid_active_link_count, invalid_active_link_ids
    FROM out_of_scope;

    -- Xác định thuộc tính hiện hành sẽ mất nguồn hỗ trợ hợp lệ cuối cùng.
    WITH losing_support AS MATERIALIZED (
        SELECT current_attribute.id
        FROM hlas.current_verified_parcel_attributes AS current_attribute
        JOIN hlas.parcel_versions AS parcel ON parcel.id = current_attribute.parcel_version_id
        WHERE NOT EXISTS (
            SELECT 1
            FROM hlas.evidence_links AS link
            JOIN hlas.source_regions AS region ON region.id = link.source_region_id
            JOIN hlas.source_files AS source_file ON source_file.id = region.source_file_id
            JOIN hlas.dataset_sources AS registration
                ON registration.dataset_version_id = parcel.dataset_version_id
                AND registration.source_file_id = source_file.id
                AND registration.source_role IN ('ORIGINAL', 'LEGAL_DECISION')
            WHERE link.attribute_record_id = current_attribute.id
                AND link.relation_type = 'SUPPORTS' AND link.status = 'VERIFIED'
                AND region.locator_type <> 'FILE' AND source_file.file_kind = 'ORIGINAL'
                AND source_file.scope_type = 'BASE' AND source_file.document_status = 'REVIEWED'
        )
    )
    SELECT count(*), ARRAY(SELECT id FROM losing_support ORDER BY id LIMIT 5)
    INTO attributes_losing_support_count, attributes_losing_support_ids
    FROM losing_support;

    WITH area_checks AS MATERIALIZED (
        SELECT parcel.id, hlas.parcel_area_rejection_reason(
            version.srid, version.area_calculation_approved, version.quality_metadata,
            parcel.srid, parcel.geometry, parcel.computed_area
        ) AS reason
        FROM hlas.parcel_versions AS parcel
        JOIN hlas.dataset_versions AS version ON version.id = parcel.dataset_version_id
        WHERE parcel.computed_area IS NOT NULL
    )
    SELECT count(*) FILTER (WHERE reason IS NOT NULL),
        ARRAY(SELECT id FROM area_checks WHERE reason IS NOT NULL ORDER BY id LIMIT 5),
        (SELECT reason FROM area_checks WHERE reason IS NOT NULL ORDER BY id LIMIT 1)
    INTO invalid_area_count, invalid_area_ids, invalid_area_example
    FROM area_checks;

    IF historical_link_count > 0 THEN
        RAISE NOTICE 'Có % liên kết lịch sử ngoài phạm vi nguồn của phiên bản', historical_link_count;
    END IF;

    IF invalid_active_link_count > 0 OR attributes_losing_support_count > 0 OR invalid_area_count > 0 THEN
        RAISE EXCEPTION 'Dừng V5 vì dữ liệu cũ cần rà soát'
            USING ERRCODE = '23514',
                DETAIL = format(
                    'Liên kết ngoài phạm vi: %s, mẫu ID %s. Thuộc tính mất nguồn hợp lệ: %s, mẫu ID %s. '
                        || 'Diện tích không hợp lệ: %s, mẫu ID %s, lý do đầu tiên: %s.',
                    invalid_active_link_count, invalid_active_link_ids,
                    attributes_losing_support_count, attributes_losing_support_ids,
                    invalid_area_count, invalid_area_ids, coalesce(invalid_area_example, 'không có')
                ),
                HINT = 'Rà soát căn cứ và phê duyệt cách xử lý riêng trước khi chạy lại migration.';
    END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION hlas.guard_dataset_version() RETURNS trigger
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
        IF NEW.content_revision < OLD.content_revision THEN
            RAISE EXCEPTION 'Không được lùi số hiệu nội dung' USING ERRCODE = '23514';
        END IF;

        -- Giữ căn cứ CRS khi phiên bản đã có diện tích tính toán.
        IF ROW(NEW.area_calculation_approved, NEW.crs_verified_by, NEW.crs_verified_at,
                NEW.quality_metadata -> 'area_crs_review')
            IS DISTINCT FROM
            ROW(OLD.area_calculation_approved, OLD.crs_verified_by, OLD.crs_verified_at,
                OLD.quality_metadata -> 'area_crs_review')
            AND EXISTS (
                SELECT 1 FROM hlas.parcel_versions
                WHERE dataset_version_id = OLD.id AND computed_area IS NOT NULL
            ) THEN
            RAISE EXCEPTION 'Không được đổi căn cứ CRS khi phiên bản còn diện tích tính toán'
                USING ERRCODE = '23514';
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

CREATE OR REPLACE FUNCTION hlas.guard_gis_snapshot_child() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, hlas AS $$
DECLARE
    target_version uuid;
    target_dataset uuid;
    approved_srid integer;
    allow_area boolean;
    area_metadata jsonb;
    area_rejection text;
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
    RETURNING dataset_id, srid, area_calculation_approved, quality_metadata
    INTO target_dataset, approved_srid, allow_area, area_metadata;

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
            area_rejection := hlas.parcel_area_rejection_reason(
                approved_srid, allow_area, area_metadata, NEW.srid, NEW.geometry, NEW.computed_area
            );
            IF area_rejection IS NOT NULL THEN
                RAISE EXCEPTION '%', area_rejection USING ERRCODE = '23514';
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

CREATE OR REPLACE FUNCTION hlas.guard_parcel_attribute_record()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    expected_type varchar(30);
    actual_type text;
    value_text text;
    type_matches boolean;
    target_version uuid;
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
        -- Khóa phiên bản trước khi đọc đăng ký nguồn.
        SELECT version.id INTO target_version
        FROM hlas.parcel_versions AS parcel
        JOIN hlas.dataset_versions AS version ON version.id = parcel.dataset_version_id
        WHERE parcel.id = NEW.parcel_version_id
        FOR SHARE OF version;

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
            AND EXISTS (
                SELECT 1 FROM hlas.dataset_sources AS registration
                WHERE registration.dataset_version_id = target_version
                    AND registration.source_file_id = source_file.id
                    AND registration.source_role IN ('ORIGINAL', 'LEGAL_DECISION')
            )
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

CREATE OR REPLACE FUNCTION hlas.guard_parcel_evidence_link()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    record_id uuid;
    region_type varchar(30);
    target_parcel uuid;
    target_version uuid;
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
    WHERE id = record_id AND status IN ('DRAFT', 'PENDING_REVIEW')
    RETURNING parcel_version_id INTO target_parcel;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Chỉ chỉnh chứng cứ khi thuộc tính đang là bản nháp hoặc chờ duyệt'
            USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;

    -- Cho phép hạ trạng thái liên kết cũ khi đăng ký nguồn đã hết hiệu lực.
    IF TG_OP = 'UPDATE'
        AND (NEW.status = 'REJECTED' OR (OLD.status = 'VERIFIED' AND NEW.status = 'DRAFT'))
        AND ROW(NEW.source_region_id, NEW.relation_type)
            IS NOT DISTINCT FROM ROW(OLD.source_region_id, OLD.relation_type) THEN
        RETURN NEW;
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

    -- Đọc đăng ký sau khi chốt phiên bản để không dùng phạm vi cũ.
    SELECT version.id INTO target_version
    FROM hlas.parcel_versions AS parcel
    JOIN hlas.dataset_versions AS version ON version.id = parcel.dataset_version_id
    WHERE parcel.id = target_parcel
    FOR SHARE OF version;

    PERFORM 1
    FROM hlas.source_regions AS region
    JOIN hlas.source_files AS source_file ON source_file.id = region.source_file_id
    WHERE region.id = NEW.source_region_id
        AND source_file.file_kind = 'ORIGINAL'
        AND source_file.scope_type = 'BASE'
        AND source_file.document_status <> 'REVOKED'
        AND (NEW.status <> 'VERIFIED' OR source_file.document_status = 'REVIEWED')
        AND EXISTS (
            SELECT 1 FROM hlas.dataset_sources AS registration
            WHERE registration.dataset_version_id = target_version
                AND registration.source_file_id = source_file.id
                AND registration.source_role IN ('ORIGINAL', 'LEGAL_DECISION')
        )
    FOR SHARE OF source_file;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Nguồn chứng cứ không hợp lệ hoặc chưa đăng ký cho phiên bản của thửa'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE VIEW hlas.current_verified_parcel_attributes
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
JOIN hlas.parcel_versions AS parcel ON parcel.id = attribute.parcel_version_id
JOIN hlas.dataset_versions AS version ON version.id = parcel.dataset_version_id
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
            AND EXISTS (
                SELECT 1 FROM hlas.dataset_sources AS registration
                WHERE registration.dataset_version_id = version.id
                    AND registration.source_file_id = source_file.id
                    AND registration.source_role IN ('ORIGINAL', 'LEGAL_DECISION')
            )
    )
    AND NOT EXISTS (
        SELECT 1
        FROM hlas.attribute_records AS successor
        WHERE successor.supersedes_id = attribute.id
            AND successor.verified_at IS NOT NULL
    );

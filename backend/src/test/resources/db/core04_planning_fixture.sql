-- Dùng psql -v ON_ERROR_STOP=1 trên hlas_data02_test đã áp dụng V1–V8.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $fixture$
DECLARE
    fixture_actor constant uuid := 'd0200000-0000-0000-0000-000000000001';
    group_codes constant text[] := ARRAY['GENERAL_PLANNING', 'ZONING_PLANNING', 'LAND_USE_PLANNING'];
    version_ids constant uuid[] := ARRAY[
        'd0200000-0000-0000-0000-000000000201',
        'd0200000-0000-0000-0000-000000000202',
        'd0200000-0000-0000-0000-000000000203'
    ]::uuid[];
    draft_version constant uuid := 'd0200000-0000-0000-0000-000000000204';
    fixture_srid constant integer := 32648;
    bounds constant double precision[] := ARRAY[499990, 2309990, 500080, 2310020];
    common_metadata jsonb;
    definition_hash text;
    group_index integer;
    dataset_id uuid;
    original_file_id uuid;
    region_id uuid;
    coverage_region_id uuid;
    source_name text;
    seed_payload text;
    target_case record;
    source_id uuid;
    input_shape public.geometry;
    zone record;
    probe record;
    checked_count integer := 0;
BEGIN
    IF current_database() <> 'hlas_data02_test' THEN
        RAISE EXCEPTION 'Chỉ chạy fixture CORE-04 trên hlas_data02_test';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM hlas.flyway_schema_history WHERE version = '8' AND success
    ) THEN
        RAISE EXCEPTION 'Cần áp dụng Flyway V1–V8 trước khi tạo fixture CORE-04';
    END IF;

    SELECT encode(sha256(convert_to(jsonb_build_array(
        srid, auth_name, auth_srid, srtext, proj4text
    )::text, 'UTF8')), 'hex')
    INTO STRICT definition_hash
    FROM public.spatial_ref_sys
    WHERE srid = fixture_srid AND auth_name = 'EPSG' AND auth_srid = fixture_srid;

    -- Phạm vi phủ tổng hợp độc lập với ranh từng vùng quy hoạch.
    common_metadata := jsonb_build_object(
        'area_crs_review', jsonb_build_object(
            'srid', fixture_srid,
            'reference', 'Tọa độ tổng hợp EPSG:32648 theo thứ tự Đông, Bắc',
            'definition_sha256', definition_hash,
            'bounds_wgs84', jsonb_build_array(104.99, 20, 105.01, 22),
            'bounds_projected', bounds
        )
    );

    INSERT INTO hlas.users (id, username, password_hash, full_name, role, status)
    VALUES (fixture_actor, 'core04-fixture-actor', 'disabled-fixture',
            'Chuyên viên kiểm thử CORE-04', 'APPRAISAL_SPECIALIST', 'DISABLED');

    FOR group_index IN 1..array_length(group_codes, 1) LOOP
        INSERT INTO hlas.datasets (code, name, dataset_type)
        VALUES (group_codes[group_index], 'Quy hoạch tổng hợp ' || group_codes[group_index], 'PLANNING')
        RETURNING id INTO dataset_id;

        INSERT INTO hlas.dataset_versions (
            id, dataset_id, version_number, source_crs, srid, crs_verified_by,
            crs_verified_at, area_calculation_approved, quality_metadata, created_by
        ) VALUES (
            version_ids[group_index], dataset_id, 1, 'EPSG:32648', fixture_srid, fixture_actor,
            now(), true, common_metadata, fixture_actor
        );

        -- Metadata CAD tổng hợp phục vụ truy vết ID vùng, không cần tệp vật lý.
        source_name := 'fixture-' || lower(group_codes[group_index]) || '.dxf';
        seed_payload := 'CORE04:' || group_codes[group_index] || ':V1';
        INSERT INTO hlas.source_files (
            original_name, storage_key, mime_type, size_bytes, sha256, document_type,
            file_kind, scope_type, created_by
        ) VALUES (
            source_name, 'core04-fixture/' || source_name, 'application/dxf',
            octet_length(seed_payload), encode(sha256(convert_to(seed_payload, 'UTF8')), 'hex'),
            'PLANNING_FIXTURE', 'ORIGINAL', 'BASE', fixture_actor
        ) RETURNING id INTO original_file_id;

        UPDATE hlas.source_files SET document_status = 'REVIEWED' WHERE id = original_file_id;
        INSERT INTO hlas.dataset_sources (dataset_version_id, source_file_id, source_role)
        VALUES (version_ids[group_index], original_file_id, 'ORIGINAL');

        INSERT INTO hlas.source_regions (source_file_id, locator_type, locator, extraction_method, created_by)
        VALUES (original_file_id, 'CAD_ENTITY',
                jsonb_build_object('v', 1, 'entity_handles', jsonb_build_array('C1')), 'MANUAL', fixture_actor)
        RETURNING id INTO coverage_region_id;
        UPDATE hlas.dataset_versions
        SET quality_metadata = quality_metadata || jsonb_build_object('planning_coverage', jsonb_build_object(
            'complete', true, 'verifiedBy', fixture_actor, 'sourceRegionId', coverage_region_id,
            'reference', 'Vùng phủ được xác định độc lập trong fixture tổng hợp',
            'srid', fixture_srid,
            'geometry', public.ST_AsGeoJSON(public.ST_MakeEnvelope(
                bounds[1], bounds[2], bounds[3], bounds[4], fixture_srid), 15, 0)::jsonb
        ))
        WHERE id = version_ids[group_index];

        FOR zone IN
            SELECT * FROM (VALUES
                (1, 'PARTIAL', 'DGT', 'A1', public.ST_MakeEnvelope(500000, 2310000, 500005, 2310005, fixture_srid)),
                (1, 'PARTIAL_DUP', 'DGT', 'A7', public.ST_MakeEnvelope(500001, 2310001, 500003, 2310003, fixture_srid)),
                (2, 'FULL', 'ODT', 'A2', public.ST_MakeEnvelope(499999, 2309999, 500011, 2310011, fixture_srid)),
                (3, 'HOLE', 'DTS', 'A3', public.ST_GeomFromText(
                    'POLYGON((500000 2310000,500010 2310000,500010 2310010,500000 2310010,500000 2310000),'
                    || '(500002 2310002,500002 2310008,500008 2310008,500008 2310002,500002 2310002))',
                    fixture_srid)),
                (3, 'TOUCH', 'DGT', 'A4', public.ST_MakeEnvelope(500050, 2310000, 500055, 2310010, fixture_srid)),
                (3, 'OVERLAP_A', 'DGT', 'A5', public.ST_MakeEnvelope(500060, 2310000, 500067, 2310010, fixture_srid)),
                (3, 'OVERLAP_B', 'ODT', 'A6', public.ST_Collect(
                    public.ST_MakeEnvelope(500064, 2310000, 500070, 2310010, fixture_srid),
                    public.ST_MakeEnvelope(500072, 2310000, 500075, 2310003, fixture_srid)))
            ) AS input(group_number, zone_code, land_use_code, hatch_handle, shape)
            WHERE input.group_number = group_index
        LOOP
            INSERT INTO hlas.source_regions (
                source_file_id, locator_type, locator, raw_text, extraction_method, created_by
            ) VALUES (
                original_file_id, 'CAD_ENTITY',
                jsonb_build_object('v', 1, 'entity_handles', jsonb_build_array(zone.hatch_handle)),
                zone.land_use_code, 'MANUAL', fixture_actor
            ) RETURNING id INTO region_id;

            INSERT INTO hlas.planning_zones (
                dataset_version_id, zone_code, zone_name, land_use_code, srid, geometry, source_region_id
            ) VALUES (
                version_ids[group_index], zone.zone_code, 'Vùng tổng hợp ' || zone.zone_code,
                zone.land_use_code, fixture_srid, public.ST_Multi(zone.shape), region_id
            );
        END LOOP;

        UPDATE hlas.dataset_versions SET status = 'VALIDATED' WHERE id = version_ids[group_index];
        UPDATE hlas.dataset_versions SET status = 'PUBLISHED', published_by = fixture_actor, published_at = now()
        WHERE id = version_ids[group_index];

        IF group_index = 3 THEN
            INSERT INTO hlas.dataset_versions (id, dataset_id, version_number, parent_version_id, created_by)
            VALUES (draft_version, dataset_id, 2, version_ids[group_index], fixture_actor);
        END IF;
    END LOOP;

    -- Mỗi hồ sơ có thửa 10 × 10 m, đủ để CORE-04 dùng trực tiếp case input.
    FOR target_case IN SELECT * FROM (VALUES
        ('CORE04-MAIN', 500000),
        ('CORE04-NO-HIT', 500020),
        ('CORE04-TOUCH', 500040),
        ('CORE04-OVERLAP', 500060),
        ('CORE04-PARTLY-COVERED', 500075),
        ('CORE04-OUTSIDE', 500090)
    ) AS input(case_code, west)
    LOOP
        input_shape := public.ST_MakeEnvelope(target_case.west, 2310000, target_case.west + 10, 2310010, fixture_srid);

        INSERT INTO hlas.appraisal_cases (code, owner_id, title, active_map_version_id, status)
        VALUES (target_case.case_code, fixture_actor, 'Hồ sơ tổng hợp ' || target_case.case_code,
                version_ids[1], 'IN_PROGRESS')
        RETURNING id INTO source_id;

        WITH new_input AS (
            INSERT INTO hlas.case_inputs (
                case_id, version, dataset_version_id, srid, axis_order,
                original_points, source_geometry, display_geometry, created_by
            ) VALUES (
                source_id, 1, version_ids[1], fixture_srid, 'EAST_NORTH',
                jsonb_build_array(
                    jsonb_build_array(target_case.west, 2310000),
                    jsonb_build_array(target_case.west + 10, 2310000),
                    jsonb_build_array(target_case.west + 10, 2310010),
                    jsonb_build_array(target_case.west, 2310010)
                ),
                input_shape, public.ST_Transform(input_shape, 4326), fixture_actor
            ) RETURNING id
        )
        UPDATE hlas.appraisal_cases target
        SET current_input_id = new_input.id
        FROM new_input
        WHERE target.id = source_id;
    END LOOP;

    -- Kết quả kỳ vọng tính tay từ hình chữ nhật và kích thước lỗ đã biết.
    FOR probe IN
        SELECT expected.*, status.result_state,
            public.ST_Area(input.source_geometry) AS parcel_area,
            CASE WHEN status.result_state = 'ANALYZED' THEN measured.union_area END AS actual_area,
            CASE WHEN status.result_state = 'ANALYZED' THEN measured.raw_area END AS actual_raw_area,
            CASE WHEN status.result_state = 'ANALYZED' THEN measured.zone_count END AS actual_zones,
            CASE WHEN status.result_state = 'ANALYZED' THEN measured.touch_count END AS actual_touches
        FROM (VALUES
            ('PARTIAL', 'CORE04-MAIN', version_ids[1], 'ANALYZED', 25, 29, 2, 0),
            ('FULL', 'CORE04-MAIN', version_ids[2], 'ANALYZED', 100, 100, 1, 0),
            ('HOLE', 'CORE04-MAIN', version_ids[3], 'ANALYZED', 64, 64, 1, 0),
            ('NO_HIT', 'CORE04-NO-HIT', version_ids[3], 'ANALYZED', 0, 0, 0, 0),
            ('TOUCH', 'CORE04-TOUCH', version_ids[3], 'ANALYZED', 0, 0, 1, 1),
            ('OVERLAP', 'CORE04-OVERLAP', version_ids[3], 'ANALYZED', 100, 130, 2, 0),
            ('OUTSIDE', 'CORE04-OUTSIDE', version_ids[3], 'INSUFFICIENT_DATA', NULL, NULL, NULL, NULL),
            ('DRAFT', 'CORE04-MAIN', draft_version, 'INSUFFICIENT_DATA', NULL, NULL, NULL, NULL),
            ('ABSENT', 'CORE04-MAIN', NULL::uuid, 'INSUFFICIENT_DATA', NULL, NULL, NULL, NULL)
        ) AS expected(scenario, case_code, version_id, expected_state, expected_area, expected_raw_area,
                      expected_zones, expected_touches)
        JOIN hlas.appraisal_cases fixture_case ON fixture_case.code = expected.case_code
        JOIN hlas.case_inputs input ON input.id = fixture_case.current_input_id
        LEFT JOIN hlas.dataset_versions planning_version ON planning_version.id = expected.version_id
        CROSS JOIN LATERAL (
            SELECT planning_version.quality_metadata #> '{planning_coverage,geometry}' AS footprint,
                   (planning_version.quality_metadata #>> '{planning_coverage,srid}')::integer AS srid
        ) coverage
        CROSS JOIN LATERAL (
            SELECT CASE WHEN planning_version.status = 'PUBLISHED' AND public.ST_Covers(
                public.ST_GeomFromGeoJSON(coverage.footprint || jsonb_build_object(
                    'crs', jsonb_build_object('type', 'name', 'properties',
                        jsonb_build_object('name', 'EPSG:' || coverage.srid)))), input.source_geometry
            ) THEN 'ANALYZED' ELSE 'INSUFFICIENT_DATA' END AS result_state
        ) status
        CROSS JOIN LATERAL (
            SELECT coalesce(public.ST_Area(public.ST_Union(hit.shape)), 0) AS union_area,
                coalesce(sum(public.ST_Area(hit.shape)), 0) AS raw_area,
                count(*) AS zone_count, count(*) FILTER (WHERE hit.touches) AS touch_count
            FROM (
                SELECT public.ST_Intersection(z.geometry, input.source_geometry) AS shape,
                    public.ST_Touches(z.geometry, input.source_geometry) AS touches
                FROM hlas.planning_zones z
                WHERE z.dataset_version_id = expected.version_id
                  AND public.ST_Intersects(z.geometry, input.source_geometry)
            ) hit
        ) measured
    LOOP
        IF probe.parcel_area IS DISTINCT FROM 100::double precision
            OR probe.result_state IS DISTINCT FROM probe.expected_state
            OR probe.actual_area IS DISTINCT FROM probe.expected_area::double precision
            OR probe.actual_raw_area IS DISTINCT FROM probe.expected_raw_area::double precision
            OR probe.actual_zones IS DISTINCT FROM probe.expected_zones::bigint
            OR probe.actual_touches IS DISTINCT FROM probe.expected_touches::bigint
        THEN
            RAISE EXCEPTION 'Fixture CORE-04 sai kết quả hình học ở ca %', probe.scenario;
        END IF;
        checked_count := checked_count + 1;
    END LOOP;

    IF checked_count <> 9 THEN
        RAISE EXCEPTION 'Fixture CORE-04 thiếu ca kiểm tra';
    END IF;

    RAISE NOTICE 'Fixture CORE-04: % ca hình học và vùng phủ đạt', checked_count;
END;
$fixture$;

COMMIT;

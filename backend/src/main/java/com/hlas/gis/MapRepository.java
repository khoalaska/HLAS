package com.hlas.gis;

import java.math.BigDecimal;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.util.HashSet;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

@Repository
class MapRepository {
    private static final String VERSION_COLUMNS = """
            SELECT version.id, dataset.code, dataset.dataset_type, dataset.reference_year, version.version_number,
                   version.published_at, version.source_crs, version.srid, spatial.srtext,
                   version.crs_verified_by IS NOT NULL AND version.crs_verified_at IS NOT NULL AS crs_verified,
                   CASE WHEN dataset.dataset_type = 'CADASTRAL' THEN EXISTS (
                       SELECT 1 FROM hlas.parcel_versions parcel
                       WHERE parcel.dataset_version_id = version.id
                         AND parcel.geometry_status = 'VERIFIED' AND parcel.geometry IS NOT NULL
                         AND EXISTS (
                             SELECT 1 FROM hlas.source_regions region
                             JOIN hlas.source_files file ON file.id = region.source_file_id
                             JOIN hlas.dataset_sources registration ON registration.source_file_id = file.id
                             WHERE region.id = parcel.source_region_id AND file.scope_type = 'BASE'
                               AND file.document_status = 'REVIEWED' AND file.file_kind = 'ORIGINAL'
                               AND registration.dataset_version_id = version.id AND registration.source_role = 'ORIGINAL'
                         )
                   ) ELSE EXISTS (
                       SELECT 1 FROM hlas.planning_zones zone
                       WHERE zone.dataset_version_id = version.id
                         AND EXISTS (
                             SELECT 1 FROM hlas.source_regions region
                             JOIN hlas.source_files file ON file.id = region.source_file_id
                             JOIN hlas.dataset_sources registration ON registration.source_file_id = file.id
                             WHERE region.id = zone.source_region_id AND file.scope_type = 'BASE'
                               AND file.document_status = 'REVIEWED' AND file.file_kind = 'ORIGINAL'
                               AND registration.dataset_version_id = version.id AND registration.source_role = 'ORIGINAL'
                         )
                   ) END AS has_analysis_geometry
            FROM hlas.dataset_versions version
            JOIN hlas.datasets dataset ON dataset.id = version.dataset_id
            LEFT JOIN public.spatial_ref_sys spatial ON spatial.srid = version.srid
            WHERE version.status = 'PUBLISHED'
            """;

    private static final String ACTIVE_GEOMETRY_SOURCE = """
            EXISTS (
                SELECT 1
                FROM hlas.source_regions source_region
                JOIN hlas.source_files source_file ON source_file.id = source_region.source_file_id
                JOIN hlas.dataset_sources registration ON registration.source_file_id = source_file.id
                WHERE source_region.id = feature.source_region_id
                  AND source_file.scope_type = 'BASE' AND source_file.document_status = 'REVIEWED'
                  AND source_file.file_kind = 'ORIGINAL' AND registration.source_role = 'ORIGINAL'
                  AND registration.dataset_version_id = feature.dataset_version_id
            )
            """;

    private static final String SCANS = """
            SELECT sheet.dataset_version_id, sheet.id, sheet.sheet_number,
                   file.original_name, file.mime_type, file.storage_key
            FROM hlas.map_sheets sheet
            JOIN hlas.dataset_versions version ON version.id = sheet.dataset_version_id
            JOIN LATERAL (
                SELECT file.original_name, file.mime_type, file.storage_key
                FROM hlas.source_files file
                WHERE file.id IN (sheet.source_file_id, sheet.raster_file_id)
                  AND file.mime_type IN ('application/pdf', 'image/png', 'image/jpeg')
                  AND file.file_kind = 'ORIGINAL' AND file.scope_type = 'BASE' AND file.document_status = 'REVIEWED'
                  AND EXISTS (
                      SELECT 1 FROM hlas.dataset_sources registration
                      WHERE registration.dataset_version_id = version.id AND registration.source_file_id = file.id
                        AND registration.source_role = 'ORIGINAL'
                  )
                ORDER BY (file.id = sheet.raster_file_id) DESC NULLS LAST, file.id
                LIMIT 1
            ) file ON true
            WHERE version.status = 'PUBLISHED'
            """;

    private static final String RASTERS = """
            SELECT registration.dataset_version_id, registration.id, file.original_name, file.mime_type, file.storage_key,
                   (registration.processing_metadata -> 'display_raster')::text AS descriptor
            FROM hlas.dataset_sources registration
            JOIN hlas.dataset_versions version ON version.id = registration.dataset_version_id
            JOIN hlas.source_files file ON file.id = registration.source_file_id
            WHERE version.status = 'PUBLISHED' AND registration.source_role = 'PROCESSED'
              AND file.file_kind = 'DERIVED' AND file.scope_type = 'BASE' AND file.document_status = 'REVIEWED'
              AND file.mime_type IN ('image/png', 'image/jpeg')
              AND jsonb_typeof(registration.processing_metadata -> 'display_raster') = 'object'
              AND EXISTS (
                  SELECT 1 FROM hlas.dataset_sources original_registration
                  JOIN hlas.source_files original_file ON original_file.id = original_registration.source_file_id
                  WHERE original_registration.dataset_version_id = version.id
                    AND original_registration.source_role = 'ORIGINAL' AND original_file.file_kind = 'ORIGINAL'
                    AND original_file.scope_type = 'BASE' AND original_file.document_status = 'REVIEWED'
              )
            """;

    private final JdbcTemplate jdbc;

    MapRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    List<VersionRow> versions(List<String> codes) {
        return jdbc.query(VERSION_COLUMNS + """
                 AND dataset.code IN (?, ?, ?, ?, ?)
                 ORDER BY version.version_number DESC
                 """, (row, index) -> version(row), codes.toArray());
    }

    Optional<VersionRow> version(UUID versionId) {
        return jdbc.query(VERSION_COLUMNS + " AND version.id = ?",
                (row, index) -> version(row), versionId).stream().findFirst();
    }

    List<ScanRow> scans(UUID versionId) {
        return jdbc.query(SCANS + " AND version.id = ? ORDER BY sheet.sheet_number, sheet.id",
                (row, index) -> new ScanRow(row.getObject("id", UUID.class), row.getString("sheet_number"),
                        row.getString("original_name"), row.getString("mime_type"), row.getString("storage_key")),
                versionId);
    }

    Set<UUID> scanVersions(List<UUID> versionIds) {
        if (versionIds.isEmpty()) {
            return Set.of();
        }
        return new HashSet<>(jdbc.query("""
                SELECT DISTINCT dataset_version_id
                FROM (%s AND version.id = ANY (?)) scans
                """.formatted(SCANS),
                statement -> statement.setArray(1, statement.getConnection().createArrayOf("uuid", versionIds.toArray())),
                (row, index) -> row.getObject("dataset_version_id", UUID.class)));
    }

    Optional<ScanRow> scan(UUID versionId, UUID sheetId) {
        return jdbc.query(SCANS + " AND version.id = ? AND sheet.id = ?",
                (row, index) -> new ScanRow(row.getObject("id", UUID.class), row.getString("sheet_number"),
                        row.getString("original_name"), row.getString("mime_type"), row.getString("storage_key")),
                versionId, sheetId).stream().findFirst();
    }

    List<RasterRow> catalogRasters(List<UUID> versionIds) {
        if (versionIds.isEmpty()) {
            return List.of();
        }
        return jdbc.query(RASTERS + " AND version.id = ANY (?) ORDER BY registration.id",
                statement -> statement.setArray(1, statement.getConnection().createArrayOf("uuid", versionIds.toArray())),
                (row, index) -> raster(row));
    }

    Optional<RasterRow> raster(UUID versionId, UUID rasterId) {
        return jdbc.query(RASTERS + " AND version.id = ? AND registration.id = ?",
                (row, index) -> raster(row), versionId, rasterId).stream().findFirst();
    }

    private static RasterRow raster(ResultSet row) throws SQLException {
        return new RasterRow(row.getObject("dataset_version_id", UUID.class), row.getObject("id", UUID.class),
                row.getString("original_name"), row.getString("mime_type"), row.getString("storage_key"),
                row.getString("descriptor"));
    }

    Optional<ParcelRow> parcel(UUID versionId, String sheetNumber, String parcelNumber, boolean includeGeometry) {
        String geometry = includeGeometry ? """
                CASE WHEN feature.geometry_status = 'VERIFIED' AND (%s)
                     THEN public.ST_AsGeoJSON(public.ST_ForcePolygonCCW(public.ST_Transform(feature.geometry, 4326)), 9, 0)
                END
                """.formatted(ACTIVE_GEOMETRY_SOURCE) : "NULL";
        return jdbc.query("""
                SELECT feature.id, sheet.sheet_number, feature.parcel_number, feature.geometry_status,
                       CASE WHEN feature.geometry_status = 'VERIFIED' AND (%s)
                            THEN feature.computed_area END AS area, %s AS geometry
                FROM hlas.parcel_versions feature
                JOIN hlas.map_sheets sheet ON sheet.id = feature.map_sheet_id
                     AND sheet.dataset_version_id = feature.dataset_version_id
                JOIN hlas.dataset_versions version ON version.id = feature.dataset_version_id
                WHERE version.id = ? AND version.status = 'PUBLISHED'
                  AND sheet.sheet_number = ? AND feature.parcel_number = ?
                """.formatted(ACTIVE_GEOMETRY_SOURCE, geometry),
                (row, index) -> new ParcelRow(row.getObject("id", UUID.class), row.getString("sheet_number"),
                        row.getString("parcel_number"), row.getString("geometry_status"),
                        row.getBigDecimal("area"), row.getString("geometry")),
                versionId, sheetNumber, parcelNumber).stream().findFirst();
    }

    Optional<ParcelRow> attributeParcel(UUID versionId, UUID parcelId) {
        return jdbc.query("""
                SELECT feature.id, sheet.sheet_number, feature.parcel_number, feature.geometry_status,
                       CASE WHEN feature.geometry_status = 'VERIFIED' AND (%s)
                            THEN feature.computed_area END AS area
                FROM hlas.parcel_versions feature
                JOIN hlas.map_sheets sheet ON sheet.id = feature.map_sheet_id
                     AND sheet.dataset_version_id = feature.dataset_version_id
                JOIN hlas.dataset_versions version ON version.id = feature.dataset_version_id
                WHERE version.id = ? AND version.status = 'PUBLISHED' AND feature.id = ?
                """.formatted(ACTIVE_GEOMETRY_SOURCE),
                (row, index) -> new ParcelRow(row.getObject("id", UUID.class), row.getString("sheet_number"),
                        row.getString("parcel_number"), row.getString("geometry_status"),
                        row.getBigDecimal("area"), null),
                versionId, parcelId).stream().findFirst();
    }

    List<FeatureRow> features(VersionRow version, Bounds bounds, UUID cursor, int limit) {
        String table;
        String columns;
        String sheetJoin;
        String eligibility;
        if (version.datasetType().equals("CADASTRAL")) {
            table = "parcel_versions";
            columns = "sheet.sheet_number, feature.parcel_number, NULL AS zone_code, NULL AS zone_name, NULL AS land_use_code";
            sheetJoin = "JOIN hlas.map_sheets sheet ON sheet.id = feature.map_sheet_id AND sheet.dataset_version_id = version.id";
            eligibility = "feature.geometry_status = 'VERIFIED'";
        } else {
            table = "planning_zones";
            columns = "NULL AS sheet_number, NULL AS parcel_number, feature.zone_code, feature.zone_name, feature.land_use_code";
            sheetJoin = "";
            eligibility = "true";
        }

        // Chuyển khung tìm kiếm sang CRS nguồn để dùng GiST trước khi chuyển hình học trả về.
        return jdbc.query("""
                WITH display_bounds AS MATERIALIZED (
                    SELECT public.ST_MakeEnvelope(?, ?, ?, ?, 4326) AS geometry
                ), source_bounds AS MATERIALIZED (
                    SELECT public.ST_Transform(public.ST_Segmentize(geometry, 0.01), ?) AS geometry
                    FROM display_bounds
                ), candidates AS MATERIALIZED (
                    SELECT feature.id, %s, public.ST_Transform(feature.geometry, 4326) AS geometry
                    FROM hlas.%s feature
                    JOIN hlas.dataset_versions version ON version.id = feature.dataset_version_id
                    %s
                    CROSS JOIN source_bounds bounds
                    WHERE version.id = ? AND version.status = 'PUBLISHED' AND %s AND (%s)
                      AND (CAST(? AS uuid) IS NULL OR feature.id > CAST(? AS uuid))
                      AND feature.geometry IS NOT NULL AND feature.geometry && bounds.geometry
                )
                SELECT candidate.id, candidate.sheet_number, candidate.parcel_number, candidate.zone_code,
                       candidate.zone_name, candidate.land_use_code,
                       public.ST_AsGeoJSON(public.ST_ForcePolygonCCW(candidate.geometry), 9, 0) AS geometry
                FROM candidates candidate
                CROSS JOIN display_bounds bounds
                WHERE public.ST_Intersects(candidate.geometry, bounds.geometry)
                ORDER BY candidate.id
                LIMIT ?
                """.formatted(columns, table, sheetJoin, eligibility, ACTIVE_GEOMETRY_SOURCE),
                (row, index) -> new FeatureRow(row.getObject("id", UUID.class),
                        row.getString("sheet_number"), row.getString("parcel_number"), row.getString("zone_code"),
                        row.getString("zone_name"), row.getString("land_use_code"), row.getString("geometry")),
                bounds.west(), bounds.south(), bounds.east(), bounds.north(), version.srid(),
                version.id(), cursor, cursor, limit);
    }

    List<FeatureRow> nativeParcels(VersionRow version, Bounds bounds, UUID cursor, int limit, String cadSha256) {
        // Chỉ phủ vector lên đúng bản CAD đã dùng để dựng ranh trong hệ tọa độ nguồn.
        return jdbc.query("""
                WITH viewport AS (SELECT public.ST_MakeEnvelope(?, ?, ?, ?, ?) AS geometry)
                SELECT feature.id, sheet.sheet_number, feature.parcel_number,
                       public.ST_AsGeoJSON(public.ST_ForcePolygonCCW(feature.geometry), 9, 0) AS geometry
                FROM hlas.parcel_versions feature
                JOIN hlas.dataset_versions version ON version.id = feature.dataset_version_id
                JOIN hlas.map_sheets sheet ON sheet.id = feature.map_sheet_id AND sheet.dataset_version_id = version.id
                JOIN hlas.source_regions region ON region.id = feature.source_region_id
                JOIN hlas.source_files file ON file.id = region.source_file_id
                CROSS JOIN viewport
                WHERE version.id = ? AND version.status = 'PUBLISHED' AND feature.geometry_status = 'VERIFIED'
                  AND region.locator_type = 'CAD_ENTITY' AND file.sha256 = ?
                  AND version.quality_metadata #>> '{data01_crs_review,cad_sha256}' = file.sha256
                  AND (CAST(? AS uuid) IS NULL OR feature.id > CAST(? AS uuid))
                  AND (%s) AND feature.geometry && viewport.geometry
                  AND public.ST_Intersects(feature.geometry, viewport.geometry)
                ORDER BY feature.id LIMIT ?
                """.formatted(ACTIVE_GEOMETRY_SOURCE),
                (row, index) -> new FeatureRow(row.getObject("id", UUID.class), row.getString("sheet_number"),
                        row.getString("parcel_number"), null, null, null, row.getString("geometry")),
                bounds.west(), bounds.south(), bounds.east(), bounds.north(), version.srid(),
                version.id(), cadSha256, cursor, cursor, limit);
    }

    Optional<BoundaryRow> cadBoundary(UUID versionId, UUID parcelId) {
        return jdbc.query("""
                SELECT file.original_name, region.locator::text
                FROM hlas.parcel_versions feature
                JOIN hlas.source_regions region ON region.id = feature.source_region_id
                JOIN hlas.source_files file ON file.id = region.source_file_id
                WHERE feature.dataset_version_id = ? AND feature.id = ?
                  AND feature.geometry_status = 'VERIFIED' AND region.locator_type = 'CAD_ENTITY'
                  AND (%s)
                """.formatted(ACTIVE_GEOMETRY_SOURCE),
                (row, index) -> new BoundaryRow(row.getString(1), row.getString(2)),
                versionId, parcelId).stream().findFirst();
    }

    List<AttributeRow> attributes(UUID versionId, UUID parcelId) {
        return jdbc.query("""
                SELECT verified.id, definition.code, definition.display_name, definition.unit, verified.value::text AS value,
                       verified.assertion_type, verified.valid_from, verified.valid_to,
                       EXISTS (
                           SELECT 1 FROM hlas.attribute_records previous
                           WHERE previous.parcel_version_id = parcel.id AND previous.definition_id = definition.id
                             AND previous.verified_at IS NOT NULL
                       ) AS was_verified,
                       coalesce((
                           SELECT jsonb_agg(jsonb_build_object('id', evidence.id, 'relationType', evidence.relation_type)
                                            ORDER BY evidence.id)
                           FROM hlas.evidence_links evidence
                           JOIN hlas.source_regions region ON region.id = evidence.source_region_id
                           JOIN hlas.source_files file ON file.id = region.source_file_id
                           WHERE evidence.attribute_record_id = verified.id AND evidence.status = 'VERIFIED'
                             AND region.locator_type <> 'FILE' AND file.file_kind = 'ORIGINAL'
                             AND file.scope_type = 'BASE' AND file.document_status = 'REVIEWED'
                             AND EXISTS (
                                 SELECT 1 FROM hlas.dataset_sources registration
                                 WHERE registration.dataset_version_id = version.id AND registration.source_file_id = file.id
                                   AND registration.source_role IN ('ORIGINAL', 'LEGAL_DECISION')
                             )
                       ), '[]'::jsonb)::text AS evidence
                FROM hlas.parcel_versions parcel
                JOIN hlas.dataset_versions version ON version.id = parcel.dataset_version_id
                CROSS JOIN hlas.attribute_definitions definition
                LEFT JOIN hlas.current_verified_parcel_attributes verified
                       ON verified.parcel_version_id = parcel.id AND verified.definition_id = definition.id
                WHERE version.status = 'PUBLISHED' AND version.id = ? AND parcel.id = ?
                  AND (definition.active OR verified.id IS NOT NULL)
                ORDER BY definition.code, verified.valid_from NULLS FIRST, verified.id
                """, (row, index) -> new AttributeRow(row.getObject("id", UUID.class), row.getString("code"),
                row.getString("display_name"), row.getString("unit"), row.getString("value"),
                row.getString("assertion_type"), row.getObject("valid_from", LocalDate.class),
                row.getObject("valid_to", LocalDate.class), row.getBoolean("was_verified"), row.getString("evidence")),
                versionId, parcelId);
    }

    BigDecimal approvedGeometryArea(UUID version, String sourceEwkt) {
        return jdbc.queryForObject("""
                WITH input AS (SELECT public.ST_GeomFromEWKT(?) AS geom)
                SELECT CASE WHEN hlas.parcel_area_rejection_reason(v.srid, v.area_calculation_approved,
                                    v.quality_metadata, v.srid, input.geom, public.ST_Area(input.geom)::numeric) IS NULL
                            THEN public.ST_Area(input.geom)::numeric END
                FROM hlas.dataset_versions v CROSS JOIN input WHERE v.id = ?
                """, BigDecimal.class, sourceEwkt, version);
    }

    GeometryRow validateGeometry(String polygon, int srid) {
        return jdbc.queryForObject("""
                WITH input AS MATERIALIZED (
                    SELECT public.ST_GeomFromText(?, ?) AS geometry
                ), validation AS MATERIALIZED (
                    SELECT input.geometry, detail.valid
                    FROM input
                    CROSS JOIN LATERAL public.ST_IsValidDetail(input.geometry) detail
                ), display AS MATERIALIZED (
                    SELECT valid,
                           CASE WHEN valid THEN public.ST_Transform(geometry, 4326) END AS geographic
                    FROM validation
                ), serialized AS MATERIALIZED (
                    SELECT valid,
                           CASE WHEN public.ST_XMin(geographic) >= -180 AND public.ST_XMax(geographic) <= 180
                                     AND public.ST_YMin(geographic) >= -90 AND public.ST_YMax(geographic) <= 90
                                THEN public.ST_AsGeoJSON(public.ST_ForcePolygonCCW(geographic), 17, 0) END AS geojson
                    FROM display
                )
                SELECT valid, CASE WHEN public.ST_IsValid(public.ST_GeomFromGeoJSON(geojson))
                                   THEN geojson END AS geometry
                FROM serialized
                """, (row, index) -> new GeometryRow(row.getBoolean("valid"), row.getString("geometry")), polygon, srid);
    }

    private static VersionRow version(ResultSet row) throws SQLException {
        return new VersionRow(row.getObject("id", UUID.class), row.getString("code"),
                row.getString("dataset_type"), nullableInteger(row, "reference_year"), row.getInt("version_number"),
                row.getObject("published_at", OffsetDateTime.class), row.getString("source_crs"),
                row.getObject("srid", Integer.class), row.getString("srtext"), row.getBoolean("crs_verified"),
                row.getBoolean("has_analysis_geometry"));
    }

    private static Integer nullableInteger(ResultSet row, String field) throws SQLException {
        int number = row.getInt(field);
        if (row.wasNull()) {
            return null;
        }
        return number;
    }

    record VersionRow(UUID id, String code, String datasetType, Integer referenceYear, int versionNumber,
                      OffsetDateTime publishedAt, String sourceCrs, Integer srid, String definition,
                      boolean crsVerified, boolean hasAnalysisGeometry) {}

    record Bounds(double west, double south, double east, double north) {}

    record ScanRow(UUID sheetId, String sheetNumber, String originalName, String mimeType, String storageKey) {}

    record RasterRow(UUID versionId, UUID id, String originalName, String mimeType, String storageKey, String descriptor) {}

    record ParcelRow(UUID id, String sheetNumber, String parcelNumber, String geometryStatus,
                     BigDecimal computedAreaM2, String geometry) {}

    record FeatureRow(UUID id, String sheetNumber, String parcelNumber, String zoneCode, String zoneName,
                      String landUseCode, String geometry) {}

    record AttributeRow(UUID id, String code, String label, String unit, String value, String assertionType,
                        LocalDate validFrom, LocalDate validTo, boolean wasVerified, String evidence) {}

    record BoundaryRow(String originalName, String locator) {}

    record GeometryRow(boolean valid, String geometry) {}
}

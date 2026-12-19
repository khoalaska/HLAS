package com.hlas.document;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.UUID;
import java.util.regex.Pattern;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.stereotype.Repository;
import org.springframework.web.server.ResponseStatusException;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

@Repository
class CadastralVectorRepository {
    private static final Pattern URL = Pattern.compile(
            "jdbc:postgresql://127\\.0\\.0\\.1:[0-9]{4,5}/hlas_cadastral_survey(?:_test)?");
    private static final Pattern MAP_ID = Pattern.compile("[a-z0-9-]{1,64}");
    private static final int LIMIT = 2500;
    private final JdbcTemplate database;
    private final ObjectMapper json;

    CadastralVectorRepository(@Value("${HLAS_VECTOR_ROOT:}") String root,
                              @Value("${HLAS_VECTOR_URL:jdbc:postgresql://127.0.0.1:55439/hlas_cadastral_survey}") String url,
                              ObjectMapper json) {
        this.json = json;
        if (root.isBlank()) {
            this.database = null;
            return;
        }
        if (!URL.matcher(url).matches()) throw new IllegalArgumentException("Invalid cadastral vector database");
        try {
            String password = Files.readString(Path.of(root).resolve(".reader-password")).strip();
            var source = new DriverManagerDataSource(url + "?connectTimeout=2&socketTimeout=5", "vector_reader", password);
            this.database = new JdbcTemplate(source);
            this.database.setQueryTimeout(4);
        } catch (IOException ex) {
            throw new IllegalStateException("Không đọc được cấu hình kho vector.", ex);
        }
    }

    List<JsonNode> maps(int year) {
        validate(year, "native");
        if (database == null) return List.of();
        try {
            return database.query("""
                    SELECT (map.payload || COALESCE(coverage.overview, '{}'::jsonb))::text
                    FROM cadastral_vector.maps map
                    LEFT JOIN LATERAL (
                        -- Rare outlying geometry stays available when browsing the full CAD extent.
                        SELECT jsonb_build_object('overviewExtent', jsonb_build_array(
                            percentile_disc(0.005) WITHIN GROUP (ORDER BY public.ST_XMin(geometry)),
                            percentile_disc(0.005) WITHIN GROUP (ORDER BY public.ST_YMin(geometry)),
                            percentile_disc(0.995) WITHIN GROUP (ORDER BY public.ST_XMax(geometry)),
                            percentile_disc(0.995) WITHIN GROUP (ORDER BY public.ST_YMax(geometry)))) AS overview
                        FROM cadastral_vector.items item
                        WHERE map.year = 2014 AND item.year = map.year AND item.map_id = map.map_id
                            AND item.kind = 'PARCEL' AND item.geometry IS NOT NULL
                            AND (item.state = 'CORROBORATED' OR (
                                item.payload->>'parcel' IS NOT NULL
                                AND NOT COALESCE(item.payload->'reviewReasons' @> '["PARTIAL_BOUNDARY_TRACE"]'::jsonb, false)
                            ))
                        HAVING count(*) > 0
                    ) coverage ON true
                    WHERE map.year = ? ORDER BY map.payload->>'label'
                    """, (row, index) -> json.readTree(row.getString(1)), year);
        } catch (DataAccessException ex) {
            throw unavailable(ex);
        }
    }

    JsonNode parcel(int year, String mapId, UUID id) {
        validate(year, mapId);
        if (database == null) throw notFound();
        try {
            return database.query("""
                    SELECT payload::text FROM cadastral_vector.items
                    WHERE year = ? AND map_id = ? AND id = ? AND kind = 'PARCEL'
                      AND (year = 2014 OR state = 'CORROBORATED' OR payload->>'reviewPilot'='true')
                    """, (row, index) -> json.readTree(row.getString(1)), year, mapId, id)
                    .stream().findFirst().orElseThrow(CadastralVectorRepository::notFound);
        } catch (DataAccessException ex) {
            throw unavailable(ex);
        }
    }

    List<JsonNode> search(int year, String sheet, String parcel, String owner) {
        validate(year, "native");
        sheet = sheet.strip();
        parcel = parcel.strip();
        owner = java.text.Normalizer.normalize(owner.strip().toLowerCase(java.util.Locale.ROOT)
                .replace("đ", "d"), java.text.Normalizer.Form.NFD).replaceAll("\\p{M}+", "").replaceAll("\\s+", " ");
        if (!sheet.matches(year == 2014 ? "[0-9]{0,10}" : "[0-9A-Za-z-]{0,36}")
                || !parcel.matches("[0-9]{0,10}") || owner.length() > 100
                || (owner.length() < 2 && (parcel.isEmpty() || year == 1997 && sheet.isEmpty()))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Nhập số thửa hoặc tên người sử dụng. Với năm 1997, cần thêm số tờ khi tìm theo số thửa.");
        }
        if (database == null) return List.of();
        try {
            return database.query("""
                    SELECT jsonb_strip_nulls(jsonb_build_object(
                        'id', id, 'mapId', map_id, 'year', year, 'sheet', payload->>'sheet',
                        'parcel', payload->>'parcel', 'state', state,
                        'owner', (SELECT field->>'value'
                            FROM jsonb_array_elements(COALESCE(payload->'fields','[]')) field
                            WHERE field->>'code' IN ('REGISTER_LAND_USER', 'LAND_USER', 'REGISTER_LAND_MANAGER', 'LAND_MANAGER') LIMIT 1),
                        'extent', CASE WHEN geometry IS NOT NULL AND (state='CORROBORATED'
                            OR (year=1997 AND payload->>'reviewPilot'='true')
                            OR (year=2014 AND NOT COALESCE(payload->'reviewReasons' @> '["PARTIAL_BOUNDARY_TRACE"]'::jsonb, false)))
                            THEN
                            jsonb_build_array(public.ST_XMin(geometry), public.ST_YMin(geometry),
                                              public.ST_XMax(geometry), public.ST_YMax(geometry)) END))::text
                    FROM cadastral_vector.items
                    WHERE year=? AND kind='PARCEL'
                      AND (year=2014 OR (payload->>'sheet' IS NOT NULL
                           AND (state='CORROBORATED' OR payload->>'reviewPilot'='true')))
                      AND (?='' OR lower(payload->>'sheet')=lower(?))
                      AND (?='' OR payload->>'parcel'=?)
                      AND (?='' OR strpos(COALESCE(payload->>'ownerSearch',''), ?) > 0)
                    ORDER BY (state='CORROBORATED') DESC, (payload->>'sheet' IS NOT NULL) DESC,
                             payload->>'sheet', payload->>'parcel', id LIMIT 30
                    """, (row, index) -> json.readTree(row.getString(1)), year, sheet, sheet,
                    parcel, parcel, owner, owner);
        } catch (DataAccessException ex) {
            throw unavailable(ex);
        }
    }

    MapLibraryService.SurveyFeatures features(int year, String mapId, double[] bbox, boolean overview, boolean review,
                                              boolean technical, UUID after) {
        validate(year, mapId);
        if (database == null) return new MapLibraryService.SurveyFeatures("FeatureCollection", List.of(), null);
        String geometry = overview
                ? "CASE WHEN kind IN ('PARCEL', 'SHEET_FRAME', 'LABEL') THEN geometry "
                    + "ELSE public.ST_SimplifyPreserveTopology(geometry, ?) END"
                : "geometry";
        double tolerance = Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1]) / 1300;
        String query = """
                SELECT id::text, public.ST_AsGeoJSON(%s, 6), kind, state, payload->>'parcel',
                    CASE WHEN state = 'CORROBORATED' THEN (
                        SELECT field->>'value' FROM jsonb_array_elements(COALESCE(payload->'fields','[]')) field
                        WHERE field->>'code' = 'REGISTER_CURRENT_LAND_TYPE'
                          AND (year <> 2014 OR (field->>'source' ~ '^[a-f0-9]{64}$'
                            AND NULLIF(field->>'worksheet', '') IS NOT NULL AND field->>'cell' ~ '^[A-Z]+[1-9][0-9]*$'))
                        LIMIT 1
                    ) END, payload->>'label', payload->>'sheet', payload->>'renderClass',
                    payload->>'semanticClass', payload->>'geometryRole', payload->>'semanticStatus',
                    detail.technical, jsonb_strip_nulls(jsonb_build_object(
                        'source', COALESCE(payload->'boundary'->'source', payload->'source'),
                        'layer', payload->'layer', 'handle', payload->'handle',
                        'handles', COALESCE(payload->'boundary'->'handles', payload->'boundaryHandles', payload->'handles'),
                        'labelHandle', payload->'labelHandle', 'labelHandles', payload->'boundary'->'labels',
                        'attributeHandles', payload->'boundary'->'attributeHandles',
                        'sheetHandles', payload->'boundary'->'sheetHandles'
                    ))::text, labels.cad_land_code, labels.recorded_area_m2
                FROM cadastral_vector.items
                CROSS JOIN LATERAL (
                    SELECT COALESCE(payload->>'technicalDetail' = 'true', false)
                            OR COALESCE(payload->>'semanticClass' = 'ROAD_SURFACE_NOTE', false) AS technical
                ) detail
                LEFT JOIN LATERAL (
                    SELECT CASE WHEN count(DISTINCT field->>'value') FILTER (WHERE field->>'code' = 'CAD_LAND_TYPE') = 1
                                THEN min(field->>'value') FILTER (WHERE field->>'code' = 'CAD_LAND_TYPE') END AS cad_land_code,
                           CASE WHEN count(DISTINCT field->>'value') FILTER (WHERE field->>'code' = 'REGISTER_CURRENT_AREA_M2') = 1
                                THEN min(field->>'value') FILTER (WHERE field->>'code' = 'REGISTER_CURRENT_AREA_M2') END AS recorded_area_m2
                    FROM jsonb_array_elements(CASE WHEN year = 2014 AND kind = 'PARCEL'
                        THEN COALESCE(payload->'fields','[]') ELSE '[]'::jsonb END) field
                    WHERE field->>'source' ~ '^[a-f0-9]{64}$'
                        AND ((field->>'code' = 'CAD_LAND_TYPE' AND field->>'handle' ~ '^[A-Fa-f0-9]+$'
                            AND field->>'value' ~ '^[A-Z]{3}$'
                            AND (payload->'boundary'->'attributeHandles' IS NULL
                                OR jsonb_exists(payload->'boundary'->'attributeHandles', field->>'handle'))
                            AND field->>'source' = payload->'boundary'->>'source'
                            AND NOT COALESCE(payload->'reviewReasons' @> '["PARTIAL_BOUNDARY_TRACE"]'::jsonb, false))
                        OR (state = 'CORROBORATED' AND field->>'code' = 'REGISTER_CURRENT_AREA_M2'
                            AND field->>'unit' = 'm²' AND field->>'value' ~ '^[0-9]+([.][0-9]+)?$'
                            AND NULLIF(field->>'worksheet', '') IS NOT NULL AND field->>'cell' ~ '^[A-Z]+[1-9][0-9]*$'))
                ) labels ON true
                WHERE year = ? AND map_id = ? AND geometry IS NOT NULL
                  AND CASE
                    WHEN detail.technical THEN ? AND payload->>'semanticStatus' IS DISTINCT FROM 'REVIEW'
                    WHEN kind='PARCEL' THEN state='CORROBORATED'
                      OR (year=2014 AND payload->>'parcel' IS NOT NULL
                        AND (? OR NOT coalesce(payload->'reviewReasons' @> '["PARTIAL_BOUNDARY_TRACE"]'::jsonb, false)))
                      OR (year=1997 AND payload->>'reviewPilot'='true')
                    ELSE kind<>'OTHER' OR payload->>'renderClass'='BOUNDARY_REFERENCE' OR ?
                  END
                  AND geometry && public.ST_MakeEnvelope(?, ?, ?, ?)
                  %s
                ORDER BY id LIMIT ?
                """.formatted(geometry, after == null ? "" : "AND id > ?");
        var parameters = new java.util.ArrayList<Object>();
        if (overview) parameters.add(tolerance);
        parameters.addAll(java.util.List.of(year, mapId, technical, review, review, bbox[0], bbox[1], bbox[2], bbox[3]));
        if (after != null) parameters.add(after);
        parameters.add(LIMIT + 1);
        try {
            var features = database.query(query, (row, index) -> {
                var properties = new java.util.HashMap<String, Object>();
                String kind = row.getString(3);
                if ("PARCEL".equals(kind)) kind = "SURVEY_PARCEL";
                if ("BOUNDARY_REFERENCE".equals(row.getString(9))) kind = "BOUNDARY_REFERENCE";
                properties.put("kind", kind);
                String state = row.getString(4);
                if (year == 2014 && "PARCEL".equals(row.getString(3))
                        && "CANDIDATE".equals(state) && row.getString(8) != null && !review) {
                    state = "REFERENCE";
                }
                properties.put("state", state);
                if (row.getString(5) != null) properties.put("parcelNumber", row.getString(5));
                if (row.getString(6) != null) {
                    properties.put("landCode", row.getString(6));
                } else if (row.getString(15) != null) {
                    properties.put("cadLandCode", row.getString(15));
                }
                if (row.getString(16) != null) properties.put("recordedAreaM2", row.getBigDecimal(16));
                if (row.getString(7) != null) properties.put("label", row.getString(7));
                if (row.getString(8) != null) properties.put("sheetNumber", row.getString(8));
                if (row.getString(10) != null) properties.put("semanticClass", row.getString(10));
                if (row.getString(11) != null) properties.put("geometryRole", row.getString(11));
                if (row.getString(12) != null) properties.put("semanticStatus", row.getString(12));
                if (row.getBoolean(13)) properties.put("technicalDetail", true);
                JsonNode cadSource = json.readTree(row.getString(14));
                if ((cadSource.has("handle") || cadSource.has("handles") || cadSource.has("labelHandle"))
                        && cadSource.path("source").asText().matches("[0-9a-f]{64}")) {
                    properties.put("cadSource", cadSource);
                }
                return new MapLibraryService.SurveyFeature("Feature", row.getString(1),
                        json.readTree(row.getString(2)), properties);
            }, parameters.toArray());
            boolean truncated = features.size() > LIMIT;
            return new MapLibraryService.SurveyFeatures("FeatureCollection",
                    truncated ? features.subList(0, LIMIT) : features, truncated ? features.get(LIMIT - 1).id() : null);
        } catch (DataAccessException ex) {
            throw unavailable(ex);
        }
    }

    List<JsonNode> overlap(String revision, String polygon) {
        if (database == null) throw unavailable(null);
        try {
            return database.query("""
                    WITH target AS MATERIALIZED (
                        SELECT public.ST_GeomFromText(?) AS geometry
                    ), valid_target AS MATERIALIZED (
                        SELECT geometry, public.ST_Area(geometry) AS area FROM target
                        WHERE public.ST_IsValid(geometry) AND public.ST_Area(geometry) > 0
                    ), hits AS MATERIALIZED (
                        SELECT item.id, item.payload, item.geometry, target.area,
                            public.ST_CollectionExtract(public.ST_Intersection(item.geometry, target.geometry), 3) AS piece
                        FROM valid_target target JOIN cadastral_vector.items item ON item.geometry && target.geometry
                        WHERE item.year = 2014 AND item.map_id = 'native' AND item.kind = 'PARCEL'
                            AND item.state = 'CORROBORATED'
                            AND public.ST_Intersects(item.geometry, target.geometry)
                            AND (SELECT maps.payload->>'source' FROM cadastral_vector.maps maps
                                WHERE maps.year = 2014 AND maps.map_id = 'native') = ?
                    ), measured AS (
                        SELECT hits.*, public.ST_Area(piece) AS intersection FROM hits
                    )
                    SELECT jsonb_build_object('id', id, 'mapId', 'native', 'year', 2014,
                        'sheet', payload->>'sheet', 'parcel', payload->>'parcel', 'state', 'CORROBORATED',
                        'extent', jsonb_build_array(public.ST_XMin(geometry), public.ST_YMin(geometry),
                            public.ST_XMax(geometry), public.ST_YMax(geometry)),
                        'areaCad2', intersection, 'percent', intersection / area * 100,
                        'intersectionGeometry', public.ST_AsGeoJSON(piece, 9)::jsonb)::text
                    FROM measured WHERE intersection > 0
                    ORDER BY intersection DESC, id LIMIT 30
                    """, (row, index) -> json.readTree(row.getString(1)), polygon,
                    revision.substring(revision.indexOf('-') + 1));
        } catch (DataAccessException ex) {
            throw unavailable(ex);
        }
    }

    private static void validate(int year, String mapId) {
        if (year != 2014 && year != 1997 || !MAP_ID.matcher(mapId).matches()
                || year == 2014 && !"native".equals(mapId)
                || year == 1997 && !"native".equals(mapId) && !mapId.matches("[a-f0-9]{64}")) {
            throw notFound();
        }
    }

    private static ResponseStatusException notFound() {
        return new ResponseStatusException(HttpStatus.NOT_FOUND, "Không tìm thấy nguồn vector.");
    }

    private static ResponseStatusException unavailable(Exception cause) {
        return new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Kho vector chưa sẵn sàng.", cause);
    }
}

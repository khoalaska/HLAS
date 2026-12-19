package com.hlas.document;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.List;
import java.util.ArrayList;
import java.util.Locale;
import java.util.UUID;
import java.util.Set;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

import org.springframework.beans.factory.annotation.Value;
import org.apache.pdfbox.Loader;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.springframework.core.io.ByteArrayResource;
import org.springframework.core.io.FileSystemResource;
import org.springframework.core.io.Resource;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

@Service
class MapLibraryService {
    private static final Set<String> GROUPS = Set.of(
            "CADASTRAL_2014", "GENERAL_PLANNING", "ZONING_PLANNING", "LAND_USE_PLANNING");
    private static final String HISTORIC_GROUP = "CADASTRAL_1997";
    private static final int MAX_HISTORIC_MANIFEST_BYTES = 64 * 1024;
    private static final String HISTORIC_SHEET_BASE_REVISION =
            "v1-b0d17304830dcef37fe8c61c6f959199a790dbcf3aadfb17d67de58142732d56";
    private static final String HISTORIC_SHEET_DETAIL_REVISION =
            "v1-8ab16aa6007e7982ffb396bba83d0432e16a02ffe577e4d986a82eef61f7d574";
    private static final Pattern HISTORIC_SHEET_CODE = Pattern.compile("F[0-9]{1,4}(?:-[a-z][0-9]{0,2})?");
    private static final Pattern REVISION = Pattern.compile("v[0-9]{1,4}-[a-f0-9]{64}");
    private static final Pattern SCAN_ID = Pattern.compile("[a-f0-9]{64}");
    private static final long MAX_CATALOGUE_BYTES = 256 * 1024;
    private static final int MAX_TILE_ZOOM = 16;
    private static final int MAX_ASSETS_PER_GROUP = 4;
    private static final int MAX_CATALOGUE_ASSETS = 8;

    private final Path configuredRoot;
    private final boolean cacheOnly;
    private final Path python;
    private final Path script;
    private final ObjectMapper json;
    private final JdbcTemplate jdbc;
    private final Path surveyRoot;
    private final Path originalRoot;
    private volatile SurveyIndex surveyVector;
    private volatile SurveyIndex historyIndex;
    private volatile CachedCatalogue cachedCatalogue;
    private final Semaphore renderSlots = new Semaphore(2);
    private final java.util.Set<Path> rendering = java.util.concurrent.ConcurrentHashMap.newKeySet();

    MapLibraryService(@Value("${HLAS_MAP_LIBRARY_ROOT:}") String root,
                      @Value("${HLAS_MAP_CACHE_ONLY:false}") boolean cacheOnly,
                      @Value("${HLAS_MAP_TILE_PYTHON:}") String python,
                      @Value("${HLAS_MAP_TILE_SCRIPT:}") String script,
                      @Value("${HLAS_SURVEY_ROOT:}") String surveyRoot,
                      @Value("${HLAS_SURVEY_ORIGINAL_ROOT:}") String originalRoot,
                      ObjectMapper json, JdbcTemplate jdbc) {
        this.configuredRoot = configuredPath(root);
        this.cacheOnly = cacheOnly;
        this.python = configuredPath(python);
        this.script = configuredPath(script);
        this.json = json;
        this.jdbc = jdbc;
        this.surveyRoot = configuredPath(surveyRoot);
        this.originalRoot = configuredPath(originalRoot);
    }

    Catalogue catalogue() {
        Path root = root();
        if (root == null) return new Catalogue(List.of(), List.of(), null);
        Catalogue catalogue = readCatalogue(root);
        HistoricOverlay overlay = historicOverlay(root, catalogue.sources());
        if (overlay != null) {
            overlay = new HistoricOverlay(overlay.cadSha256(), overlay.p21(), overlay.base(), overlay.detail(),
                    historicSheets(root, overlay, catalogue.scans()));
        }
        return new Catalogue(catalogue.sources(), catalogue.scans(), catalogue.pilot(), overlay);
    }

    Resource tile(String group, String revision, int z, int x, int y) {
        if ((!GROUPS.contains(group) && !HISTORIC_GROUP.equals(group)) || !REVISION.matcher(revision).matches()
                || z < 0 || z > MAX_TILE_ZOOM || x < 0 || y < 0 || x >= (1 << z) || y >= (1 << z)) {
            throw notFound();
        }
        Path root = requireRoot();
        Catalogue catalogue = readCatalogue(root);
        if (HISTORIC_GROUP.equals(group)) {
            return historicTile(root, catalogue.sources(), revision, z, x, y);
        }
        Source source = catalogue.sources().stream()
                .filter(item -> item.group().equals(group))
                .findFirst().orElseThrow(MapLibraryService::notFound);
        Asset asset = null;
        if (source.revision().equals(revision)) {
            asset = source.primaryAsset();
        } else if (source.assets() != null) {
            asset = source.assets().stream().filter(item -> item.revision().equals(revision)).findFirst().orElse(null);
        }
        if (asset == null || z > asset.maxZoom()) throw notFound();

        Path directory = root.resolve(group).resolve(revision);
        Path relativeTile = Path.of(group, revision, "tiles", Integer.toString(z), Integer.toString(x), y + ".png");
        Path tile = containedFile(root, relativeTile);
        if (tile == null) {
            if (cacheOnly) throw notFound();
            if (!safeDirectory(root, directory) || containedFile(root, root.relativize(directory.resolve("drawing.sqlite"))) == null) {
                throw notFound();
            }
            render(root, relativeTile, directory, z, x, y);
            tile = containedFile(root, relativeTile);
        }
        if (tile == null) throw unavailable();
        return new FileSystemResource(tile);
    }

    private Resource historicTile(Path root, List<Source> sources, String revision, int z, int x, int y) {
        HistoricOverlay overlay = historicOverlay(root, sources);
        if (overlay == null) throw notFound();
        Asset asset = List.of(overlay.p21(), overlay.base(), overlay.detail()).stream()
                .filter(item -> item.revision().equals(revision))
                .findFirst().orElseThrow(MapLibraryService::notFound);
        if (z > asset.maxZoom()) throw notFound();
        Path relative = Path.of(HISTORIC_GROUP, revision, "tiles", Integer.toString(z), Integer.toString(x), y + ".png");
        Path tile = containedFile(root, relative);
        if (tile == null) throw notFound();
        return new FileSystemResource(tile);
    }

    private HistoricOverlay historicOverlay(Path root, List<Source> sources) {
        Path manifest = containedFile(root, Path.of(HISTORIC_GROUP, "historical-1997.json"));
        if (manifest == null) return null;
        try (InputStream input = Files.newInputStream(manifest)) {
            byte[] bytes = input.readNBytes(MAX_HISTORIC_MANIFEST_BYTES + 1);
            if (bytes.length > MAX_HISTORIC_MANIFEST_BYTES) return null;
            HistoricOverlay overlay = json.readValue(bytes, HistoricOverlay.class);
            if (overlay == null || overlay.cadSha256() == null || !SCAN_ID.matcher(overlay.cadSha256()).matches()
                    || sources.stream().noneMatch(source -> source.group().equals("CADASTRAL_2014")
                        && source.revision().endsWith("-" + overlay.cadSha256()))) return null;
            var revisions = new java.util.HashSet<String>();
            for (Asset asset : new Asset[] {overlay.p21(), overlay.base(), overlay.detail()}) {
                validateAsset(asset);
                double[] extent = asset.extent();
                if (!asset.referenceOnly() || !revisions.add(asset.revision())
                        || extent[0] != asset.gridWest() || extent[3] != asset.gridNorth()
                        || extent[2] - extent[0] > asset.span() || extent[3] - extent[1] > asset.span()) return null;
            }
            return overlay;
        } catch (IOException | JacksonException | ResponseStatusException ex) {
            // The optional historical raster is unavailable. Keep the rest of the library usable.
            return null;
        }
    }

    private List<HistoricSheet> historicSheets(Path root, HistoricOverlay overlay, List<Scan> scans) {
        if (!HISTORIC_SHEET_BASE_REVISION.equals(overlay.base().revision())
                || !HISTORIC_SHEET_DETAIL_REVISION.equals(overlay.detail().revision())) {
            return List.of();
        }
        Path file = containedFile(root, Path.of(HISTORIC_GROUP, "source_sheet_labels.json"));
        if (file == null) {
            return List.of();
        }
        try (InputStream input = Files.newInputStream(file)) {
            byte[] bytes = input.readNBytes(MAX_HISTORIC_MANIFEST_BYTES + 1);
            if (bytes.length > MAX_HISTORIC_MANIFEST_BYTES) {
                return List.of();
            }
            JsonNode index = json.readTree(bytes);
            if (index == null) {
                return List.of();
            }
            JsonNode labels = index.path("labels");
            if (!"REFERENCE_ONLY".equals(index.path("status").asText()) || !labels.isArray() || labels.size() > 120) {
                return List.of();
            }
            var allowedIds = new java.util.HashSet<String>();
            scans.forEach(scan -> allowedIds.add(scan.id()));
            List<HistoricSheet> sheets = new ArrayList<>();
            for (JsonNode label : labels) {
                String code = label.path("sourceSheetCode").asText();
                String scale = label.path("scale").asText();
                String scanId = label.path("sourceSha256").asText();
                double[] center = historicCoordinates(label.path("labelXY"), 2);
                double[] bounds = historicCoordinates(label.path("extent"), 4);
                if (!"APPROXIMATE_SOURCE_SHEET_CODE_NOT_OFFICIAL_PARCEL_SHEET_NUMBER".equals(label.path("status").asText())
                        || !HISTORIC_SHEET_CODE.matcher(code).matches()
                        || !Set.of("1:1000", "1:2000", "1:5000").contains(scale)
                        || center == null || bounds == null || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]
                        || center[0] < bounds[0] || center[0] > bounds[2] || center[1] < bounds[1] || center[1] > bounds[3]
                        || !allowedIds.remove(scanId)) {
                    continue;
                }
                sheets.add(new HistoricSheet(scanId, code, Integer.parseInt(scale.substring(2)), center, bounds));
            }
            return List.copyOf(sheets);
        } catch (IOException | JacksonException ex) {
            return List.of();
        }
    }

    private static double[] historicCoordinates(JsonNode values, int length) {
        if (!values.isArray() || values.size() != length) {
            return null;
        }
        double[] coordinates = new double[length];
        for (int index = 0; index < length; index++) {
            JsonNode value = values.path(index);
            if (!value.isNumber() || !Double.isFinite(value.asDouble()) || Math.abs(value.asDouble()) > 1e9) {
                return null;
            }
            coordinates[index] = value.asDouble();
        }
        return coordinates;
    }

    Resource scan(String id, boolean preview) {
        if (!SCAN_ID.matcher(id).matches()) throw notFound();
        Path root = requireRoot();
        boolean allowed = readCatalogue(root).scans().stream().anyMatch(item -> item.id().equals(id));
        if (!allowed) throw notFound();
        String extension = preview ? ".png" : ".pdf";
        Path file = containedFile(root, Path.of("scans", id + extension));
        if (file == null) throw notFound();
        return new FileSystemResource(file);
    }

    SurveyFeatures surveyFeatures(String sha256, String bbox) {
        if (!SCAN_ID.matcher(sha256).matches()) throw notFound();
        double[] bounds = surveyBounds(bbox);
        JsonNode index = cachedSurvey("vector.json", false);
        if (index == null || !sha256.equals(index.path("sha256").asText())) {
            return new SurveyFeatures("FeatureCollection", List.of(), null);
        }
        List<SurveyFeature> features = new ArrayList<>();
        for (JsonNode item : index.path("features")) {
            JsonNode extent = item.path("extent");
            if (extent.size() != 4 || extent.path(0).asDouble() > bounds[2]
                    || extent.path(2).asDouble() < bounds[0] || extent.path(1).asDouble() > bounds[3]
                    || extent.path(3).asDouble() < bounds[1]) continue;
            if (features.size() == 300) return new SurveyFeatures("FeatureCollection", List.of(), "zoom");
            features.add(new SurveyFeature("Feature", item.path("id").asText(), item.path("geometry"),
                    java.util.Map.of("kind", "SURVEY_PARCEL")));
        }
        return new SurveyFeatures("FeatureCollection", features, null);
    }

    JsonNode surveyParcel(UUID id) {
        JsonNode parcel = readSurvey(Path.of("parcels", id + ".json"), 64 * 1024);
        if (parcel == null) throw notFound();
        return parcel;
    }

    JsonNode surveyLookup(String sheet, String parcel) {
        if (!sheet.matches("[0-9]{1,30}") || !parcel.matches("[0-9]{1,30}")) throw notFound();
        JsonNode index = readSurvey(Path.of("sheets", sheet + ".json"), 512 * 1024);
        if (index == null || !index.has(parcel)) throw notFound();
        try {
            return surveyParcel(UUID.fromString(index.path(parcel).asText()));
        } catch (IllegalArgumentException ex) {
            throw unavailable();
        }
    }

    private static String cadPolygon(SurveyOverlapRequest request, double[] extent) {
        if (request == null || request.points() == null || request.points().size() < 4 || request.points().size() > 501
                || request.points().getFirst() == null || !request.points().getFirst().equals(request.points().getLast())) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Ranh khảo sát không hợp lệ.");
        }
        var coordinates = new ArrayList<String>();
        boolean outside = false;
        for (List<Double> pair : request.points()) {
            if (pair == null || pair.size() != 2 || pair.getFirst() == null || pair.getLast() == null
                    || !Double.isFinite(pair.getFirst()) || !Double.isFinite(pair.getLast())) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Tọa độ khảo sát không hợp lệ.");
            }
            double east = pair.getFirst();
            double north = pair.getLast();
            outside |= east < extent[0] || east > extent[2] || north < extent[1] || north > extent[3];
            coordinates.add(east + " " + north);
        }
        return outside ? null : "POLYGON((" + String.join(",", coordinates) + "))";
    }

    List<JsonNode> cadastralOverlap(SurveyOverlapRequest request, CadastralVectorRepository vectors) {
        var source = catalogue().sources().stream().filter(item -> "CADASTRAL_2014".equals(item.group()))
                .findFirst().orElseThrow(MapLibraryService::notFound);
        String polygon = cadPolygon(request, source.extent());
        return polygon == null ? List.of() : vectors.overlap(source.revision(), polygon);
    }

    SurveyOverlap surveyOverlap(SurveyOverlapRequest request) {
        if (request == null || request.group() == null || !GROUPS.contains(request.group())) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Nguồn quy hoạch không hợp lệ.");
        }
        Catalogue catalogue = catalogue();
        SurveyOverlap planning = surveyPlanningOverlap(request, catalogue);
        return planning.withRoad(surveyRoadOverlap(request, catalogue));
    }

    private SurveyOverlap surveyPlanningOverlap(SurveyOverlapRequest request, Catalogue catalogue) {
        JsonNode aligned = catalogue.pilot();
        if (aligned == null || !aligned.path("groups").valueStream().anyMatch(item -> request.group().equals(item.asText()))) {
            return SurveyOverlap.insufficient(SurveyOverlapReason.ALIGNMENT_NOT_ESTABLISHED);
        }
        JsonNode extent = aligned.path("extent");
        if (!extent.isArray() || extent.size() != 4) {
            return SurveyOverlap.insufficient(SurveyOverlapReason.ALIGNMENT_NOT_ESTABLISHED);
        }
        double[] bounds = new double[4];
        for (int index = 0; index < bounds.length; index++) {
            JsonNode ordinate = extent.path(index);
            if (!ordinate.isNumber() || !Double.isFinite(ordinate.asDouble())) {
                return SurveyOverlap.insufficient(SurveyOverlapReason.ALIGNMENT_NOT_ESTABLISHED);
            }
            bounds[index] = ordinate.asDouble();
        }
        if (bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) {
            return SurveyOverlap.insufficient(SurveyOverlapReason.ALIGNMENT_NOT_ESTABLISHED);
        }
        String polygon = cadPolygon(request, bounds);
        if (polygon == null) return SurveyOverlap.insufficient(SurveyOverlapReason.OUTSIDE_ALIGNMENT_AREA);
        JsonNode file = readSurvey(Path.of("planning-" + request.group() + ".json"), 3 * 1024 * 1024);
        if (file == null) return SurveyOverlap.insufficient(SurveyOverlapReason.SOURCE_MISSING);
        if (catalogue.sources().stream().noneMatch(source -> request.group().equals(source.group())
                && source.revision().endsWith("-" + file.path("source").path("sha256").asText()))) {
            return SurveyOverlap.insufficient(SurveyOverlapReason.SOURCE_VERSION_MISMATCH);
        }
        JsonNode zones = file.path("zones");
        if (!zones.isArray() || zones.isEmpty() || zones.size() > 150) {
            return SurveyOverlap.insufficient(SurveyOverlapReason.SOURCE_DATA_UNAVAILABLE);
        }
        // SRID 0 giữ đơn vị bản vẽ. Thống kê hợp nhất độc lập với danh sách từng HATCH.
        return jdbc.query("""
                WITH parcel AS MATERIALIZED (
                    SELECT public.ST_GeomFromText(?) AS geometry
                ), valid_parcel AS MATERIALIZED (
                    SELECT geometry, public.ST_Area(geometry) AS area
                    FROM parcel WHERE public.ST_IsValid(geometry) AND public.ST_Area(geometry) > 0
                ), zones AS MATERIALIZED (
                    SELECT zone->>'hatch_handle' AS handle, ordinal,
                           CASE WHEN zone->>'review_state'='MATCHED' THEN zone->>'land_use_code' END AS code,
                           CASE WHEN zone->>'review_state'='MATCHED' THEN zone->>'zone_name' END AS name,
                           public.ST_GeomFromText(zone->>'processed_wkt') AS geometry
                    FROM jsonb_array_elements(CAST(? AS jsonb)) WITH ORDINALITY AS entry(zone, ordinal)
                ), parts AS MATERIALIZED (
                    SELECT zones.handle, zones.ordinal, zones.code, zones.name,
                           public.ST_CollectionExtract(public.ST_Intersection(zones.geometry, parcel.geometry), 3) AS geometry
                    FROM zones CROSS JOIN valid_parcel parcel
                    WHERE zones.geometry && parcel.geometry AND public.ST_Intersects(zones.geometry, parcel.geometry)
                ), area_parts AS (
                    SELECT *,public.ST_Area(geometry) AS area FROM parts WHERE public.ST_Area(geometry) > 0
                ), collected AS (
                    SELECT public.ST_UnaryUnion(public.ST_Collect(geometry)) AS geometry,
                           public.ST_UnaryUnion(public.ST_Collect(geometry) FILTER (WHERE code IS NOT NULL)) AS coded,
                           sum(area) AS sum_area, array_agg(DISTINCT handle ORDER BY handle) AS handles,
                           jsonb_agg(jsonb_build_object('handle',handle,'code',code,'name',name,'areaCad2',area,
                             'ratioPercent',area / (SELECT area FROM valid_parcel) * 100,
                             'geometry',public.ST_AsGeoJSON(geometry,9,0)::jsonb) ORDER BY handle,ordinal) AS zones
                    FROM area_parts
                )
                SELECT public.ST_AsGeoJSON(result.geometry, 9, 0),
                       COALESCE(public.ST_Area(result.geometry),0), result.handles, parcel.area,
                       COALESCE(public.ST_Area(result.coded),0),
                       GREATEST(0,parcel.area-COALESCE(public.ST_Area(result.geometry),0)),
                       COALESCE(result.sum_area-public.ST_Area(result.geometry)>GREATEST(1e-8,parcel.area*1e-12),false),
                       COALESCE(result.zones,'[]')::text
                FROM valid_parcel parcel CROSS JOIN collected result
                """, (row, number) -> {
                    String geometry = row.getString(1);
                    var foundHandles = row.getArray(3);
                    return new SurveyOverlap(geometry == null ? "INSUFFICIENT_DATA" : "CANDIDATE",
                            geometry == null ? null : json.readTree(geometry), geometry == null ? null : row.getDouble(2),
                            foundHandles == null ? List.of() : List.of((String[]) foundHandles.getArray()),
                            row.getDouble(4), row.getDouble(5), row.getDouble(6), row.getBoolean(7),
                            json.readTree(row.getString(8)), file.path("source").path("sha256").asText(),
                            geometry == null ? SurveyOverlapReason.NO_OBSERVED_INTERSECTION : null);
                }, polygon, zones.toString())
                .stream().findFirst().orElseGet(() -> SurveyOverlap.insufficient(SurveyOverlapReason.INVALID_GEOMETRY));
    }

    private RoadOverlap surveyRoadOverlap(SurveyOverlapRequest request, Catalogue catalogue) {
        if ("CADASTRAL_2014".equals(request.group())) return null;
        JsonNode manifest = readSurvey(Path.of("planning-road-" + request.group() + ".json"), 512 * 1024);
        if (manifest == null || !request.group().equals(manifest.path("group").asText())
                || !"CAD_NATIVE_SURVEY_ONLY".equals(manifest.path("coordinateSpace").asText())
                || manifest.path("reference").asText().isBlank()) return null;
        String source = manifest.path("sourceSha256").asText();
        String cad = manifest.path("cadSha256").asText();
        if (!matchesPlanningSource(catalogue, request.group(), source)
                || !matchesPlanningSource(catalogue, "CADASTRAL_2014", cad)) return null;
        JsonNode scope = manifest.path("extent");
        if (!scope.isArray() || scope.size() != 4) return null;
        double[] bounds = new double[4];
        for (int i = 0; i < bounds.length; i++) {
            if (!scope.path(i).isNumber()) return null;
            bounds[i] = scope.path(i).asDouble();
            if (!Double.isFinite(bounds[i]) || Math.abs(bounds[i]) > 1e9) return null;
        }
        if (bounds[1] >= bounds[3] || bounds[0] >= bounds[2]) return null;
        String parcel = cadPolygon(request, bounds);
        if (parcel == null) return null;

        JsonNode zones = manifest.path("zones");
        if (!zones.isArray() || zones.size() > 150) return null;
        for (JsonNode zone : zones) {
            if (!zone.path("handle").asText().matches("[A-Fa-f0-9]{1,16}")
                    || !zone.path("wkt").isString() || zone.path("wkt").asText().isBlank()) return null;
        }
        String coverage = manifest.path("coverageReference").asText().isBlank()
                ? null : manifest.path("coverageWkt").asText(null);
        return jdbc.query(ROAD_OVERLAP_SQL, (row, number) -> {
            double area = row.getDouble(1);
            double percent = row.getDouble(2);
            boolean complete = row.getBoolean(3);
            if (area <= 0 && !complete) return null;
            var handles = row.getArray(4);
            return new RoadOverlap(area, percent, complete, source,
                    handles == null ? List.of() : List.of((String[]) handles.getArray()));
        }, parcel, coverage, zones.toString()).stream().filter(java.util.Objects::nonNull).findFirst().orElse(null);
    }

    private static boolean matchesPlanningSource(Catalogue catalogue, String group, String sha) {
        return SCAN_ID.matcher(sha).matches() && catalogue.sources().stream()
                .anyMatch(source -> group.equals(source.group()) && source.revision().endsWith("-" + sha));
    }

    // These geometries use native CAD coordinates. Union the positive-area clips before measuring.
    static final String ROAD_OVERLAP_SQL = """
            WITH input AS MATERIALIZED (
                SELECT public.ST_GeomFromText(?) AS geom, public.ST_GeomFromText(?) AS coverage
            ), parcel AS MATERIALIZED (
                SELECT *, public.ST_Area(geom) AS area FROM input
                WHERE public.ST_IsValid(geom) AND public.ST_Area(geom) > 0
            ), road AS MATERIALIZED (
                SELECT zone->>'handle' AS handle, public.ST_GeomFromText(zone->>'wkt') AS geom
                FROM jsonb_array_elements(CAST(? AS jsonb)) AS entry(zone)
            ), valid_road AS MATERIALIZED (
                SELECT * FROM road WHERE public.GeometryType(geom) IN ('POLYGON', 'MULTIPOLYGON')
                  AND public.ST_NDims(geom) = 2 AND public.ST_SRID(geom) = 0
                  AND public.ST_IsValid(geom) AND public.ST_Area(geom) > 0
            ), clips AS MATERIALIZED (
                SELECT handle, public.ST_CollectionExtract(public.ST_Intersection(road.geom, parcel.geom), 3) AS geom
                FROM valid_road road CROSS JOIN parcel
                WHERE road.geom && parcel.geom AND public.ST_Intersects(road.geom, parcel.geom)
            ), measured AS (
                SELECT coalesce(public.ST_Area(public.ST_UnaryUnion(public.ST_Collect(geom))), 0) AS area,
                       array_agg(DISTINCT handle ORDER BY handle) AS handles
                FROM clips WHERE public.ST_Area(geom) > 0
            )
            SELECT measured.area, 100 * measured.area / parcel.area,
                   CASE WHEN public.GeometryType(coverage) IN ('POLYGON', 'MULTIPOLYGON')
                          AND public.ST_IsValid(coverage) AND public.ST_NDims(coverage) = 2
                          AND (SELECT count(*) FROM valid_road) = (SELECT count(*) FROM road)
                        THEN public.ST_Covers(coverage, parcel.geom) ELSE false END,
                   measured.handles
            FROM parcel CROSS JOIN measured
            """;

    record RoadOverlap(double areaCad2, double ratioPercent, boolean complete, String sourceId, List<String> handles) {}
    record SurveyOverlapRequest(String group, List<List<Double>> points) {}
    enum SurveyOverlapReason {
        ALIGNMENT_NOT_ESTABLISHED, OUTSIDE_ALIGNMENT_AREA, SOURCE_MISSING, SOURCE_VERSION_MISMATCH,
        SOURCE_DATA_UNAVAILABLE, NO_OBSERVED_INTERSECTION, INVALID_GEOMETRY
    }
    record SurveyOverlap(String status, JsonNode geometry, Double areaCad2, List<String> handles, Double parcelAreaCad2,
                         Double classifiedAreaCad2, Double outsideObservedCad2, boolean overlap,
                         JsonNode zones, String sourceId, SurveyOverlapReason reason, RoadOverlap road) {
        SurveyOverlap(String status, JsonNode geometry, Double areaCad2, List<String> handles, Double parcelAreaCad2,
                      Double classifiedAreaCad2, Double outsideObservedCad2, boolean overlap,
                      JsonNode zones, String sourceId, SurveyOverlapReason reason) {
            this(status, geometry, areaCad2, handles, parcelAreaCad2, classifiedAreaCad2,
                    outsideObservedCad2, overlap, zones, sourceId, reason, null);
        }

        SurveyOverlap withRoad(RoadOverlap road) {
            return new SurveyOverlap(status, geometry, areaCad2, handles, parcelAreaCad2, classifiedAreaCad2,
                    outsideObservedCad2, overlap, zones, sourceId, reason, road);
        }

        private static SurveyOverlap insufficient(SurveyOverlapReason reason) {
            return new SurveyOverlap("INSUFFICIENT_DATA", null, null, List.of(), null, null, null, false, null, null, reason);
        }
    }

    List<JsonNode> searchHistory(String query) {
        String term = query.strip().toLowerCase(Locale.ROOT);
        if (term.length() < 2 || term.length() > 80) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Nhập từ 2 đến 80 ký tự.");
        }
        JsonNode index = cachedSurvey("history.json", true);
        if (index == null) return List.of();
        List<JsonNode> matches = new ArrayList<>();
        for (JsonNode line : index.path("records")) {
            if (line.path("text").asText().toLowerCase(Locale.ROOT).contains(term)) matches.add(line);
            if (matches.size() == 30) break;
        }
        return matches;
    }

    SurveyOriginal surveyOriginal(String id) {
        if (!SCAN_ID.matcher(id).matches() || originalRoot == null) throw notFound();
        for (String manifest : List.of("survey-sources.json", "history-sources.json")) {
            JsonNode index = readSurvey(Path.of(manifest), 512 * 1024);
            if (index == null) continue;
            for (JsonNode source : index.path("sources")) {
                if (!id.equals(source.path("id").asText())) continue;
                String key = source.path("key").asText();
                String folder = switch (source.path("kind").asText()) {
                    case "XLS" -> "registers-2014";
                    case "CAD" -> "cadastral-2014";
                    case "PDF" -> "registers-1997";
                    default -> throw notFound();
                };
                String suffix = switch (folder) {
                    case "registers-2014" -> ".xls";
                    case "cadastral-2014" -> ".dxf";
                    default -> ".pdf";
                };
                String[] parts = key.split("/", -1);
                if (parts.length != 2 || !folder.equals(parts[0]) || !parts[1].endsWith(suffix)
                        || parts[1].contains("\\") || parts[1].contains(":")) throw notFound();
                try {
                    Path file = containedFile(originalRoot.toRealPath(), Path.of(folder, parts[1]));
                    if (file == null) throw notFound();
                    return new SurveyOriginal(new FileSystemResource(file), file.getFileName().toString(), ".pdf".equals(suffix));
                } catch (IOException ex) {
                    throw notFound();
                }
            }
        }
        // Chỉ mở đúng tệp quy hoạch đã khớp SHA trong thư viện.
        for (Source map : catalogue().sources()) {
            if ("CADASTRAL_2014".equals(map.group()) || !map.revision().endsWith("-" + id)) continue;
            JsonNode manifest = readSurvey(Path.of("planning-" + map.group() + ".json"), 3 * 1024 * 1024);
            if (manifest == null || !id.equals(manifest.path("source").path("sha256").asText())) continue;
            String[] key = manifest.path("source").path("key").asText().split("/", -1);
            if (key.length != 2 || !"planning".equals(key[0]) || !key[1].toLowerCase(Locale.ROOT).endsWith(".dxf")
                    || key[1].contains("\\") || key[1].contains(":")) continue;
            try {
                Path file = containedFile(originalRoot.toRealPath(), Path.of("planning", key[1]));
                if (file != null && Files.size(file) == manifest.path("source").path("size").asLong(-1)) {
                    return new SurveyOriginal(new FileSystemResource(file), file.getFileName().toString(), false);
                }
            } catch (IOException ex) {
                throw notFound();
            }
        }
        throw notFound();
    }

    Resource surveyEvidencePage(String id, SurveyOriginal original, Integer page, String worksheet, String cell) {
        try {
            if (original.pdf() && page != null && worksheet == null && cell == null && page > 0) {
                Path preparedPage = surveyFile(Path.of("evidence-preview", id, "pages", page + ".pdf"));
                if (preparedPage != null && Files.size(preparedPage) <= 20L * 1024 * 1024)
                    return new FileSystemResource(preparedPage);
                if (original.resource().contentLength() > 160L * 1024 * 1024) throw notFound();
                try (PDDocument input = Loader.loadPDF(original.resource().getFile()); PDDocument output = new PDDocument()) {
                    if (input.isEncrypted() || page > input.getNumberOfPages()) throw notFound();
                    var selected = input.getPage(page - 1);
                    // Chuyển đúng một trang và giữ hệ tọa độ vùng chứng cứ.
                    var imported = output.importPage(selected);
                    imported.setResources(selected.getResources());
                    imported.setAnnotations(List.of());
                    var bytes = new java.io.ByteArrayOutputStream();
                    output.save(bytes);
                    if (bytes.size() > 20 * 1024 * 1024) throw unavailable();
                    return new ByteArrayResource(bytes.toByteArray());
                }
            }
            if (!original.pdf() && original.filename().endsWith(".xls") && page == null && worksheet != null
                    && worksheet.length() <= 31 && !worksheet.isBlank() && cell != null
                    && cell.matches("[A-Z]{1,3}[1-9][0-9]{0,5}")) {
                String sheetKey = java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
                        .digest(worksheet.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
                Path preview = surveyFile(Path.of("evidence-preview", id, sheetKey, cell + ".pdf"));
                if (preview != null && Files.size(preview) <= 20L * 1024 * 1024) {
                    return new FileSystemResource(preview);
                }
            }
        } catch (IOException | java.security.NoSuchAlgorithmException ex) {
            throw unavailable();
        }
        throw notFound();
    }

    private JsonNode cachedSurvey(String filename, boolean history) {
        Path file = surveyFile(Path.of(filename));
        if (file == null) return null;
        try {
            long modified = Files.getLastModifiedTime(file).toMillis();
            long size = Files.size(file);
            SurveyIndex cached = history ? historyIndex : surveyVector;
            if (cached != null && cached.modified() == modified && cached.size() == size) return cached.node();
            JsonNode contents = readSurvey(Path.of(filename), history ? 24 * 1024 * 1024 : 3 * 1024 * 1024);
            if (contents != null) {
                SurveyIndex updated = new SurveyIndex(modified, size, contents);
                if (history) historyIndex = updated;
                else surveyVector = updated;
            }
            return contents;
        } catch (IOException ex) {
            throw unavailable();
        }
    }

    private Path surveyFile(Path relative) {
        if (surveyRoot == null || !Files.isDirectory(surveyRoot)) return null;
        try {
            return containedFile(surveyRoot.toRealPath(), relative);
        } catch (IOException ex) {
            throw unavailable();
        }
    }

    private JsonNode readSurvey(Path relative, int limit) {
        Path file = surveyFile(relative);
        if (file == null) return null;
        try (InputStream input = Files.newInputStream(file)) {
            byte[] bytes = input.readNBytes(limit + 1);
            if (bytes.length > limit) throw unavailable();
            return json.readTree(bytes);
        } catch (IOException | JacksonException ex) {
            throw unavailable();
        }
    }

    private static double[] surveyBounds(String bbox) {
        return boundedExtent(bbox, 2000);
    }

    static double[] vectorBounds(String bbox) {
        return boundedExtent(bbox, 50_000);
    }

    private static double[] boundedExtent(String bbox, double maxSpan) {
        String[] fields = bbox.split(",", -1);
        if (fields.length != 4) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        double[] bounds = new double[4];
        for (int index = 0; index < fields.length; index++) {
            try {
                bounds[index] = Double.parseDouble(fields[index]);
            } catch (NumberFormatException ex) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            }
            if (!Double.isFinite(bounds[index]) || Math.abs(bounds[index]) > 1e9) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            }
        }
        if (bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        if (bounds[2] - bounds[0] > maxSpan || bounds[3] - bounds[1] > maxSpan) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT, "Phóng to vùng cần khảo sát.");
        }
        return bounds;
    }

    record SurveyFeature(String type, String id, JsonNode geometry, java.util.Map<String, Object> properties) {}
    record SurveyFeatures(String type, List<SurveyFeature> features, String nextCursor) {}
    record SurveyOriginal(Resource resource, String filename, boolean pdf) {}
    private record SurveyIndex(long modified, long size, JsonNode node) {}

    private Catalogue readCatalogue(Path root) {
        Path file = containedFile(root, Path.of("catalogue.json"));
        if (file == null) return new Catalogue(List.of(), List.of(), null);
        try {
            var modified = Files.getLastModifiedTime(file);
            long size = Files.size(file);
            CachedCatalogue previous = cachedCatalogue;
            if (previous != null && previous.file().equals(file) && previous.modified().equals(modified)
                    && previous.size() == size) return previous.catalogue();
            return loadCatalogue(file, modified, size);
        } catch (IOException ex) {
            throw unavailable();
        }
    }

    private Catalogue loadCatalogue(Path file, java.nio.file.attribute.FileTime modified, long size) {
        try (InputStream input = Files.newInputStream(file)) {
            byte[] bytes = input.readNBytes((int) MAX_CATALOGUE_BYTES + 1);
            if (bytes.length > MAX_CATALOGUE_BYTES) throw unavailable();
            Catalogue catalogue = json.readValue(bytes, Catalogue.class);
            if (catalogue == null || catalogue.sources() == null || catalogue.scans() == null
                    || catalogue.sources().size() > GROUPS.size() || catalogue.scans().size() > 2000) {
                throw unavailable();
            }
            validateSources(catalogue.sources());
            if (cacheOnly) {
                var sources = new ArrayList<Source>();
                for (Source source : catalogue.sources()) sources.add(withCachedTiles(file.getParent(), source));
                catalogue = new Catalogue(List.copyOf(sources), catalogue.scans(), catalogue.pilot());
            }
            cachedCatalogue = new CachedCatalogue(file, modified, size, catalogue);
            return catalogue;
        } catch (IOException | JacksonException ex) {
            throw unavailable();
        }
    }

    private static void validateSources(List<Source> sources) {
        var groups = new java.util.HashSet<String>();
        int count = 0;
        for (Source source : sources) {
            if (source == null || source.group() == null || !GROUPS.contains(source.group())
                    || !groups.add(source.group())) throw unavailable();
            Asset primary = source.primaryAsset();
            validateAsset(primary);
            if (source.assets() == null) {
                count++;
                continue;
            }
            if (source.assets().isEmpty() || source.assets().size() > MAX_ASSETS_PER_GROUP) throw unavailable();
            var revisions = new java.util.HashSet<String>();
            boolean foundPrimary = false;
            for (Asset asset : source.assets()) {
                validateAsset(asset);
                if (!revisions.add(asset.revision())) throw unavailable();
                if (asset.revision().equals(source.revision())) {
                    foundPrimary = true;
                    if (!sameGrid(primary, asset) || asset.referenceOnly()
                            || asset.displayFootprint() != null && !asset.displayFootprint().isNull()) throw unavailable();
                } else if (!asset.referenceOnly() || asset.displayFootprint() == null || asset.displayFootprint().isNull()) {
                    // Additional drawings are reference layers until independently approved for analysis.
                    throw unavailable();
                }
            }
            if (!foundPrimary || !source.assets().getFirst().revision().equals(source.revision())) throw unavailable();
            count += source.assets().size();
        }
        if (count > MAX_CATALOGUE_ASSETS) throw unavailable();
    }

    private static boolean sameGrid(Asset first, Asset second) {
        return java.util.Arrays.equals(first.extent(), second.extent()) && first.span() == second.span()
                && first.gridWest() == second.gridWest() && first.gridNorth() == second.gridNorth()
                && first.maxZoom() == second.maxZoom() && java.util.Arrays.equals(first.preview(), second.preview());
    }

    private static void validateAsset(Asset asset) {
        if (asset == null || asset.revision() == null || !REVISION.matcher(asset.revision()).matches()
                || asset.extent() == null || asset.extent().length != 4
                || !Double.isFinite(asset.span()) || asset.span() <= 0
                || !Double.isFinite(asset.gridWest()) || !Double.isFinite(asset.gridNorth())
                || asset.maxZoom() < 0 || asset.maxZoom() > MAX_TILE_ZOOM) throw unavailable();
        for (double coordinate : asset.extent()) {
            if (!Double.isFinite(coordinate) || Math.abs(coordinate) > 1e9) throw unavailable();
        }
        if (asset.extent()[0] >= asset.extent()[2] || asset.extent()[1] >= asset.extent()[3]) throw unavailable();
        if (asset.preview() != null) {
            int[] tile = asset.preview();
            if (tile.length != 3 || tile[0] < 0 || tile[0] > asset.maxZoom() || tile[1] < 0 || tile[2] < 0
                    || tile[1] >= (1 << tile[0]) || tile[2] >= (1 << tile[0])) throw unavailable();
        }
        if (asset.availableTiles() != null && (asset.availableTiles().size() > 8000
                || asset.availableTiles().stream().anyMatch(key -> key == null
                    || !key.matches("[0-9]{1,2}/[0-9]{1,5}/[0-9]{1,5}")))) throw unavailable();
        if (asset.label() != null && (asset.label().isBlank() || asset.label().length() > 120)) throw unavailable();
        if (asset.displayFootprint() != null && !asset.displayFootprint().isNull()) {
            validateDisplayFootprint(asset.displayFootprint());
        }
    }

    private static void validateDisplayFootprint(JsonNode footprint) {
        JsonNode rings = footprint.path("coordinates");
        if (!"Polygon".equals(footprint.path("type").asText()) || !rings.isArray()
                || rings.isEmpty() || rings.size() > 65) throw unavailable();
        int vertices = 0;
        for (JsonNode ring : rings) {
            if (!ring.isArray() || ring.size() < 4) throw unavailable();
            vertices += ring.size();
            if (vertices > 20_000) throw unavailable();
            for (JsonNode point : ring) {
                if (!point.isArray() || point.size() != 2) throw unavailable();
                for (JsonNode coordinate : point) {
                    if (!coordinate.isNumber() || !Double.isFinite(coordinate.asDouble())
                            || Math.abs(coordinate.asDouble()) > 1e9) throw unavailable();
                }
            }
            JsonNode first = ring.path(0);
            JsonNode last = ring.path(ring.size() - 1);
            if (first.path(0).asDouble() != last.path(0).asDouble()
                    || first.path(1).asDouble() != last.path(1).asDouble()) throw unavailable();
        }
    }

    private static Source withCachedTiles(Path root, Source source) throws IOException {
        List<String> primaryTiles = cachedTileKeys(root, source.group(), source.revision());
        List<Asset> assets = null;
        if (source.assets() != null) {
            var prepared = new ArrayList<Asset>();
            for (Asset asset : source.assets()) {
                List<String> tiles = source.revision().equals(asset.revision()) ? primaryTiles
                        : cachedTileKeys(root, source.group(), asset.revision());
                prepared.add(new Asset(asset.revision(), asset.extent(), asset.span(), asset.gridWest(),
                        asset.gridNorth(), asset.maxZoom(), asset.preview(), tiles,
                        asset.label(), asset.displayFootprint(), asset.referenceOnly()));
            }
            assets = List.copyOf(prepared);
        }
        return new Source(source.group(), source.revision(), source.extent(), source.span(), source.gridWest(),
                source.gridNorth(), source.maxZoom(), source.preview(), primaryTiles, assets);
    }

    private static List<String> cachedTileKeys(Path root, String group, String revision) throws IOException {
        Path directory = root.resolve(group).resolve(revision).resolve("tiles");
        var keys = new ArrayList<String>();
        if (safeDirectory(root, directory)) {
            try (var files = Files.find(directory, 3, (path, attrs) -> attrs.isRegularFile()
                    && path.getFileName().toString().endsWith(".png"))) {
                for (Path path : files.limit(8000).toList()) {
                    Path relative = directory.relativize(path);
                    if (relative.getNameCount() != 3) continue;
                    String coordinate = relative.toString().replace('\\', '/');
                    if (coordinate.matches("[0-9]{1,2}/[0-9]{1,5}/[0-9]{1,5}\\.png")) {
                        keys.add(coordinate.substring(0, coordinate.length() - 4));
                    }
                }
            }
        }
        return List.copyOf(keys);
    }

    private void render(Path root, Path relativeTile, Path directory, int z, int x, int y) {
        if (python == null || script == null || !Files.isRegularFile(python) || !Files.isRegularFile(script)
                || !safeOutputDirectory(root, root.resolve(relativeTile).getParent())) {
            throw unavailable();
        }
        // Một tiến trình trên mỗi tile, không xếp hàng khi hết khe render.
        if (!rendering.add(relativeTile)) throw unavailable();
        boolean acquired = false;
        Process process = null;
        try {
            if (containedFile(root, relativeTile) != null) return;
            acquired = renderSlots.tryAcquire();
            if (!acquired) throw unavailable();
            process = new ProcessBuilder(python.toString(), script.toString(), "tile", directory.toString(),
                    Integer.toString(z), Integer.toString(x), Integer.toString(y))
                    .redirectOutput(ProcessBuilder.Redirect.DISCARD).redirectError(ProcessBuilder.Redirect.DISCARD)
                    .start();
            if (!process.waitFor(25, TimeUnit.SECONDS) || process.exitValue() != 0) throw unavailable();
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw unavailable();
        } catch (IOException ex) {
            throw unavailable();
        } finally {
            if (process != null && process.isAlive()) {
                process.destroyForcibly();
                process.onExit().join();
            }
            if (acquired) renderSlots.release();
            rendering.remove(relativeTile);
        }
    }

    private Path requireRoot() {
        Path root = root();
        if (root == null) throw notFound();
        return root;
    }

    private Path root() {
        if (configuredRoot == null || !Files.isDirectory(configuredRoot)) return null;
        try {
            return configuredRoot.toRealPath();
        } catch (IOException ex) {
            throw unavailable();
        }
    }

    private static Path containedFile(Path root, Path relative) {
        Path file = root.resolve(relative).normalize();
        if (!file.startsWith(root)) return null;
        try {
            if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) return null;
            Path real = file.toRealPath();
            return real.startsWith(root) && safeDirectory(root, file.getParent()) ? real : null;
        } catch (IOException ex) {
            return null;
        }
    }

    private static boolean safeDirectory(Path root, Path directory) {
        try {
            return directory.startsWith(root) && Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)
                    && directory.toRealPath().equals(directory);
        } catch (IOException ex) {
            return false;
        }
    }

    private static boolean safeOutputDirectory(Path root, Path directory) {
        if (!directory.startsWith(root)) return false;
        Path existing = directory;
        while (!Files.exists(existing, LinkOption.NOFOLLOW_LINKS)) existing = existing.getParent();
        return safeDirectory(root, existing);
    }

    private static Path configuredPath(String value) {
        return value.isBlank() ? null : Path.of(value).toAbsolutePath().normalize();
    }

    private static ResponseStatusException notFound() {
        return new ResponseStatusException(HttpStatus.NOT_FOUND);
    }

    private static ResponseStatusException unavailable() {
        return new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
    }

    private record CachedCatalogue(Path file, java.nio.file.attribute.FileTime modified, long size, Catalogue catalogue) {}
    record Catalogue(List<Source> sources, List<Scan> scans, JsonNode pilot, HistoricOverlay historicOverlay) {
        Catalogue(List<Source> sources, List<Scan> scans, JsonNode pilot) {
            this(sources, scans, pilot, null);
        }
    }
    record HistoricOverlay(String cadSha256, Asset p21, Asset base, Asset detail, List<HistoricSheet> sheets) {}
    record HistoricSheet(String scanId, String code, int scale, double[] center, double[] extent) {}
    record Source(String group, String revision, double[] extent, double span, double gridWest,
                  double gridNorth, int maxZoom, int[] preview, List<String> availableTiles, List<Asset> assets) {
        Asset primaryAsset() {
            return new Asset(revision, extent, span, gridWest, gridNorth, maxZoom, preview, availableTiles, null, null, false);
        }
    }
    record Asset(String revision, double[] extent, double span, double gridWest, double gridNorth,
                 int maxZoom, int[] preview, List<String> availableTiles, String label,
                 JsonNode displayFootprint, boolean referenceOnly) {}
    record Scan(String id, String label) {}
}

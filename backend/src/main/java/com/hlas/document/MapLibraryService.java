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
    private static final Pattern REVISION = Pattern.compile("v[0-9]{1,4}-[a-f0-9]{64}");
    private static final Pattern SCAN_ID = Pattern.compile("[a-f0-9]{64}");
    private static final long MAX_CATALOGUE_BYTES = 256 * 1024;
    private static final int MAX_TILE_ZOOM = 16;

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
        return readCatalogue(root);
    }

    Resource tile(String group, String revision, int z, int x, int y) {
        if (!GROUPS.contains(group) || !REVISION.matcher(revision).matches()
                || z < 0 || z > MAX_TILE_ZOOM || x < 0 || y < 0 || x >= (1 << z) || y >= (1 << z)) {
            throw notFound();
        }
        Path root = requireRoot();
        Source source = readCatalogue(root).sources().stream()
                .filter(item -> item.group().equals(group) && item.revision().equals(revision))
                .findFirst().orElseThrow(MapLibraryService::notFound);
        if (z > source.maxZoom()) throw notFound();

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
        JsonNode aligned = catalogue.pilot();
        if (aligned == null || !aligned.path("groups").valueStream().anyMatch(item -> request.group().equals(item.asText()))) {
            return SurveyOverlap.insufficient();
        }
        JsonNode extent = aligned.path("extent");
        if (extent.size() != 4) return SurveyOverlap.insufficient();
        double[] bounds = {extent.path(0).asDouble(), extent.path(1).asDouble(),
                extent.path(2).asDouble(), extent.path(3).asDouble()};
        String polygon = cadPolygon(request, bounds);
        if (polygon == null) return SurveyOverlap.insufficient();
        JsonNode file = readSurvey(Path.of("planning-" + request.group() + ".json"), 3 * 1024 * 1024);
        if (file == null || catalogue.sources().stream().noneMatch(source ->
                request.group().equals(source.group()) && source.revision().endsWith("-" + file.path("source").path("sha256").asText()))) {
            return SurveyOverlap.insufficient();
        }
        JsonNode zones = file.path("zones");
        if (!zones.isArray() || zones.isEmpty() || zones.size() > 150) return SurveyOverlap.insufficient();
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
                            json.readTree(row.getString(8)), file.path("source").path("sha256").asText());
                }, polygon, zones.toString())
                .stream().findFirst().orElseGet(SurveyOverlap::insufficient);
    }

    record SurveyOverlapRequest(String group, List<List<Double>> points) {}
    record SurveyOverlap(String status, JsonNode geometry, Double areaCad2, List<String> handles, Double parcelAreaCad2,
                         Double classifiedAreaCad2, Double outsideObservedCad2, boolean overlap,
                         JsonNode zones, String sourceId) {
        private static SurveyOverlap insufficient() {
            return new SurveyOverlap("INSUFFICIENT_DATA", null, null, List.of(), null, null, null, false, null, null);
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

    private static Source withCachedTiles(Path root, Source source) throws IOException {
        if (!GROUPS.contains(source.group()) || !REVISION.matcher(source.revision()).matches()) throw unavailable();
        Path directory = root.resolve(source.group()).resolve(source.revision()).resolve("tiles");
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
        return new Source(source.group(), source.revision(), source.extent(), source.span(), source.gridWest(),
                source.gridNorth(), source.maxZoom(), source.preview(), List.copyOf(keys));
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
    record Catalogue(List<Source> sources, List<Scan> scans, JsonNode pilot) {}
    record Source(String group, String revision, double[] extent, double span, double gridWest,
                  double gridNorth, int maxZoom, int[] preview, List<String> availableTiles) {}
    record Scan(String id, String label) {}
}

package com.hlas.gis;

import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.stream.Collectors;

import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import com.hlas.gis.MapDtos.Attribute;
import com.hlas.gis.MapDtos.AttributeState;
import com.hlas.gis.MapDtos.Attributes;
import com.hlas.gis.MapDtos.Availability;
import com.hlas.gis.MapDtos.AxisOrder;
import com.hlas.gis.MapDtos.CadBoundary;
import com.hlas.gis.MapDtos.CrsKind;
import com.hlas.gis.MapDtos.EvidenceRef;
import com.hlas.gis.MapDtos.Feature;
import com.hlas.gis.MapDtos.Features;
import com.hlas.gis.MapDtos.GeometryRequest;
import com.hlas.gis.MapDtos.GeometryValidation;
import com.hlas.gis.MapDtos.MapGroup;
import com.hlas.gis.MapDtos.MapVersion;
import com.hlas.gis.MapDtos.Parcel;
import com.hlas.gis.MapDtos.Scan;
import com.hlas.gis.MapDtos.SourceRaster;
import com.hlas.gis.MapRepository.AttributeRow;
import com.hlas.gis.MapRepository.Bounds;
import com.hlas.gis.MapRepository.FeatureRow;
import com.hlas.gis.MapRepository.RasterRow;
import com.hlas.gis.MapRepository.VersionRow;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

@Service
@Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
public class MapService {
    private static final int FEATURE_LIMIT = 300;
    private static final int MAX_VERTICES = 2_000;
    private static final double MAX_ABSOLUTE_GRID_VALUE = 1_000_000_000.0;
    private static final double MAX_VIEWPORT_LATITUDE = 85.05112878;
    private static final double MAX_VIEWPORT_SPAN = 5.0;
    private static final double MAX_WEB_MERCATOR_VALUE = 20_037_508.343;
    private static final String WEB_MERCATOR_PROJECTION = "EPSG:3857";
    private static final String VERSION_PATH = "/api/map-versions/";
    private static final List<GroupDefinition> GROUPS = List.of(
            new GroupDefinition("CADASTRAL_1997", "Địa chính 1997", "CADASTRAL", 1997),
            new GroupDefinition("CADASTRAL_2014", "Địa chính 2014", "CADASTRAL", 2014),
            new GroupDefinition("GENERAL_PLANNING", "Quy hoạch chung", "PLANNING", null),
            new GroupDefinition("ZONING_PLANNING", "Quy hoạch phân khu", "PLANNING", null),
            new GroupDefinition("LAND_USE_PLANNING", "Quy hoạch sử dụng đất", "PLANNING", null)
    );

    private final MapRepository repository;
    private final ObjectMapper json;

    MapService(MapRepository repository, ObjectMapper json) {
        this.repository = repository;
        this.json = json;
    }

    List<MapGroup> maps() {
        List<String> codes = GROUPS.stream().map(GroupDefinition::code).toList();
        List<VersionRow> rows = repository.versions(codes).stream()
                .filter(this::matchesGroup).toList();
        List<UUID> versionIds = rows.stream().map(VersionRow::id).toList();
        Set<UUID> scanVersions = repository.scanVersions(versionIds);
        Map<UUID, List<SourceRaster>> rastersByVersion = new LinkedHashMap<>();
        for (RasterRow raster : repository.catalogRasters(versionIds)) {
            SourceRaster source = sourceRaster(raster.versionId(), raster);
            if (source != null) {
                rastersByVersion.computeIfAbsent(raster.versionId(), ignored -> new ArrayList<>()).add(source);
            }
        }

        List<MapGroup> result = new ArrayList<>();
        for (GroupDefinition group : GROUPS) {
            List<MapVersion> versions = new ArrayList<>();
            for (VersionRow row : rows) {
                if (!row.code().equals(group.code())) {
                    continue;
                }
                List<SourceRaster> rasters = rastersByVersion.getOrDefault(row.id(), List.of());
                Availability availability = Availability.PUBLISHED_NO_DISPLAY;
                if (!rasters.isEmpty()) {
                    availability = Availability.READY;
                } else if (scanVersions.contains(row.id())) {
                    availability = Availability.SCAN_ONLY;
                }
                CrsKind crsKind = crsKind(row);
                versions.add(new MapVersion(row.id(), row.versionNumber(), row.publishedAt(), row.sourceCrs(),
                        row.srid(), crsKind, availability, row.hasAnalysisGeometry() && crsKind != CrsKind.UNSUPPORTED,
                        rasters));
            }
            UUID defaultVersion = null;
            if (!versions.isEmpty()) {
                defaultVersion = versions.getFirst().id();
            }
            result.add(new MapGroup(group.code(), group.label(), defaultVersion, versions));
        }
        return result;
    }

    Parcel parcel(UUID versionId, String sheetNumber, String parcelNumber) {
        VersionRow version = requireCadastralVersion(versionId);
        var parcel = repository.parcel(versionId, parcelNumberPart(sheetNumber), parcelNumberPart(parcelNumber),
                        crsKind(version) != CrsKind.UNSUPPORTED)
                .orElseThrow(MapService::notFound);
        String geometryStatus = parcel.geometryStatus();
        if (geometryStatus.equals("VERIFIED") && parcel.geometry() == null) {
            geometryStatus = "SOURCE_UNAVAILABLE";
        }
        return new Parcel(parcel.id(), parcel.sheetNumber(), parcel.parcelNumber(), geometryStatus,
                parcel.computedAreaM2(), parseJson(parcel.geometry()));
    }

    Features features(UUID versionId, String bbox, UUID cursor, String cadSha256) {
        VersionRow version = requireVersion(versionId);
        boolean nativeCad = cadSha256 != null;
        if (nativeCad && (!"CADASTRAL_2014".equals(version.code()) || !cadSha256.matches("[a-f0-9]{64}"))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Nguồn bản đồ CAD không hợp lệ.");
        }
        Bounds bounds = parseBounds(bbox, nativeCad);
        if (!version.hasAnalysisGeometry() || crsKind(version) == CrsKind.UNSUPPORTED
                || nativeCad && crsKind(version) != CrsKind.PROJECTED) {
            return new Features("FeatureCollection", List.of(), null);
        }

        List<FeatureRow> rows;
        try {
            rows = nativeCad ? repository.nativeParcels(version, bounds, cursor, FEATURE_LIMIT + 1, cadSha256)
                    : repository.features(version, bounds, cursor, FEATURE_LIMIT + 1);
        } catch (DataAccessException exception) {
            if (isCoordinateTransformError(exception)) {
                throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT,
                        "Khung nhìn nằm ngoài phạm vi chuyển đổi của hệ tọa độ.");
            }
            throw exception;
        }
        List<Feature> entries = new ArrayList<>();
        for (FeatureRow row : rows.subList(0, Math.min(FEATURE_LIMIT, rows.size()))) {
            Map<String, String> properties = new LinkedHashMap<>();
            if (version.datasetType().equals("CADASTRAL")) {
                properties.put("kind", "PARCEL");
                properties.put("sheetNumber", row.sheetNumber());
                properties.put("parcelNumber", row.parcelNumber());
            } else {
                properties.put("kind", "PLANNING_ZONE");
                properties.put("zoneCode", row.zoneCode());
                properties.put("zoneName", row.zoneName());
                properties.put("landUseCode", row.landUseCode());
            }
            entries.add(new Feature("Feature", row.id(), parseJson(row.geometry()), properties));
        }
        UUID nextCursor = null;
        if (rows.size() > FEATURE_LIMIT) {
            nextCursor = entries.getLast().id();
        }
        return new Features("FeatureCollection", entries, nextCursor);
    }

    Attributes attributes(UUID versionId, UUID parcelId) {
        requireCadastralVersion(versionId);
        var parcel = repository.attributeParcel(versionId, parcelId).orElseThrow(MapService::notFound);
        List<Attribute> attributes = repository.attributes(versionId, parcelId).stream().map(this::attribute).toList();
        CadBoundary boundary = repository.cadBoundary(versionId, parcelId)
                .map(row -> new CadBoundary(row.originalName(), parseJson(row.locator()))).orElse(null);
        return new Attributes(parcel.computedAreaM2(), attributes, boundary);
    }

    List<Scan> scans(UUID versionId) {
        requireCadastralVersion(versionId);
        return repository.scans(versionId).stream().map(scan -> new Scan(scan.sheetId(), scan.sheetNumber(),
                scan.originalName(), scan.mimeType(), VERSION_PATH + versionId + "/scans/" + scan.sheetId() + "/content"))
                .toList();
    }

    Media scanContent(UUID versionId, UUID sheetId) {
        requireCadastralVersion(versionId);
        var scan = repository.scan(versionId, sheetId)
                .orElseThrow(MapService::notFound);
        return new Media(scan.originalName(), scan.mimeType(), scan.storageKey());
    }

    Media rasterContent(UUID versionId, UUID rasterId) {
        requireVersion(versionId);
        var raster = repository.raster(versionId, rasterId).filter(row -> sourceRaster(versionId, row) != null).orElseThrow(MapService::notFound);
        return new Media(raster.originalName(), raster.mimeType(), raster.storageKey());
    }

    public GeometryValidation validateGeometry(GeometryRequest request) {
        if (request == null || request.datasetVersionId() == null || request.srid() == null) {
            return invalid("CRS_NOT_VERIFIED");
        }
        VersionRow version = requireVersion(request.datasetVersionId());
        CrsKind kind = crsKind(version);
        if (kind == CrsKind.UNSUPPORTED || !Objects.equals(version.srid(), request.srid())) {
            return invalid("CRS_NOT_VERIFIED");
        }
        AxisOrder order = request.axisOrder();
        if (order == null || (kind == CrsKind.PROJECTED && order == AxisOrder.LONGITUDE_LATITUDE)
                || (kind == CrsKind.GEOGRAPHIC && order != AxisOrder.LONGITUDE_LATITUDE)) {
            return invalid("AXIS_ORDER_MISMATCH");
        }
        if (request.points() == null || request.points().size() < 3 || request.points().size() > MAX_VERTICES) {
            return invalid("INVALID_COORDINATE_COUNT");
        }

        // Giữ thứ tự đỉnh và chỉ đổi thứ tự hai trục khi đầu vào là X Bắc, Y Đông.
        List<Point> ring = new ArrayList<>();
        Set<Point> unique = new HashSet<>();
        for (int index = 0; index < request.points().size(); index++) {
            List<Double> pair = request.points().get(index);
            if (pair == null || pair.size() != 2 || pair.get(0) == null || pair.get(1) == null
                    || !Double.isFinite(pair.get(0)) || !Double.isFinite(pair.get(1))) {
                return invalid("INVALID_COORDINATE");
            }
            Point point = toGisPoint(pair, order);
            if (!inAxisRange(point, kind)) {
                return invalid("COORDINATES_OUTSIDE_CRS");
            }
            boolean isRingClosure = index == request.points().size() - 1 && point.equals(ring.getFirst());
            if (!isRingClosure && !unique.add(point)) {
                return invalid("DUPLICATE_VERTEX");
            }
            ring.add(point);
        }
        if (unique.size() < 3) {
            return invalid("INVALID_COORDINATE_COUNT");
        }
        if (!ring.getFirst().equals(ring.getLast())) {
            ring.add(ring.getFirst());
        }
        String coordinates = ring.stream()
                .map(point -> point.easting() + " " + point.northing()).collect(Collectors.joining(","));
        String sourcePolygon = "POLYGON((" + coordinates + "))";
        MapRepository.GeometryRow result;
        try {
            result = repository.validateGeometry(sourcePolygon, request.srid());
        } catch (DataAccessException exception) {
            if (isCoordinateTransformError(exception)) {
                return invalid("COORDINATES_OUTSIDE_CRS");
            }
            throw exception;
        }
        if (!result.valid()) {
            return invalid("INVALID_POLYGON");
        }
        if (result.geometry() == null) {
            return invalid("COORDINATES_OUTSIDE_CRS");
        }
        String sourceEwkt = "SRID=" + request.srid() + ";" + sourcePolygon;
        return new GeometryValidation(true, null, parseJson(result.geometry()), sourceEwkt,
                repository.approvedGeometryArea(version.id(), sourceEwkt));
    }

    private static Bounds parseBounds(String bbox, boolean nativeCad) {
        String[] fields = bbox.split(",", -1);
        if (fields.length != 4) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Khung nhìn cần bốn tọa độ.");
        }
        double[] values = new double[4];
        for (int index = 0; index < fields.length; index++) {
            try {
                values[index] = Double.parseDouble(fields[index]);
            } catch (NumberFormatException ignored) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Tọa độ khung nhìn không hợp lệ.");
            }
            if (!Double.isFinite(values[index])) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Tọa độ khung nhìn không hợp lệ.");
            }
        }
        if (nativeCad) {
            if (java.util.Arrays.stream(values).anyMatch(value -> Math.abs(value) > 1e9)
                    || values[0] >= values[2] || values[1] >= values[3]) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Khung nhìn CAD không hợp lệ.");
            }
            if (values[2] - values[0] > 2000 || values[3] - values[1] > 2000) {
                throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT, "Phóng to bản đồ để đọc thửa.");
            }
            return new Bounds(values[0], values[1], values[2], values[3]);
        }
        if (values[0] < -180 || values[2] > 180 || values[1] < -MAX_VIEWPORT_LATITUDE
                || values[3] > MAX_VIEWPORT_LATITUDE || values[0] >= values[2] || values[1] >= values[3]) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Tọa độ khung nhìn ngoài phạm vi hiển thị.");
        }
        if (values[2] - values[0] > MAX_VIEWPORT_SPAN || values[3] - values[1] > MAX_VIEWPORT_SPAN) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT, "Phóng to bản đồ để tra cứu.");
        }
        return new Bounds(values[0], values[1], values[2], values[3]);
    }

    private static String parcelNumberPart(String value) {
        String normalized = value.strip();
        if (normalized.isEmpty() || normalized.length() > 30) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Số tờ hoặc số thửa không hợp lệ.");
        }
        return normalized;
    }

    public boolean hasPublishedVersion(UUID versionId) {
        return repository.version(versionId).filter(this::matchesGroup).isPresent();
    }

    private VersionRow requireVersion(UUID versionId) {
        return repository.version(versionId).filter(this::matchesGroup).orElseThrow(MapService::notFound);
    }

    private VersionRow requireCadastralVersion(UUID versionId) {
        VersionRow version = requireVersion(versionId);
        if (!version.datasetType().equals("CADASTRAL")) {
            throw notFound();
        }
        return version;
    }

    private boolean matchesGroup(VersionRow row) {
        for (GroupDefinition group : GROUPS) {
            if (row.code().equals(group.code()) && row.datasetType().equals(group.datasetType())
                    && (group.year() == null || group.year().equals(row.referenceYear()))) {
                return true;
            }
        }
        return false;
    }

    private static CrsKind crsKind(VersionRow version) {
        if (!version.crsVerified() || version.srid() == null || version.definition() == null) {
            return CrsKind.UNSUPPORTED;
        }
        String definition = version.definition().stripLeading().toUpperCase(Locale.ROOT);
        if (definition.startsWith("PROJCS[") || definition.startsWith("PROJCRS[")
                || definition.startsWith("PROJECTEDCRS[")) {
            return CrsKind.PROJECTED;
        }
        boolean geographic = definition.startsWith("GEOGCS[") || definition.startsWith("GEOGCRS[")
                || definition.startsWith("GEOGRAPHICCRS[");
        if (geographic && definition.matches("(?s).*UNIT\\s*\\[\\s*\"DEGREE\"\\s*,\\s*0\\.0174532925199[0-9]*.*")) {
            return CrsKind.GEOGRAPHIC;
        }
        return CrsKind.UNSUPPORTED;
    }

    private static Point toGisPoint(List<Double> pair, AxisOrder order) {
        double first = normalizeZero(pair.get(0));
        double second = normalizeZero(pair.get(1));
        if (order == AxisOrder.NORTH_EAST) {
            return new Point(second, first);
        }
        return new Point(first, second);
    }

    private static boolean inAxisRange(Point point, CrsKind kind) {
        if (kind == CrsKind.GEOGRAPHIC) {
            return Math.abs(point.easting()) <= 180 && Math.abs(point.northing()) <= 90;
        }
        return Math.abs(point.easting()) <= MAX_ABSOLUTE_GRID_VALUE
                && Math.abs(point.northing()) <= MAX_ABSOLUTE_GRID_VALUE;
    }

    private static double normalizeZero(double value) {
        if (value == 0.0) {
            return 0.0;
        }
        return value;
    }

    private static boolean isCoordinateTransformError(DataAccessException exception) {
        if (!(exception.getMostSpecificCause() instanceof SQLException sql) || !"XX000".equals(sql.getSQLState())
                || sql.getMessage() == null) {
            return false;
        }
        String message = sql.getMessage().toLowerCase(Locale.ROOT);
        return message.contains("invalid coordinate") || message.contains("coordinate out of range")
                || message.contains("outside of projection domain") || message.contains("latitude or longitude exceeded limits");
    }

    private SourceRaster sourceRaster(UUID versionId, RasterRow raster) {
        JsonNode descriptor = parseJson(raster.descriptor());
        JsonNode approved = descriptor.get("approved");
        JsonNode projection = descriptor.get("projection");
        JsonNode extent = descriptor.get("extent");
        if (approved == null || !approved.isBoolean() || !approved.asBoolean()
                || projection == null || !projection.isTextual() || !WEB_MERCATOR_PROJECTION.equals(projection.asText())
                || extent == null || !extent.isArray() || extent.size() != 4) {
            return null;
        }
        List<Double> bounds = new ArrayList<>(4);
        for (JsonNode coordinate : extent) {
            if (!coordinate.isNumber() || !Double.isFinite(coordinate.asDouble())
                    || Math.abs(coordinate.asDouble()) > MAX_WEB_MERCATOR_VALUE) {
                return null;
            }
            bounds.add(coordinate.asDouble());
        }
        if (bounds.get(0) >= bounds.get(2) || bounds.get(1) >= bounds.get(3)) {
            return null;
        }
        return new SourceRaster(raster.id(), WEB_MERCATOR_PROJECTION, bounds,
                VERSION_PATH + versionId + "/rasters/" + raster.id() + "/content");
    }

    private Attribute attribute(AttributeRow row) {
        AttributeState state = AttributeState.NO_DATA;
        if (row.id() != null) {
            state = AttributeState.VERIFIED;
        } else if (row.wasVerified()) {
            state = AttributeState.UNVERIFIED;
        }
        List<EvidenceRef> evidence = new ArrayList<>();
        for (JsonNode link : parseJson(row.evidence())) {
            evidence.add(new EvidenceRef(UUID.fromString(link.get("id").asText()), link.get("relationType").asText()));
        }
        return new Attribute(row.id(), row.code(), row.label(), row.unit(), state, parseJson(row.value()),
                row.assertionType(), row.validFrom(), row.validTo(), evidence);
    }

    private JsonNode parseJson(String value) {
        if (value == null) {
            return null;
        }
        return json.readTree(value);
    }

    private static GeometryValidation invalid(String reasonCode) {
        return new GeometryValidation(false, reasonCode, null, null, null);
    }

    private static ResponseStatusException notFound() {
        return new ResponseStatusException(HttpStatus.NOT_FOUND);
    }

    private record Point(double easting, double northing) {}

    private record GroupDefinition(String code, String label, String datasetType, Integer year) {}

    record Media(String originalName, String mimeType, String storageKey) {}
}

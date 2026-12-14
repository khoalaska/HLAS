package com.hlas.gis;

import java.math.BigDecimal;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import com.fasterxml.jackson.annotation.JsonIgnore;
import tools.jackson.databind.JsonNode;

public final class MapDtos {
    private MapDtos() {}

    public enum CrsKind {
        PROJECTED, GEOGRAPHIC, UNSUPPORTED
    }

    public enum Availability {
        READY, SCAN_ONLY, PUBLISHED_NO_DISPLAY
    }

    public enum AttributeState {
        VERIFIED, UNVERIFIED, NO_DATA
    }

    public enum AxisOrder {
        NORTH_EAST, EAST_NORTH, LONGITUDE_LATITUDE
    }

    public record MapGroup(String code, String label, UUID defaultVersionId, List<MapVersion> publishedVersions) {}

    public record MapVersion(
            UUID id, int versionNumber, OffsetDateTime publishedAt, String sourceCrs, Integer srid,
            CrsKind crsKind, Availability availability, boolean hasAnalysisGeometry, List<SourceRaster> sourceRasters
    ) {}

    public record SourceRaster(UUID id, String projection, List<Double> extent, String contentUrl) {}

    public record Scan(UUID sheetId, String sheetNumber, String originalName, String mimeType, String contentUrl) {}

    public record Parcel(
            UUID id, String sheetNumber, String parcelNumber, String geometryStatus, BigDecimal computedAreaM2,
            JsonNode geometry
    ) {}

    public record Features(String type, List<Feature> features, UUID nextCursor) {}

    public record Feature(String type, UUID id, JsonNode geometry, Map<String, String> properties) {}

    public record Attributes(BigDecimal computedAreaM2, List<Attribute> attributes, CadBoundary cadBoundary) {}

    public record CadBoundary(String originalName, JsonNode locator) {}

    public record Attribute(
            UUID id, String code, String label, String unit, AttributeState state, JsonNode value,
            String assertionType, LocalDate validFrom, LocalDate validTo, List<EvidenceRef> evidence
    ) {}

    public record EvidenceRef(UUID id, String relationType) {}

    public record GeometryRequest(UUID datasetVersionId, Integer srid, AxisOrder axisOrder, List<List<Double>> points) {}

    public record GeometryValidation(
            boolean valid, String reasonCode, JsonNode geometry, @JsonIgnore String sourceEwkt, BigDecimal areaM2
    ) {}
}

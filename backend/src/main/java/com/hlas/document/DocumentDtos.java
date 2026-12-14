package com.hlas.document;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.UUID;

import tools.jackson.databind.JsonNode;

final class DocumentDtos {
    private DocumentDtos() {}

    record CaseDocument(UUID id, String originalName, String mediaType, long sizeBytes,
                        String documentType, String provider, Integer pageCount, OffsetDateTime createdAt) {}

    record RegionRequest(String locatorType, JsonNode locator) {}

    record Region(UUID id, String locatorType, JsonNode locator) {}

    record Evidence(UUID id, UUID attributeId, UUID parcelVersionId, UUID datasetVersionId,
                    String originalName, String mediaType, long sizeBytes, String locatorType, JsonNode locator,
                    String relationType, boolean workbookPreviewAvailable) {}

    record WorkbookPreview(String sheet, String range, List<WorkbookRow> rows) {}

    record WorkbookRow(int row, List<WorkbookCell> cells) {}

    record WorkbookCell(String address, String value) {}
}

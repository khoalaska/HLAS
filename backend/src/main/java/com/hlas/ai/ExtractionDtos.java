package com.hlas.ai;

import java.util.List;
import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import com.fasterxml.jackson.annotation.JsonInclude;
import tools.jackson.databind.JsonNode;

final class ExtractionDtos {
    private ExtractionDtos() {}

    enum Field {
        SHEET_NUMBER, PARCEL_NUMBER, LAND_USER, LAND_TYPE, DECLARED_AREA_M2,
        APPLICANT_NAME, APPLICANT_ADDRESS, SHARED_USER, PARCEL_ADDRESS,
        LAND_ORIGIN, FIRST_USE, LAND_HISTORY, DWELLING, STRUCTURES, BUILDING_AREA_M2, FLOORS, PROPERTY_DETAILS
    }
    enum FindingStatus { PROPOSED, CONFLICT, UNDETERMINED }
    enum Method { PDF_TEXT, OCR }
    enum LocatorType { PDF_REGION, IMAGE_REGION }

    record Request(JsonNode pages, JsonNode revision) {}
    record Result(UUID documentId, long revision, List<Finding> fields, int pageCount,
                  List<CoordinateTable> coordinateTables, List<PageReading> pageReadings) {
        Result(UUID documentId, long revision, List<Finding> fields) {
            this(documentId, revision, fields, 1, List.of(), List.of());
        }

        Result publicResult() {
            return new Result(documentId, revision, fields, pageCount, coordinateTables,
                    pageReadings.stream().map(page -> new PageReading(page.page(), page.category(), page.method(), null)).toList());
        }

        Result publicLegacyResult() {
            return new Result(documentId, revision,
                    fields.stream().filter(finding -> switch (finding.field()) {
                        case SHEET_NUMBER, PARCEL_NUMBER, LAND_USER, LAND_TYPE, DECLARED_AREA_M2 -> true;
                        default -> false;
                    }).toList(), pageCount, coordinateTables, publicResult().pageReadings());
        }
    }
    @JsonInclude(JsonInclude.Include.NON_NULL)
    record PageReading(int page, String category, Method method, String originalText) {}
    record CoordinateTable(int page, List<List<String>> points, String crsText, Evidence evidence,
                           Integer expectedPointCount, List<CoordinateRow> rows) {
        CoordinateTable(int page, List<List<String>> points, String crsText, Evidence evidence) {
            this(page, points, crsText, evidence, null, List.of());
        }
        CoordinateTable(int page, List<List<String>> points, String crsText, Evidence evidence, Integer expectedPointCount) {
            this(page, points, crsText, evidence, expectedPointCount, List.of());
        }
    }
    record CoordinateRow(int ordinal, String xRaw, String yRaw, String edgeRaw, List<Double> bbox) {}
    record Finding(Field field, FindingStatus status, List<Candidate> candidates) {}
    record Candidate(String originalValue, String normalizedValue, UUID documentId, int page, Evidence evidence) {}
    record Evidence(Method method, String excerpt, LocatorType locatorType, Locator locator) {}

    @JsonInclude(JsonInclude.Include.NON_NULL)
    record Locator(int v, Integer page, List<Double> bbox) {}

    record Word(int start, int end, int left, int top, int right, int bottom) {}
    record Line(String text, List<Word> words) {}

    enum Failure {
        OCR_UNAVAILABLE(HttpStatus.SERVICE_UNAVAILABLE, "Chưa cấu hình được Tesseract hoặc bộ chữ tiếng Việt."),
        OCR_FAILED(HttpStatus.BAD_GATEWAY, "Tesseract không đọc được trang đã chọn."),
        OCR_TIMEOUT(HttpStatus.GATEWAY_TIMEOUT, "Xử lý tài liệu vượt quá thời gian cho phép."),
        EXTRACTION_BUSY(HttpStatus.TOO_MANY_REQUESTS, "Hệ thống đang xử lý tài liệu khác."),
        DOCUMENT_UNREADABLE(HttpStatus.UNPROCESSABLE_CONTENT, "Không đọc được tài liệu."),
        EXTRACTION_LIMIT(HttpStatus.CONTENT_TOO_LARGE, "Tài liệu vượt giới hạn xử lý.");

        final HttpStatus status;
        final String message;

        Failure(HttpStatus status, String message) {
            this.status = status;
            this.message = message;
        }

        ExtractionException exception() {
            return new ExtractionException(this);
        }
    }

    static final class ExtractionException extends ResponseStatusException {
        final Failure failure;

        private ExtractionException(Failure failure) {
            super(failure.status, failure.message);
            this.failure = failure;
        }
    }
}

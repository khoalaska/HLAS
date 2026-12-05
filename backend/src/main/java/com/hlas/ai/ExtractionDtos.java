package com.hlas.ai;

import java.util.List;
import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import com.fasterxml.jackson.annotation.JsonInclude;
import tools.jackson.databind.JsonNode;

final class ExtractionDtos {
    private ExtractionDtos() {}

    enum Field { SHEET_NUMBER, PARCEL_NUMBER, LAND_USER, LAND_TYPE, DECLARED_AREA_M2 }
    enum FindingStatus { PROPOSED, CONFLICT, UNDETERMINED }
    enum Method { PDF_TEXT, OCR }
    enum LocatorType { PDF_REGION, IMAGE_REGION }

    record Request(JsonNode pages, JsonNode revision) {}
    record Result(UUID documentId, long revision, List<Finding> fields) {}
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

package com.hlas.ai;

import java.util.LinkedHashSet;
import java.util.Set;
import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.JsonNode;

import com.hlas.ai.ExtractionDtos.Failure;
import com.hlas.ai.ExtractionDtos.Request;
import com.hlas.ai.ExtractionDtos.Result;
import com.hlas.document.CaseDocumentService;

@Service
class ExtractionService {
    static final int MAX_PAGES = 4;
    static final int MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;

    private final CaseDocumentService documents;
    private final ExtractionWorkerProcess worker;

    ExtractionService(CaseDocumentService documents, ExtractionWorkerProcess worker) {
        this.documents = documents;
        this.worker = worker;
    }

    Result suggest(UUID ownerId, UUID caseId, UUID documentId, Request request) {
        Set<Integer> pages = requestedPages(request.pages());
        JsonNode revision = request.revision();
        if (revision == null || !revision.isIntegralNumber() || !revision.canConvertToLong() || revision.longValue() < 1) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Cần phiên bản hồ sơ đang xem.");
        }
        var document = documents.content(ownerId, caseId, documentId);
        MediaType type = document.getHeaders().getContentType();
        boolean pdf = MediaType.APPLICATION_PDF.equals(type);
        if (!pdf && !MediaType.IMAGE_PNG.equals(type) && !MediaType.IMAGE_JPEG.equals(type)) {
            throw new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE);
        }
        if (!pdf && !pages.equals(Set.of(1))) throw invalidPages();
        if (document.getHeaders().getContentLength() > MAX_DOCUMENT_BYTES) throw Failure.EXTRACTION_LIMIT.exception();
        return worker.extract(document.getBody(), type, pages, documentId, revision.longValue()).publicLegacyResult();
    }

    private static Set<Integer> requestedPages(JsonNode pages) {
        if (pages == null || !pages.isArray() || pages.isEmpty() || pages.size() > MAX_PAGES) throw invalidPages();
        Set<Integer> selected = new LinkedHashSet<>();
        for (JsonNode page : pages) {
            if (!page.isIntegralNumber() || !page.canConvertToInt() || page.intValue() < 1 || !selected.add(page.intValue())) {
                throw invalidPages();
            }
        }
        return selected;
    }

    static ResponseStatusException invalidPages() {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, "Chọn từ 1 đến 4 trang hợp lệ và không trùng nhau.");
    }
}

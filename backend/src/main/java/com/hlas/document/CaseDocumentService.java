package com.hlas.document;

import java.math.BigDecimal;
import java.util.List;
import java.util.UUID;

import org.springframework.core.io.Resource;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

import com.hlas.document.DocumentDtos.CaseDocument;
import com.hlas.document.DocumentDtos.Region;
import com.hlas.document.DocumentDtos.RegionRequest;
import com.hlas.document.DocumentRepository.SavedDocument;
import com.hlas.document.DocumentStorage.StagedUpload;
import tools.jackson.databind.JsonNode;

@Service
public class CaseDocumentService {
    private final DocumentRepository documents;
    private final DocumentStorage storage;
    private final TransactionTemplate transactions;

    CaseDocumentService(DocumentRepository documents, DocumentStorage storage,
                        PlatformTransactionManager transactionManager) {
        this.documents = documents;
        this.storage = storage;
        this.transactions = new TransactionTemplate(transactionManager);
    }

    List<CaseDocument> list(UUID ownerId, UUID caseId) {
        documents.requireCase(caseId, ownerId);
        return documents.list(caseId, ownerId);
    }

    CaseDocument upload(UUID ownerId, UUID caseId, MultipartFile file, String documentType, String provider) {
        documents.requireCase(caseId, ownerId);
        String type = requiredText(documentType, 80, "Cần nhập loại tài liệu.");
        String origin = requiredText(provider, 255, "Cần nhập nguồn cung cấp.");
        try (StagedUpload staged = storage.stage(file)) {
            return transactions.execute(transaction -> {
                long revision = documents.lockEditableCase(caseId, ownerId);
                CaseDocument document = documents.insertDocument(caseId, ownerId, type, origin, staged);
                documents.recordEvent(caseId, ownerId, "DOCUMENT_ADDED", revision);
                // Giữ tệp khi trạng thái COMMIT chưa rõ và để đối soát với metadata.
                TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                    @Override
                    public void afterCompletion(int status) {
                        if (status == STATUS_ROLLED_BACK) {
                            staged.discardPromoted();
                        }
                    }
                });
                staged.promote();
                return document;
            });
        }
    }

    public ResponseEntity<Resource> content(UUID ownerId, UUID caseId, UUID documentId) {
        SavedDocument saved = documents.findDocument(caseId, documentId, ownerId);
        CaseDocument document = saved.document();
        return storage.content(saved.storageKey(), document.originalName(), document.mediaType(), true);
    }

    List<Region> listRegions(UUID ownerId, UUID caseId, UUID documentId) {
        SavedDocument document = documents.findDocument(caseId, documentId, ownerId);
        return documents.regions(document.sourceId());
    }

    Region addRegion(UUID ownerId, UUID caseId, UUID documentId, RegionRequest request) {
        return transactions.execute(transaction -> {
            long revision = documents.lockEditableCase(caseId, ownerId);
            SavedDocument document = documents.lockDocument(caseId, documentId, ownerId);
            validateRegion(request, document.document());
            Region region = documents.insertRegion(document.sourceId(), ownerId, request);
            documents.recordEvent(caseId, ownerId, "DOCUMENT_REGION_ADDED", revision);
            return region;
        });
    }

    private static void validateRegion(RegionRequest request, CaseDocument document) {
        if (request == null || request.locator() == null || !request.locator().isObject()
                || request.locatorType() == null) {
            throw invalidLocator();
        }
        JsonNode locator = request.locator();
        JsonNode version = locator.path("v");
        if (!version.isIntegralNumber() || !version.canConvertToInt() || version.intValue() != 1) {
            throw invalidLocator();
        }
        JsonNode box = locator.get("bbox");
        switch (request.locatorType()) {
            case "PDF_REGION" -> {
                JsonNode page = locator.path("page");
                if (!DocumentStorage.PDF.equals(document.mediaType()) || !page.isIntegralNumber()
                        || !page.canConvertToInt() || page.intValue() < 1 || document.pageCount() == null
                        || page.intValue() > document.pageCount() || locator.size() != (box == null ? 2 : 3)) {
                    throw invalidLocator();
                }
                if (box != null) {
                    validateBox(box);
                }
            }
            case "IMAGE_REGION" -> {
                boolean image = DocumentStorage.PNG.equals(document.mediaType())
                        || DocumentStorage.JPEG.equals(document.mediaType());
                if (!image || box == null || locator.size() != 2) {
                    throw invalidLocator();
                }
                validateBox(box);
            }
            default -> throw invalidLocator();
        }
    }

    private static void validateBox(JsonNode box) {
        if (!box.isArray() || box.size() != 4) {
            throw invalidLocator();
        }
        BigDecimal[] bounds = new BigDecimal[4];
        for (int index = 0; index < bounds.length; index++) {
            JsonNode coordinate = box.get(index);
            if (!coordinate.isNumber() || !Double.isFinite(coordinate.doubleValue())) {
                throw invalidLocator();
            }
            BigDecimal number = coordinate.decimalValue();
            if (number.signum() < 0 || number.compareTo(BigDecimal.ONE) > 0) {
                throw invalidLocator();
            }
            bounds[index] = number;
        }
        if (bounds[0].compareTo(bounds[2]) >= 0 || bounds[1].compareTo(bounds[3]) >= 0) {
            throw invalidLocator();
        }
    }

    private static String requiredText(String value, int maximum, String missingMessage) {
        if (value == null || value.isBlank()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, missingMessage);
        }
        String result = value.strip();
        if (result.length() > maximum || result.codePoints().anyMatch(Character::isISOControl)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Thông tin tài liệu không hợp lệ.");
        }
        return result;
    }

    private static ResponseStatusException invalidLocator() {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, "Trang hoặc vùng tài liệu không hợp lệ.");
    }
}

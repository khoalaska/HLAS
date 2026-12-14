package com.hlas.document;

import java.util.List;
import java.util.UUID;

import org.springframework.core.io.Resource;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;

import com.hlas.auth.AuthService;
import com.hlas.document.DocumentDtos.CaseDocument;
import com.hlas.document.DocumentDtos.Region;
import com.hlas.document.DocumentDtos.RegionRequest;

@RestController
@RequestMapping("/api/appraisal/cases/{caseId}/documents")
class CaseDocumentController {
    private final AuthService auth;
    private final CaseDocumentService service;

    CaseDocumentController(AuthService auth, CaseDocumentService service) {
        this.auth = auth;
        this.service = service;
    }

    @GetMapping
    List<CaseDocument> documents(@AuthenticationPrincipal Object principal, @PathVariable UUID caseId) {
        return service.list(auth.requireAppraisalSpecialist(principal), caseId);
    }

    @PostMapping(consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    @ResponseStatus(HttpStatus.CREATED)
    CaseDocument upload(@AuthenticationPrincipal Object principal, @PathVariable UUID caseId,
                        @RequestParam MultipartFile file, @RequestParam String documentType,
                        @RequestParam String provider) {
        return service.upload(auth.requireAppraisalSpecialist(principal), caseId, file, documentType, provider);
    }

    @GetMapping("/{documentId}/content")
    ResponseEntity<Resource> content(@AuthenticationPrincipal Object principal, @PathVariable UUID caseId,
                                     @PathVariable UUID documentId) {
        return service.content(auth.requireAppraisalSpecialist(principal), caseId, documentId);
    }

    @GetMapping("/{documentId}/regions")
    List<Region> regions(@AuthenticationPrincipal Object principal, @PathVariable UUID caseId,
                         @PathVariable UUID documentId) {
        return service.listRegions(auth.requireAppraisalSpecialist(principal), caseId, documentId);
    }

    @PostMapping("/{documentId}/regions")
    @ResponseStatus(HttpStatus.CREATED)
    Region addRegion(@AuthenticationPrincipal Object principal, @PathVariable UUID caseId, @PathVariable UUID documentId,
                     @RequestBody RegionRequest request) {
        return service.addRegion(auth.requireAppraisalSpecialist(principal), caseId, documentId, request);
    }
}

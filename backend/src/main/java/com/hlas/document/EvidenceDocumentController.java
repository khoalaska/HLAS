package com.hlas.document;

import java.util.List;
import java.util.UUID;

import org.springframework.core.io.Resource;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import com.hlas.auth.AuthService;
import com.hlas.document.DocumentDtos.Evidence;
import com.hlas.document.DocumentDtos.WorkbookPreview;

@RestController
@RequestMapping("/api/evidence/{linkId}")
class EvidenceDocumentController {
    private final AuthService auth;
    private final EvidenceDocumentService service;

    EvidenceDocumentController(AuthService auth, EvidenceDocumentService service) {
        this.auth = auth;
        this.service = service;
    }

    @GetMapping
    Evidence evidence(@AuthenticationPrincipal Object principal, @PathVariable UUID linkId) {
        auth.requireAppraisalSpecialist(principal);
        return service.describe(linkId);
    }

    @GetMapping("/content")
    ResponseEntity<Resource> content(@AuthenticationPrincipal Object principal, @PathVariable UUID linkId) {
        auth.requireAppraisalSpecialist(principal);
        return service.content(linkId);
    }

    @GetMapping("/preview")
    WorkbookPreview preview(@AuthenticationPrincipal Object principal, @PathVariable UUID linkId) {
        auth.requireAppraisalSpecialist(principal);
        return service.workbookPreview(linkId);
    }
}

@RestController
@RequestMapping("/api/map-originals")
class MapOriginalDocumentController {
    private final AuthService auth;
    private final EvidenceDocumentService documents;

    MapOriginalDocumentController(AuthService auth, EvidenceDocumentService documents) {
        this.auth = auth;
        this.documents = documents;
    }

    @GetMapping
    ResponseEntity<List<DocumentRepository.BaseOriginal>> list(@AuthenticationPrincipal Object principal,
                                                                @RequestParam String group) {
        auth.requireAppraisalSpecialist(principal);
        return ResponseEntity.ok().cacheControl(org.springframework.http.CacheControl.noStore().cachePrivate())
                .body(documents.unverifiedOriginals(group));
    }

    @GetMapping("/{id}/content")
    ResponseEntity<Resource> content(@AuthenticationPrincipal Object principal, @PathVariable UUID id) {
        auth.requireAppraisalSpecialist(principal);
        return documents.unverifiedOriginal(id);
    }
}

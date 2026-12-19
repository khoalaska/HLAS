package com.hlas.ai;

import java.util.UUID;

import com.hlas.auth.AuthService;
import com.hlas.document.DocumentRepository;
import org.springframework.core.io.Resource;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;

@RestController
@RequestMapping("/api/appraisal/working-sessions")
class TemporaryAppraisalSessionController {
    private final AuthService auth;
    private final TemporaryAppraisalSessionService sessions;
    private final DocumentRepository documents;

    TemporaryAppraisalSessionController(AuthService auth, TemporaryAppraisalSessionService sessions,
                                        DocumentRepository documents) {
        this.auth = auth;
        this.sessions = sessions;
        this.documents = documents;
    }

    @PostMapping
    ResponseEntity<TemporaryAppraisalSessionService.SessionView> create(@AuthenticationPrincipal Object principal,
            @RequestParam(required = false) UUID caseId) {
        UUID owner = auth.requireAppraisalSpecialist(principal);
        if (caseId != null) documents.requireCase(caseId, owner);
        return privateResponse(sessions.create(owner, caseId));
    }

    @GetMapping("/{id}")
    ResponseEntity<TemporaryAppraisalSessionService.SessionView> read(@AuthenticationPrincipal Object principal,
                                                                      @PathVariable UUID id) {
        return privateResponse(sessions.read(auth.requireAppraisalSpecialist(principal), id));
    }

    @PostMapping(path = "/{id}/documents", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    ResponseEntity<TemporaryAppraisalSessionService.UploadResult> upload(@AuthenticationPrincipal Object principal,
            @PathVariable UUID id, @RequestParam long revision, @RequestParam MultipartFile file,
            @RequestParam(defaultValue = "false") boolean coordinateSource) {
        return privateResponse(sessions.upload(auth.requireAppraisalSpecialist(principal), id, revision, file, coordinateSource));
    }

    @PostMapping("/{id}/documents/{documentId}/next-batch")
    ResponseEntity<TemporaryAppraisalSessionService.SessionView> batch(@AuthenticationPrincipal Object principal,
            @PathVariable UUID id, @PathVariable UUID documentId, @RequestParam long revision,
            @RequestParam(required = false) Integer page, @RequestParam(required = false) java.util.List<Double> bounds) {
        UUID owner = auth.requireAppraisalSpecialist(principal);
        if (page == null && bounds == null) return privateResponse(sessions.nextBatch(owner, id, documentId, revision));
        if (page == null) throw ExtractionService.invalidPages();
        return privateResponse(sessions.readCoordinateRegion(owner, id, documentId, revision, page, bounds));
    }

    @DeleteMapping("/{id}/documents/{documentId}")
    ResponseEntity<TemporaryAppraisalSessionService.SessionView> remove(@AuthenticationPrincipal Object principal,
            @PathVariable UUID id, @PathVariable UUID documentId, @RequestParam long revision) {
        return privateResponse(sessions.removeDocument(auth.requireAppraisalSpecialist(principal), id, documentId, revision));
    }

    @GetMapping("/{id}/documents/{documentId}/content")
    ResponseEntity<Resource> content(@AuthenticationPrincipal Object principal, @PathVariable UUID id,
                                     @PathVariable UUID documentId) {
        var document = sessions.content(auth.requireAppraisalSpecialist(principal), id, documentId);
        String filename = "document.pdf";
        if (MediaType.IMAGE_PNG.equals(document.mediaType())) {
            filename = "document.png";
        } else if (MediaType.IMAGE_JPEG.equals(document.mediaType())) {
            filename = "document.jpg";
        }
        return ResponseEntity.ok().cacheControl(CacheControl.noStore().cachePrivate())
                .contentType(document.mediaType())
                .header("X-Content-Type-Options", "nosniff")
                .header("Content-Security-Policy", "default-src 'none'; sandbox")
                .header("Content-Disposition", "attachment; filename=" + filename)
                .body(document.resource());
    }

    private static <T> ResponseEntity<T> privateResponse(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore().cachePrivate()).body(body);
    }
}

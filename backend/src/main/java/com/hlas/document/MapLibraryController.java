package com.hlas.document;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;

import org.springframework.core.io.Resource;
import org.springframework.http.CacheControl;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import tools.jackson.databind.JsonNode;
import org.springframework.web.bind.annotation.RestController;

import com.hlas.auth.AuthService;

@RestController
@RequestMapping("/api/map-library")
class MapLibraryController {
    private final AuthService auth;
    private final MapLibraryService library;
    private final CadastralVectorRepository vectors;

    MapLibraryController(AuthService auth, MapLibraryService library, CadastralVectorRepository vectors) {
        this.auth = auth;
        this.library = library;
        this.vectors = vectors;
    }

    @GetMapping("/vector/{year}")
    ResponseEntity<List<JsonNode>> vectorMaps(@AuthenticationPrincipal Object principal, @PathVariable int year) {
        auth.requireAppraisalSpecialist(principal);
        return privateResponse().body(vectors.maps(year));
    }

    @GetMapping("/vector/{year}/search")
    ResponseEntity<List<JsonNode>> searchCadastral(@AuthenticationPrincipal Object principal, @PathVariable int year,
            @RequestParam(defaultValue = "") String sheet, @RequestParam(defaultValue = "") String parcel,
            @RequestParam(defaultValue = "") String owner) {
        auth.requireAppraisalSpecialist(principal);
        return privateResponse().body(vectors.search(year, sheet, parcel, owner));
    }

    @GetMapping("/vector/{year}/{mapId}/features")
    ResponseEntity<MapLibraryService.SurveyFeatures> vectorFeatures(@AuthenticationPrincipal Object principal,
            @PathVariable int year, @PathVariable String mapId, @RequestParam String bbox,
            @RequestParam(defaultValue = "false") boolean overview,
            @RequestParam(defaultValue = "false") boolean review,
            @RequestParam(defaultValue = "false") boolean technical,
            @RequestParam(required = false) UUID after) {
        auth.requireAppraisalSpecialist(principal);
        return privateResponse().body(vectors.features(year, mapId, MapLibraryService.vectorBounds(bbox), overview, review, technical, after));
    }

    @GetMapping("/vector/{year}/{mapId}/parcels/{id}")
    ResponseEntity<JsonNode> vectorParcel(@AuthenticationPrincipal Object principal, @PathVariable int year,
            @PathVariable String mapId, @PathVariable UUID id) {
        auth.requireAppraisalSpecialist(principal);
        return privateResponse().body(vectors.parcel(year, mapId, id));
    }

    @GetMapping
    ResponseEntity<MapLibraryService.Catalogue> catalogue(@AuthenticationPrincipal Object principal) {
        auth.requireAppraisalSpecialist(principal);
        return privateResponse().body(library.catalogue());
    }

    @GetMapping("/tiles/{group}/{revision}/{z}/{x}/{y}")
    ResponseEntity<Resource> tile(@AuthenticationPrincipal Object principal, @PathVariable String group,
                                    @PathVariable String revision, @PathVariable int z,
                                    @PathVariable int x, @PathVariable int y) throws java.io.IOException {
        auth.requireAppraisalSpecialist(principal);
        Resource tile = library.tile(group, revision, z, x, y);
        String tag = revision + "-" + z + "-" + x + "-" + y + "-" + tile.lastModified() + "-" + tile.contentLength();
        // Trình duyệt phải xác thực lại trước khi dùng bản cache.
        return ResponseEntity.ok().cacheControl(CacheControl.noCache().cachePrivate())
                .header("X-Content-Type-Options", "nosniff").eTag(tag).contentType(MediaType.IMAGE_PNG).body(tile);
    }

    @GetMapping("/scans/{id}")
    ResponseEntity<Resource> scan(@AuthenticationPrincipal Object principal, @PathVariable String id,
                                  @RequestParam(defaultValue = "false") boolean preview) {
        auth.requireAppraisalSpecialist(principal);
        MediaType mediaType = preview ? MediaType.IMAGE_PNG : MediaType.APPLICATION_PDF;
        return privateResponse().contentType(mediaType)
                .header("Content-Disposition", "inline").body(library.scan(id, preview));
    }

    @GetMapping("/survey/features")
    ResponseEntity<MapLibraryService.SurveyFeatures> surveyFeatures(@AuthenticationPrincipal Object principal,
            @RequestParam String sha256, @RequestParam String bbox) {
        auth.requireAppraisalSpecialist(principal);
        return privateResponse().body(library.surveyFeatures(sha256, bbox));
    }

    @GetMapping("/survey/parcels/{id}")
    ResponseEntity<JsonNode> surveyParcel(@AuthenticationPrincipal Object principal, @PathVariable UUID id) {
        auth.requireAppraisalSpecialist(principal);
        return privateResponse().body(library.surveyParcel(id));
    }

    @GetMapping("/survey/parcels")
    ResponseEntity<JsonNode> surveyLookup(@AuthenticationPrincipal Object principal,
            @RequestParam String sheet, @RequestParam String parcel) {
        auth.requireAppraisalSpecialist(principal);
        return privateResponse().body(library.surveyLookup(sheet, parcel));
    }

    @PostMapping("/survey/intersection")
    ResponseEntity<?> surveyOverlap(@AuthenticationPrincipal Object principal,
            @RequestBody MapLibraryService.SurveyOverlapRequest request) {
        auth.requireAppraisalSpecialist(principal);
        if (request != null && "CADASTRAL_2014".equals(request.group())) {
            return privateResponse().body(library.cadastralOverlap(request, vectors));
        }
        return privateResponse().body(library.surveyOverlap(request));
    }

    @GetMapping("/survey/history")
    ResponseEntity<List<JsonNode>> searchHistory(@AuthenticationPrincipal Object principal, @RequestParam String q) {
        auth.requireAppraisalSpecialist(principal);
        return privateResponse().body(library.searchHistory(q));
    }

    @GetMapping("/survey/sources/{id}")
    ResponseEntity<Resource> surveyOriginal(@AuthenticationPrincipal Object principal, @PathVariable String id,
            @RequestParam(required = false) Integer page, @RequestParam(required = false) String worksheet,
            @RequestParam(required = false) String cell) {
        auth.requireAppraisalSpecialist(principal);
        var original = library.surveyOriginal(id);
        if (page != null || worksheet != null || cell != null) {
            var preview = ContentDisposition.inline().filename(original.filename(), StandardCharsets.UTF_8).build();
            return privateResponse().contentType(MediaType.APPLICATION_PDF)
                    .header(HttpHeaders.CONTENT_DISPOSITION, preview.toString())
                    .header("Content-Security-Policy", "default-src 'none'; sandbox")
                    .body(library.surveyEvidencePage(id, original, page, worksheet, cell));
        }
        var disposition = (original.pdf() ? ContentDisposition.inline() : ContentDisposition.attachment())
                .filename(original.filename(), StandardCharsets.UTF_8).build();
        return privateResponse().contentType(original.pdf() ? MediaType.APPLICATION_PDF : MediaType.APPLICATION_OCTET_STREAM)
                .header(HttpHeaders.CONTENT_DISPOSITION, disposition.toString())
                .header("Content-Security-Policy", "default-src 'none'; sandbox").body(original.resource());
    }

    private ResponseEntity.BodyBuilder privateResponse() {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore().cachePrivate())
                .header("X-Content-Type-Options", "nosniff");
    }
}

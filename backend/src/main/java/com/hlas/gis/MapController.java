package com.hlas.gis;

import java.util.List;
import java.util.UUID;

import org.springframework.core.io.Resource;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import com.hlas.auth.AuthService;
import com.hlas.document.DocumentStorage;
import com.hlas.gis.MapDtos.Attributes;
import com.hlas.gis.MapDtos.Features;
import com.hlas.gis.MapDtos.GeometryRequest;
import com.hlas.gis.MapDtos.GeometryValidation;
import com.hlas.gis.MapDtos.MapGroup;
import com.hlas.gis.MapDtos.Parcel;
import com.hlas.gis.MapDtos.Scan;

@RestController
@RequestMapping("/api")
class MapController {
    private final AuthService auth;
    private final MapService maps;
    private final DocumentStorage storage;

    MapController(AuthService auth, MapService maps, DocumentStorage storage) {
        this.auth = auth;
        this.maps = maps;
        this.storage = storage;
    }

    @GetMapping("/maps")
    List<MapGroup> maps(@AuthenticationPrincipal Object principal) {
        auth.requireAppraisalSpecialist(principal);
        return maps.maps();
    }

    @GetMapping("/map-versions/{versionId}/parcels")
    Parcel parcel(@AuthenticationPrincipal Object principal, @PathVariable UUID versionId,
                  @RequestParam String sheetNumber, @RequestParam String parcelNumber) {
        auth.requireAppraisalSpecialist(principal);
        return maps.parcel(versionId, sheetNumber, parcelNumber);
    }

    @GetMapping("/map-versions/{versionId}/features")
    Features features(@AuthenticationPrincipal Object principal, @PathVariable UUID versionId,
                      @RequestParam String bbox, @RequestParam(required = false) UUID cursor,
                      @RequestParam(required = false) String cadSha256) {
        auth.requireAppraisalSpecialist(principal);
        return maps.features(versionId, bbox, cursor, cadSha256);
    }

    @GetMapping("/map-versions/{versionId}/parcels/{parcelVersionId}/attributes")
    Attributes attributes(@AuthenticationPrincipal Object principal, @PathVariable UUID versionId,
                          @PathVariable UUID parcelVersionId) {
        auth.requireAppraisalSpecialist(principal);
        return maps.attributes(versionId, parcelVersionId);
    }

    @GetMapping("/map-versions/{versionId}/scans")
    List<Scan> scans(@AuthenticationPrincipal Object principal, @PathVariable UUID versionId) {
        auth.requireAppraisalSpecialist(principal);
        return maps.scans(versionId);
    }

    @GetMapping("/map-versions/{versionId}/scans/{sheetId}/content")
    ResponseEntity<Resource> scan(@AuthenticationPrincipal Object principal, @PathVariable UUID versionId,
                                  @PathVariable UUID sheetId) {
        auth.requireAppraisalSpecialist(principal);
        var media = maps.scanContent(versionId, sheetId);
        return storage.content(media.storageKey(), media.originalName(), media.mimeType(), true);
    }

    @GetMapping("/map-versions/{versionId}/rasters/{rasterId}/content")
    ResponseEntity<Resource> raster(@AuthenticationPrincipal Object principal, @PathVariable UUID versionId,
                                    @PathVariable UUID rasterId) {
        auth.requireAppraisalSpecialist(principal);
        var media = maps.rasterContent(versionId, rasterId);
        return storage.content(media.storageKey(), media.originalName(), media.mimeType(), true);
    }

    @PostMapping("/geometries/validate")
    ResponseEntity<GeometryValidation> validate(@AuthenticationPrincipal Object principal,
                                                 @RequestBody GeometryRequest request) {
        auth.requireAppraisalSpecialist(principal);
        var result = maps.validateGeometry(request);
        if (!result.valid()) {
            return ResponseEntity.status(HttpStatus.UNPROCESSABLE_CONTENT).body(result);
        }
        return ResponseEntity.ok(result);
    }
}

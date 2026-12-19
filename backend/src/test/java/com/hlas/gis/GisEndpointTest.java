package com.hlas.gis;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.TestComponent;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import com.hlas.auth.AuthService;
import com.hlas.config.SecurityConfiguration;
import com.hlas.document.DocumentStorage;
import com.hlas.gis.MapRepository.AttributeRow;
import com.hlas.gis.MapRepository.GeometryRow;
import com.hlas.gis.MapRepository.ParcelRow;
import com.hlas.gis.MapRepository.RasterRow;
import com.hlas.gis.MapRepository.VersionRow;

import tools.jackson.databind.ObjectMapper;

import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest(MapController.class)
@Import({MapService.class, SecurityConfiguration.class, GisEndpointTest.TestCsrfController.class})
class GisEndpointTest {
    private static final UUID VERSION_ID = UUID.fromString("b20b23dc-213d-4b83-b35b-571fbeaeea74");
    private static final UUID RASTER_ID = UUID.fromString("aa25a98a-c4a5-4f89-90f0-40ac4523a075");
    private static final String ACTOR = "specialist";
    private static final int FIXTURE_SRID = 32648;

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @MockitoBean AuthService auth;
    @MockitoBean MapRepository repository;
    @MockitoBean DocumentStorage storage;

    @Test
    void deniesCatalogueWithoutSession() throws Exception {
        mvc.perform(get("/api/maps")).andExpect(status().isUnauthorized());
        verifyNoInteractions(repository);
    }

    @Test
    void appliesBusinessAuthorizationBeforeLoadingMaps() throws Exception {
        when(auth.requireAppraisalSpecialist(ACTOR))
                .thenThrow(new ResponseStatusException(HttpStatus.FORBIDDEN));
        mvc.perform(get("/api/maps").session(session())).andExpect(status().isForbidden());
        verifyNoInteractions(repository);
    }

    @Test
    void listsTheFiveGroupsEvenWhenNoVersionIsPublished() throws Exception {
        when(repository.versions(anyList())).thenReturn(List.of());
        when(repository.scanVersions(List.of())).thenReturn(Set.of());

        mvc.perform(get("/api/maps").session(session()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.length()").value(5))
                .andExpect(jsonPath("$[0].code").value("CADASTRAL_1997"))
                .andExpect(jsonPath("$[0].publishedVersions").isEmpty())
                .andExpect(jsonPath("$[4].code").value("LAND_USE_PLANNING"));
    }

    @Test
    void advertisesOnlyReviewedDisplayRasterAsSourceCartography() throws Exception {
        when(repository.versions(anyList())).thenReturn(List.of(version()));
        when(repository.scanVersions(List.of(VERSION_ID))).thenReturn(Set.of());
        when(repository.catalogRasters(List.of(VERSION_ID))).thenReturn(List.of(new RasterRow(VERSION_ID, RASTER_ID,
                "synthetic.png", "image/png", "synthetic/png", """
                        {"projection":"EPSG:3857","extent":[10,20,30,40],"approved":true}
                        """)));

        mvc.perform(get("/api/maps").session(session()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[1].defaultVersionId").value(VERSION_ID.toString()))
                .andExpect(jsonPath("$[1].publishedVersions[0].hasAnalysisGeometry").value(true))
                .andExpect(jsonPath("$[1].publishedVersions[0].availability").value("READY"))
                .andExpect(jsonPath("$[1].publishedVersions[0].sourceRasters[0].contentUrl").value(
                        "/api/map-versions/" + VERSION_ID + "/rasters/" + RASTER_ID + "/content"));
    }

    @Test
    void treatsAnalysisGeometryAsSeparateFromTheEmptySourceLayer() throws Exception {
        when(repository.versions(anyList())).thenReturn(List.of(version()));
        when(repository.scanVersions(List.of(VERSION_ID))).thenReturn(Set.of());
        when(repository.catalogRasters(List.of(VERSION_ID))).thenReturn(List.of());

        mvc.perform(get("/api/maps").session(session()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[1].publishedVersions[0].hasAnalysisGeometry").value(true))
                .andExpect(jsonPath("$[1].publishedVersions[0].availability").value("PUBLISHED_NO_DISPLAY"))
                .andExpect(jsonPath("$[1].publishedVersions[0].sourceRasters").isEmpty());
    }

    @Test
    void keepsAnUndigitizedParcelSearchableByItsExactNumbers() throws Exception {
        when(repository.version(VERSION_ID)).thenReturn(Optional.of(version()));
        UUID parcelId = UUID.randomUUID();
        when(repository.parcel(VERSION_ID, "01", "002", true)).thenReturn(Optional.of(
                new ParcelRow(parcelId, "01", "002", "NOT_DIGITIZED", null, null)));

        mvc.perform(get("/api/map-versions/{id}/parcels", VERSION_ID)
                        .param("sheetNumber", "01").param("parcelNumber", "002").session(session()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.geometryStatus").value("NOT_DIGITIZED"))
                .andExpect(jsonPath("$.geometry").doesNotExist())
                .andExpect(jsonPath("$.parcelNumber").value("002"));
    }

    @Test
    void reportsAnAttributeWhoseOldVerificationNoLongerHasEvidenceWithoutExposingItsValue() throws Exception {
        when(repository.version(VERSION_ID)).thenReturn(Optional.of(version()));
        UUID parcelId = UUID.randomUUID();
        when(repository.attributeParcel(VERSION_ID, parcelId)).thenReturn(Optional.of(
                new ParcelRow(parcelId, "01", "002", "NOT_DIGITIZED", null, null)));
        when(repository.attributes(VERSION_ID, parcelId)).thenReturn(List.of(
                new AttributeRow(null, "AREA", "Diện tích ghi nhận", "m2", null, null, null, null, true, "[]")));

        mvc.perform(get("/api/map-versions/{id}/parcels/{parcelId}/attributes", VERSION_ID, parcelId).session(session()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.attributes[0].state").value("UNVERIFIED"))
                .andExpect(jsonPath("$.attributes[0].value").doesNotExist())
                .andExpect(jsonPath("$.attributes[0].evidence").isEmpty());
    }

    @Test
    void requiresCsrfForTheGeometryEndpoint() throws Exception {
        mvc.perform(post("/api/geometries/validate").session(session()).contentType(MediaType.APPLICATION_JSON)
                        .content(geometry("NORTH_EAST", FIXTURE_SRID)))
                .andExpect(status().isForbidden());
        verifyNoInteractions(repository);
    }

    @Test
    void swapsNorthEastCoordinatesBeforePostgisAndKeepsNativeWktOutOfTheResponse() throws Exception {
        when(repository.version(VERSION_ID)).thenReturn(Optional.of(version()));
        String projected = "POLYGON((630000.0 1200000.0,630010.0 1200000.0,630010.0 1200010.0,630000.0 1200000.0))";
        when(repository.validateGeometry(projected, FIXTURE_SRID)).thenReturn(new GeometryRow(true,
                """
                        {"type":"Polygon","coordinates":[[[106.1,10.1],[106.2,10.1],[106.2,10.2],[106.1,10.1]]]}
                        """));
        MockHttpSession session = session();

        mvc.perform(post("/api/geometries/validate").session(session).header("X-CSRF-TOKEN", csrf(session))
                        .contentType(MediaType.APPLICATION_JSON).content(geometry("NORTH_EAST", FIXTURE_SRID)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.valid").value(true))
                .andExpect(jsonPath("$.geometry.coordinates[0][0][0]").value(106.1))
                .andExpect(jsonPath("$.sourceEwkt").doesNotExist());
        verify(repository).validateGeometry(projected, FIXTURE_SRID);
    }

    @Test
    void rejectsAxesThatDoNotMatchTheDeclaredCrs() throws Exception {
        when(repository.version(VERSION_ID)).thenReturn(Optional.of(version()));
        MockHttpSession session = session();

        mvc.perform(post("/api/geometries/validate").session(session).header("X-CSRF-TOKEN", csrf(session))
                        .contentType(MediaType.APPLICATION_JSON).content(geometry("LONGITUDE_LATITUDE", FIXTURE_SRID)))
                .andExpect(status().is(422))
                .andExpect(jsonPath("$.reasonCode").value("AXIS_ORDER_MISMATCH"));
        verify(repository, never()).validateGeometry(anyString(), anyInt());
    }

    @Test
    void rejectsInvalidPostgisTopologyWithoutMakingUpAGeometry() throws Exception {
        when(repository.version(VERSION_ID)).thenReturn(Optional.of(version()));
        when(repository.validateGeometry(anyString(), anyInt())).thenReturn(new GeometryRow(false, null));
        MockHttpSession session = session();

        mvc.perform(post("/api/geometries/validate").session(session).header("X-CSRF-TOKEN", csrf(session))
                        .contentType(MediaType.APPLICATION_JSON).content(geometry("NORTH_EAST", FIXTURE_SRID)))
                .andExpect(status().is(422))
                .andExpect(jsonPath("$.reasonCode").value("INVALID_POLYGON"))
                .andExpect(jsonPath("$.geometry").doesNotExist());
    }

    private String csrf(MockHttpSession session) throws Exception {
        String content = mvc.perform(get("/api/auth/csrf").session(session))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
        return json.readTree(content).get("token").asText();
    }

    @Test
    void readsNativeViewportOnlyForAuthenticatedSpecialistAndValidSourceHash() throws Exception {
        String path = "/api/map-versions/" + VERSION_ID + "/features";
        String hash = "a".repeat(64);
        String bbox = "630000,1200000,630100,1200100";
        mvc.perform(get(path).param("bbox", bbox).param("cadSha256", hash)).andExpect(status().isUnauthorized());

        when(repository.version(VERSION_ID)).thenReturn(Optional.of(version()));
        var bounds = new MapRepository.Bounds(630000, 1200000, 630100, 1200100);
        when(repository.nativeParcels(version(), bounds, null, 301, hash)).thenReturn(List.of(
                new MapRepository.FeatureRow(RASTER_ID, "51", "7", null, null, null,
                        "{\"type\":\"Polygon\",\"coordinates\":[[[630000,1200000],[630010,1200000],[630010,1200010],[630000,1200000]]]}")));
        mvc.perform(get(path).session(session()).param("bbox", bbox).param("cadSha256", hash))
                .andExpect(status().isOk()).andExpect(jsonPath("$.features[0].properties.sheetNumber").value("51"))
                .andExpect(jsonPath("$.features[0].geometry.coordinates[0][0][0]").value(630000));

        mvc.perform(get(path).session(session()).param("bbox", bbox).param("cadSha256", "not-a-hash"))
                .andExpect(status().isBadRequest());
        mvc.perform(get(path).session(session()).param("bbox", "630000,1200000,633000,1200100").param("cadSha256", hash))
                .andExpect(status().is(422));
    }

    private static String geometry(String order, int srid) {
        return """
                {"datasetVersionId":"%s","srid":%d,"axisOrder":"%s",
                 "points":[[1200000,630000],[1200000,630010],[1200010,630010]]}
                """.formatted(VERSION_ID, srid, order);
    }

    private static MockHttpSession session() {
        MockHttpSession session = new MockHttpSession();
        var context = SecurityContextHolder.createEmptyContext();
        context.setAuthentication(UsernamePasswordAuthenticationToken.authenticated(ACTOR, null, List.of()));
        session.setAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY, context);
        return session;
    }

    private static VersionRow version() {
        return new VersionRow(VERSION_ID, "CADASTRAL_2014", "CADASTRAL", 2014, 1,
                OffsetDateTime.parse("2026-01-02T00:00:00Z"), "Hệ chiếu thử nghiệm EPSG:32648",
                FIXTURE_SRID, "PROJCS[\"fixture\"]", true, true);
    }

    @RestController
    @TestComponent
    static class TestCsrfController {
        @GetMapping("/api/auth/csrf")
        Map<String, String> token(CsrfToken token) {
            return Map.of("token", token.getToken());
        }
    }
}

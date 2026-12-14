package com.hlas.document;

import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextImpl;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.web.server.ResponseStatusException;

import com.hlas.auth.AuthService;
import com.hlas.config.SecurityConfiguration;

import tools.jackson.databind.ObjectMapper;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.when;
import static org.springframework.http.HttpStatus.FORBIDDEN;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest(MapLibraryController.class)
@Import({MapLibraryService.class, CadastralVectorRepository.class, SecurityConfiguration.class})
class MapLibraryEndpointTest {
    private static final String REVISION = "v1-" + "a".repeat(64);
    private static final String SCAN = "b".repeat(64);
    private static final String PATH = "/api/map-library";
    private static final String TILE = PATH + "/tiles/CADASTRAL_2014/" + REVISION + "/0/0/0";

    @TempDir static Path root;
    @Autowired MockMvc mvc;
    @MockitoBean AuthService auth;
    @MockitoBean JdbcTemplate jdbc;
    @MockitoSpyBean CadastralVectorRepository vectors;
    @Autowired ObjectMapper json;

    @DynamicPropertySource
    static void settings(DynamicPropertyRegistry registry) {
        registry.add("HLAS_MAP_LIBRARY_ROOT", () -> root.toString());
        registry.add("HLAS_MAP_CACHE_ONLY", () -> "true");
        registry.add("HLAS_SURVEY_ROOT", () -> root.toString());
        registry.add("HLAS_SURVEY_ORIGINAL_ROOT", () -> root.toString());
    }

    @BeforeEach
    void prepareLibrary() throws Exception {
        when(auth.requireAppraisalSpecialist("specialist")).thenReturn(UUID.randomUUID());
        when(auth.requireAppraisalSpecialist("admin")).thenThrow(new ResponseStatusException(FORBIDDEN));
        Files.writeString(root.resolve("catalogue.json"), """
                {"sources":[{"group":"CADASTRAL_2014","revision":"%s","extent":[0,0,10,10],
                "span":10,"gridWest":0,"gridNorth":10,"maxZoom":1}],
                "scans":[{"id":"%s","label":"F-48-118-112-b"}],"pilot":null}
                """.formatted(REVISION, SCAN));
        Path tile = root.resolve("CADASTRAL_2014").resolve(REVISION).resolve("tiles/0/0/0.png");
        Files.createDirectories(tile.getParent());
        Files.write(tile, new byte[] {(byte) 137, 80, 78, 71});
        Files.writeString(root.resolve("CADASTRAL_2014").resolve(REVISION).resolve("drawing.sqlite"), "fixture");
        Files.createDirectories(root.resolve("scans"));
        Files.writeString(root.resolve("scans").resolve(SCAN + ".pdf"), "%PDF-fixture");
        Files.writeString(root.resolve("scans").resolve(SCAN + ".png"), "preview-fixture");
        Files.writeString(root.resolve("scans").resolve("c".repeat(64) + ".pdf"), "%PDF-private-fixture");
        Files.writeString(root.resolve("vector.json"), """
                {"sha256":"%s","features":[{"id":"fixture","extent":[0,0,10,10],
                "geometry":{"type":"Polygon","coordinates":[[[1,1],[9,1],[1,9],[1,1]]]}}]}
                """.formatted("a".repeat(64)));
        Files.writeString(root.resolve("history-sources.json"), """
                {"sources":[{"id":"%s","key":"registers-1997/fixture.pdf","kind":"PDF"},
                {"id":"%s","key":"scans/private.pdf","kind":"PDF"}]}
                """.formatted(SCAN, "c".repeat(64)));
        Files.createDirectories(root.resolve("registers-1997"));
        Files.writeString(root.resolve("registers-1997/fixture.pdf"), "%PDF-fixture");
    }

    @Test
    void requiresSessionForAllLibraryPaths() throws Exception {
        for (String path : List.of(PATH, TILE, PATH + "/scans/" + SCAN, PATH + "/scans/" + SCAN + "?preview=true")) {
            mvc.perform(get(path)).andExpect(status().isUnauthorized());
            mvc.perform(get(path).session(session("admin"))).andExpect(status().isForbidden());
        }
    }

    @Test
    void suppliesRegisteredTileAndScanWithoutPublicCaching() throws Exception {
        MockHttpSession session = session("specialist");
        mvc.perform(get(PATH).session(session)).andExpect(status().isOk())
                .andExpect(jsonPath("$.sources[0].group").value("CADASTRAL_2014"))
                .andExpect(jsonPath("$.sources[0].availableTiles.length()").value(1))
                .andExpect(jsonPath("$.sources[0].availableTiles[0]").value("0/0/0"))
                .andExpect(jsonPath("$.scans[0].id").value(SCAN));
        var tile = mvc.perform(get(TILE).session(session)).andExpect(status().isOk())
                .andExpect(content().contentType("image/png"))
                .andExpect(header().string("Cache-Control", "no-cache, private"))
                .andExpect(header().exists("ETag"))
                .andExpect(header().string("X-Content-Type-Options", "nosniff")).andReturn();
        String tag = tile.getResponse().getHeader("ETag");
        mvc.perform(get(TILE).session(session).header("If-None-Match", tag)).andExpect(status().isNotModified());
        mvc.perform(get(TILE).header("If-None-Match", tag)).andExpect(status().isUnauthorized());
        mvc.perform(get(PATH + "/scans/" + SCAN).session(session)).andExpect(status().isOk())
                .andExpect(content().contentType("application/pdf"))
                .andExpect(header().string("Content-Disposition", "inline"));
        mvc.perform(get(PATH + "/scans/" + SCAN).param("preview", "true").session(session))
                .andExpect(status().isOk()).andExpect(content().contentType("image/png"))
                .andExpect(header().string("Cache-Control", "no-store, private"));
    }

    @Test
    void reportsMissingPreparedTileEvenWhenDrawingExists() throws Exception {
        mvc.perform(get(TILE.replace("/0/0/0", "/1/0/0")).session(session("specialist")))
                .andExpect(status().isNotFound());
    }

    @Test
    void rejectsUnlistedFilesWrongSourceAndOutOfRangeTile() throws Exception {
        MockHttpSession session = session("specialist");
        for (String path : List.of(PATH + "/scans/" + "c".repeat(64), PATH + "/scans/catalogue.json",
                TILE.replace("CADASTRAL_2014", "GENERAL_PLANNING"),
                TILE.replace("/0/0/0", "/0/0/1"), TILE.replace("/0/0/0", "/1/0/0"))) {
            mvc.perform(get(path).session(session)).andExpect(status().isNotFound());
        }
        mvc.perform(get(PATH + "/catalogue.json").session(session)).andExpect(status().isForbidden());
        mvc.perform(get(URI.create(PATH + "/scans/..%2fcatalogue.json")).session(session))
                .andExpect(status().isBadRequest());
    }

    @Test
    void surveyIsPrivateAndOnlyDisclosesFeaturesWithinMatchingSource() throws Exception {
        String path = PATH + "/survey/features";
        mvc.perform(get(path).param("sha256", "a".repeat(64)).param("bbox", "0,0,20,20"))
                .andExpect(status().isUnauthorized());
        mvc.perform(get(path).session(session("admin")).param("sha256", "a".repeat(64)).param("bbox", "0,0,20,20"))
                .andExpect(status().isForbidden());
        var user = session("specialist");
        mvc.perform(get(path).session(user).param("sha256", "a".repeat(64)).param("bbox", "0,0,20,20"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.features[0].properties.kind").value("SURVEY_PARCEL"));
        mvc.perform(get(path).session(user).param("sha256", "b".repeat(64)).param("bbox", "0,0,20,20"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.features").isEmpty());
        mvc.perform(get(PATH + "/survey/sources/" + SCAN).session(user))
                .andExpect(status().isOk()).andExpect(content().contentType("application/pdf"));
        mvc.perform(get(PATH + "/survey/sources/" + "c".repeat(64)).session(user))
                .andExpect(status().isNotFound());
    }

    @Test
    void vectorRequiresSpecialistAndRejectsWrongCoordinateSpace() throws Exception {
        String path = PATH + "/vector/2014/native/features";
        mvc.perform(get(path).param("bbox", "0,0,20,20")).andExpect(status().isUnauthorized());
        mvc.perform(get(path).session(session("admin")).param("bbox", "0,0,20,20"))
                .andExpect(status().isForbidden());
        var user = session("specialist");
        mvc.perform(get(path).session(user).param("bbox", "NaN,0,20,20"))
                .andExpect(status().isBadRequest());
        mvc.perform(get(PATH + "/vector/2014/not-a-coordinate-space/features").session(user)
                .param("bbox", "0,0,20,20")).andExpect(status().isNotFound());
        mvc.perform(get(path).session(user).param("bbox", "0,0,20,20"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.features").isEmpty())
                .andExpect(header().string("Cache-Control", "no-store, private"));
    }

    @Test
    void searchIsPrivateAndRequiresAnIdentifierOrName() throws Exception {
        String path = PATH + "/vector/2014/search";
        mvc.perform(get(path).param("owner", "Tên kiểm thử")).andExpect(status().isUnauthorized());
        mvc.perform(get(path).session(session("admin")).param("owner", "Tên kiểm thử"))
                .andExpect(status().isForbidden());
        mvc.perform(get(path).session(session("specialist")).param("sheet", "51"))
                .andExpect(status().isBadRequest());
        mvc.perform(get(path).session(session("specialist")).param("sheet", "51").param("parcel", "7"))
                .andExpect(status().isOk()).andExpect(jsonPath("$").isEmpty())
                .andExpect(header().string("Cache-Control", "no-store, private"));
    }

    @Test
    void technicalFeaturesRequireOptInAndPreserveCadSource() throws Exception {
        String path = PATH + "/vector/2014/native/features";
        var technical = new MapLibraryService.SurveyFeature("Feature", "fixture",
                json.readTree("""
                        {"type":"LineString","coordinates":[[0,0],[1,1]]}
                        """),
                java.util.Map.of("kind", "OTHER", "semanticClass", "SLOPE_MARK", "technicalDetail", true,
                        "cadSource", java.util.Map.of("source", SCAN, "layer", "TALY", "handles", List.of("A1", "A2"))));
        doReturn(new MapLibraryService.SurveyFeatures("FeatureCollection", List.of(technical), null))
                .when(vectors).features(eq(2014), eq("native"), any(double[].class), eq(false), eq(false), eq(true), isNull());
        mvc.perform(get(path).param("bbox", "0,0,20,20").param("technical", "true"))
                .andExpect(status().isUnauthorized());
        mvc.perform(get(path).session(session("specialist")).param("bbox", "0,0,20,20"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.features").isEmpty());
        mvc.perform(get(path).session(session("specialist")).param("bbox", "0,0,20,20").param("technical", "true"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.features[0].properties.semanticClass").value("SLOPE_MARK"))
                .andExpect(jsonPath("$.features[0].properties.technicalDetail").value(true))
                .andExpect(jsonPath("$.features[0].properties.cadSource.handles[1]").value("A2"));
    }

    private static MockHttpSession session(String principal) {
        var session = new MockHttpSession();
        var token = UsernamePasswordAuthenticationToken.authenticated(principal, null, List.of());
        session.setAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY,
                new SecurityContextImpl(token));
        return session;
    }
}

package com.hlas.document;

import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.ResultSet;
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
import org.springframework.jdbc.core.RowMapper;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextImpl;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.web.server.ResponseStatusException;

import com.hlas.auth.AuthService;
import com.hlas.config.SecurityConfiguration;

import tools.jackson.databind.ObjectMapper;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.http.HttpStatus.FORBIDDEN;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest(MapLibraryController.class)
@Import({MapLibraryService.class, CadastralVectorRepository.class, SecurityConfiguration.class})
class MapLibraryEndpointTest {
    private static final String REVISION = "v1-" + "a".repeat(64);
    private static final String SCAN = "b".repeat(64);
    private static final String SOUTH_REVISION = "v1-" + "c".repeat(64);
    private static final String PATH = "/api/map-library";
    private static final String TILE = PATH + "/tiles/CADASTRAL_2014/" + REVISION + "/0/0/0";
    private static final String POINTS = "[[0,0],[4,0],[4,4],[0,4],[0,0]]";
    private static final String PLANNING_ZONES = """
            [{"hatch_handle":"A1","review_state":"UNVERIFIED","land_use_code":null,
              "processed_wkt":"POLYGON((2 2,4 2,4 4,2 4,2 2))"}]
            """;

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
        Files.deleteIfExists(root.resolve("planning-GENERAL_PLANNING.json"));
        Files.deleteIfExists(root.resolve("planning-road-GENERAL_PLANNING.json"));
        Files.deleteIfExists(root.resolve("CADASTRAL_1997/historical-1997.json"));
        Files.deleteIfExists(root.resolve("CADASTRAL_1997/source_sheet_labels.json"));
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
    void servesHistoricalTilesOnlyForTheMatchingCadRevision() throws Exception {
        Path historic = root.resolve("CADASTRAL_1997");
        String p21 = "v1-" + "d".repeat(64);
        String base = "v1-b0d17304830dcef37fe8c61c6f959199a790dbcf3aadfb17d67de58142732d56";
        String detail = "v1-8ab16aa6007e7982ffb396bba83d0432e16a02ffe577e4d986a82eef61f7d574";
        Path png = historic.resolve(p21).resolve("tiles/0/0/0.png");
        Files.createDirectories(png.getParent());
        Files.write(png, new byte[] {1, 2, 3});
        String asset = """
                {"revision":"%s","extent":[0,0,10,10],"span":512,"gridWest":0,"gridNorth":10,
                 "maxZoom":0,"preview":[0,0,0],"referenceOnly":true}
                """;
        Path manifest = historic.resolve("historical-1997.json");
        String payload = """
                {"cadSha256":"%s","p21":%s,"base":%s,"detail":%s}
                """;
        Files.writeString(manifest, payload.formatted("a".repeat(64), asset.formatted(p21), asset.formatted(base),
                asset.formatted(detail)));
        Files.writeString(historic.resolve("source_sheet_labels.json"), """
                {"status":"REFERENCE_ONLY","labels":[
                  {"sourceSheetCode":"F112-b","sourceSha256":"%s","scale":"1:2000","labelXY":[4,4],"extent":[1,1,8,8],
                   "status":"APPROXIMATE_SOURCE_SHEET_CODE_NOT_OFFICIAL_PARCEL_SHEET_NUMBER"},
                  {"sourceSheetCode":"F113","sourceSha256":"%s","scale":"1:5000","labelXY":[5,5],"extent":[1,1,8,8],
                   "status":"APPROXIMATE_SOURCE_SHEET_CODE_NOT_OFFICIAL_PARCEL_SHEET_NUMBER"}
                ]}
                """.formatted(SCAN, "c".repeat(64)));
        String path = PATH + "/tiles/CADASTRAL_1997/" + p21;
        MockHttpSession specialist = session("specialist");
        mvc.perform(get(PATH).session(specialist)).andExpect(status().isOk())
                .andExpect(jsonPath("$.historicOverlay.p21.revision").value(p21))
                .andExpect(jsonPath("$.historicOverlay.sheets.length()").value(1))
                .andExpect(jsonPath("$.historicOverlay.sheets[0].code").value("F112-b"))
                .andExpect(jsonPath("$.historicOverlay.sheets[0].scanId").value(SCAN))
                .andExpect(jsonPath("$.historicOverlay.sheets[0].scale").value(2000))
                .andExpect(jsonPath("$.historicOverlay.sheets[0].extent[2]").value(8.0));
        mvc.perform(get(path + "/0/0/0")).andExpect(status().isUnauthorized());
        mvc.perform(get(path + "/0/0/0").session(specialist)).andExpect(status().isOk())
                .andExpect(content().contentType("image/png"));
        mvc.perform(get(path + "/1/0/0").session(specialist)).andExpect(status().isNotFound());

        Files.writeString(manifest, payload.formatted("a".repeat(64), asset.formatted(p21),
                asset.formatted("v1-" + "e".repeat(64)), asset.formatted(detail)));
        mvc.perform(get(PATH).session(specialist)).andExpect(status().isOk())
                .andExpect(jsonPath("$.historicOverlay.sheets").isEmpty());
        Files.writeString(manifest, payload.formatted("0".repeat(64), asset.formatted(p21), asset.formatted(base),
                asset.formatted(detail)));
        mvc.perform(get(PATH).session(specialist)).andExpect(status().isOk())
                .andExpect(jsonPath("$.historicOverlay").doesNotExist());
        mvc.perform(get(path + "/0/0/0").session(specialist)).andExpect(status().isNotFound());
        mvc.perform(get(TILE).session(specialist)).andExpect(status().isOk());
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

    @Test
    void returnsTheIntersectionGeometryAlongsideNativeArea() throws Exception {
        var user = session("specialist");
        var request = mvc.perform(get(PATH).session(user)).andExpect(status().isOk()).andReturn().getRequest();
        var token = (CsrfToken) request.getAttribute(CsrfToken.class.getName());
        doReturn(List.of(json.readTree("""
                {"id":"fixture","areaCad2":4,"percent":25,
                 "intersectionGeometry":{"type":"Polygon","coordinates":[[[2,2],[4,2],[4,4],[2,4],[2,2]]]}}
                """))).when(vectors).overlap(eq(REVISION), any(String.class));
        mvc.perform(post(PATH + "/survey/intersection").session(user).header(token.getHeaderName(), token.getToken())
                        .contentType("application/json")
                        .content("""
                                {"group":"CADASTRAL_2014","points":[[0,0],[4,0],[4,4],[0,4],[0,0]]}
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].areaCad2").value(4))
                .andExpect(jsonPath("$[0].percent").value(25))
                .andExpect(jsonPath("$[0].intersectionGeometry.coordinates[0][0][0]").value(2));
    }

    @Test
    void planningIntersectionStillRequiresSessionSpecialistAndCsrf() throws Exception {
        String path = PATH + "/survey/intersection";
        String body = "{\"group\":\"GENERAL_PLANNING\",\"points\":" + POINTS + "}";
        mvc.perform(post(path).session(session("specialist")).contentType("application/json").content(body))
                .andExpect(status().isForbidden());
        mvc.perform(planningRequest(new MockHttpSession(), POINTS)).andExpect(status().isUnauthorized());
        mvc.perform(planningRequest(session("admin"), POINTS)).andExpect(status().isForbidden());
        verifyNoInteractions(jdbc);
    }

    @Test
    void explainsMissingAlignmentBeforeReadingPlanningData() throws Exception {
        mvc.perform(planningRequest(session("specialist"), POINTS))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("INSUFFICIENT_DATA"))
                .andExpect(jsonPath("$.reason").value("ALIGNMENT_NOT_ESTABLISHED"))
                .andExpect(jsonPath("$.areaCad2").isEmpty());
        preparePlanningLibrary("{\"groups\":[\"ZONING_PLANNING\"],\"extent\":[0,0,10,10]}");
        mvc.perform(planningRequest(session("specialist"), POINTS)).andExpect(status().isOk())
                .andExpect(jsonPath("$.reason").value("ALIGNMENT_NOT_ESTABLISHED"));
        verifyNoInteractions(jdbc);
    }

    @Test
    void rejectsMalformedAlignmentExtentWithoutQueryingGeometry() throws Exception {
        for (String extent : List.of("[0,0,0,10]", "[0,0,10,\"unknown\"]", "[0,0,10]")) {
            preparePlanningLibrary("{\"groups\":[\"GENERAL_PLANNING\"],\"extent\":" + extent + "}");
            mvc.perform(planningRequest(session("specialist"), POINTS))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.reason").value("ALIGNMENT_NOT_ESTABLISHED"));
        }
        verifyNoInteractions(jdbc);
    }

    @Test
    void explainsOutsideAlignmentAreaAndPreservesTheBoundaryGate() throws Exception {
        preparePlanningLibrary();
        mvc.perform(planningRequest(session("specialist"), "[[0,0],[11,0],[11,4],[0,4],[0,0]]"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("INSUFFICIENT_DATA"))
                .andExpect(jsonPath("$.reason").value("OUTSIDE_ALIGNMENT_AREA"))
                .andExpect(jsonPath("$.geometry").isEmpty());
        verifyNoInteractions(jdbc);
    }

    @Test
    void distinguishesMissingPlanningSourceFromVersionMismatch() throws Exception {
        preparePlanningLibrary();
        var user = session("specialist");
        mvc.perform(planningRequest(user, POINTS)).andExpect(status().isOk())
                .andExpect(jsonPath("$.reason").value("SOURCE_MISSING"));
        writePlanningSource(SCAN, "[]");
        mvc.perform(planningRequest(user, POINTS)).andExpect(status().isOk())
                .andExpect(jsonPath("$.reason").value("SOURCE_VERSION_MISMATCH"));
        verifyNoInteractions(jdbc);
    }

    @Test
    void reportsUnavailablePlanningZonesWithoutRemovingTheirLimit() throws Exception {
        preparePlanningLibrary();
        var user = session("specialist");
        String tooManyZones = "[" + String.join(",", java.util.Collections.nCopies(151, "{}")) + "]";
        for (String zones : List.of("null", "[]", "{}", tooManyZones)) {
            writePlanningSource("a".repeat(64), zones);
            mvc.perform(planningRequest(user, POINTS)).andExpect(status().isOk())
                    .andExpect(jsonPath("$.status").value("INSUFFICIENT_DATA"))
                    .andExpect(jsonPath("$.reason").value("SOURCE_DATA_UNAVAILABLE"));
        }
        verifyNoInteractions(jdbc);
    }

    @Test
    void doesNotTreatAnUnobservedIntersectionAsVerifiedNoPlanning() throws Exception {
        preparePlanningLibrary();
        writePlanningSource("a".repeat(64), PLANNING_ZONES);
        returnPlanningRow(null, 0);
        mvc.perform(planningRequest(session("specialist"), POINTS))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("INSUFFICIENT_DATA"))
                .andExpect(jsonPath("$.reason").value("NO_OBSERVED_INTERSECTION"))
                .andExpect(jsonPath("$.areaCad2").isEmpty())
                .andExpect(jsonPath("$.parcelAreaCad2").value(16))
                .andExpect(jsonPath("$.sourceId").value("a".repeat(64)));
    }

    @Test
    void retainsCandidateNativeAreaAndSourceWithoutARejectionReason() throws Exception {
        preparePlanningLibrary();
        writePlanningSource("a".repeat(64), PLANNING_ZONES);
        returnPlanningRow("{\"type\":\"Polygon\",\"coordinates\":[[[2,2],[4,2],[4,4],[2,4],[2,2]]]}", 4);
        mvc.perform(planningRequest(session("specialist"), POINTS))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("CANDIDATE"))
                .andExpect(jsonPath("$.reason").isEmpty())
                .andExpect(jsonPath("$.areaCad2").value(4))
                .andExpect(jsonPath("$.sourceId").value("a".repeat(64)))
                .andExpect(jsonPath("$.geometry.type").value("Polygon"));
    }

    @Test
    void distinguishesRejectedGeometryFromAnUnobservedIntersection() throws Exception {
        preparePlanningLibrary();
        writePlanningSource("a".repeat(64), PLANNING_ZONES);
        when(jdbc.query(any(String.class), org.mockito.ArgumentMatchers.<RowMapper<MapLibraryService.SurveyOverlap>>any(),
                any(String.class), any(String.class))).thenReturn(List.of());
        mvc.perform(planningRequest(session("specialist"), POINTS))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("INSUFFICIENT_DATA"))
                .andExpect(jsonPath("$.reason").value("INVALID_GEOMETRY"))
                .andExpect(jsonPath("$.areaCad2").isEmpty());
    }

    @Test
    void suppliesTwoRegisteredAssetsUnderOneGroupAndPreservesLegacyFields() throws Exception {
        prepareAssetLibrary("ZONING_PLANNING", "[" + primaryAsset() + "," + referenceAsset() + "]");
        mvc.perform(get(PATH).session(session("specialist"))).andExpect(status().isOk())
                .andExpect(jsonPath("$.sources.length()").value(1))
                .andExpect(jsonPath("$.sources[0].group").value("ZONING_PLANNING"))
                .andExpect(jsonPath("$.sources[0].revision").value(REVISION))
                .andExpect(jsonPath("$.sources[0].extent[0]").value(0))
                .andExpect(jsonPath("$.sources[0].availableTiles[0]").value("0/0/0"))
                .andExpect(jsonPath("$.sources[0].assets.length()").value(2))
                .andExpect(jsonPath("$.sources[0].assets[0].revision").value(REVISION))
                .andExpect(jsonPath("$.sources[0].assets[0].referenceOnly").value(false))
                .andExpect(jsonPath("$.sources[0].assets[1].revision").value(SOUTH_REVISION))
                .andExpect(jsonPath("$.sources[0].assets[1].referenceOnly").value(true))
                .andExpect(jsonPath("$.sources[0].assets[1].label").value("Nguồn Nam tham chiếu"))
                .andExpect(jsonPath("$.sources[0].assets[1].displayFootprint.coordinates[0][0][0]").value(10))
                .andExpect(jsonPath("$.sources[0].assets[1].availableTiles[0]").value("0/0/0"));
    }

    @Test
    void servesOnlyExactRegisteredAssetRevisionWithPrivateAuthentication() throws Exception {
        prepareAssetLibrary("ZONING_PLANNING", "[" + primaryAsset() + "," + referenceAsset() + "]");
        String primaryTile = PATH + "/tiles/ZONING_PLANNING/" + REVISION + "/0/0/0";
        String southTile = PATH + "/tiles/ZONING_PLANNING/" + SOUTH_REVISION + "/0/0/0";
        mvc.perform(get(southTile)).andExpect(status().isUnauthorized());
        mvc.perform(get(southTile).session(session("admin"))).andExpect(status().isForbidden());
        var user = session("specialist");
        mvc.perform(get(primaryTile).session(user)).andExpect(status().isOk())
                .andExpect(content().bytes(new byte[] {(byte) 137, 80, 78, 71, 1}));
        var result = mvc.perform(get(southTile).session(user)).andExpect(status().isOk())
                .andExpect(content().bytes(new byte[] {(byte) 137, 80, 78, 71, 2}))
                .andExpect(header().string("Cache-Control", "no-cache, private"))
                .andExpect(header().string("X-Content-Type-Options", "nosniff")).andReturn();
        mvc.perform(get(southTile).session(user).header("If-None-Match", result.getResponse().getHeader("ETag")))
                .andExpect(status().isNotModified());
        mvc.perform(get(southTile.replace("ZONING_PLANNING", "GENERAL_PLANNING")).session(user))
                .andExpect(status().isNotFound());
        mvc.perform(get(southTile.replace(SOUTH_REVISION, "v1-" + "d".repeat(64))).session(user))
                .andExpect(status().isNotFound());
        mvc.perform(get(southTile.replace("/0/0/0", "/3/0/0")).session(user))
                .andExpect(status().isNotFound());
        mvc.perform(get(southTile.replace("/0/0/0", "/1/1/1")).session(user))
                .andExpect(status().isNotFound());
        verifyNoInteractions(jdbc);
    }

    @Test
    void rejectsDuplicateGroupsAndAmbiguousOrNonReferenceAssets() throws Exception {
        var user = session("specialist");
        List<String> invalidAssets = List.of("[]", "[" + referenceAsset() + "]",
                "[" + primaryAsset() + "," + primaryAsset() + "]",
                "[" + referenceAsset() + "," + primaryAsset() + "]",
                "[" + primaryAsset().replace("\"maxZoom\":1", "\"maxZoom\":2") + "," + referenceAsset() + "]",
                "[" + primaryAsset() + "," + referenceAsset().replace("\"referenceOnly\":true", "\"referenceOnly\":false") + "]",
                "[" + primaryAsset() + "," + referenceAsset().replace("\"displayFootprint\":{", "\"unusedFootprint\":{") + "]");
        for (String assets : invalidAssets) {
            prepareAssetLibrary("ZONING_PLANNING", assets);
            mvc.perform(get(PATH).session(user)).andExpect(status().isServiceUnavailable());
        }
        prepareAssetLibrary("ZONING_PLANNING", "[" + primaryAsset() + "," + referenceAsset() + "]");
        Path file = root.resolve("catalogue.json");
        var catalogue = json.readTree(Files.readString(file));
        Files.writeString(file, "{\"sources\":[" + catalogue.path("sources").path(0)
                + "," + catalogue.path("sources").path(0) + "],\"scans\":[],\"pilot\":null}");
        mvc.perform(get(PATH).session(user)).andExpect(status().isServiceUnavailable());
        verifyNoInteractions(jdbc);
    }

    @Test
    void rejectsUnclosedFootprintsAndExcessiveAssetCounts() throws Exception {
        var user = session("specialist");
        String openFootprint = referenceAsset().replace("[10,0]]]", "[11,0]]]");
        prepareAssetLibrary("ZONING_PLANNING", "[" + primaryAsset() + "," + openFootprint + "]");
        mvc.perform(get(PATH).session(user)).andExpect(status().isServiceUnavailable());
        String tooMany = "[" + primaryAsset() + "," + String.join(",", java.util.Collections.nCopies(4, referenceAsset())) + "]";
        prepareAssetLibrary("ZONING_PLANNING", tooMany);
        mvc.perform(get(PATH).session(user)).andExpect(status().isServiceUnavailable());
        verifyNoInteractions(jdbc);
    }

    @Test
    void limitsTheTotalNumberOfAssetsAcrossGroups() throws Exception {
        String assets = "[" + primaryAsset() + "," + referenceAsset() + ","
                + referenceAsset().replace(SOUTH_REVISION, "v1-" + "d".repeat(64)) + "]";
        prepareAssetLibrary("ZONING_PLANNING", assets);
        var source = json.readTree(Files.readString(root.resolve("catalogue.json"))).path("sources").path(0);
        var groups = new java.util.ArrayList<String>();
        for (String group : List.of("GENERAL_PLANNING", "ZONING_PLANNING", "LAND_USE_PLANNING")) {
            groups.add(source.toString().replace("ZONING_PLANNING", group));
        }
        Files.writeString(root.resolve("catalogue.json"), "{\"sources\":[" + String.join(",", groups)
                + "],\"scans\":[],\"pilot\":null}");
        mvc.perform(get(PATH).session(session("specialist"))).andExpect(status().isServiceUnavailable());
        verifyNoInteractions(jdbc);
    }

    @Test
    void referenceAssetsDoNotExpandAlignmentOrReplaceThePrimaryAnalysisSource() throws Exception {
        prepareAssetLibrary("GENERAL_PLANNING", "[" + primaryAsset() + "," + referenceAsset() + "]");
        Path catalogueFile = root.resolve("catalogue.json");
        String catalogue = Files.readString(catalogueFile);
        Files.writeString(catalogueFile, catalogue.replace("\"pilot\":null",
                "\"pilot\":{\"groups\":[\"GENERAL_PLANNING\"],\"extent\":[0,0,10,10]}"));
        var user = session("specialist");
        mvc.perform(planningRequest(user, "[[10,0],[14,0],[14,4],[10,4],[10,0]]"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.reason").value("OUTSIDE_ALIGNMENT_AREA"));
        writePlanningSource("c".repeat(64), PLANNING_ZONES);
        mvc.perform(planningRequest(user, POINTS)).andExpect(status().isOk())
                .andExpect(jsonPath("$.reason").value("SOURCE_VERSION_MISMATCH"));
        verifyNoInteractions(jdbc);
    }

    private void prepareAssetLibrary(String group, String assets) throws Exception {
        Files.writeString(root.resolve("catalogue.json"), """
                {"sources":[{"group":"%s","revision":"%s","extent":[0,0,10,10],
                  "span":10,"gridWest":0,"gridNorth":10,"maxZoom":1,"assets":%s}],"scans":[],"pilot":null}
                """.formatted(group, REVISION, assets));
        for (String revision : List.of(REVISION, SOUTH_REVISION)) {
            Path tile = root.resolve(group).resolve(revision).resolve("tiles/0/0/0.png");
            Files.createDirectories(tile.getParent());
            Files.write(tile, new byte[] {(byte) 137, 80, 78, 71, (byte) (revision.equals(REVISION) ? 1 : 2)});
            Files.writeString(root.resolve(group).resolve(revision).resolve("drawing.sqlite"), "fixture");
        }
    }

    private static String primaryAsset() {
        return """
                {"revision":"%s","extent":[0,0,10,10],"span":10,"gridWest":0,"gridNorth":10,"maxZoom":1,
                 "referenceOnly":false,"displayFootprint":null,"label":null}
                """.formatted(REVISION);
    }

    private static String referenceAsset() {
        return """
                {"revision":"%s","extent":[10,0,20,10],"span":10,"gridWest":10,"gridNorth":10,"maxZoom":2,
                 "referenceOnly":true,"label":"Nguồn Nam tham chiếu",
                 "displayFootprint":{"type":"Polygon","coordinates":[[[10,0],[20,0],[20,10],[10,10],[10,0]]]}}
                """.formatted(SOUTH_REVISION);
    }

    @Test
    void returnsRoadEvidenceOutsidePlanningPilotWithoutClaimingCompleteCoverage() throws Exception {
        preparePlanningLibrary("{\"groups\":[\"GENERAL_PLANNING\"],\"extent\":[5,5,10,10]}");
        writeRoadSurvey("a".repeat(64), "");
        mockRoadRow(4.0, false);
        mvc.perform(planningRequest(session("specialist"), POINTS)).andExpect(status().isOk())
                .andExpect(jsonPath("$.reason").value("OUTSIDE_ALIGNMENT_AREA"))
                .andExpect(jsonPath("$.road.areaCad2").value(4.0))
                .andExpect(jsonPath("$.road.ratioPercent").value(25.0))
                .andExpect(jsonPath("$.road.complete").value(false))
                .andExpect(jsonPath("$.road.sourceId").value("a".repeat(64)));
    }

    @Test
    void withholdsRoadResultForMismatchedSource() throws Exception {
        preparePlanningLibrary("{\"groups\":[\"GENERAL_PLANNING\"],\"extent\":[5,5,10,10]}");
        writeRoadSurvey("b".repeat(64), "");
        mvc.perform(planningRequest(session("specialist"), POINTS)).andExpect(status().isOk())
                .andExpect(jsonPath("$.road").doesNotExist());
        verifyNoInteractions(jdbc);
    }

    @Test
    void onlyReturnsZeroRoadAreaWhenCoverageIncludesTheParcel() throws Exception {
        preparePlanningLibrary("{\"groups\":[\"GENERAL_PLANNING\"],\"extent\":[5,5,10,10]}");
        writeRoadSurvey("a".repeat(64), "");
        mockRoadRow(0.0, false);
        mvc.perform(planningRequest(session("specialist"), POINTS)).andExpect(status().isOk())
                .andExpect(jsonPath("$.road").doesNotExist());

        writeRoadSurvey("a".repeat(64),
                """
                ,"coverageReference":"review fixture","coverageWkt":"POLYGON((0 0,10 0,10 10,0 10,0 0))"
                """);
        mockRoadRow(0.0, true);
        mvc.perform(planningRequest(session("specialist"), POINTS)).andExpect(status().isOk())
                .andExpect(jsonPath("$.road.areaCad2").value(0.0))
                .andExpect(jsonPath("$.road.ratioPercent").value(0.0))
                .andExpect(jsonPath("$.road.complete").value(true));
    }

    private void writeRoadSurvey(String source, String coverage) throws Exception {
        Files.writeString(root.resolve("planning-road-GENERAL_PLANNING.json"), """
                {"group":"GENERAL_PLANNING","coordinateSpace":"CAD_NATIVE_SURVEY_ONLY",
                 "sourceSha256":"%s","cadSha256":"%s","reference":"phantom road HATCH",
                 "extent":[0,0,10,10],"zones":[{"handle":"D1","wkt":"POLYGON((2 2,4 2,4 4,2 4,2 2))"}]%s}
                """.formatted(source, "a".repeat(64), coverage));
    }

    private void mockRoadRow(double area, boolean complete) throws Exception {
        ResultSet row = mock(ResultSet.class);
        when(row.getDouble(1)).thenReturn(area);
        when(row.getDouble(2)).thenReturn(area / 16 * 100);
        when(row.getBoolean(3)).thenReturn(complete);
        doReturn(null).when(row).getArray(4);
        when(jdbc.query(eq(MapLibraryService.ROAD_OVERLAP_SQL),
                org.mockito.ArgumentMatchers.<RowMapper<MapLibraryService.RoadOverlap>>any(),
                any(String.class), org.mockito.ArgumentMatchers.<String>nullable(String.class), any(String.class)))
                .thenAnswer(invocation -> {
                    RowMapper<MapLibraryService.RoadOverlap> mapper = invocation.getArgument(1);
                    return java.util.Collections.singletonList(mapper.mapRow(row, 0));
                });
    }

    private void preparePlanningLibrary() throws Exception {
        preparePlanningLibrary("{\"groups\":[\"GENERAL_PLANNING\"],\"extent\":[0,0,10,10]}");
    }

    private void preparePlanningLibrary(String pilot) throws Exception {
        Files.writeString(root.resolve("catalogue.json"), """
                {"sources":[{"group":"CADASTRAL_2014","revision":"%s","extent":[0,0,10,10],
                "span":10,"gridWest":0,"gridNorth":10,"maxZoom":1},
                {"group":"GENERAL_PLANNING","revision":"%s","extent":[0,0,10,10],
                "span":10,"gridWest":0,"gridNorth":10,"maxZoom":1}],"scans":[],"pilot":%s}
                """.formatted(REVISION, REVISION, pilot));
    }

    private void writePlanningSource(String sha256, String zones) throws Exception {
        Files.writeString(root.resolve("planning-GENERAL_PLANNING.json"), """
                {"source":{"sha256":"%s"},"crs":"NOT_ASSIGNED_BY_IMPORTER",
                 "coverage":"NOT_ESTABLISHED","zones":%s}
                """.formatted(sha256, zones));
    }

    private MockHttpServletRequestBuilder planningRequest(MockHttpSession user, String points) throws Exception {
        var request = mvc.perform(get(PATH).session(user)).andReturn().getRequest();
        var token = (CsrfToken) request.getAttribute(CsrfToken.class.getName());
        return post(PATH + "/survey/intersection").session(user).header(token.getHeaderName(), token.getToken())
                .contentType("application/json").content("{\"group\":\"GENERAL_PLANNING\",\"points\":" + points + "}");
    }

    private void returnPlanningRow(String geometry, double area) throws Exception {
        ResultSet row = mock(ResultSet.class);
        when(row.getString(1)).thenReturn(geometry);
        when(row.getDouble(2)).thenReturn(area);
        when(row.getDouble(4)).thenReturn(16.0);
        when(row.getString(8)).thenReturn("[]");
        when(jdbc.query(any(String.class), org.mockito.ArgumentMatchers.<RowMapper<MapLibraryService.SurveyOverlap>>any(),
                any(String.class), any(String.class))).thenAnswer(invocation -> {
                    RowMapper<MapLibraryService.SurveyOverlap> mapper = invocation.getArgument(1);
                    return List.of(mapper.mapRow(row, 0));
                });
    }

    private static MockHttpSession session(String principal) {
        var session = new MockHttpSession();
        var token = UsernamePasswordAuthenticationToken.authenticated(principal, null, List.of());
        session.setAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY,
                new SecurityContextImpl(token));
        return session;
    }
}

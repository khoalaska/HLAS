package com.hlas.appraisal;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;

import javax.sql.DataSource;

import com.hlas.auth.AuthService;
import com.hlas.config.SecurityConfiguration;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.core.io.ClassPathResource;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextImpl;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.transaction.annotation.EnableTransactionManagement;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.ObjectMapper;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.when;
import static org.springframework.http.HttpStatus.FORBIDDEN;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest(PlanningAnalysisController.class)
@Import({SecurityConfiguration.class, CoreCsrfTestController.class, PlanningAnalysisService.class,
        PlanningAnalysisRepository.class, PlanningAnalysisEndpointTest.PostgisConfig.class})
@EnabledIfEnvironmentVariable(named = "HLAS_CORE04_TEST_URL", matches = "jdbc:postgresql://127\\.0\\.0\\.1:[0-9]+/hlas_data02_test")
@Transactional
class PlanningAnalysisEndpointTest {
    private static final UUID OWNER = UUID.fromString("d0200000-0000-0000-0000-000000000001");
    private static final String GENERAL = "d0200000-0000-0000-0000-000000000201";
    private static final String ZONING = "d0200000-0000-0000-0000-000000000202";
    private static final String LAND = "d0200000-0000-0000-0000-000000000203";
    private static final String DRAFT = "d0200000-0000-0000-0000-000000000204";

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired JdbcClient jdbc;
    @MockitoBean AuthService auth;

    @BeforeEach
    void authenticateSpecialist() {
        when(auth.requireAppraisalSpecialist("fixture-session")).thenReturn(OWNER);
    }

    @Test
    void protectsEndpointAndCaseWithExistingSecurity() throws Exception {
        var fixture = fixture("MAIN");
        var anonymous = new MockHttpSession();
        mvc.perform(post(path(fixture)).session(anonymous).header("X-CSRF-TOKEN", csrf(anonymous))
                .contentType(MediaType.APPLICATION_JSON).content(payload(fixture, "{}")))
                .andExpect(status().isUnauthorized());
        mvc.perform(post(path(fixture)).session(session()).contentType(MediaType.APPLICATION_JSON)
                .content(payload(fixture, "{}"))).andExpect(status().isForbidden());

        when(auth.requireAppraisalSpecialist("fixture-session")).thenThrow(new ResponseStatusException(FORBIDDEN));
        request(fixture, "{}").andExpect(status().isForbidden());
        doReturn(new UUID(0, 1)).when(auth).requireAppraisalSpecialist("fixture-session");
        request(fixture, "{}").andExpect(status().isNotFound());
    }

    @Test
    void rejectsStaleRevisionOrChangedInput() throws Exception {
        var fixture = fixture("MAIN");
        request(new Fixture(fixture.id(), fixture.revision() + 1, fixture.inputId()), "{}")
                .andExpect(status().isConflict());
        request(new Fixture(fixture.id(), fixture.revision(), null), "{}").andExpect(status().isConflict());
    }

    @Test
    void returnsPartialFullAndHoleAreasWithAllEvidence() throws Exception {
        request(fixture("MAIN"), """
                {"GENERAL_PLANNING":"%s","ZONING_PLANNING":"%s","LAND_USE_PLANNING":"%s"}
                """.formatted(GENERAL, ZONING, LAND))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.planningResults.GENERAL_PLANNING.items[0].intersectionAreaM2").value(25))
                .andExpect(jsonPath("$.planningResults.GENERAL_PLANNING.items[0].intersectionPercent").value(25))
                .andExpect(jsonPath("$.planningResults.GENERAL_PLANNING.items[0].evidence.length()").value(2))
                .andExpect(jsonPath("$.planningResults.GENERAL_PLANNING.items[0].evidence[0].position.datasetVersionId").value(GENERAL))
                .andExpect(jsonPath("$.planningResults.ZONING_PLANNING.items[0].intersectionAreaM2").value(100))
                .andExpect(jsonPath("$.planningResults.LAND_USE_PLANNING.items[0].intersectionAreaM2").value(64))
                .andExpect(jsonPath("$.mapPositions.length()").value(4))
                .andExpect(jsonPath("$.mapPositions[0].cadSource.entityHandles.length()").value(1));
    }

    @Test
    void distinguishesEmptyTouchesAndOverlappingCodes() throws Exception {
        request(fixture("NO-HIT"), land(LAND)).andExpect(status().isOk())
                .andExpect(jsonPath("$.planningResults.GENERAL_PLANNING").doesNotExist())
                .andExpect(jsonPath("$.planningResults.LAND_USE_PLANNING.status").value("ANALYZED"))
                .andExpect(jsonPath("$.planningResults.LAND_USE_PLANNING.items").isEmpty());
        request(fixture("TOUCH"), land(LAND)).andExpect(status().isOk())
                .andExpect(jsonPath("$.planningResults.LAND_USE_PLANNING.items[0].intersectionAreaM2").value(0))
                .andExpect(jsonPath("$.planningResults.LAND_USE_PLANNING.items[0].intersectionPercent").value(0));
        request(fixture("OVERLAP"), land(LAND)).andExpect(status().isOk())
                .andExpect(jsonPath("$.planningResults.LAND_USE_PLANNING.items[0].intersectionAreaM2").value(70))
                .andExpect(jsonPath("$.planningResults.LAND_USE_PLANNING.items[1].intersectionAreaM2").value(60))
                .andExpect(jsonPath("$.warnings[0].overlapAreaM2").value(30));
    }

    @Test
    void requiresPublishedMatchingSourceWithApprovedFootprintAndLiveEvidence() throws Exception {
        insufficient(fixture("OUTSIDE"), land(LAND));
        insufficient(fixture("PARTLY-COVERED"), land(LAND));
        insufficient(fixture("MAIN"), land(DRAFT));
        insufficient(fixture("MAIN"), land(GENERAL));
        insufficient(fixture("MAIN"), "{\"LAND_USE_PLANNING\":null}");
        jdbc.sql("""
                UPDATE hlas.source_files SET document_status = 'REVOKED'
                WHERE id IN (SELECT source_file_id FROM hlas.dataset_sources WHERE dataset_version_id = :version)
                """).param("version", UUID.fromString(LAND)).update();
        insufficient(fixture("MAIN"), land(LAND));
    }

    @Test
    void reportsMissingInput() throws Exception {
        var fixture = fixture("MAIN");
        jdbc.sql("UPDATE hlas.appraisal_cases SET current_input_id = NULL WHERE id = :id").param("id", fixture.id()).update();
        insufficient(new Fixture(fixture.id(), fixture.revision(), null), land(LAND));
    }

    @ParameterizedTest
    @ValueSource(strings = {"POLYGON EMPTY", "POLYGON((500000 2310000,500010 2310010,500010 2310000,500000 2310010,500000 2310000))"})
    void rejectsInvalidStoredPolygons(String wkt) {
        assertThrows(DataIntegrityViolationException.class, () -> jdbc.sql("""
                INSERT INTO hlas.case_inputs (case_id, version, dataset_version_id, srid, axis_order,
                   original_points, source_geometry, display_geometry, created_by)
                SELECT case_id, 2, dataset_version_id, srid, axis_order, original_points,
                       public.ST_GeomFromText(:wkt, srid), display_geometry, created_by
                FROM hlas.case_inputs WHERE id = :id
                """).param("wkt", wkt).param("id", fixture("MAIN").inputId()).update());
    }

    @Test
    void refusesToMeasureStoredCoordinatesInAnUnapprovedCrs() throws Exception {
        var fixture = fixture("MAIN");
        UUID sridVersion = publishGeneralCopy(4326, false);

        UUID input = jdbc.sql("""
                INSERT INTO hlas.case_inputs (case_id, version, dataset_version_id, srid, axis_order,
                   original_points, source_geometry, display_geometry, created_by)
                SELECT case_id, 2, :version, 4326, 'LONGITUDE_LATITUDE',
                       '[[105,20],[105.1,20],[105,20.1]]'::jsonb, display_geometry, display_geometry, created_by
                FROM hlas.case_inputs WHERE id = :id RETURNING id
                """).param("version", sridVersion).param("id", fixture.inputId()).query(UUID.class).single();
        jdbc.sql("UPDATE hlas.appraisal_cases SET current_input_id = :input WHERE id = :id")
                .param("input", input).param("id", fixture.id()).update();
        insufficient(new Fixture(fixture.id(), fixture.revision(), input), land(LAND));
    }

    @Test
    void reportsInsufficientDataForMalformedCoverageCoordinates() throws Exception {
        UUID invalidVersion = publishGeneralCopy(32648, true);
        request(fixture("MAIN"), "{\"GENERAL_PLANNING\":\"" + invalidVersion + "\"}")
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.planningResults.GENERAL_PLANNING.status").value("INSUFFICIENT_DATA"));
    }

    private UUID publishGeneralCopy(int srid, boolean malformedCoverage) {
        UUID id = UUID.randomUUID();
        UUID parent = UUID.fromString(GENERAL);
        jdbc.sql("""
                INSERT INTO hlas.dataset_versions (id, dataset_id, version_number, parent_version_id,
                    source_crs, srid, crs_verified_by, crs_verified_at, area_calculation_approved, quality_metadata, created_by)
                SELECT :id, dataset_id, 2, dataset_versions.id, 'EPSG:' || CAST(:srid AS text), :srid,
                    :actor, now(), :malformed,
                    CASE WHEN :malformed THEN jsonb_set(quality_metadata,
                        '{planning_coverage,geometry,coordinates,0,1,0}', '"bad-coordinate"'::jsonb)
                    ELSE '{}'::jsonb END, :actor
                FROM hlas.dataset_versions WHERE id = :parent
                """).param("id", id).param("srid", srid).param("actor", OWNER).param("malformed", malformedCoverage)
                .param("parent", parent).update();
        jdbc.sql("""
                INSERT INTO hlas.dataset_sources (dataset_version_id, source_file_id, source_role)
                SELECT :id, source_file_id, source_role
                FROM hlas.dataset_sources WHERE dataset_version_id = :parent
                """).param("id", id).param("parent", parent).update();
        jdbc.sql("""
                INSERT INTO hlas.planning_zones (dataset_version_id, zone_code, zone_name, land_use_code, srid,
                    geometry, source_region_id)
                SELECT :id, zone_code, zone_name, land_use_code, :srid, public.ST_Transform(geometry, :srid), source_region_id
                FROM hlas.planning_zones WHERE dataset_version_id = :parent
                """).param("id", id).param("srid", srid).param("parent", parent).update();
        jdbc.sql("UPDATE hlas.dataset_versions SET status = 'VALIDATED' WHERE id = :id").param("id", id).update();
        jdbc.sql("UPDATE hlas.dataset_versions SET status = 'PUBLISHED', published_by = :actor, published_at = now() WHERE id = :id")
                .param("id", id).param("actor", OWNER).update();
        return id;
    }

    private void insufficient(Fixture fixture, String versions) throws Exception {
        request(fixture, versions).andExpect(status().isOk())
                .andExpect(jsonPath("$.planningResults.LAND_USE_PLANNING.status").value("INSUFFICIENT_DATA"))
                .andExpect(jsonPath("$.planningResults.LAND_USE_PLANNING.items").doesNotExist());
    }

    private Fixture fixture(String suffix) {
        return jdbc.sql("SELECT id, revision, current_input_id FROM hlas.appraisal_cases WHERE code = :code")
                .param("code", "CORE04-" + suffix).query((row, index) ->
                        new Fixture(row.getObject(1, UUID.class), row.getLong(2), row.getObject(3, UUID.class))).single();
    }

    private ResultActions request(Fixture fixture, String versions) throws Exception {
        var session = session();
        return mvc.perform(post(path(fixture)).session(session).header("X-CSRF-TOKEN", csrf(session))
                .contentType(MediaType.APPLICATION_JSON).content(payload(fixture, versions)));
    }

    private MockHttpSession session() {
        var session = new MockHttpSession();
        var token = UsernamePasswordAuthenticationToken.authenticated("fixture-session", null, List.of());
        session.setAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY, new SecurityContextImpl(token));
        return session;
    }

    private String csrf(MockHttpSession session) throws Exception {
        var result = mvc.perform(get("/api/auth/csrf").session(session)).andExpect(status().isOk()).andReturn();
        return json.readTree(result.getResponse().getContentAsString()).path("token").asText();
    }

    private static String path(Fixture fixture) {
        return "/api/appraisal/cases/" + fixture.id() + "/planning-analysis";
    }

    private static String payload(Fixture fixture, String versions) {
        String input = fixture.inputId() == null ? "null" : "\"" + fixture.inputId() + "\"";
        return "{\"revision\":" + fixture.revision() + ",\"inputId\":" + input + ",\"versions\":" + versions + "}";
    }

    private static String land(String version) { return "{\"LAND_USE_PLANNING\":\"" + version + "\"}"; }
    private record Fixture(UUID id, long revision, UUID inputId) {}

    @TestConfiguration
    @EnableTransactionManagement
    static class PostgisConfig {
        @Bean
        DataSource planningTestDataSource() throws Exception {
            String url = System.getenv("HLAS_CORE04_TEST_URL");
            if (url == null || !url.matches("jdbc:postgresql://127\\.0\\.0\\.1:[0-9]+/hlas_data02_test")) {
                throw new IllegalStateException("Cần database PostGIS thử nghiệm trên loopback.");
            }
            var source = new DriverManagerDataSource(url, System.getenv("HLAS_CORE04_TEST_USER"),
                    System.getenv("HLAS_CORE04_TEST_PASSWORD"));
            var jdbc = JdbcClient.create(source);
            if (!"hlas_data02_test".equals(jdbc.sql("SELECT current_database()").query(String.class).single())) {
                throw new IllegalStateException("Sai database thử nghiệm.");
            }
            Flyway.configure().dataSource(source).schemas("hlas").defaultSchema("hlas").createSchemas(false).load().migrate();
            try (var stream = new ClassPathResource("db/core04_planning_fixture.sql").getInputStream();
                 var connection = source.getConnection(); var statement = connection.createStatement()) {
                statement.execute(new String(stream.readAllBytes(), StandardCharsets.UTF_8));
            }
            return source;
        }

        @Bean
        JdbcClient planningTestJdbc(DataSource source) { return JdbcClient.create(source); }

        @Bean
        DataSourceTransactionManager transactionManager(DataSource source) { return new DataSourceTransactionManager(source); }
    }
}

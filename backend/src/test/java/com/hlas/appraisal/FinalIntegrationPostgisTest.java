package com.hlas.appraisal;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.sql.DriverManager;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import tools.jackson.databind.json.JsonMapper;

import static com.hlas.appraisal.PlanningAnalysisDtos.Group.GENERAL_PLANNING;
import static org.assertj.core.api.Assertions.assertThat;

@EnabledIfEnvironmentVariable(named = "HLAS_FINAL_TEST_URL",
        matches = "jdbc:postgresql://127\\.0\\.0\\.1:[0-9]+/hlas_final_integration_test")
class FinalIntegrationPostgisTest {
    private record DraftInput(UUID version, String ewkt) {}

    @Test
    void planningGeometryAndReviewSchemaWorkOnIsolatedPostgis() throws Exception {
        String url = System.getenv("HLAS_FINAL_TEST_URL");
        try (var connection = DriverManager.getConnection(url, System.getenv("HLAS_FINAL_TEST_USER"),
                System.getenv("HLAS_FINAL_TEST_PASSWORD"))) {
            var jdbc = JdbcClient.create(new SingleConnectionDataSource(connection, true));
            assertThat(jdbc.sql("SELECT current_database()").query(String.class).single())
                    .isEqualTo("hlas_final_integration_test");
            assertThat(jdbc.sql("""
                    SELECT count(*) FROM hlas.flyway_schema_history WHERE version = '9' AND success
                    """).query(Integer.class).single()).isEqualTo(1);

            connection.setAutoCommit(false);
            try {
                try (var stream = new ClassPathResource("db/core04_planning_fixture.sql").getInputStream();
                     var statement = connection.createStatement()) {
                    String fixture = new String(stream.readAllBytes(), StandardCharsets.UTF_8).replace("\r\n", "\n");
                    int from = fixture.indexOf("DO $fixture$");
                    int until = fixture.lastIndexOf("COMMIT;");
                    statement.execute(fixture.substring(from, until)
                            .replace("hlas_data02_test", "hlas_final_integration_test")
                            .replace("RETURNING id INTO dataset_id;",
                                    "ON CONFLICT (code) DO UPDATE SET name = hlas.datasets.name RETURNING id INTO dataset_id;")
                            .replace("id, dataset_id, version_number, source_crs, srid,",
                                    "id, dataset_id, version_number, parent_version_id, source_crs, srid,")
                            .replace("version_ids[group_index], dataset_id, 1, 'EPSG:32648'",
                                    """
                                    version_ids[group_index], dataset_id,
                                    coalesce((SELECT max(version_number) FROM hlas.dataset_versions
                                              WHERE dataset_versions.dataset_id = dataset_id), 0) + 1,
                                    (SELECT id FROM hlas.dataset_versions WHERE dataset_versions.dataset_id = dataset_id
                                     ORDER BY version_number DESC LIMIT 1), 'EPSG:32648'
                                    """.stripTrailing())
                            .replace("VALUES (draft_version, dataset_id, 2, version_ids[group_index], fixture_actor);",
                                    """
                                    SELECT draft_version, version.dataset_id, version.version_number + 1, version.id, fixture_actor
                                    FROM hlas.dataset_versions version WHERE version.id = version_ids[group_index];
                                    """.stripTrailing())
                            .replace("WHERE dataset_versions.dataset_id = dataset_id",
                                    "WHERE dataset_versions.dataset_id = (SELECT id FROM hlas.datasets WHERE code = group_codes[group_index])"));
                }
                UUID input = jdbc.sql("SELECT current_input_id FROM hlas.appraisal_cases WHERE code = 'CORE04-MAIN'")
                        .query(UUID.class).single();
                var repository = new PlanningAnalysisRepository(jdbc, JsonMapper.builder().build());
                var result = repository.analyze(input, GENERAL_PLANNING,
                        UUID.fromString("d0200000-0000-0000-0000-000000000201")).orElseThrow();

                assertThat(result.items()).hasSize(1);
                assertThat(result.items().getFirst().intersectionAreaM2()).isEqualByComparingTo(new BigDecimal("25"));
                assertThat(result.items().getFirst().evidence()).hasSize(2);
                assertThat(result.mapPositions()).hasSize(2);

                var draft = jdbc.sql("""
                        SELECT dataset_version_id, public.ST_AsEWKT(source_geometry) FROM hlas.case_inputs WHERE id=:id
                        """).param("id", input).query((row, index) ->
                        new DraftInput(row.getObject(1, UUID.class), row.getString(2))).single();
                var draftResult = repository.analyzeWorking(draft.version(), draft.ewkt(), GENERAL_PLANNING,
                        UUID.fromString("d0200000-0000-0000-0000-000000000201")).orElseThrow();
                assertThat(draftResult).isEqualTo(result);
            } finally {
                connection.rollback();
            }
        }
    }
}

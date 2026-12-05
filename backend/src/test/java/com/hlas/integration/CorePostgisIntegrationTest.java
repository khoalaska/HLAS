package com.hlas.integration;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.Objects;
import java.util.regex.Pattern;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

@EnabledIfEnvironmentVariable(named = "HLAS_CORE01_TEST_JDBC_URL", matches = ".+")
class CorePostgisIntegrationTest {
    private static final Pattern TEST_URL =
            Pattern.compile("jdbc:postgresql://127\\.0\\.0\\.1:[0-9]{1,5}/(hlas_core01(?:_upgrade)?_test)");
    private static final String CASE_INPUT = """
            INSERT INTO hlas.case_inputs
                (id, case_id, version, dataset_version_id, srid, axis_order, original_points, source_geometry,
                 display_geometry, source_document_id, source_file_id, source_region_id, created_by)
            VALUES ('09000000-0000-0000-0000-000000000001', '%s', 1,
                    '20000000-0000-0000-0000-000000000002', 4326, 'LONGITUDE_LATITUDE',
                    '[[105,21],[105.001,21],[105.001,21.001],[105,21.001]]',
                    public.ST_GeomFromText('POLYGON((105 21,105.001 21,105.001 21.001,105 21.001,105 21))', 4326),
                    public.ST_GeomFromText('POLYGON((105 21,105.001 21,105.001 21.001,105 21.001,105 21))', 4326),
                    '05000000-0000-0000-0000-000000000001', '02000000-0000-0000-0000-000000000005',
                    '%s', '01000000-0000-0000-0000-000000000001')
            """;
    private static final String CASE_A = "04000000-0000-0000-0000-000000000001";
    private static final String CASE_B = "04000000-0000-0000-0000-000000000002";
    private static final String CASE_REGION = "03000000-0000-0000-0000-000000000005";
    private static final String BASE_REGION = "03000000-0000-0000-0000-000000000001";

    @Test
    void preservesPublicationEvidenceAndScopeConstraintsOnPostgis() throws SQLException, IOException {
        String url = System.getenv("HLAS_CORE01_TEST_JDBC_URL");
        var target = TEST_URL.matcher(url);
        if (!target.matches()) {
            throw new IllegalArgumentException("URL kiểm thử phải trỏ tới database CORE-01 loopback.");
        }

        try (Connection connection = DriverManager.getConnection(url, System.getenv("HLAS_CORE01_TEST_USERNAME"),
                System.getenv("HLAS_CORE01_TEST_PASSWORD"))) {
            assertEquals(target.group(1), scalar(connection, "SELECT current_database()"));
            assertEquals("7", scalar(connection, """
                    SELECT version FROM hlas.flyway_schema_history
                    WHERE version IS NOT NULL AND success ORDER BY installed_rank DESC LIMIT 1
                    """));
            connection.setAutoCommit(false);
            try {
                execute(connection, "SET LOCAL statement_timeout = '30s'");
                execute(connection, "SET LOCAL lock_timeout = '5s'");
                try (var fixture = Objects.requireNonNull(getClass().getResourceAsStream("/db/core01_fixture.sql"))) {
                    execute(connection, new String(fixture.readAllBytes(), StandardCharsets.UTF_8));
                }
                assertEquals("5", scalar(connection, """
                        SELECT count(*) FROM hlas.dataset_versions WHERE status = 'PUBLISHED'
                          AND id::text LIKE '20000000-0000-0000-0000-%'
                        """));
                assertEquals("1", scalar(connection, """
                        SELECT count(*) FROM hlas.current_verified_parcel_attributes
                        WHERE id = '07000000-0000-0000-0000-000000000001'
                        """));

                // Ràng buộc khóa ghép chặn tệp hồ sơ khác và vùng nằm sai tệp.
                rejected(connection, "23503", CASE_INPUT.formatted(CASE_B, CASE_REGION));
                rejected(connection, "23503", CASE_INPUT.formatted(CASE_A, BASE_REGION));
                execute(connection, CASE_INPUT.formatted(CASE_A, CASE_REGION));
                rejected(connection, "23503", """
                        UPDATE hlas.appraisal_cases SET current_input_id = '09000000-0000-0000-0000-000000000001'
                        WHERE id = '04000000-0000-0000-0000-000000000002'
                        """);
                rejected(connection, "23514", """
                        UPDATE hlas.case_inputs SET version = 2 WHERE id = '09000000-0000-0000-0000-000000000001'
                        """);
                rejected(connection, "23514", """
                        UPDATE hlas.appraisal_cases SET status = 'COMPLETED'
                        WHERE id = '04000000-0000-0000-0000-000000000001'
                        """);
                execute(connection, """
                        UPDATE hlas.source_files SET document_status = 'REVOKED'
                        WHERE id IN ('02000000-0000-0000-0000-000000000001', '02000000-0000-0000-0000-000000000004')
                        """);
                assertEquals("0", scalar(connection, """
                        SELECT count(*) FROM hlas.current_verified_parcel_attributes
                        WHERE id = '07000000-0000-0000-0000-000000000001'
                        """));
            } finally {
                connection.rollback();
            }
        }
    }

    private static void rejected(Connection connection, String sqlState, String sql) throws SQLException {
        var savepoint = connection.setSavepoint();
        try {
            SQLException error = assertThrows(SQLException.class, () -> execute(connection, sql));
            assertEquals(sqlState, error.getSQLState());
        } finally {
            connection.rollback(savepoint);
            connection.releaseSavepoint(savepoint);
        }
    }

    private static void execute(Connection connection, String sql) throws SQLException {
        try (var statement = connection.createStatement()) {
            statement.execute(sql);
        }
    }

    private static String scalar(Connection connection, String sql) throws SQLException {
        try (var statement = connection.createStatement(); var rows = statement.executeQuery(sql)) {
            if (!rows.next()) {
                throw new SQLException("Truy vấn kiểm thử không có kết quả.");
            }
            return rows.getString(1);
        }
    }
}

package com.hlas.health;

import java.sql.SQLException;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

@Service
public class HealthService {

    private static final Logger LOGGER = LoggerFactory.getLogger(HealthService.class);
    private static final String DATABASE_PROBE = "SELECT 1";
    private static final String POSTGIS_PROBE = "SELECT public.postgis_lib_version()";

    private final JdbcTemplate jdbcTemplate;

    public HealthService(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    public HealthReport checkHealth() {
        if (!isDatabaseAvailable()) {
            return new HealthReport(Status.UP, Status.DOWN, Status.NOT_CHECKED);
        }

        Status postgisStatus = Status.DOWN;
        if (isPostgisAvailable()) {
            postgisStatus = Status.UP;
        }
        return new HealthReport(Status.UP, Status.UP, postgisStatus);
    }

    private boolean isDatabaseAvailable() {
        try {
            Integer result = jdbcTemplate.queryForObject(DATABASE_PROBE, Integer.class);
            return Integer.valueOf(1).equals(result);
        } catch (DataAccessException exception) {
            logProbeFailure("PostgreSQL", exception);
            return false;
        }
    }

    private boolean isPostgisAvailable() {
        try {
            // Dùng schema chứa extension để kiểm tra đúng hàm PostGIS.
            String version = jdbcTemplate.queryForObject(POSTGIS_PROBE, String.class);
            return version != null && !version.isBlank();
        } catch (DataAccessException exception) {
            logProbeFailure("PostGIS", exception);
            return false;
        }
    }

    private void logProbeFailure(String component, DataAccessException exception) {
        // Ghi mã lỗi để chẩn đoán mà không đưa nội dung lỗi JDBC vào log.
        Throwable cause = exception.getMostSpecificCause();
        if (cause instanceof SQLException sqlException) {
            LOGGER.warn("Kiểm tra {} thất bại. SQLSTATE: {}.", component, sqlException.getSQLState());
        } else {
            LOGGER.warn("Kiểm tra {} thất bại. Loại lỗi: {}.", component, cause.getClass().getSimpleName());
        }
    }

    public record HealthReport(Status backend, Status database, Status postgis) {
    }

    public enum Status {
        UP,
        DOWN,
        NOT_CHECKED
    }
}

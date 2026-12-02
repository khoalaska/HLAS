package com.hlas.health;

import java.sql.SQLException;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.jdbc.BadSqlGrammarException;
import org.springframework.jdbc.CannotGetJdbcConnectionException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.json.JsonCompareMode;
import org.springframework.test.web.servlet.MockMvc;

import com.hlas.config.SecurityConfiguration;

import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.head;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest(HealthController.class)
@Import({HealthService.class, SecurityConfiguration.class})
class HealthEndpointTest {

    @Autowired
    private MockMvc mockMvc;

    @MockitoBean
    private JdbcTemplate jdbcTemplate;

    @Test
    void returnsBothDatabaseChecksUpWhenAvailable() throws Exception {
        when(jdbcTemplate.queryForObject("SELECT 1", Integer.class)).thenReturn(1);
        when(jdbcTemplate.queryForObject("SELECT public.postgis_lib_version()", String.class))
                .thenReturn("3.6.2");

        mockMvc.perform(get("/api/health"))
                .andExpect(status().isOk())
                .andExpect(content().json("""
                        {"backend":"UP","database":"UP","postgis":"UP"}
                        """, JsonCompareMode.STRICT));
    }

    @Test
    void returnsUnavailableWhenPostgisIsDownEvenIfPostgresqlResponds() throws Exception {
        when(jdbcTemplate.queryForObject("SELECT 1", Integer.class)).thenReturn(1);
        SQLException cause = new SQLException("Chi tiết lỗi giả lập", "42883");
        when(jdbcTemplate.queryForObject("SELECT public.postgis_lib_version()", String.class))
                .thenThrow(new BadSqlGrammarException("Kiểm tra PostGIS", "SELECT public.postgis_lib_version()", cause));

        mockMvc.perform(get("/api/health"))
                .andExpect(status().isServiceUnavailable())
                .andExpect(content().json("""
                        {"backend":"UP","database":"UP","postgis":"DOWN"}
                        """, JsonCompareMode.STRICT));
    }

    @Test
    void returnsUnavailableAndSkipsPostgisWhenPostgresqlCannotBeReached() throws Exception {
        when(jdbcTemplate.queryForObject("SELECT 1", Integer.class))
                .thenThrow(new CannotGetJdbcConnectionException("Chi tiết kết nối giả lập"));

        mockMvc.perform(get("/api/health"))
                .andExpect(status().isServiceUnavailable())
                .andExpect(content().json("""
                        {"backend":"UP","database":"DOWN","postgis":"NOT_CHECKED"}
                        """, JsonCompareMode.STRICT));
        verify(jdbcTemplate, never()).queryForObject("SELECT public.postgis_lib_version()", String.class);
    }

    @Test
    void deniesOtherApiPaths() throws Exception {
        mockMvc.perform(get("/api/internal"))
                .andExpect(status().isForbidden());
        verifyNoInteractions(jdbcTemplate);
    }

    @Test
    void deniesHeadOnHealthEndpoint() throws Exception {
        mockMvc.perform(head("/api/health"))
                .andExpect(status().isForbidden());
        verifyNoInteractions(jdbcTemplate);
    }
}

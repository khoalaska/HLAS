package com.hlas.health;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import com.hlas.health.HealthService.HealthReport;
import com.hlas.health.HealthService.Status;

@RestController
public class HealthController {

    private final HealthService healthService;

    public HealthController(HealthService healthService) {
        this.healthService = healthService;
    }

    @GetMapping("/api/health")
    public ResponseEntity<HealthReport> getHealth() {
        HealthReport report = healthService.checkHealth();
        if (report.database() == Status.UP && report.postgis() == Status.UP) {
            return ResponseEntity.ok(report);
        }
        return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).body(report);
    }
}

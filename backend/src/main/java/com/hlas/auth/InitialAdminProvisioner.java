package com.hlas.auth;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;

@Component
class InitialAdminProvisioner implements ApplicationRunner {
    private final AuthService auth;
    private final Environment environment;

    InitialAdminProvisioner(AuthService auth, Environment environment) {
        this.auth = auth;
        this.environment = environment;
    }

    @Override
    public void run(ApplicationArguments arguments) {
        String username = environment.getProperty("HLAS_INITIAL_ADMIN_USERNAME");
        String password = environment.getProperty("HLAS_INITIAL_ADMIN_PASSWORD");
        if (username == null && password == null) {
            return;
        }
        if (username == null || password == null) {
            throw new IllegalStateException("Configure both initial Admin environment variables.");
        }
        auth.provisionFirstAdmin(username, password);
    }
}

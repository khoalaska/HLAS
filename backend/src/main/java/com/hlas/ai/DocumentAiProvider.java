package com.hlas.ai;

import java.io.IOException;
import java.util.List;
import java.util.UUID;

interface DocumentAiProvider {
    enum Fixture { INTAKE_FORM }

    record Suggestion(ExtractionDtos.Field field, String originalValue, String normalizedValue, UUID documentId,
                      int page, String quote, List<Double> bbox, String subject, String period) {}

    List<Suggestion> extract(Fixture fixture) throws IOException, InterruptedException;
}

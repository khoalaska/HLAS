package com.hlas.ai;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.IOException;
import java.util.UUID;

import org.junit.jupiter.api.Test;

import tools.jackson.databind.json.JsonMapper;

class GeminiDocumentAiProviderTest {
    private static final JsonMapper JSON = JsonMapper.builder().build();
    private static final UUID DOCUMENT = UUID.randomUUID();

    @Test
    void bindsAPageOnlySuggestionToTheTrustedDocument() throws IOException {
        var output = JSON.readTree("""
                {"suggestions":[{"field":"LAND_USER","originalValue":"Demo",
                  "page":1,"quote":"Land user: Demo","bbox":null}]}
                """);
        var suggestion = GeminiDocumentAiProvider.validate(output, DOCUMENT, 1).getFirst();
        assertThat(suggestion.documentId()).isEqualTo(DOCUMENT);
        assertThat(suggestion.bbox()).isNull();
    }

    @Test
    void rejectsOutOfPageBoundingBoxesAndQuotesThatDoNotSupportTheValue() {
        for (String item : new String[]{
                """
                {"field":"LAND_USER","originalValue":"Demo","page":2,"quote":"Demo"}
                """,
                """
                {"field":"LAND_USER","originalValue":"Demo","page":1,"quote":"Other"}
                """,
                """
                {"field":"LAND_USER","originalValue":"Demo","page":1,"quote":"Demo","bbox":[0.5,0.1,0.4,0.2]}
                """
        }) {
            var output = JSON.readTree("{\"suggestions\":[" + item + "]}");
            assertThatThrownBy(() -> GeminiDocumentAiProvider.validate(output, DOCUMENT, 1))
                    .isInstanceOf(IOException.class);
        }
    }

    @Test
    void benchmarksOnlyWhenExplicitlySelected() throws IOException, InterruptedException {
        String model = System.getProperty("hlas.gemini.benchmark.model");
        org.junit.jupiter.api.Assumptions.assumeTrue(model != null);
        var provider = GeminiDocumentAiProvider.forFreeTierBenchmark(model, JSON);
        long started = System.nanoTime();
        var suggestions = provider.extract(DocumentAiProvider.Fixture.INTAKE_FORM);
        System.out.printf("Synthetic Gemini benchmark: model=%s, calls=1, ms=%d, suggestions=%d%n",
                model, (System.nanoTime() - started) / 1_000_000, suggestions.size());
        assertThat(suggestions).anySatisfy(value -> {
            assertThat(value.field()).isEqualTo(ExtractionDtos.Field.PARCEL_NUMBER);
            assertThat(value.originalValue()).isEqualTo("42");
        });
    }
}

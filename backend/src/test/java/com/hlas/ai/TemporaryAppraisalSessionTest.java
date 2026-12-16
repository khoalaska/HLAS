package com.hlas.ai;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;

import java.io.ByteArrayOutputStream;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.pdmodel.PDPage;
import org.apache.pdfbox.pdmodel.PDPageContentStream;
import org.apache.pdfbox.pdmodel.font.PDType1Font;
import org.apache.pdfbox.pdmodel.font.Standard14Fonts;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.web.server.ResponseStatusException;

class TemporaryAppraisalSessionTest {
    @Test
    void requestsLocalSuggestionsOnlyAfterTheFinalBatchOfALongPdf() {
        var worker = mock(ExtractionWorkerProcess.class);
        var model = mock(OllamaIntakeSuggestions.class);
        var service = new TemporaryAppraisalSessionService(worker, model);
        when(model.enabled()).thenReturn(true);
        try {
            UUID owner = UUID.randomUUID();
            var session = service.create(owner);
            var uploaded = service.upload(owner, session.id(), session.revision(), file("synthetic.pdf"));
            UUID document = uploaded.documentId();
            var first = new ExtractionDtos.Result(document, uploaded.session().revision(), List.of(), 6, List.of(), List.of());
            when(worker.extract(any(), eq(MediaType.APPLICATION_PDF), eq(Set.of(1)), eq(document),
                    eq(uploaded.session().revision()))).thenReturn(first);
            var afterFirst = service.nextBatch(owner, session.id(), document, uploaded.session().revision());
            var middle = new ExtractionDtos.Result(document, afterFirst.revision(), List.of(), 6, List.of(), List.of());
            when(worker.extract(any(), eq(MediaType.APPLICATION_PDF), eq(Set.of(2, 3, 4, 5)), eq(document),
                    eq(afterFirst.revision()))).thenReturn(middle);
            var afterMiddle = service.nextBatch(owner, session.id(), document, afterFirst.revision());
            var last = new ExtractionDtos.Result(document, afterMiddle.revision(), List.of(), 6, List.of(), List.of());
            when(worker.extract(any(), eq(MediaType.APPLICATION_PDF), eq(Set.of(6)), eq(document),
                    eq(afterMiddle.revision()))).thenReturn(last);
            when(model.enrich(List.of(first, middle), last)).thenReturn(last);
            var afterLast = service.nextBatch(owner, session.id(), document, afterMiddle.revision());
            assertThat(afterLast.documents().getFirst().completedPages()).isEqualTo(6);
            verify(model).enrich(List.of(first, middle), last);
        } finally {
            service.close();
        }
    }

    @Test
    void acceptsOnlyAnExactQuoteFromAnAssignedRegistrationExcerpt() throws Exception {
        HttpClient http = mock(HttpClient.class);
        @SuppressWarnings("unchecked")
        HttpResponse<String> response = mock(HttpResponse.class);
        var captured = org.mockito.ArgumentCaptor.forClass(HttpRequest.class);
        when(http.send(captured.capture(), org.mockito.ArgumentMatchers.<HttpResponse.BodyHandler<String>>any()))
                .thenReturn(response);
        when(response.statusCode()).thenReturn(200);
        var modelOutput = """
                {"suggestions":[
                  {"field":"APPLICANT_NAME","source":1,"value":"Nguyễn Văn Mẫu","quote":"Họ và tên: Nguyễn Văn Mẫu"},
                  {"field":"APPLICANT_NAME","source":1,"value":"Lê Văn Mẫu","quote":"Họ và tên: Lê Văn Mẫu"},
                  {"field":"LAND_TYPE","source":1,"value":"Đất ở","quote":"Loại đất: Đất ở"}
                ]}
                """;
        var json = tools.jackson.databind.json.JsonMapper.builder().build();
        when(response.body()).thenReturn(json.writeValueAsString(java.util.Map.of(
                "message", java.util.Map.of("content", modelOutput))));
        UUID document = UUID.randomUUID();
        var registration = new ExtractionDtos.PageReading(7, "FORM_15A", ExtractionDtos.Method.OCR,
                "Đơn đăng ký đất đai\nHọ và tên: Nguyễn Văn Mẫu\nCCCD: 000000000000");
        var tax = new ExtractionDtos.PageReading(8, "REGISTRATION_FEE", ExtractionDtos.Method.OCR, "Loại đất: Đất ở");
        var last = new ExtractionDtos.Result(document, 1, List.of(), 12, List.of(), List.of(registration, tax));
        var result = new OllamaIntakeSuggestions(true, http).enrich(List.of(), last);
        assertThat(captured.getValue().uri().getHost()).isEqualTo("127.0.0.1");
        assertThat(result.fields()).hasSize(1);
        var candidate = result.fields().getFirst().candidates().getFirst();
        assertThat(candidate.originalValue()).isEqualTo("Nguyễn Văn Mẫu");
        assertThat(candidate.evidence().locator().page()).isEqualTo(7);
        assertThat(result.fields().getFirst().candidates()).hasSize(1);
        var disabledHttp = mock(HttpClient.class);
        assertThat(new OllamaIntakeSuggestions(false, disabledHttp).enrich(List.of(), last)).isSameAs(last);
        verifyNoInteractions(disabledHttp);
    }

    @Test
    void repeatedUploadKeepsOneOriginalAndRejectsStaleOrForeignSession() {
        var worker = mock(ExtractionWorkerProcess.class);
        var service = new TemporaryAppraisalSessionService(worker);
        try {
            UUID owner = UUID.randomUUID();
            var session = service.create(owner);
            var first = service.upload(owner, session.id(), session.revision(), file("first.pdf"));
            var duplicate = service.upload(owner, session.id(), first.session().revision(), file("same.pdf"));

            assertThat(duplicate.duplicate()).isTrue();
            assertThat(duplicate.documentId()).isEqualTo(first.documentId());
            assertThat(duplicate.session().documents()).hasSize(1);
            assertThatThrownBy(() -> service.upload(owner, session.id(), session.revision(), file("other.pdf")))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(409));
            assertThatThrownBy(() -> service.content(UUID.randomUUID(), session.id(), first.documentId()))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(404));
        } finally {
            service.close();
        }
    }

    @Test
    void removingAnOriginalRequiresOwnerAndCurrentRevision() {
        var service = new TemporaryAppraisalSessionService(mock(ExtractionWorkerProcess.class));
        try {
            UUID owner = UUID.randomUUID();
            var created = service.create(owner);
            var uploaded = service.upload(owner, created.id(), created.revision(), file("remove.pdf"));
            UUID document = uploaded.documentId();
            assertThatThrownBy(() -> service.removeDocument(owner, created.id(), document, created.revision()))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(409));
            assertThatThrownBy(() -> service.removeDocument(UUID.randomUUID(), created.id(), document,
                    uploaded.session().revision())).isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(404));
            var removed = service.removeDocument(owner, created.id(), document, uploaded.session().revision());
            assertThat(removed.revision()).isEqualTo(uploaded.session().revision() + 1);
            assertThat(removed.documents()).isEmpty();
            assertThatThrownBy(() -> service.content(owner, created.id(), document))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(404));
        } finally {
            service.close();
        }
    }

    @Test
    void returnsSeparateCoordinateTablesWithOriginalValuesAndPage() throws Exception {
        var extraction = new DocumentExtraction(new LabelledFieldExtraction(), image -> List.of());
        UUID id = UUID.randomUUID();
        byte[] pdf = createPdf(List.of("VN-2000", "STT X Y", "1 2329874,1 668874.1", "2 2329875,2 668874.2",
                "3 2329874,3 668875.3", "STT X Y", "1 2330000 669000", "2 2330010 669000", "3 2330000 669010"));
        var result = extraction.extract(pdf, MediaType.APPLICATION_PDF, Set.of(1), id, 1);
        assertThat(result.pageCount()).isEqualTo(1);
        assertThat(result.coordinateTables()).hasSize(2);
        assertThat(result.coordinateTables().getFirst().points().getFirst()).containsExactly("2329874,1", "668874.1");
        assertThat(result.coordinateTables().getFirst().evidence().locator().page()).isEqualTo(1);
        assertThat(result.coordinateTables().getLast().points().getFirst()).containsExactly("2330000", "669000");
    }

    @Test
    void pdfWithoutCoordinatesHasNoPolygonCandidate() throws Exception {
        var extraction = new DocumentExtraction(new LabelledFieldExtraction(), image -> List.of());
        var result = extraction.extract(createPdf(List.of("Only unrelated document text")), MediaType.APPLICATION_PDF,
                Set.of(1), UUID.randomUUID(), 1);
        assertThat(result.coordinateTables()).isEmpty();
    }

    @Test
    void recoversCoordinateRowsWithOriginalFractionAndEvidenceAfterReadingTheCrop() throws Exception {
        List<ExtractionDtos.Line> pageLines = List.of(ocrRow("1", "2500000.120", "700000.50", 30),
                ocrRow("2", "2500004.22", "700004.32", 52), ocrRow("3", "2500002.33", "700006.43", 74),
                ocrRow("4", "2500000.44", "700004.54", 96));
        List<ExtractionDtos.Line> cropLines = List.of(ocrRow("1", "2500000.120", "700000.50", 2),
                ocrRow("2", "2500004.22", "700004.32", 22), ocrRow("3", "2500002.33", "700006.43", 42),
                ocrRow("4", "2500000.44", "700004.54", 62), ocrRow("1", "2500000.12", "700000.5", 82));
        var extraction = new DocumentExtraction(new LabelledFieldExtraction(),
                image -> image.getWidth() > 1_000 ? pageLines : cropLines);
        var result = extraction.extract(createPdf(List.of()), MediaType.APPLICATION_PDF,
                Set.of(1), UUID.randomUUID(), 1);
        var table = result.coordinateTables().getFirst();
        assertThat(table.expectedPointCount()).isEqualTo(4);
        assertThat(table.rows()).hasSize(4);
        assertThat(table.rows().getFirst().xRaw()).isEqualTo("2500000.120");
        assertThat(table.rows().getFirst().bbox()).hasSize(4).allMatch(value -> value >= 0 && value <= 1);
    }

    @Test
    void retriesAnIncompleteTextTableAndKeepsUnreadRowsInTheirOriginalPosition() throws Exception {
        var reads = new java.util.concurrent.atomic.AtomicInteger();
        var extraction = new DocumentExtraction(new LabelledFieldExtraction(), image -> {
            reads.incrementAndGet();
            return List.of();
        });
        byte[] pdf = createPdf(List.of("VN-2000", "STT X Y", "1 2500000.120 700000.50", "2 unreadable",
                "3 2500002.33 700006.43", "4 2500000.44 700004.54"));
        var result = extraction.extract(pdf, MediaType.APPLICATION_PDF, Set.of(1), UUID.randomUUID(), 1);

        assertThat(reads.get()).isGreaterThan(0);
        assertThat(result.coordinateTables()).hasSize(1);
        var table = result.coordinateTables().getFirst();
        assertThat(table.expectedPointCount()).isNull();
        assertThat(table.points()).hasSize(3);
        assertThat(table.rows()).extracting(ExtractionDtos.CoordinateRow::ordinal).containsExactly(1, 2, 3, 4);
        assertThat(table.rows().get(1)).isEqualTo(new ExtractionDtos.CoordinateRow(2, "", "", null, null));
        assertThat(table.rows().get(2).xRaw()).isEqualTo("2500002.33");
        assertThat(table.evidence().locator().page()).isEqualTo(1);
    }

    private static ExtractionDtos.Line ocrRow(String ordinal, String x, String y, int top) {
        String text = ordinal + " " + x + " " + y;
        int xStart = ordinal.length() + 1;
        int yStart = xStart + x.length() + 1;
        return new ExtractionDtos.Line(text, List.of(
                new ExtractionDtos.Word(0, ordinal.length(), 30, top, 40, top + 10),
                new ExtractionDtos.Word(xStart, xStart + x.length(), 70, top, 125, top + 10),
                new ExtractionDtos.Word(yStart, text.length(), 170, top, 218, top + 10)));
    }

    private static MockMultipartFile file(String name) {
        return new MockMultipartFile("file", name, "application/pdf", "%PDF-1.4".getBytes(StandardCharsets.US_ASCII));
    }

    private static byte[] createPdf(List<String> lines) throws Exception {
        try (var pdf = new PDDocument(); var output = new ByteArrayOutputStream()) {
            var page = new PDPage();
            pdf.addPage(page);
            try (var content = new PDPageContentStream(pdf, page)) {
                content.beginText();
                content.setFont(new PDType1Font(Standard14Fonts.FontName.HELVETICA), 12);
                content.newLineAtOffset(70, 700);
                for (String line : lines) {
                    content.showText(line);
                    content.newLineAtOffset(0, -18);
                }
                content.endText();
            }
            pdf.save(output);
            return output.toByteArray();
        }
    }
}

package com.hlas.ai;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

import java.io.ByteArrayOutputStream;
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

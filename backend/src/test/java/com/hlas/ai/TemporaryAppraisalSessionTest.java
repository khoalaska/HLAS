package com.hlas.ai;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anySet;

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
    private static final byte[] TEST_PDF = readableTestPdf();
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
    void acceptsAnOriginalImageForCoordinatesAndRejectsMismatchedContent() throws Exception {
        var worker = mock(ExtractionWorkerProcess.class);
        var service = new TemporaryAppraisalSessionService(worker);
        try {
            UUID owner = UUID.randomUUID();
            var session = service.create(owner);
            var image = new java.awt.image.BufferedImage(120, 140, java.awt.image.BufferedImage.TYPE_INT_RGB);
            var bytes = new ByteArrayOutputStream();
            javax.imageio.ImageIO.write(image, "png", bytes);
            var upload = new MockMultipartFile("file", "coordinates.png", "image/png", bytes.toByteArray());
            assertThatThrownBy(() -> service.upload(owner, session.id(), session.revision(), upload))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(415));
            assertThatThrownBy(() -> service.upload(owner, session.id(), session.revision(), file("wrong.png"), true))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(415));
            var result = service.upload(owner, session.id(), session.revision(), upload, true);
            var content = service.content(owner, session.id(), result.documentId());
            assertThat(content.mediaType()).isEqualTo(MediaType.IMAGE_PNG);
            assertThat(content.resource().getContentAsByteArray()).isEqualTo(bytes.toByteArray());
            assertThatThrownBy(() -> service.readCoordinateRegion(owner, session.id(), result.documentId(),
                    result.session().revision(), 1, List.of(.5, .5, .4, .9)))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(400));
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
    void preflightsPdfPngAndJpegWithoutOcrAndKeepsTheOriginalBytes() throws Exception {
        var worker = mock(ExtractionWorkerProcess.class);
        var service = new TemporaryAppraisalSessionService(worker);
        try {
            UUID owner = UUID.randomUUID();
            var created = service.create(owner);
            byte[] pdf = pdfPages(3);
            var uploaded = service.upload(owner, created.id(), created.revision(),
                    new MockMultipartFile("file", "three.pdf", "application/pdf", pdf), true);
            assertThat(uploaded.session().documents().getFirst().pageCount()).isEqualTo(3);
            assertThat(uploaded.session().documents().getFirst().completedPages()).isZero();
            assertThat(service.content(owner, created.id(), uploaded.documentId()).resource().getContentAsByteArray()).isEqualTo(pdf);
            long revision = uploaded.session().revision();
            for (String format : List.of("png", "jpeg")) {
                var bytes = new ByteArrayOutputStream();
                var image = new java.awt.image.BufferedImage(120, 140, java.awt.image.BufferedImage.TYPE_INT_RGB);
                javax.imageio.ImageIO.write(image, format, bytes);
                var result = service.upload(owner, created.id(), revision,
                        new MockMultipartFile("file", "scan." + format, "image/" + format, bytes.toByteArray()), true);
                var current = result.session().documents().stream().filter(item -> item.id().equals(result.documentId())).findFirst().orElseThrow();
                assertThat(current.pageCount()).isEqualTo(1);
                assertThat(current.completedPages()).isZero();
                revision = result.session().revision();
            }
            verifyNoInteractions(worker);
        } finally {
            service.close();
        }
    }

    @Test
    void metadataPreflightAllowsLargeValidImagesBeforeSelectingARegion() throws Exception {
        var worker = mock(ExtractionWorkerProcess.class);
        var service = new TemporaryAppraisalSessionService(worker);
        try {
            var bytes = new ByteArrayOutputStream();
            var image = new java.awt.image.BufferedImage(6000, 2, java.awt.image.BufferedImage.TYPE_INT_RGB);
            javax.imageio.ImageIO.write(image, "png", bytes);
            UUID owner = UUID.randomUUID();
            var created = service.create(owner);
            var uploaded = service.upload(owner, created.id(), created.revision(),
                    new MockMultipartFile("file", "wide.png", "image/png", bytes.toByteArray()), true);
            assertThat(uploaded.session().documents().getFirst().pageCount()).isEqualTo(1);
            verifyNoInteractions(worker);
        } finally {
            service.close();
        }
    }

    @Test
    void rejectsMalformedContainersAndTooManyPdfPagesBeforeKeepingAFile() throws Exception {
        var worker = mock(ExtractionWorkerProcess.class);
        var service = new TemporaryAppraisalSessionService(worker);
        try {
            UUID owner = UUID.randomUUID();
            var created = service.create(owner);
            var malformed = new MockMultipartFile("file", "broken.pdf", "application/pdf",
                    "%PDF-1.4".getBytes(StandardCharsets.US_ASCII));
            assertThatThrownBy(() -> service.upload(owner, created.id(), created.revision(), malformed, true))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(422));
            var tooMany = new MockMultipartFile("file", "too-many.pdf", "application/pdf", pdfPages(121));
            assertThatThrownBy(() -> service.upload(owner, created.id(), created.revision(), tooMany, true))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(413));
            var invalidPng = new MockMultipartFile("file", "broken.png", "image/png",
                    new byte[]{(byte) 0x89, 'P', 'N', 'G', 13, 10, 26, 10});
            assertThatThrownBy(() -> service.upload(owner, created.id(), created.revision(), invalidPng, true))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(422));
            assertThat(service.read(owner, created.id()).documents()).isEmpty();
            assertThat(service.read(owner, created.id()).revision()).isEqualTo(created.revision());
            verifyNoInteractions(worker);
        } finally {
            service.close();
        }
    }

    @Test
    void regionScanCanFollowAnAutomaticOcrTimeoutWithoutLosingTheOriginalOrOwnershipChecks() throws Exception {
        var worker = mock(ExtractionWorkerProcess.class);
        var service = new TemporaryAppraisalSessionService(worker);
        try {
            UUID owner = UUID.randomUUID();
            var created = service.create(owner);
            byte[] original = pdfPages(2);
            var uploaded = service.upload(owner, created.id(), created.revision(),
                    new MockMultipartFile("file", "two.pdf", "application/pdf", original), true);
            when(worker.extract(any(), any(), anySet(), any(), anyLong()))
                    .thenThrow(ExtractionDtos.Failure.OCR_TIMEOUT.exception());
            assertThatThrownBy(() -> service.nextBatch(owner, created.id(), uploaded.documentId(), uploaded.session().revision()))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(504));
            var evidence = new ExtractionDtos.Evidence(ExtractionDtos.Method.OCR, "STT X Y",
                    ExtractionDtos.LocatorType.PDF_REGION, new ExtractionDtos.Locator(1, 2, List.of(.1, .2, .8, .9)));
            var table = new ExtractionDtos.CoordinateTable(2, List.of(List.of("100", "200"),
                    List.of("110", "200"), List.of("100", "210")), null, evidence, 3);
            when(worker.extract(any(), any(), anySet(), any(), anyLong(), any()))
                    .thenReturn(new ExtractionDtos.Result(uploaded.documentId(), uploaded.session().revision(),
                            List.of(), 2, List.of(table), List.of()));
            assertThatThrownBy(() -> service.readCoordinateRegion(UUID.randomUUID(), created.id(), uploaded.documentId(),
                    uploaded.session().revision(), 2, List.of(.1, .2, .8, .9)))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(404));
            assertThatThrownBy(() -> service.readCoordinateRegion(owner, created.id(), uploaded.documentId(),
                    created.revision(), 2, List.of(.1, .2, .8, .9)))
                    .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(409));
            var scanned = service.readCoordinateRegion(owner, created.id(), uploaded.documentId(),
                    uploaded.session().revision(), 2, List.of(.1, .2, .8, .9));
            assertThat(scanned.documents().getFirst().batches().getFirst().coordinateTables()).containsExactly(table);
            assertThat(scanned.documents().getFirst().completedPages()).isZero();
            assertThat(scanned.documents().getFirst().pageCount()).isEqualTo(2);
            assertThat(service.content(owner, created.id(), uploaded.documentId()).resource().getContentAsByteArray()).isEqualTo(original);
        } finally {
            service.close();
        }
    }

    @Test
    void coordinateScanReadsOnePagePerRequestWhileOrdinaryIntakeKeepsItsBatchSize() throws Exception {
        for (boolean coordinateSource : List.of(true, false)) {
            var worker = mock(ExtractionWorkerProcess.class);
            var service = new TemporaryAppraisalSessionService(worker);
            try {
                UUID owner = UUID.randomUUID();
                var created = service.create(owner);
                var uploaded = service.upload(owner, created.id(), created.revision(),
                        new MockMultipartFile("file", "six.pdf", "application/pdf", pdfPages(6)), coordinateSource);
                when(worker.extract(any(), any(), anySet(), any(), anyLong()))
                        .thenReturn(new ExtractionDtos.Result(uploaded.documentId(), 2, List.of(), 6, List.of(), List.of()));
                var scanned = service.nextBatch(owner, created.id(), uploaded.documentId(), uploaded.session().revision());
                Set<Integer> expectedPages = coordinateSource ? Set.of(1) : Set.of(1, 2, 3, 4);
                verify(worker).extract(any(), any(), eq(expectedPages), eq(uploaded.documentId()), anyLong());
                assertThat(scanned.documents().getFirst().completedPages()).isEqualTo(expectedPages.size());
            } finally {
                service.close();
            }
        }
    }

    @Test
    void selectingAnIntakePdfAgainForCoordinatesSwitchesToSinglePageWithoutDuplicatingTheOriginal() throws Exception {
        var worker = mock(ExtractionWorkerProcess.class);
        var service = new TemporaryAppraisalSessionService(worker);
        try {
            UUID owner = UUID.randomUUID();
            var created = service.create(owner);
            byte[] original = pdfPages(6);
            var uploaded = service.upload(owner, created.id(), created.revision(),
                    new MockMultipartFile("file", "six.pdf", "application/pdf", original));
            var duplicate = service.upload(owner, created.id(), uploaded.session().revision(),
                    new MockMultipartFile("file", "selected-again.pdf", "application/pdf", original), true);
            assertThat(duplicate.duplicate()).isTrue();
            assertThat(duplicate.documentId()).isEqualTo(uploaded.documentId());
            assertThat(duplicate.session().documents()).hasSize(1);
            when(worker.extract(any(), any(), anySet(), any(), anyLong()))
                    .thenReturn(new ExtractionDtos.Result(uploaded.documentId(), 2, List.of(), 6, List.of(), List.of()));
            var scanned = service.nextBatch(owner, created.id(), uploaded.documentId(), duplicate.session().revision());
            assertThat(scanned.documents().getFirst().completedPages()).isEqualTo(1);
            verify(worker).extract(any(), any(), eq(Set.of(1)), eq(uploaded.documentId()), anyLong());
        } finally {
            service.close();
        }
    }

    @Test
    void emptyCropRetriesTheSamePageAndKeepsOnlyTablesInsideTheSelectedRegion() throws Exception {
        var worker = mock(ExtractionWorkerProcess.class);
        var service = new TemporaryAppraisalSessionService(worker);
        try {
            UUID owner = UUID.randomUUID();
            var created = service.create(owner);
            var uploaded = service.upload(owner, created.id(), created.revision(),
                    new MockMultipartFile("file", "two.pdf", "application/pdf", pdfPages(2)), true);
            var evidence = new ExtractionDtos.Evidence(ExtractionDtos.Method.OCR, "STT X Y",
                    ExtractionDtos.LocatorType.PDF_REGION, new ExtractionDtos.Locator(1, 2, List.of(.2, .3, .5, .6)));
            var points = List.of(List.of("100.120", "200.50"), List.of("110", "200.50"), List.of("100.120", "210"));
            var rows = List.of(new ExtractionDtos.CoordinateRow(1, "100.120", "200.50", null, List.of(.2, .3, .5, .35)));
            var selected = new ExtractionDtos.CoordinateTable(2, points, null, evidence, 3, rows);
            var outside = new ExtractionDtos.CoordinateTable(2, points, null,
                    new ExtractionDtos.Evidence(ExtractionDtos.Method.OCR, "unrelated", ExtractionDtos.LocatorType.PDF_REGION,
                            new ExtractionDtos.Locator(1, 2, List.of(.8, .8, .95, .95))), 3);
            var wrongPage = new ExtractionDtos.CoordinateTable(1, points, null, evidence, 3);
            var missingBounds = new ExtractionDtos.CoordinateTable(2, points, null, null, 3);
            var empty = new ExtractionDtos.Result(uploaded.documentId(), 2, List.of(), 2, List.of(), List.of());
            when(worker.extract(any(), any(), anySet(), any(), anyLong(), any())).thenReturn(empty);
            when(worker.extract(any(), any(), anySet(), any(), anyLong())).thenReturn(
                    new ExtractionDtos.Result(uploaded.documentId(), 2,
                            List.of(new ExtractionDtos.Finding(ExtractionDtos.Field.LAND_USER,
                                    ExtractionDtos.FindingStatus.UNDETERMINED, List.of())), 2,
                            List.of(selected, outside, wrongPage, missingBounds),
                            List.of(new ExtractionDtos.PageReading(2, "OTHER", ExtractionDtos.Method.OCR, "unrelated page text"))));
            var scanned = service.readCoordinateRegion(owner, created.id(), uploaded.documentId(),
                    uploaded.session().revision(), 2, List.of(.1, .2, .7, .7));
            var batch = scanned.documents().getFirst().batches().getFirst();
            assertThat(batch.coordinateTables()).containsExactly(selected);
            assertThat(batch.coordinateTables().getFirst().rows()).containsExactlyElementsOf(rows);
            assertThat(batch.pageReadings()).isEmpty();
            assertThat(batch.fields()).isEmpty();
            verify(worker).extract(any(), any(), eq(Set.of(2)), eq(uploaded.documentId()), anyLong());

            var noMatch = service.readCoordinateRegion(owner, created.id(), uploaded.documentId(),
                    scanned.revision(), 2, List.of(.6, .1, .7, .2));
            assertThat(noMatch.revision()).isEqualTo(scanned.revision());
            assertThat(noMatch.documents().getFirst().batches()).hasSize(1);
        } finally {
            service.close();
        }
    }

    private static byte[] pdfPages(int count) throws Exception {
        try (var pdf = new PDDocument(); var output = new ByteArrayOutputStream()) {
            for (int page = 0; page < count; page++) pdf.addPage(new PDPage());
            pdf.save(output);
            return output.toByteArray();
        }
    }

    private static byte[] readableTestPdf() {
        try {
            return createPdf(List.of("Local PDF fixture"));
        } catch (Exception failure) {
            throw new IllegalStateException(failure);
        }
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
        return new MockMultipartFile("file", name, "application/pdf", TEST_PDF);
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

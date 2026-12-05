package com.hlas.document;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.UUID;

import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.pdmodel.PDPage;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.http.HttpHeaders;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.web.server.ResponseStatusException;

import com.hlas.document.DocumentDtos.Evidence;
import com.hlas.document.DocumentRepository.SavedEvidence;
import tools.jackson.databind.json.JsonMapper;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class DocumentStorageTest {
    @TempDir Path storageDirectory;

    @Test
    void storesOriginalPdfWithGeneratedKeyAndCountsPages() throws Exception {
        var storage = new DocumentStorage(storageDirectory.toString());
        byte[] original = createPdf(2);
        var file = new MockMultipartFile("file", "Mẫu.pdf", "application/pdf", original);
        try (var staged = storage.stage(file)) {
            assertEquals(2, staged.pageCount());
            assertEquals("Mẫu.pdf", staged.originalName());
            assertTrue(staged.storageKey().matches("[a-f0-9-]{36}\\.pdf"));
            assertEquals(64, staged.sha256().length());
            assertFalse(Files.exists(storageDirectory.resolve(staged.storageKey())));

            staged.promote();
            var attachment = storage.content(staged.storageKey(), staged.originalName(), staged.mediaType(), true);
            assertTrue(attachment.getHeaders().getFirst(HttpHeaders.CONTENT_DISPOSITION).startsWith("attachment;"));
            assertTrue(attachment.getHeaders().getFirst(HttpHeaders.CACHE_CONTROL).contains("no-store"));
            try (var content = attachment.getBody().getInputStream()) {
                assertArrayEquals(original, content.readAllBytes());
            }
        }
    }

    @Test
    void rejectsFakePdfWithoutLeavingAFile() throws Exception {
        var storage = new DocumentStorage(storageDirectory.toString());
        var fake = new MockMultipartFile("file", "mau.pdf", "application/pdf",
                "%PDF-1.7\nMẫu không phải PDF".getBytes(StandardCharsets.UTF_8));
        var failure = assertThrows(ResponseStatusException.class, () -> storage.stage(fake));
        assertEquals(415, failure.getStatusCode().value());
        try (var files = Files.list(storageDirectory)) {
            assertEquals(0, files.count());
        }
    }

    @Test
    void rejectsOversizedUploadBeforeCreatingAFile() throws Exception {
        var storage = new DocumentStorage(storageDirectory.toString());
        var oversized = mock(MockMultipartFile.class);
        when(oversized.getSize()).thenReturn(DocumentStorage.MAX_UPLOAD_BYTES + 1);
        var failure = assertThrows(ResponseStatusException.class, () -> storage.stage(oversized));
        assertEquals(413, failure.getStatusCode().value());
        try (var files = Files.list(storageDirectory)) {
            assertEquals(0, files.count());
        }
    }

    @Test
    void rejectsAbsoluteTraversalAndWindowsAlternativeStreamKeys() {
        var storage = new DocumentStorage(storageDirectory.toString());
        for (String key : new String[]{"../mau.pdf", "..\\mau.pdf", "/mau.pdf", "name.pdf:stream"}) {
            var failure = assertThrows(ResponseStatusException.class,
                    () -> storage.content(key, "mau.pdf", "application/pdf", false));
            assertEquals(404, failure.getStatusCode().value());
        }
    }

    @Test
    void removesUnpromotedAndRolledBackFiles() throws Exception {
        var storage = new DocumentStorage(storageDirectory.toString());
        var file = new MockMultipartFile("file", "fixture.pdf", "application/pdf", createPdf(1));
        try (var staged = storage.stage(file)) {
            try (var files = Files.list(storageDirectory)) {
                assertEquals(1, files.count());
            }
        }
        try (var staged = storage.stage(file)) {
            staged.promote();
            staged.discardPromoted();
        }
        try (var files = Files.list(storageDirectory)) {
            assertEquals(0, files.count());
        }
    }

    @Test
    void previewsOnlyTheAuthorizedWorkbookRange() throws Exception {
        var storage = new DocumentStorage(storageDirectory.toString());
        Path path = storageDirectory.resolve("worksheet.xlsx");
        try (var workbook = new XSSFWorkbook(); var output = Files.newOutputStream(path)) {
            var sheet = workbook.createSheet("Mẫu");
            sheet.createRow(1).createCell(0).setCellValue("Ngoài dải");
            var row = sheet.createRow(2);
            row.createCell(1).setCellValue("Trong dải");
            row.createCell(2).setCellValue(15);
            workbook.write(output);
        }
        var linkId = UUID.randomUUID();
        var locator = JsonMapper.builder().build().readTree("""
                {"v":1,"sheet":"Mẫu","range":"B3:C4"}
                """);
        var metadata = new Evidence(linkId, UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
                "worksheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                Files.size(path), "EXCEL_CELL", locator, "SUPPORTS", true);
        var repository = mock(DocumentRepository.class);
        when(repository.findEvidence(linkId)).thenReturn(new SavedEvidence(metadata, "worksheet.xlsx"));

        var preview = new EvidenceDocumentService(repository, storage).workbookPreview(linkId);
        assertEquals("Mẫu", preview.sheet());
        assertEquals("B3:C4", preview.range());
        assertEquals(2, preview.rows().size());
        assertEquals("B3", preview.rows().getFirst().cells().getFirst().address());
        assertEquals("Trong dải", preview.rows().getFirst().cells().getFirst().value());
        assertEquals("15", preview.rows().getFirst().cells().getLast().value());
        assertEquals("", preview.rows().getLast().cells().getLast().value());
    }

    private static byte[] createPdf(int pages) throws Exception {
        try (var document = new PDDocument(); var content = new ByteArrayOutputStream()) {
            for (int page = 0; page < pages; page++) {
                document.addPage(new PDPage());
            }
            document.save(content);
            return content.toByteArray();
        }
    }
}

package com.hlas.ai;

import java.awt.Color;
import java.awt.Font;
import java.awt.RenderingHints;
import java.awt.geom.AffineTransform;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import javax.imageio.ImageIO;

import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.pdmodel.PDPage;
import org.apache.pdfbox.pdmodel.PDPageContentStream;
import org.apache.pdfbox.pdmodel.common.PDRectangle;
import org.apache.pdfbox.pdmodel.font.PDType0Font;
import org.apache.pdfbox.pdmodel.graphics.color.PDColor;
import org.apache.pdfbox.pdmodel.graphics.color.PDDeviceRGB;
import org.apache.pdfbox.pdmodel.graphics.image.LosslessFactory;
import org.apache.pdfbox.pdmodel.interactive.annotation.PDAnnotationSquare;
import org.apache.pdfbox.util.Matrix;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.core.io.ByteArrayResource;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextImpl;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.ObjectMapper;

import com.hlas.ai.ExtractionDtos.ExtractionException;
import com.hlas.ai.ExtractionDtos.Failure;
import com.hlas.auth.AuthService;
import com.hlas.config.SecurityConfiguration;
import com.hlas.document.CaseDocumentService;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest(ExtractionController.class)
@Import({SecurityConfiguration.class, ExtractionService.class, ExtractionWorkerProcess.class, TesseractOcr.class,
        ExtractionEndpointTest.CsrfEndpoint.class})
class ExtractionEndpointTest {
    private static final UUID CASE_ID = UUID.fromString("089d0040-6000-4000-8000-000000000001");
    private static final UUID DOCUMENT_ID = UUID.fromString("089d0040-6000-4000-8000-000000000002");
    private static final UUID OFFICER = UUID.fromString("089d0040-6000-4000-8000-000000000003");
    private static final String ROUTE = "/api/appraisal/cases/{caseId}/documents/{documentId}/extraction";
    private static final String REQUEST = "{\"pages\":[1],\"revision\":7}";
    private static final String SYNTHETIC_NAME = "Nguyễn Văn Mẫu";

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @MockitoBean AuthService auth;
    @MockitoBean CaseDocumentService documents;
    @MockitoSpyBean TesseractOcr ocr;

    @Test
    void extractsFiveFieldsFromSelectedTextPageWithoutOcr() throws Exception {
        useDocument(MediaType.APPLICATION_PDF, textPdf(
                List.of("Trang đầu của tài liệu tổng hợp"),
                List.of("Số tờ bản đồ: 08", "Số thửa đất: 125", "Người sử dụng đất: NGUYEN VAN MAU",
                        "Loại đất: Đất ở", "Diện tích: 120,5 m2")));
        run("{\"pages\":[2],\"revision\":7}")
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.revision").value(7))
                .andExpect(jsonPath("$.fields.length()").value(5))
                .andExpect(jsonPath("$.fields[0].candidates[0].originalValue").value("08"))
                .andExpect(jsonPath("$.fields[0].candidates[0].documentId").value(DOCUMENT_ID.toString()))
                .andExpect(jsonPath("$.fields[0].candidates[0].page").value(2))
                .andExpect(jsonPath("$.fields[0].candidates[0].evidence.excerpt").value("Số tờ bản đồ: 08"))
                .andExpect(jsonPath("$.fields[0].candidates[0].evidence.locator.page").value(2))
                .andExpect(jsonPath("$.fields[0].candidates[0].evidence.locator.bbox.length()").value(4))
                .andExpect(jsonPath("$.fields[0].candidates[0].evidence.locator.bbox[0]")
                        .value(org.hamcrest.Matchers.greaterThan(0.15)))
                .andExpect(jsonPath("$.fields[1].candidates[0].originalValue").value("125"))
                .andExpect(jsonPath("$.fields[2].candidates[0].normalizedValue").value("NGUYEN VAN MAU"))
                .andExpect(jsonPath("$.fields[3].candidates[0].originalValue").value("Đất ở"))
                .andExpect(jsonPath("$.fields[3].candidates[0].normalizedValue").doesNotExist())
                .andExpect(jsonPath("$.fields[4].candidates[0].normalizedValue").value("120.5"));
        verifyNoInteractions(ocr);
    }

    @Test
    void keepsDistinctCandidatesAndTheirEvidenceAcrossPages() throws Exception {
        useDocument(MediaType.APPLICATION_PDF, textPdf(List.of("Số thửa đất: 125", "Tài liệu tổng hợp"),
                List.of("Số thửa đất: 126 hoặc 127", "Tài liệu tổng hợp")));
        run("{\"pages\":[1,2],\"revision\":7}").andExpect(status().isOk())
                .andExpect(jsonPath("$.fields[1].status").value("CONFLICT"))
                .andExpect(jsonPath("$.fields[1].candidates.length()").value(3))
                .andExpect(jsonPath("$.fields[1].candidates[0].originalValue").value("125"))
                .andExpect(jsonPath("$.fields[1].candidates[0].page").value(1))
                .andExpect(jsonPath("$.fields[1].candidates[1].originalValue").value("126"))
                .andExpect(jsonPath("$.fields[1].candidates[2].originalValue").value("127"))
                .andExpect(jsonPath("$.fields[1].candidates[2].evidence.locator.page").value(2));
    }

    @Test
    void leavesFieldsUndeterminedWhenReadableTextHasNoCandidate() throws Exception {
        useDocument(MediaType.APPLICATION_PDF, textPdf(List.of("Tài liệu tổng hợp chưa ghi thông tin.",
                "Loại đất: chưa xác định")));
        var result = run(REQUEST).andExpect(status().isOk()).andReturn();
        for (var field : json.readTree(result.getResponse().getContentAsString()).path("fields")) {
            assertEquals("UNDETERMINED", field.path("status").asText());
            assertTrue(field.path("candidates").isEmpty());
        }
        verifyNoInteractions(ocr);
    }

    @Test
    void ignoresTextOutsideTheDisplayedPdfCrop() throws Exception {
        try (var pdf = new PDDocument()) {
            var page = new PDPage();
            page.setCropBox(new PDRectangle(35, 650, 400, 100));
            pdf.addPage(page);
            var font = PDType0Font.load(pdf, fixtureFont().toFile());
            try (var content = new PDPageContentStream(pdf, page)) {
                content.beginText();
                content.setFont(font, 16);
                content.newLineAtOffset(50, 720);
                content.showText("Số thửa đất: 125");
                content.newLineAtOffset(0, -140);
                content.showText("Số thửa đất: 126");
                content.endText();
            }
            useDocument(MediaType.APPLICATION_PDF, pdfBytes(pdf));
        }
        run(REQUEST).andExpect(status().isOk())
                .andExpect(jsonPath("$.fields[1].status").value("PROPOSED"))
                .andExpect(jsonPath("$.fields[1].candidates.length()").value(1))
                .andExpect(jsonPath("$.fields[1].candidates[0].originalValue").value("125"));
        verifyNoInteractions(ocr);
    }

    @Test
    void omitsPdfAnnotationsFromTheImageSentToOcr() throws Exception {
        try (var pdf = new PDDocument()) {
            var page = new PDPage(new PDRectangle(120, 120));
            pdf.addPage(page);
            var annotation = new PDAnnotationSquare();
            var red = new PDColor(new float[]{1, 0, 0}, PDDeviceRGB.INSTANCE);
            annotation.setRectangle(new PDRectangle(40, 40, 40, 40));
            annotation.setColor(red);
            annotation.setInteriorColor(red);
            annotation.setPrinted(true);
            annotation.constructAppearances(pdf);
            page.getAnnotations().add(annotation);
            useDocument(MediaType.APPLICATION_PDF, pdfBytes(pdf));
        }
        doAnswer(invocation -> {
            BufferedImage image = ImageIO.read(new java.io.ByteArrayInputStream(invocation.getArgument(0)));
            assertEquals(Color.WHITE.getRGB(), image.getRGB(image.getWidth() / 2, image.getHeight() / 2));
            return List.of();
        }).when(ocr).readPng(any(), anyInt(), anyInt());
        run(REQUEST).andExpect(status().isOk()).andExpect(jsonPath("$.fields[0].status").value("UNDETERMINED"));
        verify(ocr).readPng(any(), anyInt(), anyInt());
    }

    @Test
    void deniesOtherCaseDocumentsBeforeReadingOrRunningOcr() throws Exception {
        when(auth.requireAppraisalSpecialist("synthetic-principal")).thenReturn(OFFICER);
        when(documents.content(OFFICER, CASE_ID, DOCUMENT_ID)).thenThrow(new ResponseStatusException(HttpStatus.NOT_FOUND));
        run(REQUEST).andExpect(status().isNotFound());
        verify(documents).content(OFFICER, CASE_ID, DOCUMENT_ID);
        verifyNoInteractions(ocr);
    }

    @Test
    void retainsSessionCsrfAndSpecialistChecks() throws Exception {
        mvc.perform(post(ROUTE, CASE_ID, DOCUMENT_ID).session(session())
                .contentType(MediaType.APPLICATION_JSON).content(REQUEST)).andExpect(status().isForbidden());
        verifyNoInteractions(auth, documents, ocr);

        when(auth.requireAppraisalSpecialist("synthetic-principal"))
                .thenThrow(new ResponseStatusException(HttpStatus.FORBIDDEN));
        run(REQUEST).andExpect(status().isForbidden());
        verifyNoInteractions(documents, ocr);
    }

    @Test
    void rejectsNonIntegralDuplicateAndOutOfRangePages() throws Exception {
        useDocument(MediaType.APPLICATION_PDF, textPdf(List.of("Tài liệu tổng hợp")));
        for (String pages : List.of("[0]", "[1,1]", "[1.1]", "[1,2,3,4,5]", "[]")) {
            run("{\"pages\":" + pages + ",\"revision\":7}").andExpect(status().isBadRequest());
        }
        verifyNoInteractions(documents, ocr);
        run("{\"pages\":[2],\"revision\":7}").andExpect(status().isBadRequest());
        verify(documents).content(OFFICER, CASE_ID, DOCUMENT_ID);
        verifyNoInteractions(ocr);
    }

    @Test
    void reportsMissingOcrConfigurationAsProcessingError() throws Exception {
        var unavailable = new TesseractOcr("", "");
        var error = assertThrows(ExtractionException.class, () -> unavailable.readPng(png(syntheticImage()), 560, 195));
        assertEquals(Failure.OCR_UNAVAILABLE, error.failure);
    }

    @Test
    void returnsOcrFailureAndTimeoutInsteadOfEmptyResults() throws Exception {
        useDocument(MediaType.IMAGE_PNG, png(syntheticImage()));
        doThrow(Failure.OCR_FAILED.exception(), Failure.OCR_TIMEOUT.exception()).when(ocr).readPng(any(), anyInt(), anyInt());
        run(REQUEST).andExpect(status().isBadGateway())
                .andExpect(jsonPath("$.code").value("OCR_FAILED")).andExpect(jsonPath("$.fields").doesNotExist());
        run(REQUEST).andExpect(status().isGatewayTimeout())
                .andExpect(jsonPath("$.code").value("OCR_TIMEOUT")).andExpect(jsonPath("$.fields").doesNotExist());
    }

    @Test
    void readsSourceWithoutWritingAndPreservesTheReviewRevision() throws Exception {
        byte[] original = textPdf(List.of("Số tờ: 09"));
        byte[] stored = original.clone();
        useDocument(MediaType.APPLICATION_PDF, stored);
        run(REQUEST).andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(7))
                .andExpect(jsonPath("$.fields[0].candidates[0].evidence.method").value("PDF_TEXT"))
                .andExpect(jsonPath("$.fields[0].candidates[0].originalValue").value("09"));
        verify(documents).content(OFFICER, CASE_ID, DOCUMENT_ID);
        verifyNoMoreInteractions(documents);
        verifyNoInteractions(ocr);
        assertArrayEquals(original, stored);
    }

    @Test
    @EnabledIfEnvironmentVariable(named = "HLAS_TESSERACT_PATH", matches = ".+")
    void usesVietnameseOcrForImageAndReturnsTheObservedNameRegion() throws Exception {
        useDocument(MediaType.IMAGE_PNG, png(syntheticImage()));
        var result = run(REQUEST).andExpect(status().isOk())
                .andExpect(jsonPath("$.fields[2].candidates[0].originalValue").value(SYNTHETIC_NAME))
                .andExpect(jsonPath("$.fields[2].candidates[0].evidence.method").value("OCR"))
                .andExpect(jsonPath("$.fields[2].candidates[0].evidence.locatorType").value("IMAGE_REGION"))
                .andExpect(jsonPath("$.fields[2].candidates[0].evidence.locator.page").doesNotExist())
                .andReturn();
        var bbox = json.readTree(result.getResponse().getContentAsString()).at("/fields/2/candidates/0/evidence/locator/bbox");
        assertObservedRegion(bbox);
    }

    @Test
    @EnabledIfEnvironmentVariable(named = "HLAS_TESSERACT_PATH", matches = ".+")
    void usesDisplayedOrientationForJpegEvidence() throws Exception {
        useDocument(MediaType.IMAGE_JPEG, rotatedJpeg(syntheticImage()));
        var result = run(REQUEST).andExpect(status().isOk())
                .andExpect(jsonPath("$.fields[2].candidates[0].originalValue").value(SYNTHETIC_NAME))
                .andExpect(jsonPath("$.fields[2].candidates[0].evidence.locatorType").value("IMAGE_REGION"))
                .andReturn();
        var bbox = json.readTree(result.getResponse().getContentAsString()).at("/fields/2/candidates/0/evidence/locator/bbox");
        assertObservedRegion(bbox);
    }

    @Test
    @EnabledIfEnvironmentVariable(named = "HLAS_TESSERACT_PATH", matches = ".+")
    void usesVietnameseOcrForScanOnCorrectPdfPage() throws Exception {
        try (var pdf = new PDDocument()) {
            pdf.addPage(new PDPage());
            var second = new PDPage(new PDRectangle(195, 560));
            second.setRotation(90);
            pdf.addPage(second);
            try (var content = new PDPageContentStream(pdf, second)) {
                content.transform(new Matrix(0, 1, -1, 0, 195, 0));
                content.drawImage(LosslessFactory.createFromImage(pdf, syntheticImage()), 0, 0, 560, 195);
            }
            useDocument(MediaType.APPLICATION_PDF, pdfBytes(pdf));
        }
        var result = run("{\"pages\":[2],\"revision\":7}").andExpect(status().isOk())
                .andExpect(jsonPath("$.fields[2].candidates[0].originalValue").value(SYNTHETIC_NAME))
                .andExpect(jsonPath("$.fields[2].candidates[0].page").value(2))
                .andExpect(jsonPath("$.fields[2].candidates[0].evidence.method").value("OCR"))
                .andExpect(jsonPath("$.fields[2].candidates[0].evidence.locator.page").value(2))
                .andReturn();
        var bbox = json.readTree(result.getResponse().getContentAsString()).at("/fields/2/candidates/0/evidence/locator/bbox");
        assertObservedRegion(bbox);
    }

    @Test
    @EnabledIfEnvironmentVariable(named = "HLAS_TESSERACT_PATH", matches = ".+")
    void honorsTheDeadlineWhenStartingARealOcrProcess() throws Exception {
        var timed = new TesseractOcr(System.getenv("HLAS_TESSERACT_PATH"),
                System.getenv().getOrDefault("HLAS_TESSDATA_DIR", ""), Duration.ZERO);
        var error = assertThrows(ExtractionException.class, () -> timed.readPng(png(syntheticImage()), 560, 195));
        assertEquals(Failure.OCR_TIMEOUT, error.failure);
    }

    private static void assertObservedRegion(tools.jackson.databind.JsonNode bbox) {
        assertEquals(4, bbox.size());
        assertTrue(bbox.get(0).asDouble() > .35 && bbox.get(0).asDouble() < .58, bbox.toString());
        assertTrue(bbox.get(1).asDouble() > .21 && bbox.get(1).asDouble() < .37, bbox.toString());
        assertTrue(bbox.get(2).asDouble() > .71 && bbox.get(2).asDouble() < .93, bbox.toString());
        assertTrue(bbox.get(3).asDouble() > .35 && bbox.get(3).asDouble() < .52, bbox.toString());
    }

    private void useDocument(MediaType type, byte[] bytes) {
        when(auth.requireAppraisalSpecialist("synthetic-principal")).thenReturn(OFFICER);
        when(documents.content(OFFICER, CASE_ID, DOCUMENT_ID)).thenReturn(ResponseEntity.ok()
                .contentType(type).contentLength(bytes.length).body(new ByteArrayResource(bytes)));
    }

    private ResultActions run(String request) throws Exception {
        var session = session();
        var csrf = mvc.perform(get("/api/auth/csrf").session(session)).andExpect(status().isOk()).andReturn();
        String token = json.readTree(csrf.getResponse().getContentAsString()).path("token").asText();
        return mvc.perform(post(ROUTE, CASE_ID, DOCUMENT_ID).session(session).header("X-CSRF-TOKEN", token)
                .contentType(MediaType.APPLICATION_JSON).content(request));
    }

    private static MockHttpSession session() {
        var session = new MockHttpSession();
        var principal = UsernamePasswordAuthenticationToken.authenticated("synthetic-principal", null, List.of());
        session.setAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY, new SecurityContextImpl(principal));
        return session;
    }

    @RestController
    static class CsrfEndpoint {
        @GetMapping("/api/auth/csrf")
        Map<String, String> csrf(CsrfToken token) {
            return Map.of("token", token.getToken());
        }
    }

    @SafeVarargs
    private static byte[] textPdf(List<String>... pages) throws IOException {
        try (var pdf = new PDDocument()) {
            var font = PDType0Font.load(pdf, fixtureFont().toFile());
            for (var lines : pages) {
                var page = new PDPage();
                pdf.addPage(page);
                try (var content = new PDPageContentStream(pdf, page)) {
                    content.beginText();
                    content.setFont(font, 16);
                    content.setLeading(24);
                    content.newLineAtOffset(40, 720);
                    for (String line : lines) {
                        content.showText(line);
                        content.newLine();
                    }
                    content.endText();
                }
            }
            return pdfBytes(pdf);
        }
    }

    private static Path fixtureFont() {
        return List.of(Path.of(System.getenv().getOrDefault("WINDIR", "C:/Windows"), "Fonts", "arial.ttf"),
                        Path.of("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
                        Path.of("/System/Library/Fonts/Supplemental/Arial.ttf"))
                .stream().filter(Files::isRegularFile).findFirst()
                .orElseThrow(() -> new IllegalStateException("Cần Arial hoặc DejaVu Sans để tạo PDF tiếng Việt tổng hợp."));
    }

    private static byte[] pdfBytes(PDDocument pdf) throws IOException {
        var output = new ByteArrayOutputStream();
        pdf.save(output);
        return output.toByteArray();
    }

    private static BufferedImage syntheticImage() {
        var image = new BufferedImage(1120, 390, BufferedImage.TYPE_INT_RGB);
        var graphics = image.createGraphics();
        try {
            graphics.setColor(Color.WHITE);
            graphics.fillRect(0, 0, image.getWidth(), image.getHeight());
            graphics.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
            graphics.setColor(Color.BLACK);
            Font drawingFont = Font.createFont(Font.TRUETYPE_FONT, fixtureFont().toFile()).deriveFont(54f);
            graphics.setFont(drawingFont);
            graphics.drawString("Người sử dụng đất: " + SYNTHETIC_NAME, 70, 145);
            graphics.drawString("Số thửa đất: 125", 70, 260);
        } catch (IOException failure) {
            throw new UncheckedIOException(failure);
        } catch (java.awt.FontFormatException failure) {
            throw new IllegalStateException(failure);
        } finally {
            graphics.dispose();
        }
        return image;
    }

    private static byte[] png(BufferedImage image) throws IOException {
        var output = new ByteArrayOutputStream();
        ImageIO.write(image, "png", output);
        return output.toByteArray();
    }

    private static byte[] rotatedJpeg(BufferedImage image) throws IOException {
        var stored = new BufferedImage(image.getHeight(), image.getWidth(), BufferedImage.TYPE_INT_RGB);
        var graphics = stored.createGraphics();
        try {
            graphics.drawImage(image, new AffineTransform(0, -1, 1, 0, 0, image.getWidth()), null);
        } finally {
            graphics.dispose();
        }
        var jpegOutput = new ByteArrayOutputStream();
        ImageIO.write(stored, "jpeg", jpegOutput);
        byte[] jpeg = jpegOutput.toByteArray();
        int afterJfif = 4 + Byte.toUnsignedInt(jpeg[4]) * 256 + Byte.toUnsignedInt(jpeg[5]);
        // Gắn EXIF Orientation=6 để trình xem xoay ảnh trở lại.
        byte[] exif = HexFormat.of().parseHex("ffe1002245786966000049492a0008000000010012010300010000000600000000000000");
        var output = new ByteArrayOutputStream();
        output.write(jpeg, 0, afterJfif);
        output.write(exif);
        output.write(jpeg, afterJfif, jpeg.length - afterJfif);
        return output.toByteArray();
    }
}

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
    void rereadsSeparateIdentifierCellsAndMapsEvidenceBackToThePage() throws Exception {
        try (var pdf = new PDDocument()) {
            pdf.addPage(new PDPage());
            pdf.addPage(new PDPage());
            var calls = new java.util.concurrent.atomic.AtomicInteger();
            var extraction = new DocumentExtraction(new LabelledFieldExtraction(), image -> switch (calls.getAndIncrement()) {
                case 0 -> List.of(ocrLine("Đơn đăng ký đất đai", 100, 100, 280, 125),
                        ocrLine("Số tờ bản đồ:", 100, 200, 220, 225),
                        ocrLine("Số thửa đất:", 600, 200, 720, 225));
                case 1 -> List.of(ocrLine("08", 60, 84, 90, 112));
                case 2 -> List.of(ocrLine("125", 310, 24, 351, 51));
                case 3 -> List.of();
                default -> throw new AssertionError("Unexpected OCR crop");
            });
            var result = extraction.extract(pdfBytes(pdf), MediaType.APPLICATION_PDF,
                    new java.util.LinkedHashSet<>(List.of(1, 2)), DOCUMENT_ID, 7);
            var sheet = result.fields().get(0).candidates().getFirst();
            var parcel = result.fields().get(1).candidates().getFirst();
            assertEquals(4, calls.get());
            assertEquals("08", sheet.normalizedValue());
            assertEquals("125", parcel.normalizedValue());
            assertEquals(1, sheet.evidence().locator().page());
            assertEquals(1, parcel.evidence().locator().page());
            assertTrue(sheet.evidence().locator().bbox().get(0) < parcel.evidence().locator().bbox().get(0));
            assertTrue(sheet.evidence().locator().bbox().get(1) > parcel.evidence().locator().bbox().get(1));
        }
    }

    private static ExtractionDtos.Line ocrLine(String text, int left, int top, int right, int bottom) {
        return new ExtractionDtos.Line(text, List.of(new ExtractionDtos.Word(0, text.length(), left, top, right, bottom)));
    }

    @Test
    void keepsTheTwoLandAreasAndRemovesTheDamagedTimeNote() {
        var lines = List.of("Đơn đăng ký đất đai", "2. Thửa đất đăng ký",
                "d) Sử dụng vào mục đích: 200m2 Đất ở tại đô thị và 477,2m? Đất nuôi trồng thủy sản, từ thời GIẾN nes");
        var proposal = new LabelledFieldExtraction().locateRegistration(lines).stream()
                .filter(span -> span.field() == ExtractionDtos.Field.LAND_TYPE).findFirst().orElseThrow();
        assertEquals("200m2 Đất ở tại đô thị và 477,2m? Đất nuôi trồng thủy sản",
                lines.get(proposal.lineIndex()).substring(proposal.start(), proposal.end()));
        assertTrue(LabelledFieldExtraction.hasUnpairedLandAreas("Đất ở 200m² và Đất nuôi trồng thủy sản"));
        assertTrue(!LabelledFieldExtraction.hasUnpairedLandAreas("Đất ở 200m² và Đất nuôi trồng thủy sản 477,2 m²"));
    }

    @Test
    void readsNamesWithNoisyFootnotesAndKeepsUnlabelledAlternativesSeparate() {
        var provider = new LabelledFieldExtraction();
        var rows = List.of("Đơn đăng ký đất đai", "- .....1) Họ và tên 1; ông Nguyễn Văn Mẫu, sinh nãrn: 21/01/1980",
                "2. Thửa đất đăng ký");
        var names = provider.locateRegistration(rows).stream()
                .filter(span -> span.field() == ExtractionDtos.Field.APPLICANT_NAME)
                .map(span -> rows.get(span.lineIndex()).substring(span.start(), span.end())).toList();
        assertEquals(List.of("Nguyễn Văn Mẫu"), names);
        var alternatives = List.of("Đơn đăng ký đất đai", "a) Họ và tên ®; NGUYỄN VĂN MẪU - TRẦN THỊ MẪU");
        var choices = provider.locateRegistration(alternatives).stream()
                .filter(span -> span.field() == ExtractionDtos.Field.APPLICANT_NAME)
                .map(span -> alternatives.get(span.lineIndex()).substring(span.start(), span.end())).toList();
        assertEquals(List.of("NGUYỄN VĂN MẪU", "TRẦN THỊ MẪU"), choices);
    }

    @Test
    void readsDamagedTotalUnitOnlyWhenAdjacentEntryIdentifiesSquareMetres() {
        var rows = List.of("c) Diện tích '#: 73,5 ?; sử dụng chung: 70,5 m²; sử dụng riêng: 3 m²");
        var total = LabelledFieldExtraction.locateTotalArea(rows).getFirst();
        assertEquals("73,5", rows.getFirst().substring(total.start(), total.end()));
        var brokenBullet = List.of("€) Diện tích '9: 65,0 m?; sử dụng chung: 65,0 m?");
        var repairedTotal = LabelledFieldExtraction.locateTotalArea(brokenBullet).getFirst();
        assertEquals("65,0", brokenBullet.getFirst().substring(repairedTotal.start(), repairedTotal.end()));
        assertTrue(LabelledFieldExtraction.locateTotalArea(
                List.of("c) Diện tích: 7 3 ?; sử dụng chung: 70,5 m²")).isEmpty());
        assertTrue(LabelledFieldExtraction.locateTotalArea(
                List.of("c) Diện tích: 73,5 ?; sử dụng chung: ........")).isEmpty());
    }

    @Test
    void readsApplicantWhenSeparatorOrBirthYearLabelIsBroken() {
        var lines = List.of("1. Người sử dụng đất",
                "a) Họ và tên X?; Nguyễn Văn Mẫu, sinh",
                "Giấy tờ: CCCD", "2. Thửa đất đăng ký");
        var proposals = new LabelledFieldExtraction().locateRegistration(lines);
        var name = proposals.stream().filter(span -> span.field() == ExtractionDtos.Field.APPLICANT_NAME).findFirst().orElseThrow();
        assertEquals("Nguyễn Văn Mẫu", lines.get(name.lineIndex()).substring(name.start(), name.end()));
    }

    @Test
    void readsApplicantOnTheNextLineAndSeparatesExplicitJointApplicant() {
        var lines = List.of("1. Người sử dụng đất", "a) Họ và tên (1)",
                "Ông Nguyễn Văn Mẫu và bà Trần Thị Mẫu; năm sinh: 1970",
                "b) Địa chỉ: Địa chỉ giả lập", "2. Thửa đất đăng ký");
        var proposals = new LabelledFieldExtraction().locateRegistration(lines);
        for (var field : List.of(ExtractionDtos.Field.APPLICANT_NAME, ExtractionDtos.Field.SHARED_USER)) {
            var name = proposals.stream().filter(span -> span.field() == field).findFirst().orElseThrow();
            String expected = field == ExtractionDtos.Field.APPLICANT_NAME ? "Nguyễn Văn Mẫu" : "Trần Thị Mẫu";
            assertEquals(2, name.lineIndex());
            assertEquals(expected, lines.get(name.lineIndex()).substring(name.start(), name.end()));
        }
    }

    @Test
    void rereadsMissingApplicantInAnOcrCropWithPageEvidence() throws Exception {
        try (var pdf = new PDDocument()) {
            pdf.addPage(new PDPage());
            var calls = new java.util.concurrent.atomic.AtomicInteger();
            var extraction = new DocumentExtraction(new LabelledFieldExtraction(), image -> switch (calls.getAndIncrement()) {
                case 0 -> List.of(ocrLine("Đơn đăng ký đất đai", 100, 100, 270, 125),
                        ocrLine("CCCD số: 123", 100, 245, 260, 270));
                case 1 -> List.of(ocrLine("Họ và tên Nguyễn Văn Mẫu", 60, 28, 380, 58));
                default -> throw new AssertionError("Unexpected extra OCR read");
            });
            var result = extraction.extract(pdfBytes(pdf), MediaType.APPLICATION_PDF,
                    java.util.Set.of(1), DOCUMENT_ID, 1);
            var name = result.fields().stream().filter(finding -> finding.field() == ExtractionDtos.Field.APPLICANT_NAME)
                    .findFirst().orElseThrow().candidates().getFirst();
            assertEquals(2, calls.get());
            assertEquals("Nguyễn Văn Mẫu", name.normalizedValue());
            assertEquals(1, name.evidence().locator().page());
            assertEquals(4, name.evidence().locator().bbox().size());
        }
    }

    @Test
    void readsRegistrationAreaTypesHistoryAndAssetsFromTheirOwnLabels() throws Exception {
        var extraction = new DocumentExtraction(new LabelledFieldExtraction(), ignored -> {
            throw new AssertionError("The PDF text contains the form values");
        });
        var result = extraction.extract(textPdf(List.of("Đơn đăng ký đất đai", "2. Thửa đất đăng ký",
                        "c) Diện tích (6): 452 m2; sử dụng chung: 430 m2; sử dụng riêng: 22 m2",
                        "d) Sử dụng vào mục đích: Đất ở 200 m2, đất trồng cây lâu năm 252 m2", "Từ thời điểm: Năm 2004",
                        "e) Nguồn gốc sử dụng đất: Nhận chuyển nhượng",
                        "theo hồ sơ kê khai. Trong quá trình sử dụng, gia đình xây nhà cấp 4.",
                        "3. Nhà ở, công trình xây dựng",
                        "a) Loại nhà ở, công trình xây dựng: Nhà cấp 4",
                        "b) Diện tích xây dựng: 95 m2",
                        "đ) Số tầng: 1 tầng",
                        "4. Đề nghị của người sử dụng đất")), MediaType.APPLICATION_PDF, java.util.Set.of(1), DOCUMENT_ID, 1);
        var findings = new java.util.EnumMap<ExtractionDtos.Field, List<ExtractionDtos.Candidate>>(ExtractionDtos.Field.class);
        for (var finding : result.fields()) findings.put(finding.field(), finding.candidates());
        assertEquals("452", findings.get(ExtractionDtos.Field.DECLARED_AREA_M2).getFirst().normalizedValue());
        assertEquals("Đất ở 200 m2, đất trồng cây lâu năm 252 m2",
                findings.get(ExtractionDtos.Field.LAND_TYPE).getFirst().originalValue());
        var origin = findings.get(ExtractionDtos.Field.LAND_ORIGIN).getFirst();
        assertEquals("Nhận chuyển nhượng theo hồ sơ kê khai. Trong quá trình sử dụng, gia đình xây nhà cấp 4.",
                origin.normalizedValue());
        assertEquals(1, origin.evidence().locator().page());
        assertEquals(4, origin.evidence().locator().bbox().size());
        assertEquals("Năm 2004", findings.get(ExtractionDtos.Field.FIRST_USE).getFirst().normalizedValue());
        assertEquals("gia đình xây nhà cấp 4.", findings.get(ExtractionDtos.Field.LAND_HISTORY).getFirst().normalizedValue());
        assertEquals("95", findings.get(ExtractionDtos.Field.BUILDING_AREA_M2).getFirst().normalizedValue());
        assertEquals("1", findings.get(ExtractionDtos.Field.FLOORS).getFirst().normalizedValue());
        assertTrue(findings.get(ExtractionDtos.Field.DWELLING).stream()
                .anyMatch(candidate -> "Nhà cấp 4".equals(candidate.normalizedValue())));
    }

    @Test
    void readsTheCompleteLandOriginParagraphFromTheRegistrationForm() throws Exception {
        List<String> origin = List.of(
                "Gia đình nhận chuyển nhượng theo hồ sơ kê khai.",
                "Sau khi nhận bàn giao, gia đình sử dụng phần đất này.",
                "Việc sử dụng được ghi nhận trong hồ sơ lưu tại địa phương.",
                "Tài liệu kê khai mô tả quá trình sử dụng qua từng thời kỳ.",
                "Gia đình tiếp tục sử dụng đất theo nội dung đã kê khai.",
                "Thông tin chuyển nhượng được ghi trong giấy tờ kèm theo.",
                "Trong quá trình sử dụng, gia đình có sửa lại hàng rào.",
                "Phần đất còn lại tiếp tục được dùng làm vườn.",
                "Đoạn này là dòng cuối của phần khai về nguồn gốc.");
        var page = new java.util.ArrayList<>(List.of("Đơn đăng ký đất đai",
                "e) Nguồn gốc sử dụng đất? " + origin.getFirst()));
        page.addAll(origin.subList(1, origin.size()));
        page.add("Hiện trạng sử dụng đất: Có công trình.");
        page.add("4. Tài sản gắn liền với đất");
        var extraction = new DocumentExtraction(new LabelledFieldExtraction(), ignored -> {
            throw new AssertionError("The PDF text contains the complete land origin");
        });
        var result = extraction.extract(textPdf(page), MediaType.APPLICATION_PDF, java.util.Set.of(1), DOCUMENT_ID, 1);
        var candidates = result.fields().stream().filter(finding -> finding.field() == ExtractionDtos.Field.LAND_ORIGIN)
                .findFirst().orElseThrow().candidates();
        assertEquals(List.of(String.join(" ", origin)),
                candidates.stream().map(ExtractionDtos.Candidate::normalizedValue).toList());
        assertEquals(1, candidates.getFirst().evidence().locator().page());
        assertEquals(4, candidates.getFirst().evidence().locator().bbox().size());
    }

    @Test
    void recoversMissingFieldsFromTheRegistrationParcelSection() throws Exception {
        var calls = new java.util.concurrent.atomic.AtomicInteger();
        var extraction = new DocumentExtraction(new LabelledFieldExtraction(), image -> switch (calls.getAndIncrement()) {
            case 0 -> List.of(ocrLine("Đơn đăng ký đất đai", 100, 100, 450, 125),
                    ocrLine("2. Thửa đất đăng ký", 100, 300, 450, 325),
                    ocrLine("a) Thửa đất số: 53", 100, 410, 500, 434),
                    ocrLine("g) Có quyền hoặc hạn chế quyền", 100, 690, 510, 714));
            case 1 -> List.of(ocrLine("a) Thửa đất số: 53; Tờ bản đồ số: 46", 20, 50, 350, 76),
                    ocrLine("b) Địa chỉ thửa đất: Địa chỉ kiểm thử", 20, 90, 350, 115),
                    ocrLine("c) Diện tích: 402,5 m2", 20, 140, 330, 166),
                    ocrLine("e) Nguồn gốc sử dụng đất: Gia đình khai hoang.", 20, 185, 365, 212),
                    ocrLine("g) Có quyền hoặc hạn chế quyền", 20, 225, 350, 250));
            default -> throw new AssertionError("Unexpected extra OCR read");
        });
        var result = extraction.extract(textPdf(List.of()), MediaType.APPLICATION_PDF, java.util.Set.of(1), DOCUMENT_ID, 1);
        var findings = new java.util.EnumMap<ExtractionDtos.Field, List<ExtractionDtos.Candidate>>(ExtractionDtos.Field.class);
        for (var finding : result.fields()) findings.put(finding.field(), finding.candidates());
        assertEquals(2, calls.get());
        assertEquals("46", findings.get(ExtractionDtos.Field.SHEET_NUMBER).getFirst().normalizedValue());
        assertEquals("402.5", findings.get(ExtractionDtos.Field.DECLARED_AREA_M2).getFirst().normalizedValue());
        var origin = findings.get(ExtractionDtos.Field.LAND_ORIGIN).getFirst();
        assertEquals("Gia đình khai hoang.", origin.normalizedValue());
        assertEquals(1, origin.evidence().locator().page());
    }

    @Test
    void readsCurrentRegistrationIdentifiersWithoutTreatingFootnotesOrOldNumbersAsCandidates() throws Exception {
        var extraction = new DocumentExtraction(new LabelledFieldExtraction(), ignored -> {
            throw new AssertionError("The PDF text has the identifiers");
        });
        var result = extraction.extract(textPdf(List.of("Đơn đăng ký đất đai",
                        "a) Thửa đất số(4a): 125 (76+77 cũ); Tờ bản đồ số(4b): 08 mới (02 cũ)",
                        "Lịch sử thửa đất số: 76")), MediaType.APPLICATION_PDF, java.util.Set.of(1), DOCUMENT_ID, 1);
        assertEquals(List.of("08"), result.fields().get(0).candidates().stream()
                .map(ExtractionDtos.Candidate::normalizedValue).toList());
        assertEquals(List.of("125"), result.fields().get(1).candidates().stream()
                .map(ExtractionDtos.Candidate::normalizedValue).toList());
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
    static byte[] textPdf(List<String>... pages) throws IOException {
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

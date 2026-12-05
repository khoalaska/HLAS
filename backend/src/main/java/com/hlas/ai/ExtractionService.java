package com.hlas.ai;

import java.awt.Color;
import java.awt.geom.AffineTransform;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.Writer;
import java.math.BigDecimal;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.regex.Pattern;

import javax.imageio.ImageIO;
import javax.imageio.ImageReader;
import javax.imageio.metadata.IIOMetadataNode;
import javax.imageio.stream.MemoryCacheImageInputStream;

import org.apache.pdfbox.Loader;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.pdmodel.PDPage;
import org.apache.pdfbox.rendering.ImageType;
import org.apache.pdfbox.rendering.PDFRenderer;
import org.apache.pdfbox.rendering.RenderDestination;
import org.apache.pdfbox.text.PDFTextStripper;
import org.apache.pdfbox.text.TextPosition;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import org.w3c.dom.NodeList;

import com.hlas.ai.ExtractionDtos.Candidate;
import com.hlas.ai.ExtractionDtos.Evidence;
import com.hlas.ai.ExtractionDtos.Failure;
import com.hlas.ai.ExtractionDtos.Field;
import com.hlas.ai.ExtractionDtos.Finding;
import com.hlas.ai.ExtractionDtos.FindingStatus;
import com.hlas.ai.ExtractionDtos.Line;
import com.hlas.ai.ExtractionDtos.Locator;
import com.hlas.ai.ExtractionDtos.LocatorType;
import com.hlas.ai.ExtractionDtos.Method;
import com.hlas.ai.ExtractionDtos.Request;
import com.hlas.ai.ExtractionDtos.Result;
import com.hlas.ai.ExtractionDtos.Word;
import com.hlas.document.CaseDocumentService;
import tools.jackson.databind.JsonNode;

@Service
class ExtractionService {
    private static final int MAX_PAGES = 4;
    private static final int MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
    private static final int MAX_IMAGE_PIXELS = 12_000_000;
    private static final int MAX_IMAGE_SIDE = 5_000;
    private static final int MAX_PAGE_TEXT = 120_000;
    private static final int MAX_LINE_LENGTH = 1_000;
    private static final int MAX_VALUE_LENGTH = 255;
    private static final int MAX_CANDIDATES_PER_FIELD = 30;
    private static final float PDF_OCR_SCALE = 170f / 72;
    private static final Pattern IDENTIFIER = Pattern.compile("[0-9][\\p{L}\\p{N}]*(?:[-/][\\p{L}\\p{N}]+)*");
    private static final Pattern NAME = Pattern.compile("[\\p{L}\\p{M} .’'-]+");
    private static final Pattern AREA = Pattern.compile("([0-9]+(?:[.,][0-9]+)?)\\h*(m[²2]|m\\^2)?", Pattern.CASE_INSENSITIVE);
    private static final Pattern GROUPING_AMBIGUOUS = Pattern.compile("[1-9][0-9]{0,2}[.,][0-9]{3}");
    private static final Set<String> UNKNOWN = Set.of("chưa xác định", "không rõ", "không đọc được", "n/a", "không có");

    private final CaseDocumentService documents;
    private final ExtractionProvider provider;
    private final TesseractOcr ocr;
    private final Semaphore slots = new Semaphore(2);

    ExtractionService(CaseDocumentService documents, ExtractionProvider provider, TesseractOcr ocr) {
        this.documents = documents;
        this.provider = provider;
        this.ocr = ocr;
    }

    Result suggest(UUID ownerId, UUID caseId, UUID documentId, Request request) {
        Set<Integer> pages = requestedPages(request.pages());
        JsonNode revision = request.revision();
        if (revision == null || !revision.isIntegralNumber() || !revision.canConvertToLong() || revision.longValue() < 1) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Cần phiên bản hồ sơ đang xem.");
        }
        var document = documents.content(ownerId, caseId, documentId);
        if (!slots.tryAcquire()) throw Failure.EXTRACTION_BUSY.exception();
        try {
            MediaType type = document.getHeaders().getContentType();
            boolean pdf = MediaType.APPLICATION_PDF.equals(type);
            if (!pdf && !MediaType.IMAGE_PNG.equals(type) && !MediaType.IMAGE_JPEG.equals(type)) {
                throw new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE);
            }
            if (!pdf && !pages.equals(Set.of(1))) throw invalidPages();
            if (document.getHeaders().getContentLength() > MAX_DOCUMENT_BYTES) throw Failure.EXTRACTION_LIMIT.exception();
            byte[] data;
            try (var input = document.getBody().getInputStream()) {
                data = input.readNBytes(MAX_DOCUMENT_BYTES + 1);
            }
            if (data.length > MAX_DOCUMENT_BYTES) throw Failure.EXTRACTION_LIMIT.exception();
            var found = new EnumMap<Field, List<Candidate>>(Field.class);
            if (pdf) {
                fromPdf(data, pages, documentId, found);
            } else {
                BufferedImage image = decodeImage(data, MediaType.IMAGE_JPEG.equals(type));
                collect(ocr.read(image), Method.OCR, LocatorType.IMAGE_REGION, image, documentId, 1, found);
            }
            // Revision là mốc của bản hồ sơ đang xem; PATCH sẽ kiểm tra lại khi lưu.
            return new Result(documentId, revision.longValue(), findings(found));
        } catch (IOException failure) {
            throw Failure.DOCUMENT_UNREADABLE.exception();
        } finally {
            slots.release();
        }
    }

    private static Set<Integer> requestedPages(JsonNode pages) {
        if (pages == null || !pages.isArray() || pages.isEmpty() || pages.size() > MAX_PAGES) throw invalidPages();
        Set<Integer> selected = new LinkedHashSet<>();
        for (JsonNode page : pages) {
            if (!page.isIntegralNumber() || !page.canConvertToInt() || page.intValue() < 1 || !selected.add(page.intValue())) {
                throw invalidPages();
            }
        }
        return selected;
    }

    private void fromPdf(byte[] data, Set<Integer> pages, UUID documentId, EnumMap<Field, List<Candidate>> found) throws IOException {
        try (PDDocument pdf = Loader.loadPDF(data)) {
            if (pdf.isEncrypted()) throw Failure.DOCUMENT_UNREADABLE.exception();
            if (pages.stream().anyMatch(page -> page > pdf.getNumberOfPages())) throw invalidPages();
            PDFRenderer renderer = new PDFRenderer(pdf);
            renderer.setSubsamplingAllowed(true);
            renderer.setAnnotationsFilter(annotation -> false);
            VisiblePageTextStripper stripper = new VisiblePageTextStripper();
            stripper.setSortByPosition(true);
            for (int page : pages) {
                PDPage sourcePage = pdf.getPage(page - 1);
                var text = new BoundedText();
                stripper.selectView(sourcePage);
                stripper.setStartPage(page);
                stripper.setEndPage(page);
                stripper.writeText(pdf, text);
                String pageText = text.content.toString();
                List<Line> lines = pageText.lines().map(line -> new Line(line, List.of())).toList();
                boolean hasCandidate = collect(lines, Method.PDF_TEXT, LocatorType.PDF_REGION, null, documentId, page, found);
                if (!hasCandidate && !usableText(pageText)) {
                    BufferedImage image = renderPage(renderer, sourcePage, page - 1);
                    collect(ocr.read(image), Method.OCR, LocatorType.PDF_REGION, image, documentId, page, found);
                }
            }
        }
    }

    private static boolean usableText(String text) {
        long letters = text.codePoints().filter(Character::isLetter).limit(8).count();
        return letters >= 8 && text.indexOf('\uFFFD') < 0;
    }

    private static BufferedImage renderPage(PDFRenderer renderer, PDPage page, int index) throws IOException {
        var crop = page.getCropBox();
        double width = crop.getWidth();
        double height = crop.getHeight();
        if (!Double.isFinite(width) || !Double.isFinite(height) || width <= 0 || height <= 0) {
            throw Failure.DOCUMENT_UNREADABLE.exception();
        }
        double maxScale = Math.min(MAX_IMAGE_SIDE / Math.max(width, height), Math.sqrt(MAX_IMAGE_PIXELS / (width * height)));
        float scale = (float) Math.min(PDF_OCR_SCALE, maxScale);
        if (scale < .25f) throw Failure.EXTRACTION_LIMIT.exception();
        return renderer.renderImage(index, scale, ImageType.RGB, RenderDestination.VIEW);
    }

    private static BufferedImage decodeImage(byte[] data, boolean jpeg) throws IOException {
        try (var input = new MemoryCacheImageInputStream(new ByteArrayInputStream(data))) {
            var readers = ImageIO.getImageReaders(input);
            if (!readers.hasNext()) throw Failure.DOCUMENT_UNREADABLE.exception();
            ImageReader reader = readers.next();
            try {
                String expected = jpeg ? "JPEG" : "PNG";
                if (!expected.equalsIgnoreCase(reader.getFormatName())) throw Failure.DOCUMENT_UNREADABLE.exception();
                reader.setInput(input);
                int width = reader.getWidth(0);
                int height = reader.getHeight(0);
                if (width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE || (long) width * height > MAX_IMAGE_PIXELS) {
                    throw Failure.EXTRACTION_LIMIT.exception();
                }
                return orient(reader.read(0), imageOrientation(reader, jpeg));
            } finally {
                reader.dispose();
            }
        }
    }

    private static int imageOrientation(ImageReader reader, boolean jpeg) throws IOException {
        var metadata = reader.getImageMetadata(0);
        if (metadata == null) return 1;
        String tree = jpeg ? "javax_imageio_jpeg_image_1.0" : "javax_imageio_png_1.0";
        var root = (IIOMetadataNode) metadata.getAsTree(tree);
        NodeList nodes = root.getElementsByTagName(jpeg ? "unknown" : "UnknownChunk");
        for (int index = 0; index < nodes.getLength(); index++) {
            var node = (IIOMetadataNode) nodes.item(index);
            if (!(node.getUserObject() instanceof byte[] bytes)) continue;
            if (jpeg && "225".equals(node.getAttribute("MarkerTag")) && bytes.length >= 6
                    && bytes[0] == 'E' && bytes[1] == 'x' && bytes[2] == 'i' && bytes[3] == 'f'
                    && bytes[4] == 0 && bytes[5] == 0) {
                return exifOrientation(ByteBuffer.wrap(bytes, 6, bytes.length - 6).slice());
            }
            if (!jpeg && "eXIf".equals(node.getAttribute("type"))) return exifOrientation(ByteBuffer.wrap(bytes));
        }
        return 1;
    }

    private static int exifOrientation(ByteBuffer tiff) {
        if (tiff.limit() < 8) throw Failure.DOCUMENT_UNREADABLE.exception();
        int byteOrder = tiff.getShort(0);
        if (byteOrder == 0x4949) {
            tiff.order(ByteOrder.LITTLE_ENDIAN);
        } else if (byteOrder != 0x4d4d) {
            throw Failure.DOCUMENT_UNREADABLE.exception();
        }
        int offset = tiff.getInt(4);
        if (tiff.getShort(2) != 42 || offset < 8 || offset > tiff.limit() - 2) throw Failure.DOCUMENT_UNREADABLE.exception();
        int entries = Short.toUnsignedInt(tiff.getShort(offset));
        int first = offset + 2;
        if ((long) first + entries * 12L > tiff.limit()) throw Failure.DOCUMENT_UNREADABLE.exception();
        for (int index = 0; index < entries; index++) {
            int entry = first + index * 12;
            if (tiff.getShort(entry) != 0x0112) continue;
            int orientation = tiff.getShort(entry + 8);
            if (tiff.getShort(entry + 2) != 3 || tiff.getInt(entry + 4) != 1 || orientation < 1 || orientation > 8) {
                throw Failure.DOCUMENT_UNREADABLE.exception();
            }
            return orientation;
        }
        return 1;
    }

    private static BufferedImage orient(BufferedImage original, int orientation) {
        if (orientation == 1) return original;
        int width = original.getWidth();
        int height = original.getHeight();
        AffineTransform transform = switch (orientation) {
            case 2 -> new AffineTransform(-1, 0, 0, 1, width, 0);
            case 3 -> new AffineTransform(-1, 0, 0, -1, width, height);
            case 4 -> new AffineTransform(1, 0, 0, -1, 0, height);
            case 5 -> new AffineTransform(0, 1, 1, 0, 0, 0);
            case 6 -> new AffineTransform(0, 1, -1, 0, height, 0);
            case 7 -> new AffineTransform(0, -1, -1, 0, height, width);
            case 8 -> new AffineTransform(0, -1, 1, 0, 0, width);
            default -> throw Failure.DOCUMENT_UNREADABLE.exception();
        };
        // Hệ tọa độ vùng OCR theo hình đã xoay giống trình xem.
        var image = new BufferedImage(orientation >= 5 ? height : width, orientation >= 5 ? width : height,
                BufferedImage.TYPE_INT_RGB);
        var graphics = image.createGraphics();
        try {
            graphics.setColor(Color.WHITE);
            graphics.fillRect(0, 0, image.getWidth(), image.getHeight());
            graphics.drawImage(original, transform, null);
        } finally {
            graphics.dispose();
        }
        return image;
    }

    private boolean collect(List<Line> lines, Method method, LocatorType locatorType, BufferedImage image,
                            UUID documentId, int page, EnumMap<Field, List<Candidate>> found) {
        boolean hasCandidate = false;
        for (Line line : lines) {
            if (line.text().length() > MAX_LINE_LENGTH) throw Failure.EXTRACTION_LIMIT.exception();
        }
        for (var span : provider.locate(lines.stream().map(Line::text).toList())) {
            if (span.lineIndex() < 0 || span.lineIndex() >= lines.size()) continue;
            Line line = lines.get(span.lineIndex());
            if (span.start() < 0 || span.end() > line.text().length() || span.start() >= span.end()) continue;
            String original = line.text().substring(span.start(), span.end());
            String value = cleanValue(original);
            if (!acceptable(span.field(), value)) continue;
            List<Double> box = null;
            if (method == Method.OCR) {
                box = bounds(line.words(), span.start(), span.end(), image.getWidth(), image.getHeight());
                if (box == null) continue;
            }
            Integer locatorPage = locatorType == LocatorType.PDF_REGION ? page : null;
            var evidence = new Evidence(method, line.text().strip(), locatorType, new Locator(1, locatorPage, box));
            var candidates = found.computeIfAbsent(span.field(), ignored -> new ArrayList<>());
            if (candidates.size() >= MAX_CANDIDATES_PER_FIELD) throw Failure.EXTRACTION_LIMIT.exception();
            candidates.add(new Candidate(original, normalized(span.field(), value), documentId, page, evidence));
            hasCandidate = true;
        }
        return hasCandidate;
    }

    private static String cleanValue(String raw) {
        return Normalizer.normalize(raw.strip().replaceAll("\\h+", " "), Normalizer.Form.NFC);
    }

    private static boolean acceptable(Field field, String value) {
        if (value.isBlank() || value.length() > MAX_VALUE_LENGTH || value.indexOf('\uFFFD') >= 0 || UNKNOWN.contains(value.toLowerCase(Locale.ROOT))
                || value.codePoints().anyMatch(Character::isISOControl)) return false;
        return switch (field) {
            case SHEET_NUMBER, PARCEL_NUMBER -> value.length() <= 30 && IDENTIFIER.matcher(value).matches();
            case LAND_USER -> NAME.matcher(value).matches() && value.codePoints().anyMatch(Character::isLetter);
            case LAND_TYPE -> value.codePoints().anyMatch(Character::isLetter);
            case DECLARED_AREA_M2 -> AREA.matcher(value).matches();
        };
    }

    private static String normalized(Field field, String value) {
        if (field == Field.LAND_TYPE) return null;
        if (field != Field.DECLARED_AREA_M2) return value;
        var area = AREA.matcher(value);
        if (!area.matches() || area.group(2) == null || GROUPING_AMBIGUOUS.matcher(area.group(1)).matches()) return null;
        BigDecimal squareMeters = new BigDecimal(area.group(1).replace(',', '.'));
        if (squareMeters.signum() <= 0) return null;
        return squareMeters.stripTrailingZeros().toPlainString();
    }

    private static List<Double> bounds(List<Word> words, int start, int end, int width, int height) {
        int left = width;
        int top = height;
        int right = 0;
        int bottom = 0;
        for (Word word : words) {
            if (word.start() >= end || word.end() <= start) continue;
            left = Math.min(left, word.left());
            top = Math.min(top, word.top());
            right = Math.max(right, word.right());
            bottom = Math.max(bottom, word.bottom());
        }
        if (left >= right || top >= bottom) return null;
        return List.of(left / (double) width, top / (double) height, right / (double) width, bottom / (double) height);
    }

    private static List<Finding> findings(EnumMap<Field, List<Candidate>> found) {
        List<Finding> fields = new ArrayList<>();
        for (Field field : Field.values()) {
            List<Candidate> candidates = found.getOrDefault(field, List.of());
            FindingStatus status = FindingStatus.UNDETERMINED;
            if (!candidates.isEmpty()) {
                long values = candidates.stream().map(candidate -> candidate.normalizedValue() == null
                        ? cleanValue(candidate.originalValue()) : candidate.normalizedValue()).distinct().limit(2).count();
                status = values > 1 ? FindingStatus.CONFLICT : FindingStatus.PROPOSED;
            }
            fields.add(new Finding(field, status, List.copyOf(candidates)));
        }
        return fields;
    }

    private static ResponseStatusException invalidPages() {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, "Chọn từ 1 đến 4 trang hợp lệ và không trùng nhau.");
    }

    private static final class VisiblePageTextStripper extends PDFTextStripper {
        private float viewWidth;
        private float viewHeight;

        void selectView(PDPage page) {
            var crop = page.getCropBox();
            int rotation = page.getRotation();
            boolean quarterTurn = rotation == 90 || rotation == 270;
            viewWidth = quarterTurn ? crop.getHeight() : crop.getWidth();
            viewHeight = quarterTurn ? crop.getWidth() : crop.getHeight();
            if (!Float.isFinite(viewWidth) || !Float.isFinite(viewHeight) || viewWidth <= 0 || viewHeight <= 0) {
                throw Failure.DOCUMENT_UNREADABLE.exception();
            }
        }

        @Override
        protected void processTextPosition(TextPosition character) {
            // Lọc theo tọa độ trang đã cắt và xoay của PDFBox.
            float x = character.getX();
            float y = character.getY();
            if (x >= 0 && x < viewWidth && y >= 0 && y < viewHeight) {
                super.processTextPosition(character);
            }
        }
    }

    private static final class BoundedText extends Writer {
        private final StringBuilder content = new StringBuilder();

        @Override
        public void write(char[] buffer, int offset, int length) {
            if (length > MAX_PAGE_TEXT - content.length()) throw Failure.EXTRACTION_LIMIT.exception();
            content.append(buffer, offset, length);
        }

        @Override public void flush() {}
        @Override public void close() {}
    }
}

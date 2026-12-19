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
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.function.Function;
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
import org.springframework.http.MediaType;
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
import com.hlas.ai.ExtractionDtos.Result;
import com.hlas.ai.ExtractionDtos.Word;

final class DocumentExtraction {
    private static final int MAX_IMAGE_PIXELS = 12_000_000;
    static final int MAX_TABLE_IMAGE_PIXELS = 1_000_000;
    private static final int MAX_IMAGE_SIDE = 5_000;
    private static final int MAX_PAGE_TEXT = 120_000;
    private static final int MAX_LINE_LENGTH = 1_000;
    private static final int MAX_VALUE_LENGTH = 255;
    private static final int MAX_CANDIDATES_PER_FIELD = 30;
    private static final float PDF_OCR_SCALE = 280f / 72;
    private static final int TEXT_BOX_SCALE = 10_000;
    private static final String IDENTIFIER_TEXT = "[0-9][\\p{L}\\p{N}]*(?:[-/][\\p{L}\\p{N}]+)*";
    private static final String PARENTHESIZED_NUMBER = "\\h*\\([0-9]{1,4}\\)";
    private static final Pattern IDENTIFIER = Pattern.compile(IDENTIFIER_TEXT);
    private static final Pattern PRINTED_PARCEL_NUMBER = Pattern.compile(IDENTIFIER_TEXT + "(?:" + PARENTHESIZED_NUMBER + ")?");
    private static final Pattern NAME = Pattern.compile("[\\p{L}\\p{M} .’'-]+");
    private static final Pattern AREA = Pattern.compile("([0-9]+(?:[.,][0-9]+)?)\\h*(m[²2]|m\\^2)?", Pattern.CASE_INSENSITIVE);
    private static final Pattern GROUPING_AMBIGUOUS = Pattern.compile("[1-9][0-9]{0,2}[.,][0-9]{3}");
    private static final Set<String> UNKNOWN = Set.of("chưa xác định", "không rõ", "không đọc được", "n/a", "không có");

    private static final Pattern XY_HEADER = Pattern.compile(
            "(?iu)^\\h*(?:(?:stt|số\\h*(?:hiệu\\h*)?điểm|tên\\h*điểm|điểm)\\h+)?"
            + "x\\h*(?:\\(m\\))?\\h+y\\h*(?:\\(m\\))?\\h*$");
    private static final Pattern XY_ROW = Pattern.compile(
            "^\\h*(\\d{1,5})\\h+([+-]?\\d{1,12}(?:[.,]\\d{1,9})?)\\h+([+-]?\\d{1,12}(?:[.,]\\d{1,9})?)\\h*$");
    private static final Pattern CRS_NOTE = Pattern.compile("(?iu)(?:VN\\h*[-–]?\\h*2000|EPSG\\h*:\\h*\\d{4,6})");

    private static final Pattern TABLE_CONTEXT = Pattern.compile("(?iu)(?<!\\p{L})(?:tọa|toạ|toa)\\h+(?:độ|do|dộ)(?!\\p{L})");
    private static final Pattern TABLE_NUMBERS = Pattern.compile(
            "(?<![\\d.,])([+-]?\\d{5,8}[.,]\\d{1,6})(?:\\h+|\\h*[|:;]\\h*)([+-]?\\d{5,8}[.,]\\d{1,6})(?![\\d.,])");
    private static final Pattern OCR_IDENTIFIER = Pattern.compile(
            "(?iu)\\b(" + LabelledFieldExtraction.PARCEL_LABEL + "|" + LabelledFieldExtraction.SHEET_LABEL + ")"
            + "\\h*[:：=]?\\h*(" + IDENTIFIER_TEXT + ")(?![\\p{L}\\p{N}.,/-])"
            + "(" + PARENTHESIZED_NUMBER + ")?");
    private static final Pattern SQUARE_METERS_IN_LABEL = Pattern.compile("(?iu)\\(\\h*m[²2]\\h*\\)\\h*[:：=]\\h*$");
    private static final Pattern CROPPED_ROW = Pattern.compile(
            "^([^\\s]{1,3})\\h+([+-]?\\d{5,12}(?:[.,]\\d{1,9})?)\\h+"
            + "([+-]?\\d{5,12}(?:[.,]\\d{1,9})?)(?:\\h+(\\d{1,8}(?:[.,]\\d{1,9})?))?(?:\\h+[|_–—-]+)?$");
    private final ExtractionProvider provider;
    private final long[] profile = new long[Phase.values().length];
    private enum Phase { PDF, TEXT, CLASSIFY, RENDER, OCR, EXTRACT, NORMALIZE, EVIDENCE }

    long[] profileMillis() {
        return java.util.Arrays.stream(profile).map(nanos -> java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(nanos)).toArray();
    }

    private void measured(Phase phase, long started) {
        profile[phase.ordinal()] += System.nanoTime() - started;
    }

    private List<Line> readImage(BufferedImage image) {
        long started = System.nanoTime();
        try {
            return ocr.apply(image);
        } finally {
            measured(Phase.OCR, started);
        }
    }

    private String classify(String text, boolean coordinates) {
        long started = System.nanoTime();
        String result = category(text, coordinates);
        measured(Phase.CLASSIFY, started);
        return result;
    }
    private final Function<BufferedImage, List<Line>> ocr;

    DocumentExtraction(ExtractionProvider provider, Function<BufferedImage, List<Line>> ocr) {
        this.provider = provider;
        this.ocr = ocr;
    }

    Result extract(byte[] data, MediaType type, Set<Integer> pages, UUID documentId, long revision) throws IOException {
        var found = new EnumMap<Field, List<Candidate>>(Field.class);
        var tables = new ArrayList<ExtractionDtos.CoordinateTable>();
        var readings = new ArrayList<ExtractionDtos.PageReading>();
        int pageCount = 1;
        String requestedRegion = System.getenv("HLAS_OCR_TABLE_REGION");
        if (requestedRegion != null) {
            double[] bounds = java.util.Arrays.stream(requestedRegion.split(",")).mapToDouble(Double::parseDouble).toArray();
            int page = pages.iterator().next();
            if (MediaType.APPLICATION_PDF.equals(type)) {
                try (PDDocument pdf = Loader.loadPDF(data)) {
                    if (pdf.isEncrypted()) throw Failure.DOCUMENT_UNREADABLE.exception();
                    pageCount = pdf.getNumberOfPages();
                    if (page < 1 || page > pageCount) throw ExtractionService.invalidPages();
                    var renderer = new PDFRenderer(pdf);
                    renderer.setSubsamplingAllowed(true);
                    renderer.setAnnotationsFilter(annotation -> false);
                    BufferedImage image = renderPage(renderer, pdf.getPage(page - 1), page - 1);
                    readSelectedRegion(image, page, LocatorType.PDF_REGION, bounds, tables);
                }
            } else {
                readSelectedRegion(decodeImage(data, MediaType.IMAGE_JPEG.equals(type)), 1,
                        LocatorType.IMAGE_REGION, bounds, tables);
            }
        } else if (MediaType.APPLICATION_PDF.equals(type)) {
            pageCount = fromPdf(data, pages, documentId, found, tables, readings);
        } else {
            BufferedImage image = decodeImage(data, MediaType.IMAGE_JPEG.equals(type));
            List<Line> lines = readImage(image);
            collect(lines, Method.OCR, LocatorType.IMAGE_REGION, image, documentId, 1, found);
            readOcrTables(lines, 1, image, tables, LocatorType.IMAGE_REGION);
        }
        return new Result(documentId, revision, findings(found), pageCount, List.copyOf(tables), List.copyOf(readings));
    }

    private int fromPdf(byte[] data, Set<Integer> pages, UUID documentId, EnumMap<Field, List<Candidate>> found,
                        List<ExtractionDtos.CoordinateTable> tables, List<ExtractionDtos.PageReading> readings) throws IOException {
        long loading = System.nanoTime();
        try (PDDocument pdf = Loader.loadPDF(data)) {
            measured(Phase.PDF, loading);
            if (pdf.isEncrypted()) throw Failure.DOCUMENT_UNREADABLE.exception();
            if (pages.stream().anyMatch(page -> page > pdf.getNumberOfPages())) throw ExtractionService.invalidPages();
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
                long reading = System.nanoTime();
                stripper.writeText(pdf, text);
                measured(Phase.TEXT, reading);
                String pageText = text.content.toString();
                List<Line> lines = stripper.takeLines();
                boolean hasCandidate = collect(lines, Method.PDF_TEXT, LocatorType.PDF_REGION, null, documentId, page, found);
                collectIdentifiers(lines, Method.PDF_TEXT, null, documentId, page, found);
                int previousTables = tables.size();
                collectCoordinates(lines, page, Method.PDF_TEXT, null, tables);
                boolean hasHeader = lines.stream().anyMatch(line -> XY_HEADER.matcher(line.text()).matches()
                        || TABLE_CONTEXT.matcher(line.text()).find());
                if ((!hasCandidate && !usableText(pageText)) || hasHeader && previousTables == tables.size()) {
                    long rendering = System.nanoTime();
                    BufferedImage image = renderPage(renderer, sourcePage, page - 1);
                    measured(Phase.RENDER, rendering);
                    List<Line> ocrLines = readImage(image);
                    collect(ocrLines, Method.OCR, LocatorType.PDF_REGION, image, documentId, page, found);
                    collectIdentifiers(ocrLines, Method.OCR, image, documentId, page, found);
                    if (tables.size() == previousTables) {
                        readOcrTables(ocrLines, page, image, tables, LocatorType.PDF_REGION);
                    }
                    String ocrText = String.join("\n", ocrLines.stream().map(Line::text).toList());
                    readings.add(new ExtractionDtos.PageReading(page, classify(ocrText, tables.size() > previousTables),
                            Method.OCR, ocrText));
                }
                readings.add(new ExtractionDtos.PageReading(page, classify(pageText, tables.size() > previousTables),
                        Method.PDF_TEXT, pageText));
            }
            return pdf.getNumberOfPages();
        }
    }

    private static void collectCoordinates(List<Line> lines, int page, Method method, BufferedImage image,
                                           List<ExtractionDtos.CoordinateTable> tables) {
        String crsText = null;
        for (Line line : lines) {
            if (CRS_NOTE.matcher(line.text()).find()) {
                crsText = line.text().strip();
                break;
            }
        }
        int priorSize = tables.size();
        for (int index = 0; index < lines.size(); index++) {
            Line header = lines.get(index);
            if (!XY_HEADER.matcher(header.text()).matches()) continue;
            var points = new ArrayList<List<String>>();
            var locatedRows = new ArrayList<ExtractionDtos.CoordinateRow>();
            int previousNumber = -1;
            boolean closed = false;
            List<Double> box = coordinateBounds(header, image);
            int rowIndex = index + 1;
            for (; rowIndex < lines.size(); rowIndex++) {
                Line line = lines.get(rowIndex);
                if (line.text().isBlank()) continue;
                var row = XY_ROW.matcher(line.text());
                if (!row.matches()) break;
                int number = Integer.parseInt(row.group(1));
                List<String> point = List.of(row.group(2), row.group(3));
                List<Double> rowBox = coordinateBounds(line, image);
                if (number == 1 && points.size() >= 3 && locatedRows.getFirst().ordinal() == 1
                        && samePoint(point, points.getFirst())) {
                    closed = true;
                    box = unionBox(box, rowBox);
                    break;
                }
                if ((previousNumber >= 0 && number != previousNumber + 1) || points.size() >= 2000) {
                    points.clear();
                    break;
                }
                previousNumber = number;
                points.add(point);
                locatedRows.add(new ExtractionDtos.CoordinateRow(number, point.get(0), point.get(1), null, rowBox));
                box = unionBox(box, rowBox);
            }
            if (points.size() >= 3 && tables.size() < 24) {
                var evidence = new Evidence(method, header.text().strip(), LocatorType.PDF_REGION,
                        new Locator(1, page, box));
                tables.add(new ExtractionDtos.CoordinateTable(page, List.copyOf(points), crsText, evidence,
                        closed ? points.size() : null, List.copyOf(locatedRows)));
            }
            index = rowIndex - 1;
        }
        if (priorSize == tables.size()) collectApproximateTable(lines, page, method, image, crsText, tables);
    }

    private static void collectApproximateTable(List<Line> lines, int page, Method method, BufferedImage image,
                                                String crsText, List<ExtractionDtos.CoordinateTable> tables) {
        int context = -100;
        String heading = "";
        var points = new ArrayList<List<String>>();
        List<Double> box = null;
        for (int index = 0; index < lines.size(); index++) {
            Line line = lines.get(index);
            if (TABLE_CONTEXT.matcher(line.text()).find()) {
                if (points.size() >= 3) break;
                points.clear();
                context = index;
                heading = line.text().strip();
                box = null;
            }
            if (index < context || index - context > 24) continue;
            var pair = TABLE_NUMBERS.matcher(line.text());
            if (!pair.find()) continue;
            var point = List.of(pair.group(1), pair.group(2));
            if (pair.find()) continue;
            if (points.isEmpty() || !points.getLast().equals(point)) points.add(point);
            box = unionBox(box, coordinateBounds(line, image));
        }
        if (points.size() >= 3 && tables.size() < 24) {
            var evidence = new Evidence(method, heading, LocatorType.PDF_REGION, new Locator(1, page, box));
            tables.add(new ExtractionDtos.CoordinateTable(page, List.copyOf(points), crsText, evidence));
        }
    }

    private record TableScanRegion(int left, int top, int right, int bottom) {}
    private record NumberedRow(int number, Word index, Word x, Word y) {}
    private record CroppedRow(int number, int top, List<String> point, String edge, List<Double> bbox) {}

    private void readOcrTables(List<Line> lines, int page, BufferedImage image,
            List<ExtractionDtos.CoordinateTable> tables, LocatorType locatorType) {
        int before = tables.size();
        collectCoordinates(lines, page, Method.OCR, image, tables);
        ExtractionDtos.CoordinateTable initial = tables.size() == before + 1 ? tables.getLast() : null;
        TableScanRegion region = tableScanRegion(lines, image);
        if (region == null && initial != null && initial.evidence().locator().bbox() != null) {
            List<Double> box = initial.evidence().locator().bbox();
            double height = box.get(3) - box.get(1);
            region = regionFromBounds(image, new double[]{box.get(0) - .065, box.get(1) - .055,
                    box.get(2) + .10, box.get(3) + Math.max(.08, height)});
        }
        if (region != null && tables.size() <= before + 1 && tables.size() < 24) {
            var refined = readTableRegion(region, page, image, initial, locatorType);
            if (refined != null && initial == null) tables.add(refined);
            else if (refined != null) tables.set(before, refined);
        }
        if (locatorType == LocatorType.IMAGE_REGION) {
            for (int index = tables.size() - 1; index >= before; index--) {
                var table = tables.get(index);
                var evidence = table.evidence();
                if (evidence.locator().bbox() == null) {
                    tables.remove(index);
                    continue;
                }
                tables.set(index, new ExtractionDtos.CoordinateTable(table.page(), table.points(), table.crsText(),
                        new Evidence(evidence.method(), evidence.excerpt(), locatorType,
                                new Locator(1, null, evidence.locator().bbox())), table.expectedPointCount(), table.rows()));
            }
        }
    }

    private void readSelectedRegion(BufferedImage image, int page, LocatorType locatorType, double[] bounds,
            List<ExtractionDtos.CoordinateTable> tables) {
        var table = readTableRegion(regionFromBounds(image, bounds), page, image, null, locatorType);
        if (table != null) tables.add(table);
    }

    private static TableScanRegion regionFromBounds(BufferedImage image, double[] bounds) {
        return new TableScanRegion(Math.max(0, (int) Math.floor(bounds[0] * image.getWidth())),
                Math.max(0, (int) Math.floor(bounds[1] * image.getHeight())),
                Math.min(image.getWidth(), (int) Math.ceil(bounds[2] * image.getWidth())),
                Math.min(image.getHeight(), (int) Math.ceil(bounds[3] * image.getHeight())));
    }

    private static TableScanRegion tableScanRegion(List<Line> lines, BufferedImage image) {
        var rows = new ArrayList<NumberedRow>();
        String number = "[+-]?\\d{5,12}(?:[.,]\\d{1,6})?";
        for (Line line : lines) {
            List<Word> words = line.words().stream().filter(word ->
                    !wordText(line, word).matches("[|\u0060:'_–—-]+")).toList();
            for (int index = 0; index + 2 < words.size(); index++) {
                Word ordinal = words.get(index);
                Word x = words.get(index + 1);
                Word y = words.get(index + 2);
                if (!wordText(line, ordinal).replace("|", "").matches("[1-9]\\d{0,2}") || !wordText(line, x).matches(number)
                        || !wordText(line, y).matches(number) || x.left() <= ordinal.right() || y.left() <= x.right()) continue;
                int firstHeight = Math.max(1, x.bottom() - x.top());
                if (Math.abs((y.top() + y.bottom()) / 2 - (x.top() + x.bottom()) / 2) > firstHeight) continue;
                rows.add(new NumberedRow(Integer.parseInt(wordText(line, ordinal).replace("|", "")), ordinal, x, y));
                if (rows.size() > 240) return null;
            }
        }
        TableScanRegion candidate = null;
        for (NumberedRow seed : rows) {
            int height = seed.x().bottom() - seed.x().top();
            int tolerance = Math.max(12, height);
            List<NumberedRow> column = rows.stream().filter(row ->
                    Math.abs(row.index().left() - seed.index().left()) <= tolerance
                    && Math.abs(row.x().left() - seed.x().left()) <= tolerance
                    && Math.abs(row.y().left() - seed.y().left()) <= tolerance)
                    .sorted(java.util.Comparator.comparingInt(row -> row.x().top())).toList();
            if (column.size() < 3 || column.size() > 80) continue;
            int first = column.getFirst().x().top();
            int last = column.getLast().x().bottom();
            int typicalHeight = column.stream().mapToInt(row -> row.x().bottom() - row.x().top())
                    .sorted().skip(column.size() / 2).findFirst().orElse(height);
            int left = column.stream().mapToInt(row -> row.index().left()).min().orElseThrow();
            int right = column.stream().mapToInt(row -> row.y().right()).max().orElseThrow();
            int missingLeadingRows = column.getFirst().number() - 1;
            int rowHeight = estimateRowHeight(column, typicalHeight);
            if (rowHeight == 0 || missingLeadingRows > 8) continue;
            // Mở vùng theo nhịp hàng khi lượt đầu không ghép được các dòng đầu.
            int top = first - rowHeight * missingLeadingRows - typicalHeight * 2;
            int bottom = tableGridBottom(image, left, right, last, rowHeight);
            TableScanRegion current = new TableScanRegion(Math.max(0, left - rowHeight),
                    Math.max(0, top - rowHeight), Math.min(image.getWidth(), right + rowHeight * 4),
                    Math.min(image.getHeight(), Math.max(bottom, last + rowHeight * 2)));
            if (candidate != null && (Math.abs(candidate.left() - current.left()) > tolerance
                    || Math.abs(candidate.top() - current.top()) > tolerance)) return null;
            candidate = current;
        }
        return candidate;
    }

    private static int tableGridBottom(BufferedImage image, int left, int right, int last, int rowHeight) {
        int lastRule = last;
        int maxBottom = Math.min(image.getHeight(), last + rowHeight * 32);
        // Theo đường kẻ ngang liền mạch của bảng, kể cả bên dưới dòng OCR cuối.
        for (int y = last; y < maxBottom && y - lastRule <= rowHeight * 3; y++) {
            int dark = 0;
            int samples = 0;
            for (int x = left; x < right; x += 2) {
                int color = image.getRGB(x, y);
                int light = ((color >> 16) & 255) + ((color >> 8) & 255) + (color & 255);
                if (light < 450) dark++;
                samples++;
            }
            if (samples > 0 && dark * 3 >= samples * 2) lastRule = y;
        }
        return Math.min(image.getHeight(), lastRule + Math.max(2, rowHeight / 2));
    }

    private static int estimateRowHeight(List<NumberedRow> rows, int characterHeight) {
        var gaps = new ArrayList<Integer>();
        for (int index = 1; index < rows.size(); index++) {
            NumberedRow before = rows.get(index - 1);
            NumberedRow after = rows.get(index);
            int steps = after.number() - before.number();
            if (steps < 1 || steps > 3) continue;
            int gap = (after.x().top() - before.x().top()) / steps;
            if (gap >= characterHeight && gap <= characterHeight * 5) gaps.add(gap);
        }
        if (gaps.size() < 2) return 0;
        gaps.sort(Integer::compareTo);
        return gaps.get(gaps.size() / 2);
    }

    private static String wordText(Line line, Word word) {
        return line.text().substring(word.start(), word.end());
    }

    private ExtractionDtos.CoordinateTable readTableRegion(TableScanRegion region, int page, BufferedImage image,
            ExtractionDtos.CoordinateTable initial, LocatorType locatorType) {
        int width = region.right() - region.left();
        int height = region.bottom() - region.top();
        if (width <= 0 || height <= 0) return initial;
        BufferedImage cropped = image.getSubimage(region.left(), region.top(), width, height);
        if ((long) width * height > MAX_TABLE_IMAGE_PIXELS) {
            double scale = Math.sqrt(MAX_TABLE_IMAGE_PIXELS / ((double) width * height));
            var scaled = new BufferedImage(Math.max(1, (int) (width * scale)),
                    Math.max(1, (int) (height * scale)), BufferedImage.TYPE_INT_RGB);
            var graphics = scaled.createGraphics();
            try {
                graphics.setRenderingHint(java.awt.RenderingHints.KEY_INTERPOLATION,
                        java.awt.RenderingHints.VALUE_INTERPOLATION_BICUBIC);
                graphics.drawImage(cropped, 0, 0, scaled.getWidth(), scaled.getHeight(), null);
            } finally {
                graphics.dispose();
            }
            cropped = scaled;
        }
        double scaleX = (double) width / cropped.getWidth();
        double scaleY = (double) height / cropped.getHeight();
        var points = new ArrayList<List<String>>();
        var rows = new ArrayList<CroppedRow>();
        // Giữ nguyên giá trị tọa độ đọc từ hai cột của cùng một dòng ảnh.
        for (Line line : readImage(cropped)) {
            var matcher = CROPPED_ROW.matcher(line.text().strip());
            if (!matcher.matches() || line.words().size() < 3 || line.words().size() > 4) continue;
            Word x = line.words().get(1);
            Word y = line.words().get(2);
            if (x.right() >= y.left() || Math.abs(x.top() - y.top()) > Math.max(1, x.bottom() - x.top())) continue;
            String ordinal = matcher.group(1);
            int row = 0;
            if (ordinal.matches("[1-9]\\d{0,2}")) row = Integer.parseInt(ordinal);
            else if (ordinal.equals("l") || ordinal.equals("I")) row = 1;
            Word first = line.words().getFirst();
            Word last = line.words().getLast();
            List<Double> rowBox = List.of((region.left() + first.left() * scaleX) / image.getWidth(),
                    (region.top() + Math.min(first.top(), x.top()) * scaleY) / image.getHeight(),
                    (region.left() + last.right() * scaleX) / image.getWidth(),
                    (region.top() + Math.max(last.bottom(), y.bottom()) * scaleY) / image.getHeight());
            rows.add(new CroppedRow(row, x.top(), List.of(matcher.group(2), matcher.group(3)), matcher.group(4), rowBox));
        }
        int expected = 1;
        boolean closed = false;
        var locatedRows = new ArrayList<ExtractionDtos.CoordinateRow>();
        for (int index = 0; index < rows.size(); index++) {
            CroppedRow row = rows.get(index);
            if (!closed && row.number() == 1 && expected > 3 && samePoint(row.point(), points.getFirst())) {
                closed = true;
                continue;
            }
            if (closed || points.contains(row.point())) return initial;
            boolean firstFromClosure = index == 0 && row.number() == 0 && rows.size() > 3
                    && rows.get(1).number() == 2 && rows.getLast().number() == 1
                    && samePoint(row.point(), rows.getLast().point());
            if (row.number() != expected && !firstFromClosure && !betweenNumberedRows(rows, index, expected)) return initial;
            points.add(row.point());
            locatedRows.add(new ExtractionDtos.CoordinateRow(expected, row.point().get(0), row.point().get(1), row.edge(), row.bbox()));
            expected++;
        }
        if (points.size() < 3 || initial != null && points.size() < initial.points().size()) return initial;
        List<Double> bbox = List.of((double) region.left() / image.getWidth(), (double) region.top() / image.getHeight(),
                (double) region.right() / image.getWidth(), (double) region.bottom() / image.getHeight());
        String excerpt = initial == null ? "Bảng tọa độ X Y" : initial.evidence().excerpt();
        var evidence = new Evidence(Method.OCR, excerpt, locatorType,
                new Locator(1, locatorType == LocatorType.PDF_REGION ? page : null, bbox));
        return new ExtractionDtos.CoordinateTable(page, List.copyOf(points), initial == null ? null : initial.crsText(),
                evidence, closed ? points.size() : null, List.copyOf(locatedRows));
    }

    private static boolean samePoint(List<String> first, List<String> second) {
        return new BigDecimal(first.get(0).replace(',', '.')).compareTo(new BigDecimal(second.get(0).replace(',', '.'))) == 0
                && new BigDecimal(first.get(1).replace(',', '.')).compareTo(new BigDecimal(second.get(1).replace(',', '.'))) == 0;
    }

    private static boolean betweenNumberedRows(List<CroppedRow> rows, int index, int expected) {
        CroppedRow current = rows.get(index);
        if (current.number() != 0 || index == 0 || index + 1 == rows.size()) return false;
        CroppedRow before = rows.get(index - 1);
        CroppedRow after = rows.get(index + 1);
        if (before.number() != expected - 1 || after.number() != expected + 1) return false;
        int upperGap = current.top() - before.top();
        int lowerGap = after.top() - current.top();
        // Chỉ xác định lại số thứ tự khi hai dòng bên cạnh khớp và khoảng cách tương đương.
        return upperGap > 0 && lowerGap > 0 && Math.abs(upperGap - lowerGap) * 4 <= upperGap + lowerGap;
    }

    private static List<Double> unionBox(List<Double> first, List<Double> second) {
        if (first == null) return second;
        if (second == null) return first;
        return List.of(Math.min(first.get(0), second.get(0)), Math.min(first.get(1), second.get(1)),
                Math.max(first.get(2), second.get(2)), Math.max(first.get(3), second.get(3)));
    }

    private static void collectIdentifiers(List<Line> lines, Method method, BufferedImage image, UUID documentId,
                                           int page, EnumMap<Field, List<Candidate>> found) {
        for (Line line : lines) {
            var match = OCR_IDENTIFIER.matcher(line.text());
            while (match.find()) {
                String label = match.group(1).toLowerCase(Locale.ROOT);
                Field field = label.contains("thửa") ? Field.PARCEL_NUMBER : Field.SHEET_NUMBER;
                boolean suffix = field == Field.PARCEL_NUMBER && match.group(3) != null;
                int end = suffix ? match.end(3) : match.end(2);
                String original = line.text().substring(match.start(2), end);
                String value = normalized(field, cleanValue(original), false);
                if (!acceptable(field, cleanValue(original))) continue;
                List<Candidate> candidates = found.computeIfAbsent(field, key -> new ArrayList<>());
                if (candidates.size() >= MAX_CANDIDATES_PER_FIELD || candidates.stream().anyMatch(item ->
                        item.page() == page && value.equals(item.normalizedValue()))) continue;
                List<Double> box = pageBounds(line, match.start(2), end, image);
                var evidence = new Evidence(method, line.text().strip(), LocatorType.PDF_REGION, new Locator(1, page, box));
                candidates.add(new Candidate(original, value, documentId, page, evidence));
            }
        }
    }

    private static List<Double> coordinateBounds(Line line, BufferedImage image) {
        return pageBounds(line, 0, line.text().length(), image);
    }

    private static List<Double> pageBounds(Line line, int start, int end, BufferedImage image) {
        int width = image == null ? TEXT_BOX_SCALE : image.getWidth();
        int height = image == null ? TEXT_BOX_SCALE : image.getHeight();
        return bounds(line.words(), start, end, width, height);
    }

    private static String category(String text, boolean coordinates) {
        String normalized = text.toLowerCase(Locale.ROOT).replaceAll("\\s+", " ");
        if (coordinates || normalized.contains("bản trích đo") || normalized.contains("mảnh trích đo")) {
            return "MEASUREMENT";
        }
        if (normalized.contains("trích lục") && normalized.contains("bản đồ")) return "MAP_EXTRACT";
        if (normalized.contains("lệ phí trước bạ")) return "REGISTRATION_FEE";
        if (normalized.contains("thuế sử dụng đất phi nông nghiệp")) return "NON_AGRICULTURAL_TAX";
        if (normalized.contains("mẫu số 15a") || normalized.contains("mẫu 15a")) return "FORM_15A";
        if (normalized.contains("đơn đăng ký") || normalized.contains("đơn đề nghị đăng ký")) return "REGISTRATION";
        if (normalized.contains("nguồn gốc sử dụng đất")) return "LAND_ORIGIN";
        if (normalized.contains("tài sản gắn liền với đất")) return "LAND_ASSETS";
        return "UNDETERMINED";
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
        return renderer.renderImage(index, scale, ImageType.GRAY, RenderDestination.VIEW);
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
        long extracting = System.nanoTime();
        var spans = provider.locate(lines.stream().map(Line::text).toList());
        measured(Phase.EXTRACT, extracting);
        for (var span : spans) {
            if (span.lineIndex() < 0 || span.lineIndex() >= lines.size()) continue;
            Line line = lines.get(span.lineIndex());
            if (span.start() < 0 || span.end() > line.text().length() || span.start() >= span.end()) continue;
            long normalizing = System.nanoTime();
            String original = line.text().substring(span.start(), span.end());
            String value = cleanValue(original);
            boolean valid = acceptable(span.field(), value);
            boolean unitInLabel = SQUARE_METERS_IN_LABEL.matcher(line.text().substring(0, span.start())).find();
            String normalizedValue = valid ? normalized(span.field(), value, unitInLabel) : null;
            measured(Phase.NORMALIZE, normalizing);
            if (!valid) continue;
            long locating = System.nanoTime();
            List<Double> box = pageBounds(line, span.start(), span.end(), image);
            if (method == Method.OCR && box == null) continue;
            Integer locatorPage = locatorType == LocatorType.PDF_REGION ? page : null;
            var evidence = new Evidence(method, line.text().strip(), locatorType, new Locator(1, locatorPage, box));
            measured(Phase.EVIDENCE, locating);
            var candidates = found.computeIfAbsent(span.field(), ignored -> new ArrayList<>());
            if (method == Method.OCR && candidates.stream().anyMatch(candidate ->
                    candidate.page() == page && candidate.evidence().method() == Method.PDF_TEXT)) continue;
            if (candidates.size() >= MAX_CANDIDATES_PER_FIELD) throw Failure.EXTRACTION_LIMIT.exception();
            boolean repeated = candidates.stream().anyMatch(candidate -> candidate.page() == page
                    && cleanValue(candidate.originalValue()).equals(value) && candidate.evidence().locator().equals(evidence.locator()));
            if (!repeated) candidates.add(new Candidate(original, normalizedValue, documentId, page, evidence));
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
            case SHEET_NUMBER -> value.length() <= 30 && IDENTIFIER.matcher(value).matches();
            case PARCEL_NUMBER -> value.length() <= 30 && PRINTED_PARCEL_NUMBER.matcher(value).matches();
            case LAND_USER, APPLICANT_NAME, SHARED_USER -> NAME.matcher(value).matches()
                    && value.codePoints().anyMatch(Character::isLetter);
            case DECLARED_AREA_M2, BUILDING_AREA_M2 -> AREA.matcher(value).matches();
            case FLOORS -> value.matches("[1-9][0-9]{0,3}");
            case LAND_TYPE, APPLICANT_ADDRESS, PARCEL_ADDRESS, LAND_ORIGIN, FIRST_USE, LAND_HISTORY,
                 DWELLING, STRUCTURES, PROPERTY_DETAILS -> value.codePoints().anyMatch(Character::isLetter)
                    || field == Field.FIRST_USE && value.matches("[0-9]{4}");
        };
    }

    private static String normalized(Field field, String value, boolean unitInLabel) {
        if (field == Field.LAND_TYPE) return null;
        if (field == Field.PARCEL_NUMBER) return value.replaceFirst("\\h+(?=\\([0-9]+\\)$)", "");
        if (field != Field.DECLARED_AREA_M2 && field != Field.BUILDING_AREA_M2) return value;
        var area = AREA.matcher(value);
        if (!area.matches() || (area.group(2) == null && !unitInLabel) || GROUPING_AMBIGUOUS.matcher(area.group(1)).matches()) return null;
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

    private static final class VisiblePageTextStripper extends PDFTextStripper {
        private float viewWidth;
        private float viewHeight;
        private final List<Line> lines = new ArrayList<>();
        private final StringBuilder line = new StringBuilder();
        private final List<Word> words = new ArrayList<>();

        void selectView(PDPage page) {
            lines.clear();
            line.setLength(0);
            words.clear();
            var crop = page.getCropBox();
            int rotation = page.getRotation();
            boolean quarterTurn = rotation == 90 || rotation == 270;
            viewWidth = quarterTurn ? crop.getHeight() : crop.getWidth();
            viewHeight = quarterTurn ? crop.getWidth() : crop.getHeight();
            if (!Float.isFinite(viewWidth) || !Float.isFinite(viewHeight) || viewWidth <= 0 || viewHeight <= 0) {
                throw Failure.DOCUMENT_UNREADABLE.exception();
            }
        }

        List<Line> takeLines() {
            finishLine();
            return List.copyOf(lines);
        }

        @Override
        protected void writeString(String text, List<TextPosition> positions) throws IOException {
            super.writeString(text, positions);
            int start = line.length();
            line.append(text);
            if (positions.isEmpty() || text.isBlank()) return;
            int cursor = 0;
            for (TextPosition glyph : positions) {
                String characters = glyph.getUnicode();
                if (characters == null || characters.isEmpty()) continue;
                int index = text.indexOf(characters, cursor);
                if (index < 0) continue;
                cursor = index + characters.length();
                float x = glyph.getX();
                float y = glyph.getY();
                int left = boxUnit(x, viewWidth);
                int top = boxUnit(y - glyph.getHeight(), viewHeight);
                int right = boxUnit(x + Math.max(1, glyph.getWidth()), viewWidth);
                int bottom = boxUnit(y + 1, viewHeight);
                if (left < right && top < bottom) {
                    words.add(new Word(start + index, start + cursor, left, top, right, bottom));
                }
            }
        }

        @Override
        protected void writeWordSeparator() throws IOException {
            super.writeWordSeparator();
            line.append(' ');
        }

        @Override
        protected void writeLineSeparator() throws IOException {
            super.writeLineSeparator();
            finishLine();
        }

        private void finishLine() {
            if (!line.isEmpty()) lines.add(new Line(line.toString(), List.copyOf(words)));
            line.setLength(0);
            words.clear();
        }

        private int boxUnit(float value, float size) {
            return Math.clamp(Math.round(value / size * TEXT_BOX_SCALE), 0, TEXT_BOX_SCALE);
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

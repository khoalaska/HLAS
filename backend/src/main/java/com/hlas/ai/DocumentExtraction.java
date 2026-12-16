package com.hlas.ai;

import java.awt.Color;
import java.awt.RenderingHints;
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
import java.util.EnumSet;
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
    private static final int MAX_REGISTRATION_CROP_PIXELS = 3_000_000;
    private static final int MAX_IMAGE_SIDE = 5_000;
    private static final int MAX_PAGE_TEXT = 120_000;
    private static final int MAX_LINE_LENGTH = 1_000;
    private static final int MAX_VALUE_LENGTH = 255;
    private static final int MAX_CANDIDATES_PER_FIELD = 30;
    private static final int MAX_COORDINATE_POINTS = 2000;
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
            "(?iu)^\\h*(?:(?:stt|tt|số\\h*(?:hiệu\\h*)?điểm|tên\\h*điểm|điểm)\\h+)?"
            + "x\\h*(?:\\(m\\))?\\h+y\\h*(?:\\(m\\))?(?:\\h+(?:chiều dài|cạnh)[^\\r\\n]*)?\\h*$");
    private static final Pattern XY_ROW = Pattern.compile(
            "^\\h*(\\d{1,5})\\h+([+-]?\\d{1,12}(?:[.,]\\d{1,9})?)\\h+([+-]?\\d{1,12}(?:[.,]\\d{1,9})?)"
            + "(?:\\h+(\\d{1,8}(?:[.,]\\d{1,9})?))?\\h*$");
    private static final Pattern CRS_NOTE = Pattern.compile("(?iu)(?:VN\\h*[-–]?\\h*2000|EPSG\\h*:\\h*\\d{4,6})");

    private static final Pattern TABLE_CONTEXT = Pattern.compile("(?iu)(?<!\\p{L})(?:tọa|toạ|toa)\\h+(?:độ|do|dộ)(?!\\p{L})");
    private static final Pattern TABLE_NUMBERS = Pattern.compile(
            "(?<![\\d.,])([+-]?\\d{5,8}[.,]\\d{1,6})(?:\\h+|\\h*[|:;]\\h*)([+-]?\\d{5,8}[.,]\\d{1,6})(?![\\d.,])");
    private static final Pattern OCR_IDENTIFIER_LABEL = Pattern.compile(
            "(?iu)(?<![\\p{L}\\p{N}])(?:(?<parcel>" + LabelledFieldExtraction.PARCEL_LABEL
            + "|th[ưửừ]a\\h+[đd][aấáâ]t\\h+s[ôốớơoó]?)|(?<sheet>" + LabelledFieldExtraction.SHEET_LABEL
            + "|t[ơờòo]\\h+b[ảa]n\\h+[đd][ồôỏo](?:\\h+s[ôốớơoó]?)?"
            + "))(?![\\p{L}\\p{N}])");
    private static final Pattern IDENTIFIER_AFTER_LABEL = Pattern.compile(
            "(?iu)\\h*(?:(?:\\([0-9]{1,2}[a-z]?\\)\\h*[:：=;]?|[\\p{P}\\p{S}&&[^(]]{1,5})\\h*)?"
            + "[:：=;]?\\h*[.·…_]*\\h*"
            + "(" + IDENTIFIER_TEXT + "(?:" + PARENTHESIZED_NUMBER + ")?)(?![\\p{L}\\p{N}.,/-])");
    private static final Pattern NUMBER_IN_CELL = Pattern.compile(
            "(?iu)^[\\h:：=.;·…_]*(" + IDENTIFIER_TEXT + "(?:" + PARENTHESIZED_NUMBER
            + ")?)(?:\\h+mới)?[\\h.;,]*$");
    private static final Pattern PARCEL_FORM_ROW = Pattern.compile("(?iu)^\\h*a[.)]\\h*");
    private record IdentifierLabel(Field field, Line line, int end, Word firstWord, Word lastWord, int rightLimit) {}
    private static final Pattern SQUARE_METERS_IN_LABEL = Pattern.compile("(?iu)\\(\\h*m[²2]\\h*\\)\\h*[:：=]\\h*$");
    private static final Pattern CROPPED_ROW = Pattern.compile(
            "^([^\\s]{1,3})\\h+([+-]?\\d{5,12}(?:[.,]\\d{1,9})?)\\h+"
            + "([+-]?\\d{5,12}(?:[.,]\\d{1,9})?)(?:\\h+(\\d{1,8}(?:[.,]\\d{1,9})?))?$");
    private final ExtractionProvider provider;
    private final long[] profile = new long[Phase.values().length];
    private int remainingCropReads;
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
        // Reserve one full-page OCR call per requested page under the worker's limit.
        remainingCropReads = pages.size();
        var found = new EnumMap<Field, List<Candidate>>(Field.class);
        var tables = new ArrayList<ExtractionDtos.CoordinateTable>();
        var readings = new ArrayList<ExtractionDtos.PageReading>();
        int pageCount = 1;
        if (MediaType.APPLICATION_PDF.equals(type)) {
            pageCount = fromPdf(data, pages, documentId, found, tables, readings);
        } else {
            BufferedImage image = decodeImage(data, MediaType.IMAGE_JPEG.equals(type));
            collect(readImage(image), Method.OCR, LocatorType.IMAGE_REGION, image, documentId, 1, found, false);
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
                String textCategory = classify(pageText, false);
                boolean hasCandidate = collect(lines, Method.PDF_TEXT, LocatorType.PDF_REGION, null, documentId, page, found,
                        registrationPage(textCategory));
                collectIdentifiers(lines, Method.PDF_TEXT, null, documentId, page, found, textCategory);
                int previousTables = tables.size();
                if (coordinateSource(textCategory)) collectCoordinates(lines, page, Method.PDF_TEXT, null, tables);
                boolean hasHeader = lines.stream().anyMatch(line -> XY_HEADER.matcher(line.text()).matches()
                        || TABLE_CONTEXT.matcher(line.text()).find());
                boolean incompleteTable = tables.subList(previousTables, tables.size()).stream()
                        .anyMatch(table -> table.expectedPointCount() == null || table.points().size() != table.rows().size());
                boolean missingIdentifier = identifierSource(textCategory) && identifierLabels(lines, textCategory).stream()
                        .anyMatch(label -> !hasCandidateOnPage(found, label.field(), page));
                boolean missingName = registrationPage(textCategory) && !hasCandidateOnPage(found, Field.APPLICANT_NAME, page)
                        && LabelledFieldExtraction.nameLabels(lines.stream().map(Line::text).toList()).stream()
                                .anyMatch(label -> label.field() == Field.APPLICANT_NAME);
                boolean missingOrigin = registrationPage(textCategory) && !hasCandidateOnPage(found, Field.LAND_ORIGIN, page)
                        && lines.stream().anyMatch(line -> LabelledFieldExtraction.landOriginLabel(line.text()));
                if ((!hasCandidate && !usableText(pageText)) || missingIdentifier || missingName || missingOrigin
                        || incompleteTable || hasHeader && previousTables == tables.size()) {
                    long rendering = System.nanoTime();
                    BufferedImage image = renderPage(renderer, sourcePage, page - 1);
                    measured(Phase.RENDER, rendering);
                    List<Line> ocrLines = readImage(image);
                    String ocrText = String.join("\n", ocrLines.stream().map(Line::text).toList());
                    String ocrCategory = classify(ocrText, false);
                    String sourceCategory = ocrCategory;
                    if ("UNDETERMINED".equals(ocrCategory) || missingOrigin && !registrationPage(ocrCategory)) {
                        sourceCategory = textCategory;
                    }
                    boolean registration = registrationPage(sourceCategory);
                    collect(ocrLines, Method.OCR, LocatorType.PDF_REGION, image, documentId, page, found, registration);
                    if (coordinateSource(sourceCategory) || incompleteTable) {
                        var ocrTables = new ArrayList<ExtractionDtos.CoordinateTable>();
                        collectCoordinates(ocrLines, page, Method.OCR, image, ocrTables);
                        if (ocrTables.size() <= 1) {
                            var initial = ocrTables.isEmpty() ? null : ocrTables.getFirst();
                            var refined = readCroppedTable(ocrLines, page, image, initial);
                            if (refined != null) {
                                ocrTables.clear();
                                ocrTables.add(refined);
                            }
                        }
                        for (var candidate : ocrTables) retainTable(tables, previousTables, candidate);
                    }
                    collectIdentifiers(ocrLines, Method.OCR, image, documentId, page, found, sourceCategory, false);
                    if (registration && tables.size() == previousTables) {
                        if (remainingCropReads > 0 && !hasCandidateOnPage(found, Field.APPLICANT_NAME, page)) {
                            refineRegistrationName(ocrLines, image, documentId, page, found);
                        }
                        if (remainingCropReads > 0) refineParcelSection(ocrLines, image, documentId, page, found, sourceCategory);
                        if (remainingCropReads > 0) refineRegistrationField(ocrLines, image, documentId, page, found);
                        if (remainingCropReads > 0) {
                            refineRegistrationParcelText(ocrLines, image, documentId, page, found);
                        }
                    }
                    collectIdentifiers(ocrLines, Method.OCR, image, documentId, page, found, sourceCategory);
                    readings.add(new ExtractionDtos.PageReading(page, tables.size() > previousTables ? "MEASUREMENT" : sourceCategory,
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
            int unrecognizedLines = 0;
            boolean closed = false;
            List<Double> box = coordinateBounds(header, image);
            int rowIndex = index + 1;
            for (; rowIndex < lines.size(); rowIndex++) {
                Line line = lines.get(rowIndex);
                if (line.text().isBlank()) continue;
                var row = XY_ROW.matcher(line.text());
                if (!row.matches()) {
                    if (XY_HEADER.matcher(line.text()).matches() || TABLE_CONTEXT.matcher(line.text()).find()
                            || ++unrecognizedLines > 2) break;
                    continue;
                }
                unrecognizedLines = 0;
                int number = Integer.parseInt(row.group(1));
                List<String> point = List.of(row.group(2), row.group(3));
                List<Double> rowBox = coordinateBounds(line, image);
                if (number == 1 && points.size() >= 3 && !locatedRows.getFirst().xRaw().isEmpty()
                        && samePoint(point, points.getFirst())) {
                    closed = true;
                    box = unionBox(box, rowBox);
                    break;
                }
                if (number <= locatedRows.size() || number > MAX_COORDINATE_POINTS) break;
                appendUnreadRows(locatedRows, number);
                points.add(point);
                locatedRows.add(new ExtractionDtos.CoordinateRow(number, point.get(0), point.get(1), row.group(4), rowBox));
                box = unionBox(box, rowBox);
            }
            if (points.size() >= 3 && tables.size() < 24) {
                var evidence = new Evidence(method, header.text().strip(), LocatorType.PDF_REGION,
                        new Locator(1, page, box));
                tables.add(new ExtractionDtos.CoordinateTable(page, List.copyOf(points), crsText, evidence,
                        closed ? locatedRows.size() : null, List.copyOf(locatedRows)));
            }
            index = rowIndex - 1;
        }
        if (priorSize == tables.size()) collectApproximateTable(lines, page, method, image, crsText, tables);
    }

    private static void appendUnreadRows(List<ExtractionDtos.CoordinateRow> rows, int nextOrdinal) {
        while (rows.size() + 1 < nextOrdinal) {
            rows.add(new ExtractionDtos.CoordinateRow(rows.size() + 1, "", "", null, null));
        }
    }

    private static void retainTable(List<ExtractionDtos.CoordinateTable> tables, int start,
                                    ExtractionDtos.CoordinateTable candidate) {
        for (int index = start; index < tables.size(); index++) {
            var current = tables.get(index);
            if (candidate.points().equals(current.points()) && candidate.rows().size() == current.rows().size()
                    && java.util.Objects.equals(candidate.expectedPointCount(), current.expectedPointCount())) return;
        }
        if (tables.size() == start + 1) {
            var current = tables.get(start);
            if (extendsTable(current, candidate)) {
                tables.set(start, candidate);
                return;
            }
            if (extendsTable(candidate, current)) return;
        }
        if (tables.size() < 24) tables.add(candidate);
    }

    private static boolean extendsTable(ExtractionDtos.CoordinateTable original, ExtractionDtos.CoordinateTable candidate) {
        if (original.expectedPointCount() != null
                && !original.expectedPointCount().equals(candidate.expectedPointCount())) return false;
        if (candidate.rows().size() < original.rows().size() || candidate.points().size() < original.points().size()) return false;
        if (original.rows().isEmpty()) {
            return original.points().stream().allMatch(point -> candidate.points().stream().anyMatch(value -> samePoint(point, value)));
        }
        for (var row : original.rows()) {
            if (row.xRaw().isEmpty()) continue;
            var other = candidate.rows().get(row.ordinal() - 1);
            if (other.xRaw().isEmpty() || !samePoint(List.of(row.xRaw(), row.yRaw()), List.of(other.xRaw(), other.yRaw()))) return false;
        }
        return true;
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

    private record ColumnRange(int left, int right) {}
    private record TableScanRegion(int left, int top, int right, int bottom, int rowHeight,
                                   ColumnRange ordinal, ColumnRange x, ColumnRange y) {}
    private record NumberedRow(int number, Word index, Word x, Word y) {}
    private record ColumnValue(String value, Word word) {}
    private record RowGrid(double firstCenter, double spacing, int anchors, double deviation) {
        int center(int ordinal) {
            return (int) Math.round(firstCenter + (ordinal - 1) * spacing);
        }
        int ordinal(int center) {
            return (int) Math.round((center - firstCenter) / spacing) + 1;
        }
    }

    private static TableScanRegion tableScanRegion(List<Line> lines, BufferedImage image) {
        var rows = new ArrayList<NumberedRow>();
        String number = "[+-]?\\d{5,12}(?:[.,]\\d{1,6})?";
        for (Line line : lines) {
            List<Word> words = line.words();
            for (int index = 0; index + 2 < words.size(); index++) {
                Word ordinal = words.get(index);
                Word x = words.get(index + 1);
                Word y = words.get(index + 2);
                if (!wordText(line, ordinal).matches("[1-9]\\d{0,2}") || !wordText(line, x).matches(number)
                        || !wordText(line, y).matches(number) || x.left() <= ordinal.right() || y.left() <= x.right()) continue;
                int firstHeight = Math.max(1, x.bottom() - x.top());
                if (Math.abs((y.top() + y.bottom()) / 2 - (x.top() + x.bottom()) / 2) > firstHeight) continue;
                rows.add(new NumberedRow(Integer.parseInt(wordText(line, ordinal)), ordinal, x, y));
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
            if (column.size() < 4 || column.size() > 80) continue;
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
            TableScanRegion current = new TableScanRegion(Math.max(0, left - typicalHeight - 5),
                    Math.max(0, top), Math.min(image.getWidth(), right + typicalHeight + rowHeight * 2),
                    bottom, rowHeight, columnRange(column, NumberedRow::index, typicalHeight, image.getWidth()),
                    columnRange(column, NumberedRow::x, typicalHeight, image.getWidth()),
                    columnRange(column, NumberedRow::y, typicalHeight, image.getWidth()));
            if (current.right() - current.left() > image.getWidth() / 2 || current.bottom() - current.top() > image.getHeight() * .65) continue;
            if (candidate != null && (Math.abs(candidate.left() - current.left()) > tolerance
                    || Math.abs(candidate.top() - current.top()) > tolerance)) return null;
            candidate = current;
        }
        return candidate;
    }

    private static ColumnRange columnRange(List<NumberedRow> rows, Function<NumberedRow, Word> position, int characterHeight,
                                           int pageWidth) {
        List<Word> words = rows.stream().map(position).toList();
        int margin = Math.max(2, characterHeight / 2);
        int left = words.stream().mapToInt(Word::left).min().orElseThrow();
        int right = words.stream().mapToInt(Word::right).max().orElseThrow();
        return new ColumnRange(Math.max(0, left - margin), Math.min(pageWidth, right + margin));
    }

    private static int tableGridBottom(BufferedImage image, int left, int right, int last, int rowHeight) {
        int lastRule = last;
        int maxBottom = Math.min(image.getHeight(), last + rowHeight * 32);
        // Theo đường kẻ ngang liền mạch của bảng, kể cả bên dưới dòng OCR cuối.
        for (int y = last; y < maxBottom && y - lastRule <= rowHeight * 2; y++) {
            int dark = 0;
            int samples = 0;
            for (int x = left; x < right; x += 2) {
                int color = image.getRGB(x, y);
                int light = ((color >> 16) & 255) + ((color >> 8) & 255) + (color & 255);
                if (light < 450) dark++;
                samples++;
            }
            if (samples > 0 && dark * 5 >= samples * 4) lastRule = y;
        }
        int margin = lastRule == last ? rowHeight * 2 : Math.max(2, rowHeight / 2);
        return Math.min(image.getHeight(), lastRule + margin);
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

    private ExtractionDtos.CoordinateTable readCroppedTable(List<Line> lines, int page, BufferedImage image,
            ExtractionDtos.CoordinateTable initial) {
        if (remainingCropReads == 0) return initial;
        TableScanRegion region = tableScanRegion(lines, image);
        if (region == null) return initial;
        remainingCropReads--;
        if (initial == null || initial.expectedPointCount() == null || initial.points().size() != initial.rows().size()) {
            var separated = readTableColumns(image, page, region, initial);
            if (separated != null) return separated;
        }
        int width = region.right() - region.left();
        int height = region.bottom() - region.top();
        if (width <= 0 || height <= 0 || (long) width * height > MAX_TABLE_IMAGE_PIXELS) return initial;
        var points = new ArrayList<List<String>>();
        var locatedRows = new ArrayList<ExtractionDtos.CoordinateRow>();
        boolean closed = false;
        // Giữ nguyên giá trị tọa độ đọc từ hai cột của cùng một dòng ảnh.
        for (Line line : readCropImage(image, region.left(), region.top(), region.right(), region.bottom(), true)) {
            var matcher = CROPPED_ROW.matcher(line.text().strip());
            if (!matcher.matches() || line.words().size() < 3 || line.words().size() > 4) continue;
            Word x = line.words().get(1);
            Word y = line.words().get(2);
            if (x.right() >= y.left() || Math.abs(x.top() - y.top()) > Math.max(1, x.bottom() - x.top())) continue;
            String ordinal = matcher.group(1);
            if (!ordinal.matches("[1-9]\\d{0,2}")) continue;
            int number = Integer.parseInt(ordinal);
            List<String> point = List.of(matcher.group(2), matcher.group(3));
            if (number == 1 && points.size() >= 3 && !locatedRows.getFirst().xRaw().isEmpty()
                    && samePoint(point, points.getFirst())) {
                closed = true;
                break;
            }
            if (number <= locatedRows.size() || points.contains(point)) return initial;
            Word first = line.words().getFirst();
            Word last = line.words().getLast();
            List<Double> rowBox = List.of((double) first.left() / image.getWidth(),
                    (double) Math.min(first.top(), x.top()) / image.getHeight(),
                    (double) last.right() / image.getWidth(),
                    (double) Math.max(last.bottom(), y.bottom()) / image.getHeight());
            appendUnreadRows(locatedRows, number);
            points.add(point);
            locatedRows.add(new ExtractionDtos.CoordinateRow(number, point.get(0), point.get(1), matcher.group(4), rowBox));
        }
        if (points.size() < 3 || initial != null && points.size() < initial.points().size()) return initial;
        List<Double> bbox = List.of((double) region.left() / image.getWidth(), (double) region.top() / image.getHeight(),
                (double) region.right() / image.getWidth(), (double) region.bottom() / image.getHeight());
        String excerpt = initial == null ? "Bảng tọa độ X Y" : initial.evidence().excerpt();
        var evidence = new Evidence(Method.OCR, excerpt, LocatorType.PDF_REGION, new Locator(1, page, bbox));
        var refined = new ExtractionDtos.CoordinateTable(page, List.copyOf(points), initial == null ? null : initial.crsText(),
                evidence, closed ? locatedRows.size() : null, List.copyOf(locatedRows));
        return initial == null || extendsTable(initial, refined) ? refined : initial;
    }

    private ExtractionDtos.CoordinateTable readTableColumns(BufferedImage image, int page, TableScanRegion region,
                                                            ExtractionDtos.CoordinateTable initial) {
        if (region.ordinal().right() > region.x().left() || region.x().right() > region.y().left()) return null;
        var ordinals = columnValues(readTableColumn(image, region, region.ordinal()), "[1-9]\\d{0,2}");
        if (ordinals.size() < 3) return null;
        int tolerance = Math.max(1, (region.rowHeight() - 1) / 3);
        RowGrid grid = alignRowGrid(ordinals, region.rowHeight(), tolerance);
        if (grid == null || grid.center(1) < region.top()) return null;
        String coordinate = "[+-]?\\d{5,12}[.,]\\d{1,9}";
        var xValues = columnValues(readTableColumn(image, region, region.x()), coordinate);
        var yValues = columnValues(readTableColumn(image, region, region.y()), coordinate);
        int lastOrdinal = 0;
        for (var column : List.of(xValues, yValues, ordinals)) {
            for (var value : column) {
                int center = verticalCenter(value.word());
                int number = grid.ordinal(center);
                if (number > 0 && Math.abs(grid.center(number) - center) <= tolerance) {
                    lastOrdinal = Math.max(lastOrdinal, number);
                }
            }
        }
        if (lastOrdinal > MAX_COORDINATE_POINTS) return null;
        var points = new ArrayList<List<String>>();
        var rows = new ArrayList<ExtractionDtos.CoordinateRow>();
        boolean closed = false;
        for (int number = 1; number <= lastOrdinal; number++) {
            int center = grid.center(number);
            var x = valueAtRow(xValues, center, tolerance);
            var y = valueAtRow(yValues, center, tolerance);
            if (number == lastOrdinal && number > 3 && x != null && y != null && !rows.getFirst().xRaw().isEmpty()
                    && !rows.getFirst().yRaw().isEmpty()
                    && samePoint(List.of(x.value(), y.value()), List.of(rows.getFirst().xRaw(), rows.getFirst().yRaw()))) {
                closed = true;
                break;
            }
            String xRaw = x == null ? "" : x.value();
            String yRaw = y == null ? "" : y.value();
            if (x != null && y != null) {
                List<String> point = List.of(xRaw, yRaw);
                if (points.stream().anyMatch(previous -> samePoint(previous, point))) {
                    xRaw = "";
                    yRaw = "";
                } else {
                    points.add(point);
                }
            }
            List<Double> box = null;
            if (x != null) box = bounds(List.of(x.word()), x.word().start(), x.word().end(), image.getWidth(), image.getHeight());
            if (y != null) box = unionBox(box, bounds(List.of(y.word()), y.word().start(), y.word().end(),
                    image.getWidth(), image.getHeight()));
            rows.add(new ExtractionDtos.CoordinateRow(number, xRaw, yRaw, null, box));
        }
        if (points.size() < 3 || initial != null && !initial.rows().isEmpty() && points.size() < initial.points().size()) return null;
        if (initial != null && initial.expectedPointCount() != null && initial.expectedPointCount() != rows.size()) return null;
        List<Double> bbox = List.of((double) region.left() / image.getWidth(), (double) region.top() / image.getHeight(),
                (double) region.right() / image.getWidth(), (double) region.bottom() / image.getHeight());
        var evidence = new Evidence(Method.OCR, "Bảng tọa độ X Y", LocatorType.PDF_REGION, new Locator(1, page, bbox));
        return new ExtractionDtos.CoordinateTable(page, List.copyOf(points), initial == null ? null : initial.crsText(),
                evidence, closed ? rows.size() : null, List.copyOf(rows));
    }

    private static RowGrid alignRowGrid(List<ColumnValue> ordinals, int rowHeight, int tolerance) {
        if (ordinals.size() > 100) return null;
        RowGrid best = null;
        // Dùng nhiều số thứ tự đọc được để xác định nhịp hàng, kể cả khi vài số bị OCR sai.
        for (int start = 0; start < ordinals.size() - 1; start++) {
            ColumnValue first = ordinals.get(start);
            int firstOrdinal = Integer.parseInt(first.value());
            int firstCenter = verticalCenter(first.word());
            for (int end = start + 1; end < ordinals.size(); end++) {
                ColumnValue last = ordinals.get(end);
                int distance = Integer.parseInt(last.value()) - firstOrdinal;
                if (distance < 2) continue;
                double spacing = (verticalCenter(last.word()) - firstCenter) / (double) distance;
                if (Math.abs(spacing - rowHeight) > rowHeight * 0.1) continue;
                double origin = firstCenter - (firstOrdinal - 1) * spacing;
                int anchors = 0;
                double deviation = 0;
                for (ColumnValue item : ordinals) {
                    int ordinal = Integer.parseInt(item.value());
                    double error = Math.abs(verticalCenter(item.word()) - (origin + (ordinal - 1) * spacing));
                    if (error <= tolerance) {
                        anchors++;
                        deviation += error;
                    }
                }
                if (anchors >= 3 && (best == null || anchors > best.anchors()
                        || anchors == best.anchors() && deviation < best.deviation())) {
                    best = new RowGrid(origin, spacing, anchors, deviation);
                }
            }
        }
        return best;
    }

    private List<Line> readTableColumn(BufferedImage image, TableScanRegion region, ColumnRange column) {
        return readCropImage(image, column.left(), region.top(), column.right(), region.bottom(), true);
    }

    private static List<ColumnValue> columnValues(List<Line> lines, String pattern) {
        return lines.stream().filter(line -> line.words().size() == 1)
                .map(line -> new ColumnValue(wordText(line, line.words().getFirst()), line.words().getFirst()))
                .filter(value -> value.value().matches(pattern))
                .sorted(java.util.Comparator.comparingInt(value -> verticalCenter(value.word()))).toList();
    }

    private static int verticalCenter(Word word) {
        return (word.top() + word.bottom()) / 2;
    }

    private static ColumnValue valueAtRow(List<ColumnValue> values, int center, int tolerance) {
        ColumnValue match = null;
        for (ColumnValue value : values) {
            int offset = verticalCenter(value.word()) - center;
            if (offset > tolerance) break;
            if (offset < -tolerance) continue;
            if (match != null) return null;
            match = value;
        }
        return match;
    }

    private static boolean samePoint(List<String> first, List<String> second) {
        return new BigDecimal(first.get(0).replace(',', '.')).compareTo(new BigDecimal(second.get(0).replace(',', '.'))) == 0
                && new BigDecimal(first.get(1).replace(',', '.')).compareTo(new BigDecimal(second.get(1).replace(',', '.'))) == 0;
    }

    private static List<Double> unionBox(List<Double> first, List<Double> second) {
        if (first == null) return second;
        if (second == null) return first;
        return List.of(Math.min(first.get(0), second.get(0)), Math.min(first.get(1), second.get(1)),
                Math.max(first.get(2), second.get(2)), Math.max(first.get(3), second.get(3)));
    }

    private static List<IdentifierLabel> identifierLabels(List<Line> lines, String category) {
        var labels = new ArrayList<IdentifierLabel>();
        boolean hasFormRow = registrationPage(category) && lines.stream().anyMatch(line ->
                PARCEL_FORM_ROW.matcher(line.text()).find() && OCR_IDENTIFIER_LABEL.matcher(line.text()).find());
        for (Line line : lines) {
            if (hasFormRow && !PARCEL_FORM_ROW.matcher(line.text()).find()) continue;
            var match = OCR_IDENTIFIER_LABEL.matcher(line.text());
            while (match.find()) {
                Field field = match.group("parcel") != null ? Field.PARCEL_NUMBER : Field.SHEET_NUMBER;
                int startOfLabel = match.start();
                int end = match.end();
                Word first = line.words().stream().filter(word -> word.start() <= startOfLabel && word.end() > startOfLabel)
                        .findFirst().orElse(null);
                Word last = line.words().stream().filter(word -> word.start() < end && word.end() >= end)
                        .findFirst().orElse(null);
                var next = OCR_IDENTIFIER_LABEL.matcher(line.text());
                int rightLimit = Integer.MAX_VALUE;
                if (next.find(end)) {
                    int start = next.start();
                    rightLimit = line.words().stream().filter(word -> word.start() <= start && word.end() > start)
                            .mapToInt(Word::left).findFirst().orElse(Integer.MAX_VALUE);
                }
                labels.add(new IdentifierLabel(field, line, end, first, last, rightLimit));
            }
        }
        return labels;
    }

    private void collectIdentifiers(List<Line> lines, Method method, BufferedImage image, UUID documentId,
                                    int page, EnumMap<Field, List<Candidate>> found, String category) {
        collectIdentifiers(lines, method, image, documentId, page, found, category, true);
    }

    private void collectIdentifiers(List<Line> lines, Method method, BufferedImage image, UUID documentId,
                                    int page, EnumMap<Field, List<Candidate>> found, String category, boolean allowCrop) {
        List<IdentifierLabel> labels = identifierLabels(lines, category);
        for (IdentifierLabel label : labels) {
            var value = IDENTIFIER_AFTER_LABEL.matcher(label.line().text());
            if (value.region(label.end(), label.line().text().length()).lookingAt()) {
                addIdentifier(found, label.field(), label.line(), value.start(1), value.end(1), image, documentId, page, method);
            }
        }
        if (!identifierSource(category)) return;
        for (Field field : List.of(Field.SHEET_NUMBER, Field.PARCEL_NUMBER)) {
            if (hasCandidateOnPage(found, field, page)) continue;
            var anchors = labels.stream().filter(label -> label.field() == field && label.lastWord() != null).toList();
            if (anchors.size() != 1) continue;
            IdentifierLabel label = anchors.getFirst();
            if (image != null && allowCrop) {
                readIdentifierCrop(label, image, documentId, page, found);
            } else if (image == null) {
                collectAdjacentIdentifier(label, lines, null, documentId, page, method, found);
            }
        }
    }

    private static boolean hasCandidateOnPage(EnumMap<Field, List<Candidate>> found, Field field, int page) {
        return found.getOrDefault(field, List.of()).stream().anyMatch(item -> item.page() == page);
    }

    private static void addIdentifier(EnumMap<Field, List<Candidate>> found, Field field, Line line, int start, int end,
                                      BufferedImage image, UUID documentId, int page, Method method) {
        String original = line.text().substring(start, end);
        String clean = cleanValue(original);
        if (!acceptable(field, clean)) return;
        String value = normalized(field, clean, false);
        List<Candidate> candidates = found.computeIfAbsent(field, key -> new ArrayList<>());
        if (candidates.size() >= MAX_CANDIDATES_PER_FIELD || candidates.stream().anyMatch(item ->
                item.page() == page && value.equals(item.normalizedValue()))) return;
        List<Double> box = pageBounds(line, start, end, image);
        if (method == Method.OCR && box == null) return;
        var evidence = new Evidence(method, line.text().strip(), LocatorType.PDF_REGION, new Locator(1, page, box));
        candidates.add(new Candidate(original, value, documentId, page, evidence));
    }

    private void readIdentifierCrop(IdentifierLabel label, BufferedImage image, UUID documentId, int page,
                                    EnumMap<Field, List<Candidate>> found) {
        Word word = label.lastWord();
        int lineHeight = Math.max(1, word.bottom() - word.top());
        int labelLeft = label.firstWord() == null ? word.left() : label.firstWord().left();
        int left = Math.max(0, labelLeft - lineHeight);
        int top = Math.max(0, word.top() - lineHeight / 2);
        int right = Math.min(Math.min(image.getWidth(), label.rightLimit()), word.right() + 13 * lineHeight);
        int bottom = Math.min(image.getHeight(), word.bottom() + 2 * lineHeight);
        List<Line> reread = readCrop(image, left, top, right, bottom);
        var matches = new EnumMap<Field, List<Candidate>>(Field.class);
        for (IdentifierLabel anchor : identifierLabels(reread, "UNDETERMINED")) {
            if (anchor.field() != label.field()) continue;
            var value = IDENTIFIER_AFTER_LABEL.matcher(anchor.line().text());
            if (value.region(anchor.end(), anchor.line().text().length()).lookingAt()) {
                addIdentifier(matches, anchor.field(), anchor.line(), value.start(1), value.end(1),
                        image, documentId, page, Method.OCR);
            }
        }
        if (!hasCandidateOnPage(matches, label.field(), page)) {
            collectAdjacentIdentifier(label, reread, image, documentId, page, Method.OCR, matches);
        }
        List<Candidate> values = matches.getOrDefault(label.field(), List.of());
        if (!values.isEmpty()) {
            List<Candidate> accepted = found.computeIfAbsent(label.field(), key -> new ArrayList<>());
            for (Candidate value : values) {
                if (accepted.size() == MAX_CANDIDATES_PER_FIELD) break;
                accepted.add(value);
            }
        }
    }

    private static void collectAdjacentIdentifier(IdentifierLabel label, List<Line> rows, BufferedImage image,
                                                   UUID documentId, int page, Method method,
                                                   EnumMap<Field, List<Candidate>> found) {
        Word anchor = label.lastWord();
        int labelLeft = label.firstWord() == null ? anchor.left() : label.firstWord().left();
        int height = Math.max(1, anchor.bottom() - anchor.top());
        for (Line row : rows) {
            var cell = NUMBER_IN_CELL.matcher(row.text());
            if (!cell.matches() || row.words().isEmpty()) continue;
            Word first = row.words().getFirst();
            Word last = row.words().getLast();
            if (last.right() > label.rightLimit() || first.left() > anchor.right() + 10 * height) continue;
            boolean beside = Math.abs(first.top() - anchor.top()) <= height / 2 && first.left() >= anchor.right();
            boolean below = first.top() >= anchor.bottom() && first.top() <= anchor.bottom() + height
                    && first.left() >= labelLeft - height;
            if (beside || below) addIdentifier(found, label.field(), row, cell.start(1), cell.end(1),
                    image, documentId, page, method);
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
        if (coordinates) return "MEASUREMENT";
        String heading = text.lines().filter(line -> !line.isBlank()).limit(12)
                .collect(java.util.stream.Collectors.joining(" ")).toLowerCase(Locale.ROOT).replaceAll("\\s+", " ");
        String plainHeading = Normalizer.normalize(heading.replace('đ', 'd'), Normalizer.Form.NFD).replaceAll("\\p{M}", "");
        if (plainHeading.contains("le phi truoc ba")) return "REGISTRATION_FEE";
        if (plainHeading.contains("thue su dung dat phi nong nghiep")) return "NON_AGRICULTURAL_TAX";
        if (plainHeading.contains("ban trich do") || plainHeading.contains("manh trich do")
                || plainHeading.contains("trich do dia chinh")) return "MEASUREMENT";
        if (plainHeading.contains("trich luc") && plainHeading.contains("ban do")) return "MAP_EXTRACT";
        if (plainHeading.contains("mau so 15a") || plainHeading.contains("mau 15a")) return "FORM_15A";
        if (plainHeading.contains("don dang ky") || plainHeading.contains("don de nghi dang ky")) return "REGISTRATION";
        if (heading.contains("xác nhận nguồn gốc") || heading.contains("về nguồn gốc sử dụng đất")) return "LAND_ORIGIN";
        if (heading.contains("kê khai tài sản gắn liền") || heading.contains("đăng ký tài sản gắn liền")) return "LAND_ASSETS";
        return "UNDETERMINED";
    }

    private static boolean registrationPage(String category) {
        return "REGISTRATION".equals(category) || "FORM_15A".equals(category);
    }

    private static boolean identifierSource(String category) {
        return registrationPage(category) || "REGISTRATION_FEE".equals(category);
    }

    private static boolean coordinateSource(String category) {
        return "MEASUREMENT".equals(category) || "UNDETERMINED".equals(category);
    }

    private void refineRegistrationField(List<Line> lines, BufferedImage image, UUID documentId, int page,
                                         EnumMap<Field, List<Candidate>> found) {
        Field field = Field.DECLARED_AREA_M2;
        if (found.getOrDefault(field, List.of()).stream().anyMatch(candidate ->
                candidate.page() == page && candidate.normalizedValue() != null)) return;
        for (Line line : lines) {
            int end = LabelledFieldExtraction.totalAreaEnd(line.text());
            if (end < 0 || line.words().isEmpty()) continue;
            Word first = line.words().getFirst();
            Word last = line.words().stream().filter(word -> word.start() < end)
                    .reduce((previous, current) -> current).orElse(first);
            int[] heights = line.words().stream().mapToInt(word -> word.bottom() - word.top()).sorted().toArray();
            int lineHeight = Math.max(1, heights[heights.length / 2]);
            int left = Math.max(0, first.left() - lineHeight);
            int top = Math.max(0, Math.min(first.top(), last.top()) - lineHeight / 2);
            int right = Math.min(image.getWidth(), last.right() + lineHeight / 3);
            int bottom = Math.min(image.getHeight(), Math.max(first.bottom(), last.bottom()) + lineHeight / 2);
            List<Line> reread = readCrop(image, left, top, right, bottom, true);
            var refined = new EnumMap<Field, List<Candidate>>(Field.class);
            var spans = LabelledFieldExtraction.locateTotalArea(reread.stream().map(Line::text).toList());
            collectSpans(reread, spans, Method.OCR, LocatorType.PDF_REGION, image, documentId, page, refined);
            List<Candidate> options = refined.getOrDefault(field, List.of()).stream()
                    .filter(candidate -> candidate.normalizedValue() != null).toList();
            if (options.size() == 1) {
                var accepted = found.computeIfAbsent(field, ignored -> new ArrayList<>());
                if (accepted.size() < MAX_CANDIDATES_PER_FIELD) accepted.add(options.getFirst());
            }
            // Use at most one extra OCR crop on a registration page.
            return;
        }
    }

    private void refineRegistrationName(List<Line> lines, BufferedImage image, UUID documentId, int page,
                                        EnumMap<Field, List<Candidate>> found) {
        var texts = lines.stream().map(Line::text).toList();
        var anchors = LabelledFieldExtraction.nameLabels(texts).stream()
                .filter(label -> label.field() == Field.APPLICANT_NAME).toList();
        if (anchors.size() > 1) return;
        boolean useIdentityRow = anchors.isEmpty();
        int row = useIdentityRow ? LabelledFieldExtraction.firstIdentityRow(texts) : anchors.getFirst().row();
        if (row < 0) return;
        var words = lines.get(row).words();
        if (words.isEmpty()) return;
        int middle = words.size() / 2;
        int top = words.stream().mapToInt(Word::top).sorted().toArray()[middle];
        int bottom = words.stream().mapToInt(Word::bottom).sorted().toArray()[middle];
        int height = Math.max(1, bottom - top);
        int left = Math.max(0, words.getFirst().left() - height);
        if (useIdentityRow) left = Math.min(left, image.getWidth() / 16);
        int width = useIdentityRow ? Math.max(29 * height, image.getWidth() * 2 / 3) : 29 * height;
        int right = Math.min(image.getWidth(), left + width);
        int cropTop = Math.max(0, top - (useIdentityRow ? 4 * height : height / 3));
        int cropBottom = Math.min(image.getHeight(), bottom + (useIdentityRow ? height / 3 : 2 * height));
        List<Line> reread = readCrop(image, left, cropTop, right, cropBottom, true);
        var spans = LabelledFieldExtraction.locateRegistrationNames(reread.stream().map(Line::text).toList());
        collectSpans(reread, spans, Method.OCR, LocatorType.PDF_REGION, image, documentId, page, found);
    }

    private void refineParcelSection(List<Line> lines, BufferedImage image, UUID documentId, int page,
                                     EnumMap<Field, List<Candidate>> found, String category) {
        EnumSet<Field> missing = EnumSet.of(Field.SHEET_NUMBER, Field.PARCEL_NUMBER, Field.PARCEL_ADDRESS,
                Field.DECLARED_AREA_M2, Field.LAND_TYPE, Field.LAND_ORIGIN);
        missing.removeIf(field -> hasCandidateOnPage(found, field, page));
        if (found.getOrDefault(Field.DECLARED_AREA_M2, List.of()).stream()
                .noneMatch(candidate -> candidate.page() == page && candidate.normalizedValue() != null)) {
            missing.add(Field.DECLARED_AREA_M2);
        }
        if (missing.size() < 2) return;
        int start = LabelledFieldExtraction.firstParcelSectionRow(lines.stream().map(Line::text).toList());
        if (start < 0) return;
        int sectionRow = start;
        int identifierRow = identifierLabels(lines, category).stream().map(IdentifierLabel::line).mapToInt(lines::indexOf)
                .filter(index -> index > sectionRow).min().orElse(-1);
        if (identifierRow >= 0) start = identifierRow;
        int end = start + 1;
        while (end < lines.size() && !LabelledFieldExtraction.endsParcelSection(lines.get(end).text())) end++;
        List<Word> words = lines.subList(start, end).stream().flatMap(line -> line.words().stream()).toList();
        if (words.isEmpty()) return;
        int textHeight = Math.max(1, words.stream().mapToInt(word -> word.bottom() - word.top()).sorted()
                .skip(words.size() / 2).findFirst().orElse(1));
        int pad = textHeight * 2;
        int left = Math.max(0, words.stream().mapToInt(Word::left).min().orElseThrow() - pad);
        int right = Math.min(image.getWidth(), words.stream().mapToInt(Word::right).max().orElseThrow() + pad);
        int top = Math.max(0, words.stream().mapToInt(Word::top).min().orElseThrow() - textHeight / 2);
        int lastText = words.stream().mapToInt(Word::bottom).max().orElseThrow();
        int bottom = Math.min(image.getHeight(), lastText + pad);
        if (end < lines.size() && !lines.get(end).words().isEmpty()) {
            int boundary = lines.get(end).words().stream().mapToInt(Word::bottom).max().orElseThrow();
            bottom = Math.min(image.getHeight(), boundary + textHeight);
        }
        List<Line> reread = readCropImage(image, left, top, right, bottom, true, true, MAX_REGISTRATION_CROP_PIXELS, textHeight);
        var recovered = new EnumMap<Field, List<Candidate>>(Field.class);
        collectIdentifiers(reread, Method.OCR, image, documentId, page, recovered, category, false);
        List<String> text = reread.stream().map(Line::text).toList();
        var fields = LabelledFieldExtraction.locateParcelText(text).stream().filter(span -> missing.contains(span.field()))
                .filter(span -> span.field() != Field.LAND_ORIGIN || endOfOriginIsVisible(text, span.lastLineIndex())).toList();
        collectSpans(reread, fields, Method.OCR, LocatorType.PDF_REGION, image, documentId, page, recovered);
        for (Field field : missing) {
            List<Candidate> candidates = recovered.get(field);
            if (candidates != null && !candidates.isEmpty()) {
                List<Candidate> destination = found.computeIfAbsent(field, ignored -> new ArrayList<>());
                if (destination.size() + candidates.size() > MAX_CANDIDATES_PER_FIELD) throw Failure.EXTRACTION_LIMIT.exception();
                destination.addAll(candidates);
            }
        }
    }

    private static boolean endOfOriginIsVisible(List<String> lines, int lastOriginLine) {
        for (int index = lastOriginLine + 1; index < lines.size(); index++) {
            if (LabelledFieldExtraction.endsParcelSection(lines.get(index))) return true;
        }
        return false;
    }

    private void refineRegistrationParcelText(List<Line> lines, BufferedImage image, UUID documentId, int page,
                                              EnumMap<Field, List<Candidate>> found) {
        int start = LabelledFieldExtraction.firstParcelSectionRow(lines.stream().map(Line::text).toList());
        if (start < 0) return;
        int fallbackRow = -1;
        Field fallbackField = null;
        boolean partialLandUse = found.getOrDefault(Field.LAND_TYPE, List.of()).stream()
                .anyMatch(candidate -> candidate.page() == page
                        && LabelledFieldExtraction.hasUnpairedLandAreas(candidate.originalValue()));
        for (int row = start + 1; row < lines.size(); row++) {
            Line line = lines.get(row);
            if (LabelledFieldExtraction.assetSection(line.text())) break;
            Field field = LabelledFieldExtraction.parcelTextLabel(line.text());
            if (field == null || line.words().isEmpty()) continue;
            if (field == Field.LAND_TYPE && partialLandUse) {
                fallbackRow = row;
                fallbackField = field;
                break;
            }
            if (fallbackRow < 0 && !hasCandidateOnPage(found, field, page)) {
                fallbackRow = row;
                fallbackField = field;
            }
        }
        if (fallbackRow < 0) return;
        Field field = fallbackField;
        var words = lines.get(fallbackRow).words();
        int middle = words.size() / 2;
        int top = words.stream().mapToInt(Word::top).sorted().toArray()[middle];
        int bottom = words.stream().mapToInt(Word::bottom).sorted().toArray()[middle];
        int height = Math.max(1, bottom - top);
        int left = Math.max(0, words.getFirst().left() - height);
        int right = Math.min(image.getWidth(), Math.max(words.getLast().right() + height, left + 28 * height));
        List<Line> reread = readCrop(image, left, Math.max(0, top - height / 3), right,
                Math.min(image.getHeight(), bottom + 3 * height), true);
        var spans = LabelledFieldExtraction.locateParcelText(reread.stream().map(Line::text).toList()).stream()
                .filter(span -> span.field() == field).toList();
        collectSpans(reread, spans, Method.OCR, LocatorType.PDF_REGION, image, documentId, page, found);
    }

    private List<Line> readCrop(BufferedImage image, int left, int top, int right, int bottom) {
        return readCrop(image, left, top, right, bottom, false);
    }

    private List<Line> readCrop(BufferedImage image, int left, int top, int right, int bottom, boolean allowNativeScale) {
        if (remainingCropReads == 0) return List.of();
        return readCropImage(image, left, top, right, bottom, allowNativeScale, true);
    }

    private List<Line> readCropImage(BufferedImage image, int left, int top, int right, int bottom, boolean allowNativeScale) {
        return readCropImage(image, left, top, right, bottom, allowNativeScale, false);
    }

    private List<Line> readCropImage(BufferedImage image, int left, int top, int right, int bottom, boolean allowNativeScale,
                                     boolean useCropBudget) {
        return readCropImage(image, left, top, right, bottom, allowNativeScale, useCropBudget, MAX_TABLE_IMAGE_PIXELS, 0);
    }

    private List<Line> readCropImage(BufferedImage image, int left, int top, int right, int bottom, boolean allowNativeScale,
                                     boolean useCropBudget, int maxPixels, int textHeight) {
        int width = right - left;
        int height = bottom - top;
        if (width < 1 || height < 1) return List.of();
        long pixels = (long) width * height;
        double scale = allowNativeScale && pixels * 4 > maxPixels ? 1 : 2;
        if (pixels > maxPixels && maxPixels == MAX_REGISTRATION_CROP_PIXELS) {
            scale = Math.sqrt(maxPixels / (double) pixels);
        }
        if (scale * scale * pixels > maxPixels + 1) return List.of();
        int cropWidth = Math.max(1, (int) (width * scale));
        int cropHeight = Math.max(1, (int) (height * scale));
        var enlarged = new BufferedImage(cropWidth, cropHeight, BufferedImage.TYPE_BYTE_GRAY);
        var graphics = enlarged.createGraphics();
        try {
            graphics.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BICUBIC);
            graphics.drawImage(image, 0, 0, cropWidth, cropHeight, left, top, right, bottom, null);
        } finally {
            graphics.dispose();
        }
        // Map crop coordinates back to the page used by the evidence viewer.
        if (useCropBudget) remainingCropReads--;
        double scaleX = cropWidth / (double) width;
        double scaleY = cropHeight / (double) height;
        BufferedImage crop = textHeight > 0 ? balanceScanBackground(enlarged, Math.max(8, (int) (textHeight * scaleY))) : enlarged;
        return readImage(crop).stream().map(row -> new Line(row.text(), row.words().stream()
                .map(word -> new Word(word.start(), word.end(), left + (int) (word.left() / scaleX),
                        top + (int) (word.top() / scaleY), left + (int) Math.ceil(word.right() / scaleX),
                        top + (int) Math.ceil(word.bottom() / scaleY))).toList())).toList();
    }

    private static BufferedImage balanceScanBackground(BufferedImage gray, int radius) {
        int width = gray.getWidth();
        int height = gray.getHeight();
        int stride = width + 1;
        int[] integral = new int[stride * (height + 1)];
        var pixels = gray.getRaster();
        for (int y = 0; y < height; y++) {
            int rowTotal = 0;
            for (int x = 0; x < width; x++) {
                rowTotal += pixels.getSample(x, y, 0);
                integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + rowTotal;
            }
        }
        // Normalize shadows in photographed forms without altering word positions.
        for (int y = 0; y < height; y++) {
            int top = Math.max(0, y - radius);
            int bottom = Math.min(height, y + radius + 1);
            for (int x = 0; x < width; x++) {
                int left = Math.max(0, x - radius);
                int right = Math.min(width, x + radius + 1);
                int sum = integral[bottom * stride + right] - integral[top * stride + right]
                        - integral[bottom * stride + left] + integral[top * stride + left];
                int average = sum / ((bottom - top) * (right - left));
                int adjusted = Math.max(0, Math.min(255, 242 + (pixels.getSample(x, y, 0) - average) * 3));
                pixels.setSample(x, y, 0, adjusted);
            }
        }
        return gray;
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
                            UUID documentId, int page, EnumMap<Field, List<Candidate>> found, boolean registration) {
        for (Line line : lines) {
            if (line.text().length() > MAX_LINE_LENGTH) throw Failure.EXTRACTION_LIMIT.exception();
        }
        long extracting = System.nanoTime();
        List<String> textLines = lines.stream().map(Line::text).toList();
        var spans = registration ? provider.locateRegistration(textLines) : provider.locate(textLines);
        measured(Phase.EXTRACT, extracting);
        if (registration) spans = spans.stream()
                .filter(span -> span.field() != Field.SHEET_NUMBER && span.field() != Field.PARCEL_NUMBER).toList();
        return collectSpans(lines, spans, method, locatorType, image, documentId, page, found);
    }

    private boolean collectSpans(List<Line> lines, List<ExtractionProvider.Span> spans, Method method,
                                 LocatorType locatorType, BufferedImage image, UUID documentId, int page,
                                 EnumMap<Field, List<Candidate>> found) {
        boolean hasCandidate = false;
        for (var span : spans) {
            if (span.lineIndex() < 0 || span.lastLineIndex() < span.lineIndex() || span.lastLineIndex() >= lines.size()) continue;
            List<Line> source = lines.subList(span.lineIndex(), span.lastLineIndex() + 1);
            Line line = source.size() == 1 ? source.getFirst() : joinEvidenceLines(source);
            int end = line.text().length() - source.getLast().text().length() + span.end();
            if (span.start() < 0 || span.end() > source.getLast().text().length() || span.start() >= end) continue;
            long normalizing = System.nanoTime();
            String original = line.text().substring(span.start(), end);
            String cleaned = cleanValue(original);
            String value = span.squareMeters() ? cleaned.replace(" ", "") : cleaned;
            boolean valid = acceptable(span.field(), value);
            boolean unitInLabel = span.squareMeters()
                    || SQUARE_METERS_IN_LABEL.matcher(line.text().substring(0, span.start())).find();
            String normalizedValue = valid ? normalized(span.field(), value, unitInLabel) : null;
            measured(Phase.NORMALIZE, normalizing);
            if (!valid) continue;
            long locating = System.nanoTime();
            List<Double> box = pageBounds(line, span.start(), end, image);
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

    private static Line joinEvidenceLines(List<Line> source) {
        var text = new StringBuilder();
        var words = new ArrayList<Word>();
        for (Line row : source) {
            if (!text.isEmpty()) text.append(' ');
            int offset = text.length();
            for (Word word : row.words()) {
                words.add(new Word(offset + word.start(), offset + word.end(),
                        word.left(), word.top(), word.right(), word.bottom()));
            }
            text.append(row.text());
        }
        return new Line(text.toString(), words);
    }

    private static String cleanValue(String raw) {
        return Normalizer.normalize(raw.strip().replaceAll("\\h+", " "), Normalizer.Form.NFC);
    }

    private static boolean acceptable(Field field, String value) {
        int maxLength = field == Field.LAND_ORIGIN ? LabelledFieldExtraction.MAX_LAND_ORIGIN_TEXT : MAX_VALUE_LENGTH;
        if (value.isBlank() || value.length() > maxLength || value.indexOf('\uFFFD') >= 0 || UNKNOWN.contains(value.toLowerCase(Locale.ROOT))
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

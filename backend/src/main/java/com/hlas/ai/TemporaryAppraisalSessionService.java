package com.hlas.ai;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;

import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;

import jakarta.annotation.PreDestroy;
import org.apache.pdfbox.Loader;
import org.slf4j.LoggerFactory;
import org.springframework.core.io.FileSystemResource;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Service;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

@Service
public class TemporaryAppraisalSessionService {
    private static final int MAX_FILES = 8;
    private static final int MAX_SESSIONS = 12;
    private static final int MAX_PAGES = 120;
    private static final int MAX_SESSION_PAGES = 240;
    private static final int MAX_TRANSCRIPT_CHARACTERS = 2_000_000;
    private static final Duration TTL = Duration.ofHours(24);

    private static final int MAX_CACHED_BATCHES = 24;
    private static final int MAX_CACHE_CHARACTERS_PER_BATCH = 120_000;
    private static final Duration CACHE_TTL = Duration.ofMinutes(20);

    private final ExtractionWorkerProcess worker;
    private final LinkedHashMap<BatchKey, CachedBatch> batchCache = new LinkedHashMap<>(32, .75f, true);
    private final Map<UUID, Session> sessions = new ConcurrentHashMap<>();
    private final Map<Path, Boolean> pendingDeletion = new ConcurrentHashMap<>();
    private final java.util.concurrent.ScheduledExecutorService cleanup = Executors.newSingleThreadScheduledExecutor(job -> {
        Thread thread = new Thread(job, "hlas-temporary-pdf-cleanup");
        thread.setDaemon(true);
        return thread;
    });

    TemporaryAppraisalSessionService(ExtractionWorkerProcess worker) {
        this.worker = worker;
        cleanup.scheduleWithFixedDelay(this::expire, 1, 1, TimeUnit.MINUTES);
    }

    SessionView create(UUID owner) {
        return create(owner, null);
    }

    SessionView create(UUID owner, UUID caseId) {
        synchronized (sessions) {
            if (sessions.size() >= MAX_SESSIONS) {
                throw problem(HttpStatus.TOO_MANY_REQUESTS, "Đã đạt giới hạn phiên đọc PDF.");
            }
            Session session = new Session(owner, caseId);
            sessions.put(session.id, session);
            return view(session);
        }
    }

    SessionView read(UUID owner, UUID id) {
        Session session = owned(owner, id);
        synchronized (session) {
            checkActive(session);
            return view(session);
        }
    }

    UploadResult upload(UUID owner, UUID id, long revision, MultipartFile file) {
        return upload(owner, id, revision, file, false);
    }

    UploadResult upload(UUID owner, UUID id, long revision, MultipartFile file, boolean coordinateSource) {
        Session session = owned(owner, id);
        synchronized (session) {
            requireEditable(session, revision);
            if (file.isEmpty() || file.getSize() > ExtractionService.MAX_DOCUMENT_BYTES) {
                throw problem(HttpStatus.CONTENT_TOO_LARGE, "Chọn tệp có dung lượng tối đa 20 MiB.");
            }
            String originalName = safeName(file.getOriginalFilename());
            Path path = null;
            boolean retained = false;
            try {
                byte[] bytes;
                try (InputStream input = file.getInputStream()) {
                    bytes = input.readNBytes(ExtractionService.MAX_DOCUMENT_BYTES + 1);
                }
                if (bytes.length > ExtractionService.MAX_DOCUMENT_BYTES) {
                    throw ExtractionDtos.Failure.EXTRACTION_LIMIT.exception();
                }
                MediaType mediaType = mediaType(originalName, bytes, coordinateSource);
                String hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
                for (Pdf previous : session.pdfs.values()) {
                    if (previous.sha256.equals(hash)) {
                        if (coordinateSource) previous.coordinateSource = true;
                        return new UploadResult(view(session), previous.id, true);
                    }
                }
                if (session.pdfs.size() == MAX_FILES) {
                    throw problem(HttpStatus.CONTENT_TOO_LARGE, "Một phiên chứa tối đa 8 tệp.");
                }
                int pageCount = documentPageCount(bytes, mediaType);
                int existingPages = session.pdfs.values().stream().mapToInt(candidate -> candidate.pageCount).sum();
                if (existingPages + pageCount > MAX_SESSION_PAGES) {
                    throw ExtractionDtos.Failure.EXTRACTION_LIMIT.exception();
                }
                path = Files.createTempFile("hlas-work-document-", ".tmp");
                Files.write(path, bytes);
                Pdf pdf = new Pdf(UUID.randomUUID(), originalName, path, bytes.length, hash, mediaType, coordinateSource);
                pdf.pageCount = pageCount;
                session.pdfs.put(pdf.id, pdf);
                session.revision++;
                retained = true;
                return new UploadResult(view(session), pdf.id, false);
            } catch (IOException failure) {
                throw problem(HttpStatus.SERVICE_UNAVAILABLE, "Không lưu được PDF tạm.");
            } catch (NoSuchAlgorithmException failure) {
                throw new IllegalStateException("SHA-256 unavailable", failure);
            } finally {
                if (!retained && path != null) delete(path);
            }
        }
    }

    SessionView nextBatch(UUID owner, UUID id, UUID documentId, long revision) {
        Session session = owned(owner, id);
        Pdf pdf;
        LinkedHashSet<Integer> pages = new LinkedHashSet<>();
        synchronized (session) {
            requireEditable(session, revision);
            pdf = findPdf(session, documentId);
            if (pdf.pageCount > 0 && pdf.completedPages == pdf.pageCount) return view(session);
            int batchSize = pdf.coordinateSource ? 1 : ExtractionService.MAX_PAGES;
            int last = Math.min(pdf.completedPages + batchSize, pdf.pageCount);
            if (pdf.pageCount == 0) last = 1;
            for (int page = pdf.completedPages + 1; page <= last; page++) pages.add(page);
            session.busy = true;
        }
        try {
            // Công việc PDF chạy ngoài khóa phiên và trong tiến trình có giới hạn.
            var batch = readBatch(owner, pdf, pages, revision);
            synchronized (session) {
                checkActive(session);
                int pagesInOtherFiles = session.pdfs.values().stream()
                        .filter(candidate -> candidate != pdf).mapToInt(candidate -> candidate.pageCount).sum();
                if (batch.pageCount() < 1 || batch.pageCount() > MAX_PAGES
                        || pagesInOtherFiles + batch.pageCount() > MAX_SESSION_PAGES) {
                    throw ExtractionDtos.Failure.EXTRACTION_LIMIT.exception();
                }
                if (pdf.pageCount > 0 && batch.pageCount() != pdf.pageCount) {
                    throw problem(HttpStatus.CONFLICT, "Số trang PDF đã thay đổi.");
                }
                int recognized = batch.pageReadings().stream()
                        .mapToInt(page -> page.originalText() == null ? 0 : page.originalText().length()).sum();
                if (session.transcriptLength + recognized > MAX_TRANSCRIPT_CHARACTERS) {
                    throw ExtractionDtos.Failure.EXTRACTION_LIMIT.exception();
                }
                session.transcriptLength += recognized;
                pdf.pageCount = batch.pageCount();
                pdf.completedPages += pages.size();
                pdf.batches.add(batch);
                session.revision++;
                return view(session, false);
            }
        } finally {
            synchronized (session) {
                session.busy = false;
            }
        }
    }

    private ExtractionDtos.Result readBatch(UUID owner, Pdf pdf, LinkedHashSet<Integer> pages, long revision) {
        String configuration = worker.cacheVersion();
        BatchKey key = configuration == null ? null
                : new BatchKey(owner, pdf.sha256, List.copyOf(pages), configuration);
        if (key != null) {
            CachedBatch cached;
            synchronized (batchCache) {
                cached = batchCache.get(key);
                if (cached != null && !cached.until().isAfter(Instant.now())) {
                    batchCache.remove(key);
                    cached = null;
                }
            }
            if (cached != null) {
                return forDocument(cached.result(), pdf.id, revision);
            }
        }
        var result = worker.extract(new FileSystemResource(pdf.path), pdf.mediaType, pages, pdf.id, revision);
        if (key != null && result.pageReadings().stream()
                .mapToLong(page -> page.originalText() == null ? 0 : page.originalText().length()).sum()
                <= MAX_CACHE_CHARACTERS_PER_BATCH) {
            synchronized (batchCache) {
                batchCache.put(key, new CachedBatch(result, Instant.now().plus(CACHE_TTL)));
                while (batchCache.size() > MAX_CACHED_BATCHES) batchCache.pollFirstEntry();
            }
        }
        return result;
    }

    private static ExtractionDtos.Result forDocument(ExtractionDtos.Result cached, UUID newDocument, long revision) {
        List<ExtractionDtos.Finding> fields = cached.fields().stream().map(field ->
            new ExtractionDtos.Finding(field.field(), field.status(), field.candidates().stream()
                .map(candidate -> new ExtractionDtos.Candidate(candidate.originalValue(), candidate.normalizedValue(),
                        newDocument, candidate.page(), candidate.evidence())).toList())).toList();
        return new ExtractionDtos.Result(newDocument, revision, fields, cached.pageCount(),
                cached.coordinateTables(), cached.pageReadings());
    }

    private record BatchKey(UUID owner, String sha256, List<Integer> pages, String configuration) {}
    private record CachedBatch(ExtractionDtos.Result result, Instant until) {}

    SessionView removeDocument(UUID owner, UUID id, UUID documentId, long revision) {
        Session session = owned(owner, id);
        synchronized (session) {
            requireEditable(session, revision);
            Pdf pdf = findPdf(session, documentId);
            session.pdfs.remove(documentId);
            session.transcriptLength -= pdf.batches.stream().flatMap(batch -> batch.pageReadings().stream())
                    .mapToInt(page -> page.originalText() == null ? 0 : page.originalText().length()).sum();
            session.revision++;
            delete(pdf.path);
            return view(session);
        }
    }

    record SourceContent(FileSystemResource resource, MediaType mediaType) {}

    SourceContent content(UUID owner, UUID id, UUID documentId) {
        Session session = owned(owner, id);
        synchronized (session) {
            checkActive(session);
            Pdf pdf = findPdf(session, documentId);
            return new SourceContent(new FileSystemResource(pdf.path), pdf.mediaType);
        }
    }

    SessionView readCoordinateRegion(UUID owner, UUID id, UUID documentId, long revision, int page, List<Double> bounds) {
        if (bounds == null || bounds.size() != 4 || bounds.stream().anyMatch(value ->
                value == null || !Double.isFinite(value) || value < 0 || value > 1)
                || bounds.get(2) - bounds.get(0) < .01 || bounds.get(3) - bounds.get(1) < .01) {
            throw problem(HttpStatus.BAD_REQUEST, "Hãy chọn vùng bao trọn bảng tọa độ.");
        }
        Session session = owned(owner, id);
        Pdf pdf;
        synchronized (session) {
            requireEditable(session, revision);
            pdf = findPdf(session, documentId);
            if (page < 1 || page > pdf.pageCount) throw ExtractionService.invalidPages();
            if (pdf.batches.size() >= MAX_PAGES + 12) throw ExtractionDtos.Failure.EXTRACTION_LIMIT.exception();
            session.busy = true;
        }
        try {
            String region = bounds.stream().map(String::valueOf).collect(java.util.stream.Collectors.joining(","));
            var batch = worker.extract(new FileSystemResource(pdf.path), pdf.mediaType, java.util.Set.of(page),
                    pdf.id, revision, region);
            if (batch.coordinateTables().isEmpty()) {
                var fullPage = worker.extract(new FileSystemResource(pdf.path), pdf.mediaType,
                        java.util.Set.of(page), pdf.id, revision);
                var selectedTables = fullPage.coordinateTables().stream()
                        .filter(table -> isTableInSelectedRegion(table, page, bounds)).toList();
                batch = new ExtractionDtos.Result(pdf.id, revision, List.of(), fullPage.pageCount(),
                        selectedTables, List.of());
            }
            synchronized (session) {
                checkActive(session);
                if (batch.pageCount() != pdf.pageCount) {
                    throw problem(HttpStatus.CONFLICT, "Tài liệu đã thay đổi. Hãy mở lại tệp.");
                }
                if (!batch.coordinateTables().isEmpty()) {
                    pdf.batches.add(batch);
                    session.revision++;
                }
                return view(session, false);
            }
        } finally {
            synchronized (session) {
                session.busy = false;
            }
        }
    }

    private static boolean isTableInSelectedRegion(ExtractionDtos.CoordinateTable table, int page,
                                                    List<Double> selectedBounds) {
        if (table.page() != page || table.evidence() == null || table.evidence().locator() == null) return false;
        var locator = table.evidence().locator();
        if (locator.page() != null && locator.page() != page) return false;
        var tableBounds = locator.bbox();
        if (tableBounds == null || tableBounds.size() != 4 || tableBounds.stream().anyMatch(value ->
                value == null || !Double.isFinite(value) || value < 0 || value > 1)) return false;
        double width = tableBounds.get(2) - tableBounds.get(0);
        double height = tableBounds.get(3) - tableBounds.get(1);
        if (width <= 0 || height <= 0) return false;
        double overlapWidth = Math.max(0, Math.min(tableBounds.get(2), selectedBounds.get(2))
                - Math.max(tableBounds.get(0), selectedBounds.get(0)));
        double overlapHeight = Math.max(0, Math.min(tableBounds.get(3), selectedBounds.get(3))
                - Math.max(tableBounds.get(1), selectedBounds.get(1)));
        double tableCoverage = overlapWidth * overlapHeight / (width * height);
        double minimumSelectedCoverage = 0.5;
        return tableCoverage >= minimumSelectedCoverage;
    }

    public void verifyRevision(UUID owner, UUID id, long revision) {
        Session session = owned(owner, id);
        synchronized (session) {
            requireEditable(session, revision);
        }
    }

    public <T> T promote(UUID owner, UUID id, UUID caseId, long revision, Function<List<PendingPdf>, T> operation) {
        Session session = owned(owner, id);
        synchronized (session) {
            requireEditable(session, revision);
            if (!java.util.Objects.equals(session.caseId, caseId)) {
                throw problem(HttpStatus.CONFLICT, "Phiên PDF không thuộc hồ sơ đang mở.");
            }
            if (session.pdfs.values().stream().anyMatch(pdf -> pdf.pageCount == 0)) {
                throw problem(HttpStatus.UNPROCESSABLE_CONTENT, "Cần kiểm tra định dạng và số trang của từng PDF trước khi lưu.");
            }
            List<PendingPdf> pending = session.pdfs.values().stream().map(pdf ->
                    new PendingPdf(pdf.id, pdf.name, pdf.path, pdf.size, pdf.sha256, pdf.pageCount,
                            pdf.mediaType.toString(), List.copyOf(pdf.batches))).toList();
            T result = operation.apply(pending);
            remove(session);
            return result;
        }
    }

    private static String safeName(String name) {
        if (name == null || name.isBlank() || name.length() > 255 || name.contains("/") || name.contains("\\")
                || name.contains(":") || name.codePoints().anyMatch(Character::isISOControl)) {
            throw problem(HttpStatus.BAD_REQUEST, "Tên tệp không hợp lệ.");
        }
        return name;
    }

    private static int documentPageCount(byte[] data, MediaType mediaType) {
        try {
            if (MediaType.APPLICATION_PDF.equals(mediaType)) {
                try (var pdf = Loader.loadPDF(data)) {
                    if (pdf.isEncrypted() || pdf.getNumberOfPages() < 1) {
                        throw ExtractionDtos.Failure.DOCUMENT_UNREADABLE.exception();
                    }
                    if (pdf.getNumberOfPages() > MAX_PAGES) throw ExtractionDtos.Failure.EXTRACTION_LIMIT.exception();
                    return pdf.getNumberOfPages();
                }
            }
            // Read dimensions without decoding a full scan; region OCR remains a separate operation.
            try (var input = new MemoryCacheImageInputStream(new ByteArrayInputStream(data))) {
                var readers = ImageIO.getImageReaders(input);
                if (!readers.hasNext()) throw ExtractionDtos.Failure.DOCUMENT_UNREADABLE.exception();
                var reader = readers.next();
                try {
                    String expected = MediaType.IMAGE_JPEG.equals(mediaType) ? "JPEG" : "PNG";
                    if (!expected.equalsIgnoreCase(reader.getFormatName())) {
                        throw ExtractionDtos.Failure.DOCUMENT_UNREADABLE.exception();
                    }
                    reader.setInput(input);
                    int width = reader.getWidth(0);
                    int height = reader.getHeight(0);
                    if (width < 1 || height < 1) throw ExtractionDtos.Failure.DOCUMENT_UNREADABLE.exception();
                    if (width > 50_000 || height > 50_000 || (long) width * height > 100_000_000L) {
                        throw ExtractionDtos.Failure.EXTRACTION_LIMIT.exception();
                    }
                    return 1;
                } finally {
                    reader.dispose();
                }
            }
        } catch (IOException failure) {
            throw ExtractionDtos.Failure.DOCUMENT_UNREADABLE.exception();
        }
    }

    private static MediaType mediaType(String name, byte[] data, boolean coordinateSource) {
        String lower = name.toLowerCase(java.util.Locale.ROOT);
        if (lower.endsWith(".pdf") && startsWith(data, "%PDF-".getBytes(StandardCharsets.US_ASCII))) {
            return MediaType.APPLICATION_PDF;
        }
        if (coordinateSource && lower.endsWith(".png") && startsWith(data,
                new byte[]{(byte) 0x89, 'P', 'N', 'G', 13, 10, 26, 10})) return MediaType.IMAGE_PNG;
        if (coordinateSource && (lower.endsWith(".jpg") || lower.endsWith(".jpeg"))
                && startsWith(data, new byte[]{(byte) 0xff, (byte) 0xd8, (byte) 0xff})) return MediaType.IMAGE_JPEG;
        throw problem(HttpStatus.UNSUPPORTED_MEDIA_TYPE, coordinateSource
                ? "Chọn tệp PDF, JPG hoặc PNG hợp lệ." : "Chọn một tệp PDF hợp lệ.");
    }

    private static boolean startsWith(byte[] data, byte[] signature) {
        return data.length >= signature.length
                && java.util.Arrays.equals(data, 0, signature.length, signature, 0, signature.length);
    }

    private Session owned(UUID owner, UUID id) {
        Session session = sessions.get(id);
        if (session == null || !session.owner.equals(owner)) throw problem(HttpStatus.NOT_FOUND, "Phiên PDF không khả dụng.");
        return session;
    }

    private void checkActive(Session session) {
        if (sessions.get(session.id) != session || !Instant.now().isBefore(session.expiry)) {
            throw problem(HttpStatus.NOT_FOUND, "Phiên PDF đã hết hạn.");
        }
    }

    private void requireEditable(Session session, long revision) {
        checkActive(session);
        if (session.revision != revision) throw problem(HttpStatus.CONFLICT, "Phiên PDF đã thay đổi.");
        if (session.busy) throw ExtractionDtos.Failure.EXTRACTION_BUSY.exception();
    }

    private static Pdf findPdf(Session session, UUID documentId) {
        Pdf pdf = session.pdfs.get(documentId);
        if (pdf == null) throw problem(HttpStatus.NOT_FOUND, "PDF không thuộc phiên này.");
        return pdf;
    }

    private static SessionView view(Session session) {
        return view(session, session.busy);
    }

    private static SessionView view(Session session, boolean busy) {
        return new SessionView(session.id, session.revision, session.expiry, busy,
                session.pdfs.values().stream().map(pdf -> new DocumentView(
                        pdf.id, pdf.name, pdf.size, pdf.pageCount, pdf.completedPages, pdf.mediaType.toString(),
                        pdf.batches.stream().map(ExtractionDtos.Result::publicResult).toList())).toList());
    }

    private void expire() {
        for (Session session : sessions.values()) {
            synchronized (session) {
                if (!session.busy && !Instant.now().isBefore(session.expiry)) remove(session);
            }
        }
        pendingDeletion.keySet().forEach(this::delete);
        synchronized (batchCache) {
            Instant now = Instant.now();
            batchCache.values().removeIf(batch -> !batch.until().isAfter(now));
        }
    }

    private void remove(Session session) {
        if (sessions.remove(session.id, session)) {
            session.pdfs.values().forEach(pdf -> delete(pdf.path));
        }
    }

    private void delete(Path path) {
        try {
            Files.deleteIfExists(path);
            pendingDeletion.remove(path);
        } catch (IOException failure) {
            if (pendingDeletion.putIfAbsent(path, true) == null) {
                LoggerFactory.getLogger(getClass()).warn("Chưa dọn được tệp PDF tạm, sẽ thử lại.");
            }
        }
    }

    @PreDestroy
    void close() {
        cleanup.shutdownNow();
        synchronized (batchCache) {
            batchCache.clear();
        }
        for (Session session : sessions.values()) {
            synchronized (session) {
                if (!session.busy) remove(session);
            }
        }
    }

    private static ResponseStatusException problem(HttpStatus status, String message) {
        return new ResponseStatusException(status, message);
    }

    record SessionView(UUID id, long revision, Instant expiresAt, boolean busy, List<DocumentView> documents) {}
    record UploadResult(SessionView session, UUID documentId, boolean duplicate) {}
    record DocumentView(UUID id, String name, long sizeBytes, int pageCount, int completedPages,
                        String mediaType, List<ExtractionDtos.Result> batches) {}

    public record PendingPdf(UUID id, String name, Path path, long size, String sha256, int pageCount,
                             String mediaType, List<?> batches) {}

    private static final class Session {
        final UUID id = UUID.randomUUID();
        final UUID owner;
        final UUID caseId;
        final Instant expiry = Instant.now().plus(TTL);
        final Map<UUID, Pdf> pdfs = new LinkedHashMap<>();
        long revision = 1;
        int transcriptLength;
        boolean busy;

        Session(UUID owner, UUID caseId) {
            this.owner = owner;
            this.caseId = caseId;
        }
    }

    private static final class Pdf {
        final UUID id;
        final String name;
        final Path path;
        final long size;
        final String sha256;
        final MediaType mediaType;
        boolean coordinateSource;
        final List<ExtractionDtos.Result> batches = new ArrayList<>();
        int pageCount;
        int completedPages;

        Pdf(UUID id, String name, Path path, long size, String sha256, MediaType mediaType, boolean coordinateSource) {
            this.id = id;
            this.name = name;
            this.path = path;
            this.size = size;
            this.sha256 = sha256;
            this.mediaType = mediaType;
            this.coordinateSource = coordinateSource;
        }
    }
}

package com.hlas.ai;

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

import jakarta.annotation.PreDestroy;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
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
    private final OllamaIntakeSuggestions intakeSuggestions;
    private final LinkedHashMap<BatchKey, CachedBatch> batchCache = new LinkedHashMap<>(32, .75f, true);
    private final Map<UUID, Session> sessions = new ConcurrentHashMap<>();
    private final Map<Path, Boolean> pendingDeletion = new ConcurrentHashMap<>();
    private final java.util.concurrent.ScheduledExecutorService cleanup = Executors.newSingleThreadScheduledExecutor(job -> {
        Thread thread = new Thread(job, "hlas-temporary-pdf-cleanup");
        thread.setDaemon(true);
        return thread;
    });

    @Autowired
    TemporaryAppraisalSessionService(ExtractionWorkerProcess worker) {
        this(worker, new OllamaIntakeSuggestions(Boolean.parseBoolean(System.getenv("HLAS_OLLAMA_INTAKE_ENABLED"))));
    }

    TemporaryAppraisalSessionService(ExtractionWorkerProcess worker, OllamaIntakeSuggestions intakeSuggestions) {
        this.worker = worker;
        this.intakeSuggestions = intakeSuggestions;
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
        Session session = owned(owner, id);
        synchronized (session) {
            requireEditable(session, revision);
            if (file.isEmpty() || file.getSize() > ExtractionService.MAX_DOCUMENT_BYTES) {
                throw problem(HttpStatus.CONTENT_TOO_LARGE, "Chọn một PDF tối đa 20 MiB.");
            }
            String originalName = safeName(file.getOriginalFilename());
            Path path = null;
            boolean retained = false;
            try {
                path = Files.createTempFile("hlas-work-pdf-", ".pdf");
                byte[] bytes;
                try (InputStream input = file.getInputStream()) {
                    bytes = input.readNBytes(ExtractionService.MAX_DOCUMENT_BYTES + 1);
                }
                if (bytes.length > ExtractionService.MAX_DOCUMENT_BYTES) {
                    throw ExtractionDtos.Failure.EXTRACTION_LIMIT.exception();
                }
                if (bytes.length < 5 || !new String(bytes, 0, 5, StandardCharsets.US_ASCII).equals("%PDF-")) {
                    throw problem(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "Nội dung tệp không có định dạng PDF.");
                }
                String hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
                for (Pdf previous : session.pdfs.values()) {
                    if (previous.sha256.equals(hash)) {
                        return new UploadResult(view(session), previous.id, true);
                    }
                }
                if (session.pdfs.size() == MAX_FILES) {
                    throw problem(HttpStatus.CONTENT_TOO_LARGE, "Một phiên chứa tối đa 8 PDF.");
                }
                Files.write(path, bytes);
                Pdf pdf = new Pdf(UUID.randomUUID(), originalName, path, bytes.length, hash);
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
        boolean useLocalModel = session.caseId == null && intakeSuggestions.enabled();
        List<ExtractionDtos.Result> previous;
        synchronized (session) {
            requireEditable(session, revision);
            pdf = findPdf(session, documentId);
            if (pdf.pageCount > 0 && pdf.completedPages == pdf.pageCount) return view(session);
            int last = Math.min(pdf.completedPages + ExtractionService.MAX_PAGES, pdf.pageCount);
            if (pdf.pageCount == 0) last = 1;
            for (int page = pdf.completedPages + 1; page <= last; page++) pages.add(page);
            previous = useLocalModel ? List.copyOf(pdf.batches) : List.of();
            session.busy = true;
        }
        try {
            // Công việc PDF chạy ngoài khóa phiên và trong tiến trình có giới hạn.
            var batch = readBatch(owner, pdf, pages, revision);
            if (useLocalModel && pages.getLast() == batch.pageCount() && batch.pageCount() <= MAX_PAGES
                    && (pdf.pageCount == 0 || pdf.pageCount == batch.pageCount())) {
                batch = intakeSuggestions.enrich(previous, batch);
            }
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
        var result = worker.extract(new FileSystemResource(pdf.path), MediaType.APPLICATION_PDF, pages, pdf.id, revision);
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

    FileSystemResource content(UUID owner, UUID id, UUID documentId) {
        Session session = owned(owner, id);
        synchronized (session) {
            checkActive(session);
            return new FileSystemResource(findPdf(session, documentId).path);
        }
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
                            List.copyOf(pdf.batches))).toList();
            T result = operation.apply(pending);
            remove(session);
            return result;
        }
    }

    private static String safeName(String name) {
        if (name == null || name.isBlank() || name.length() > 255 || name.contains("/") || name.contains("\\")
                || name.contains(":") || name.codePoints().anyMatch(Character::isISOControl)
                || !name.toLowerCase(java.util.Locale.ROOT).endsWith(".pdf")) {
            throw problem(HttpStatus.BAD_REQUEST, "Tên tệp PDF không hợp lệ.");
        }
        return name;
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
                        pdf.id, pdf.name, pdf.size, pdf.pageCount, pdf.completedPages,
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
                        List<ExtractionDtos.Result> batches) {}

    public record PendingPdf(UUID id, String name, Path path, long size, String sha256, int pageCount,
                             List<?> batches) {}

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
        final List<ExtractionDtos.Result> batches = new ArrayList<>();
        int pageCount;
        int completedPages;

        Pdf(UUID id, String name, Path path, long size, String sha256) {
            this.id = id;
            this.name = name;
            this.path = path;
            this.size = size;
            this.sha256 = sha256;
        }
    }
}

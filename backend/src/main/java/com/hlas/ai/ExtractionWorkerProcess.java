package com.hlas.ai;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.Resource;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;

import com.hlas.ai.ExtractionDtos.Failure;
import com.hlas.ai.ExtractionDtos.Result;

import static com.hlas.ai.ExtractionWorker.*;

@Component
class ExtractionWorkerProcess {
    private static final String BOOT_LAUNCHER = "org.springframework.boot.loader.launch.PropertiesLauncher";
    private static final org.slf4j.Logger LOG = org.slf4j.LoggerFactory.getLogger(ExtractionWorkerProcess.class);
    private static final String EXTRACTOR_VERSION = "coordinate-table-regions-v2";
    private final TesseractOcr ocr;
    private String cacheVersion;
    private final Duration timeout;
    private final Class<?> workerClass;
    private final Semaphore slots = new Semaphore(2);

    @Autowired
    ExtractionWorkerProcess(TesseractOcr ocr, @Value("${HLAS_EXTRACTION_TIMEOUT_SECONDS:45}") int seconds,
                            @Value("${HLAS_TESSERACT_PATH:}") String engine,
                            @Value("${HLAS_TESSDATA_DIR:}") String tessdata) {
        this(ocr, Duration.ofSeconds(seconds), ExtractionWorker.class);
        this.cacheVersion = String.join("|", EXTRACTOR_VERSION, Integer.toString(seconds), engine, tessdata, "vie", "psm6");
        if (seconds < 1 || seconds > 55) throw new IllegalArgumentException("Timeout trích xuất phải từ 1 đến 55 giây.");
    }

    ExtractionWorkerProcess(TesseractOcr ocr, Duration timeout, Class<?> workerClass) {
        this.ocr = ocr;
        this.timeout = timeout;
        this.workerClass = workerClass;
    }

    String cacheVersion() {
        return cacheVersion;
    }

    Result extract(Resource resource, MediaType type, Set<Integer> pages, UUID documentId, long revision) {
        return extract(resource, type, pages, documentId, revision, null);
    }

    Result extract(Resource resource, MediaType type, Set<Integer> pages, UUID documentId, long revision, String region) {
        if (!slots.tryAcquire()) throw Failure.EXTRACTION_BUSY.exception();
        long deadline = System.nanoTime() + timeout.toNanos();
        var process = new AtomicReference<Process>();
        var work = new FutureTask<>(() -> exchange(resource, type, pages, documentId, revision, region, deadline, process));
        try {
            Thread.startVirtualThread(() -> {
                try {
                    work.run();
                } finally {
                    slots.release();
                }
            });
        } catch (RuntimeException | Error failure) {
            slots.release();
            throw failure;
        }
        try {
            long remaining = Math.max(0, deadline - System.nanoTime());
            return work.get(remaining, TimeUnit.NANOSECONDS);
        } catch (TimeoutException failure) {
            cancel(work, process);
            throw Failure.OCR_TIMEOUT.exception();
        } catch (InterruptedException failure) {
            cancel(work, process);
            Thread.currentThread().interrupt();
            throw Failure.OCR_FAILED.exception();
        } catch (ExecutionException failure) {
            if (failure.getCause() instanceof RuntimeException cause) throw cause;
            if (failure.getCause() instanceof Error cause) throw cause;
            throw new IllegalStateException(failure.getCause());
        }
    }

    private Result exchange(Resource resource, MediaType type, Set<Integer> pages, UUID documentId, long revision,
                            String region, long deadline, AtomicReference<Process> active) {
        long started = System.nanoTime();
        byte[] data;
        try (var stream = resource.getInputStream()) {
            data = stream.readNBytes(ExtractionService.MAX_DOCUMENT_BYTES + 1);
        } catch (IOException failure) {
            throw Failure.DOCUMENT_UNREADABLE.exception();
        }
        if (data.length > ExtractionService.MAX_DOCUMENT_BYTES) throw Failure.EXTRACTION_LIMIT.exception();
        checkDeadline(deadline);

        var builder = new ProcessBuilder(command()).redirectError(ProcessBuilder.Redirect.DISCARD);
        var environment = builder.environment();
        // Worker không cần thông tin cấu hình database hoặc bí mật của ứng dụng.
        environment.keySet().removeIf(key -> !Set.of("SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR",
                "LANG", "LC_ALL").contains(key.toUpperCase(Locale.ROOT)));
        if (region != null) environment.put("HLAS_OCR_TABLE_REGION", region);
        Process process;
        try {
            process = builder.start();
        } catch (IOException failure) {
            throw Failure.DOCUMENT_UNREADABLE.exception();
        }
        active.set(process);
        try (var output = new DataOutputStream(new BufferedOutputStream(process.getOutputStream()));
             var input = new DataInputStream(new BufferedInputStream(process.getInputStream()))) {
            checkDeadline(deadline);
            output.writeUTF(type.toString());
            output.writeUTF(documentId.toString());
            output.writeLong(revision);
            output.writeInt(pages.size());
            for (int page : pages) output.writeInt(page);
            writeFrame(output, data, ExtractionService.MAX_DOCUMENT_BYTES);
            output.flush();
            int ocrRequests = 0;
            long ocrPixels = 0;
            long[] profile = null;
            long pixelBudget = pages.size() * (12_000_000L + DocumentExtraction.MAX_TABLE_IMAGE_PIXELS);
            for (;;) {
                checkDeadline(deadline);
                switch (input.readUnsignedByte()) {
                    case RESULT -> {
                        Result result = JSON.readValue(readFrame(input, MAX_MESSAGE_BYTES), Result.class);
                        if (profile != null) {
                            LOG.info("OCR: pages={}, totalMs={}, loadPdfMs={}, textMs={}, classifyMs={}, renderMs={}, ocrMs={}, extractMs={}, normalizeMs={}, fieldEvidenceMs={}, ocrCalls={}",
                                    pages.size(), TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started),
                                    profile[0], profile[1], profile[2], profile[3], profile[4], profile[5], profile[6], profile[7], ocrRequests);
                        }
                        return result;
                    }
                    case PROFILE -> {
                        if (profile != null) throw Failure.DOCUMENT_UNREADABLE.exception();
                        profile = new long[PROFILE_PHASES];
                        for (int index = 0; index < profile.length; index++) profile[index] = input.readLong();
                    }
                    case FAILURE -> throw Failure.valueOf(input.readUTF()).exception();
                    case BAD_PAGES -> throw ExtractionService.invalidPages();
                    case OCR -> {
                        // Mỗi trang có tối đa một lượt đầy trang và một lượt đọc lại vùng bảng.
                        if (++ocrRequests > pages.size() * 2) throw Failure.EXTRACTION_LIMIT.exception();
                        int width = input.readInt();
                        int height = input.readInt();
                        long pixels = (long) width * height;
                        if (width < 1 || height < 1 || width > 5_000 || height > 5_000
                                || pixels > 12_000_000 || pixels > pixelBudget - ocrPixels) {
                            throw Failure.EXTRACTION_LIMIT.exception();
                        }
                        ocrPixels += pixels;
                        byte[] png = readFrame(input, MAX_PNG_BYTES);
                        checkDeadline(deadline);
                        var lines = ocr.readPng(png, width, height);
                        writeFrame(output, JSON.writeValueAsBytes(lines), MAX_MESSAGE_BYTES);
                        output.flush();
                    }
                    default -> throw Failure.DOCUMENT_UNREADABLE.exception();
                }
            }
        } catch (IOException failure) {
            checkDeadline(deadline);
            if (!process.isAlive() && process.exitValue() == 124) throw Failure.OCR_TIMEOUT.exception();
            throw Failure.DOCUMENT_UNREADABLE.exception();
        } finally {
            // Suất xử lý chỉ trả lại sau khi cả worker và OCR đồng bộ đã dừng.
            stopAndWait(process);
            active.compareAndSet(process, null);
        }
    }

    private List<String> command() {
        boolean windows = System.getProperty("os.name").startsWith("Windows");
        Path java = Path.of(System.getProperty("java.home"), "bin", windows ? "java.exe" : "java");
        var command = new ArrayList<>(List.of(java.toString(), "-Xmx192m", "-XX:MaxDirectMemorySize=32m",
                "-XX:MaxMetaspaceSize=96m", "-XX:ActiveProcessorCount=1", "-XX:+UseSerialGC",
                "-XX:+ExitOnOutOfMemoryError", "-Djava.awt.headless=true",
                "-Dhlas.extraction.worker.millis=" + timeout.toMillis()));
        boolean bootJar = ClassLoader.getSystemResource(BOOT_LAUNCHER.replace('.', '/') + ".class") != null;
        if (bootJar) command.add("-Dloader.main=" + workerClass.getName());
        command.add("-cp");
        command.add(System.getProperty("java.class.path"));
        command.add(bootJar ? BOOT_LAUNCHER : workerClass.getName());
        return command;
    }

    private static void checkDeadline(long deadline) {
        if (Thread.currentThread().isInterrupted() || System.nanoTime() >= deadline) throw Failure.OCR_TIMEOUT.exception();
    }

    private static void cancel(FutureTask<Result> work, AtomicReference<Process> active) {
        work.cancel(true);
        Process process = active.get();
        if (process != null) process.destroyForcibly();
    }

    static void stopAndWait(Process process) {
        if (process.isAlive()) process.destroyForcibly();
        process.onExit().join();
    }
}

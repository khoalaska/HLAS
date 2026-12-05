package com.hlas.ai;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import com.hlas.ai.ExtractionDtos.Failure;
import com.hlas.ai.ExtractionDtos.Line;
import com.hlas.ai.ExtractionDtos.Word;

@Component
class TesseractOcr {
    private static final int MAX_TSV_BYTES = 2 * 1024 * 1024;
    private static final Duration PAGE_TIMEOUT = Duration.ofSeconds(10);
    private static final String TSV_HEADER = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";

    private final String executable;
    private final String dataDirectory;
    private final Duration timeout;
    private final Semaphore processes = new Semaphore(2);

    @Autowired
    TesseractOcr(@Value("${HLAS_TESSERACT_PATH:}") String executable,
                 @Value("${HLAS_TESSDATA_DIR:}") String dataDirectory) {
        this(executable, dataDirectory, PAGE_TIMEOUT);
    }

    TesseractOcr(String executable, String dataDirectory, Duration timeout) {
        this.executable = executable;
        this.dataDirectory = dataDirectory;
        this.timeout = timeout;
    }

    List<Line> readPng(byte[] png, int width, int height) {
        if (Thread.currentThread().isInterrupted()) throw Failure.OCR_TIMEOUT.exception();
        List<String> command = new ArrayList<>(List.of(configuredPath(executable, false).toString(), "stdin", "stdout"));
        if (!dataDirectory.isBlank()) {
            Path directory = configuredPath(dataDirectory, true);
            if (!Files.isRegularFile(directory.resolve("vie.traineddata"))) throw Failure.OCR_UNAVAILABLE.exception();
            command.addAll(List.of("--tessdata-dir", directory.toString()));
        }
        command.addAll(List.of("-l", "vie", "--psm", "6", "-c", "tessedit_create_tsv=1"));

        ProcessBuilder builder = new ProcessBuilder(command).redirectError(ProcessBuilder.Redirect.DISCARD);
        builder.environment().keySet().removeIf(key -> !java.util.Set.of("SYSTEMROOT", "WINDIR", "TEMP", "TMP",
                "TMPDIR", "TESSDATA_PREFIX").contains(key.toUpperCase(java.util.Locale.ROOT)));
        builder.environment().put("OMP_THREAD_LIMIT", "1");
        if (!processes.tryAcquire()) throw Failure.EXTRACTION_BUSY.exception();
        Process process;
        try {
            process = builder.start();
        } catch (IOException failure) {
            processes.release();
            throw Failure.OCR_UNAVAILABLE.exception();
        } catch (RuntimeException failure) {
            processes.release();
            throw failure;
        }
        FutureTask<Void> input = new FutureTask<>(() -> {
            try (var stream = process.getOutputStream()) {
                stream.write(png);
            }
            return null;
        });
        FutureTask<byte[]> output = new FutureTask<>(() -> {
            try (var stream = process.getInputStream()) {
                return stream.readNBytes(MAX_TSV_BYTES + 1);
            }
        });
        long deadline = System.nanoTime() + timeout.toNanos();
        Thread writer = null;
        Thread reader = null;
        try {
            writer = Thread.startVirtualThread(input);
            reader = Thread.startVirtualThread(output);
            if (!process.waitFor(remaining(deadline), TimeUnit.NANOSECONDS)) throw Failure.OCR_TIMEOUT.exception();
            if (process.exitValue() != 0) throw Failure.OCR_FAILED.exception();
            input.get(remaining(deadline), TimeUnit.NANOSECONDS);
            byte[] tsv = output.get(remaining(deadline), TimeUnit.NANOSECONDS);
            if (tsv.length > MAX_TSV_BYTES) throw Failure.EXTRACTION_LIMIT.exception();
            return parseTsv(new String(tsv, StandardCharsets.UTF_8), width, height);
        } catch (TimeoutException failure) {
            throw Failure.OCR_TIMEOUT.exception();
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            throw Failure.OCR_FAILED.exception();
        } catch (ExecutionException failure) {
            throw Failure.OCR_FAILED.exception();
        } finally {
            ExtractionWorkerProcess.stopAndWait(process);
            input.cancel(true);
            output.cancel(true);
            awaitStreams(writer, reader);
            processes.release();
        }
    }

    private static void awaitStreams(Thread... streams) {
        boolean interrupted = false;
        for (Thread stream : streams) {
            if (stream == null) continue;
            while (stream.isAlive()) {
                try {
                    stream.join();
                } catch (InterruptedException failure) {
                    interrupted = true;
                }
            }
        }
        if (interrupted) Thread.currentThread().interrupt();
    }

    private static Path configuredPath(String value, boolean directory) {
        if (value.isBlank()) throw Failure.OCR_UNAVAILABLE.exception();
        try {
            Path path = Path.of(value);
            boolean present = directory ? Files.isDirectory(path) : Files.isRegularFile(path);
            if (path.isAbsolute() && present) return path;
        } catch (InvalidPathException failure) {
            throw Failure.OCR_UNAVAILABLE.exception();
        }
        throw Failure.OCR_UNAVAILABLE.exception();
    }

    private static long remaining(long deadline) {
        long nanos = deadline - System.nanoTime();
        if (nanos <= 0) throw Failure.OCR_TIMEOUT.exception();
        return nanos;
    }

    private static List<Line> parseTsv(String tsv, int width, int height) {
        String[] rows = tsv.split("\\R");
        if (rows.length == 0 || !TSV_HEADER.equals(rows[0])) throw Failure.OCR_FAILED.exception();
        Map<String, RecognizedLine> lines = new LinkedHashMap<>();
        try {
            for (int index = 1; index < rows.length; index++) {
                String[] columns = rows[index].split("\t", 12);
                if (columns.length != 12) throw Failure.OCR_FAILED.exception();
                if (!"5".equals(columns[0]) || columns[11].isBlank()) continue;
                int left = Integer.parseInt(columns[6]);
                int top = Integer.parseInt(columns[7]);
                long right = (long) left + Integer.parseInt(columns[8]);
                long bottom = (long) top + Integer.parseInt(columns[9]);
                if (left < 0 || top < 0 || right <= left || bottom <= top || right > width || bottom > height) {
                    throw Failure.OCR_FAILED.exception();
                }
                String key = String.join("/", columns[1], columns[2], columns[3], columns[4]);
                RecognizedLine line = lines.computeIfAbsent(key, ignored -> new RecognizedLine());
                line.add(columns[11].strip(), left, top, (int) right, (int) bottom);
            }
        } catch (NumberFormatException failure) {
            throw Failure.OCR_FAILED.exception();
        }
        return lines.values().stream().map(RecognizedLine::finish).toList();
    }

    private static final class RecognizedLine {
        private final StringBuilder text = new StringBuilder();
        private final List<Word> words = new ArrayList<>();

        void add(String word, int left, int top, int right, int bottom) {
            if (!text.isEmpty()) text.append(' ');
            int start = text.length();
            text.append(word);
            words.add(new Word(start, text.length(), left, top, right, bottom));
        }

        Line finish() {
            return new Line(text.toString(), List.copyOf(words));
        }
    }
}

package com.hlas.ai;

import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.io.ByteArrayResource;
import org.springframework.http.MediaType;

import com.hlas.ai.ExtractionDtos.ExtractionException;
import com.hlas.ai.ExtractionDtos.Failure;
import com.hlas.ai.ExtractionDtos.Result;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ExtractionWorkerProcessTest {
    @TempDir Path scratch;

    @Test
    void stopsBothWorkersThatStallBeforeOcrAndAcceptsTheNextDocument() throws Exception {
        var supervisor = new ExtractionWorkerProcess(new TesseractOcr("", ""), Duration.ofSeconds(5), SlowPdf.class);
        Path first = scratch.resolve("first-worker.pid");
        Path second = scratch.resolve("second-worker.pid");

        try (var tasks = Executors.newVirtualThreadPerTaskExecutor()) {
            var firstCall = tasks.submit(() -> request(supervisor, first.toString()));
            var secondCall = tasks.submit(() -> request(supervisor, second.toString()));
            await(() -> Files.exists(first) && Files.exists(second), Duration.ofSeconds(4));
            long firstPid = Long.parseLong(Files.readString(first).strip());
            long secondPid = Long.parseLong(Files.readString(second).strip());
            assertTrue(isAlive(firstPid));
            assertTrue(isAlive(secondPid));

            var busy = assertThrows(ExtractionException.class, () -> request(supervisor, ""));
            assertEquals(Failure.EXTRACTION_BUSY, busy.failure);
            for (var call : java.util.List.of(firstCall, secondCall)) {
                var error = assertThrows(ExecutionException.class, () -> call.get(8, TimeUnit.SECONDS));
                assertEquals(Failure.OCR_TIMEOUT, ((ExtractionException) error.getCause()).failure);
            }
            await(() -> !isAlive(firstPid) && !isAlive(secondPid), Duration.ofSeconds(3));
            assertFalse(isAlive(firstPid));
            assertFalse(isAlive(secondPid));
            var recovered = new AtomicReference<Result>();
            await(() -> {
                try {
                    recovered.set(request(supervisor, ""));
                    return true;
                } catch (ExtractionException failure) {
                    // Worker đã thoát nhưng luồng giám sát có thể còn đang dọn pipe.
                    assertEquals(Failure.EXTRACTION_BUSY, failure.failure);
                    return false;
                }
            }, Duration.ofSeconds(3));
            assertEquals(3, recovered.get().revision());
        }
    }

    private static Result request(ExtractionWorkerProcess supervisor, String marker) {
        return supervisor.extract(new ByteArrayResource(marker.getBytes(StandardCharsets.UTF_8)),
                MediaType.APPLICATION_PDF, Set.of(1), new UUID(0, 1), 3);
    }

    private static boolean isAlive(long pid) {
        return ProcessHandle.of(pid).filter(ProcessHandle::isAlive).isPresent();
    }

    private static void await(BooleanSupplier condition, Duration timeout) throws InterruptedException {
        long deadline = System.nanoTime() + timeout.toNanos();
        while (!condition.getAsBoolean() && System.nanoTime() < deadline) Thread.sleep(20);
        assertTrue(condition.getAsBoolean());
    }

    /** Fixture IPC: giữ worker ở giai đoạn xử lý PDF, trước mọi yêu cầu OCR. */
    public static final class SlowPdf {
        public static void main(String[] args) throws IOException, InterruptedException {
            var input = new DataInputStream(System.in);
            input.readUTF();
            UUID document = UUID.fromString(input.readUTF());
            long revision = input.readLong();
            int pages = input.readInt();
            for (int index = 0; index < pages; index++) input.readInt();
            byte[] marker = ExtractionWorker.readFrame(input, ExtractionService.MAX_DOCUMENT_BYTES);
            if (marker.length > 0) {
                Path pidFile = Path.of(new String(marker, StandardCharsets.UTF_8));
                Path temporary = Files.createTempFile(pidFile.getParent(), "worker-pid-", ".tmp");
                Files.writeString(temporary, Long.toString(ProcessHandle.current().pid()));
                Files.move(temporary, pidFile);
                Thread.sleep(30_000);
                return;
            }
            var output = new DataOutputStream(System.out);
            output.writeByte(ExtractionWorker.RESULT);
            ExtractionWorker.writeFrame(output, ExtractionWorker.JSON.writeValueAsBytes(
                    new Result(document, revision, java.util.List.of())), ExtractionWorker.MAX_MESSAGE_BYTES);
            output.flush();
        }
    }
}

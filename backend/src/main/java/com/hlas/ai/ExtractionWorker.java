package com.hlas.ai;

import java.awt.image.BufferedImage;
import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.PrintStream;
import java.io.UncheckedIOException;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.UUID;

import javax.imageio.ImageIO;

import org.springframework.http.MediaType;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.json.JsonMapper;

import com.hlas.ai.ExtractionDtos.ExtractionException;
import com.hlas.ai.ExtractionDtos.Failure;
import com.hlas.ai.ExtractionDtos.Line;

public final class ExtractionWorker {
    static final int OCR = 1;
    static final int RESULT = 2;
    static final int FAILURE = 3;
    static final int BAD_PAGES = 4;
    static final int PROFILE = 5;
    static final int PROFILE_PHASES = 8;
    static final int MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
    static final int MAX_PNG_BYTES = 40 * 1024 * 1024;
    static final JsonMapper JSON = JsonMapper.builder().build();

    private ExtractionWorker() {}

    public static void main(String[] args) throws IOException {
        // Kênh stdout chỉ chứa dữ liệu IPC. Log thư viện không được trộn vào kết quả.
        var pipe = new FileOutputStream(FileDescriptor.out);
        System.setOut(new PrintStream(System.err, true));
        long maximumMillis = Long.getLong("hlas.extraction.worker.millis", 45_000);
        Thread.startVirtualThread(() -> {
            try {
                Thread.sleep(maximumMillis);
                Runtime.getRuntime().halt(124);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        });
        run(new DataInputStream(new BufferedInputStream(System.in)),
                new DataOutputStream(new BufferedOutputStream(pipe)));
    }

    static void run(DataInputStream input, DataOutputStream output) throws IOException {
        try {
            MediaType type = MediaType.parseMediaType(input.readUTF());
            UUID document = UUID.fromString(input.readUTF());
            long revision = input.readLong();
            int count = input.readInt();
            if (count < 1 || count > ExtractionService.MAX_PAGES) throw ExtractionService.invalidPages();
            var pages = new LinkedHashSet<Integer>();
            for (int index = 0; index < count; index++) pages.add(input.readInt());
            byte[] data = readFrame(input, ExtractionService.MAX_DOCUMENT_BYTES);
            var algorithm = new DocumentExtraction(new LabelledFieldExtraction(), image -> ocr(image, input, output));
            var result = algorithm.extract(data, type, pages, document, revision);
            output.writeByte(PROFILE);
            for (long duration : algorithm.profileMillis()) output.writeLong(duration);
            output.writeByte(RESULT);
            writeFrame(output, JSON.writeValueAsBytes(result), MAX_MESSAGE_BYTES);
        } catch (ExtractionException failure) {
            output.writeByte(FAILURE);
            output.writeUTF(failure.failure.name());
        } catch (ResponseStatusException failure) {
            output.writeByte(BAD_PAGES);
        } catch (IOException | UncheckedIOException failure) {
            output.writeByte(FAILURE);
            output.writeUTF(Failure.DOCUMENT_UNREADABLE.name());
        }
        output.flush();
    }

    private static List<Line> ocr(BufferedImage image, DataInputStream input, DataOutputStream output) {
        try {
            // Worker gửi ảnh đã raster hóa. Backend giữ quyền tạo và dừng Tesseract.
            var png = new ByteArrayOutputStream();
            if (!ImageIO.write(image, "png", png)) throw Failure.OCR_FAILED.exception();
            output.writeByte(OCR);
            output.writeInt(image.getWidth());
            output.writeInt(image.getHeight());
            writeFrame(output, png.toByteArray(), MAX_PNG_BYTES);
            output.flush();
            return JSON.readerForListOf(Line.class).readValue(readFrame(input, MAX_MESSAGE_BYTES));
        } catch (IOException failure) {
            throw new UncheckedIOException(failure);
        }
    }

    static byte[] readFrame(DataInputStream input, int limit) throws IOException {
        int length = input.readInt();
        if (length < 0 || length > limit) throw Failure.EXTRACTION_LIMIT.exception();
        var bytes = new byte[length];
        input.readFully(bytes);
        return bytes;
    }

    static void writeFrame(DataOutputStream output, byte[] data, int limit) throws IOException {
        if (data.length > limit) throw Failure.EXTRACTION_LIMIT.exception();
        output.writeInt(data.length);
        output.write(data);
    }
}

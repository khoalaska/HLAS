package com.hlas.document;

import java.awt.image.BufferedImage;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.security.DigestOutputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.Locale;
import java.util.UUID;

import javax.imageio.ImageIO;
import javax.imageio.ImageReader;
import javax.imageio.stream.ImageInputStream;

import org.apache.pdfbox.Loader;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.AbstractResource;
import org.springframework.core.io.Resource;
import org.springframework.http.CacheControl;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Component;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

@Component
public class DocumentStorage {
    static final long MAX_UPLOAD_BYTES = 20L * 1024 * 1024;
    static final String PDF = "application/pdf";
    static final String PNG = "image/png";
    static final String JPEG = "image/jpeg";

    private static final Logger LOGGER = LoggerFactory.getLogger(DocumentStorage.class);
    private static final int MAX_IMAGE_PIXELS = 24_000_000;
    private static final int MAX_PDF_PAGES = 5000;
    private static final byte[] PDF_SIGNATURE = "%PDF-".getBytes(StandardCharsets.US_ASCII);
    private static final byte[] PNG_SIGNATURE = {(byte) 0x89, 'P', 'N', 'G', 13, 10, 26, 10};
    private static final byte[] JPEG_SIGNATURE = {(byte) 0xff, (byte) 0xd8, (byte) 0xff};

    private final String configuredRoot;

    public DocumentStorage(@Value("${hlas.document.storage-root:}") String configuredRoot) {
        this.configuredRoot = configuredRoot;
    }

    StagedUpload stage(MultipartFile file) {
        if (file == null || file.isEmpty()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Tệp tải lên đang trống.");
        }
        if (file.getSize() > MAX_UPLOAD_BYTES) {
            throw tooLarge();
        }

        Path root = storageRoot();
        Path temporary = null;
        boolean staged = false;
        try {
            temporary = Files.createTempFile(root, ".hlas-upload-", ".tmp");
            MessageDigest sha256 = sha256();
            long size = writeUpload(file, temporary, sha256);
            if (size == 0) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Tệp tải lên đang trống.");
            }
            String name = safeName(file.getOriginalFilename());
            String mediaType = validateFileType(temporary, name, file.getContentType());
            Integer pageCount = inspectDocument(temporary, mediaType);
            String key = UUID.randomUUID().toString() + extension(mediaType);
            StagedUpload upload = new StagedUpload(temporary, root.resolve(key), key, name, mediaType,
                    size, HexFormat.of().formatHex(sha256.digest()), pageCount);
            staged = true;
            return upload;
        } catch (IOException failure) {
            throw unavailable();
        } finally {
            if (!staged && temporary != null) {
                removeUploadFile(temporary);
            }
        }
    }

    public ResponseEntity<Resource> content(String storageKey, String originalName, String mediaType, boolean inline) {
        Path file = readableFile(storageKey);
        try {
            long length = Files.size(file);
            String responseType = switch (mediaType) {
                case PDF, PNG, JPEG -> mediaType;
                default -> MediaType.APPLICATION_OCTET_STREAM_VALUE;
            };
            boolean isInlineImage = inline
                    && ((PNG.equals(responseType) && hasSignature(file, PNG_SIGNATURE))
                        || (JPEG.equals(responseType) && hasSignature(file, JPEG_SIGNATURE)));
            ContentDisposition.Builder disposition;
            if (isInlineImage) {
                disposition = ContentDisposition.inline();
            } else {
                disposition = ContentDisposition.attachment();
            }
            Resource resource = new AbstractResource() {
                @Override
                public String getDescription() {
                    return "HLAS document";
                }

                @Override
                public long contentLength() {
                    return length;
                }

                @Override
                public InputStream getInputStream() throws IOException {
                    return Files.newInputStream(readableFile(storageKey), LinkOption.NOFOLLOW_LINKS);
                }
            };
            return ResponseEntity.ok()
                    .cacheControl(CacheControl.noStore().cachePrivate())
                    .header(HttpHeaders.CONTENT_DISPOSITION,
                            disposition.filename(safeName(originalName), StandardCharsets.UTF_8).build().toString())
                    .header("X-Content-Type-Options", "nosniff")
                    .header("Content-Security-Policy", "default-src 'none'; sandbox")
                    .contentType(MediaType.parseMediaType(responseType))
                    .contentLength(length)
                    .body(resource);
        } catch (IOException failure) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
    }

    Path readableFile(String storageKey) {
        Path root = storageRoot();
        if (storageKey == null || storageKey.isBlank() || storageKey.length() > 512
                || storageKey.indexOf('\\') >= 0 || storageKey.indexOf(':') >= 0
                || storageKey.codePoints().anyMatch(Character::isISOControl)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }

        // Chỉ chấp nhận khóa tương đối và từ chối liên kết trong từng đoạn đường dẫn.
        Path current = root;
        try {
            for (String part : storageKey.split("/", -1)) {
                if (part.isBlank() || part.endsWith(".") || part.endsWith(" ") || ".".equals(part) || "..".equals(part)) {
                    throw new ResponseStatusException(HttpStatus.NOT_FOUND);
                }
                current = current.resolve(part);
                if (!current.equals(current.toRealPath()) || Files.isSymbolicLink(current)) {
                    throw new ResponseStatusException(HttpStatus.NOT_FOUND);
                }
            }
            if (!current.startsWith(root) || !Files.isRegularFile(current, LinkOption.NOFOLLOW_LINKS)) {
                throw new ResponseStatusException(HttpStatus.NOT_FOUND);
            }
            return current;
        } catch (IOException | InvalidPathException failure) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
    }

    private Path storageRoot() {
        if (configuredRoot == null || configuredRoot.isBlank()) {
            throw unavailable();
        }
        try {
            Path candidate = Path.of(configuredRoot);
            if (!candidate.isAbsolute()) {
                throw unavailable();
            }
            Path normalized = candidate.normalize();
            Path actual = normalized.toRealPath();
            Path application = Path.of("").toAbsolutePath().toRealPath();
            if (!actual.equals(normalized) || !Files.isDirectory(actual, LinkOption.NOFOLLOW_LINKS)
                    || actual.equals(actual.getRoot()) || actual.startsWith(application) || application.startsWith(actual)) {
                throw unavailable();
            }
            for (Path ancestor = actual; ancestor != null; ancestor = ancestor.getParent()) {
                if (Files.exists(ancestor.resolve(".git"), LinkOption.NOFOLLOW_LINKS)) {
                    throw unavailable();
                }
            }
            return actual;
        } catch (IOException | InvalidPathException failure) {
            throw unavailable();
        }
    }

    private static long writeUpload(MultipartFile file, Path target, MessageDigest sha256) throws IOException {
        long size = 0;
        try (InputStream input = file.getInputStream();
                OutputStream output = new DigestOutputStream(Files.newOutputStream(target,
                        StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS), sha256)) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.read(buffer)) != -1) {
                size += read;
                if (size > MAX_UPLOAD_BYTES) {
                    throw tooLarge();
                }
                output.write(buffer, 0, read);
            }
        }
        return size;
    }

    private static String validateFileType(Path file, String name, String declaredType) throws IOException {
        String mediaType = null;
        String nameLower = name.toLowerCase(Locale.ROOT);
        if (nameLower.endsWith(".pdf") && hasSignature(file, PDF_SIGNATURE)) {
            mediaType = PDF;
        } else if (nameLower.endsWith(".png") && hasSignature(file, PNG_SIGNATURE)) {
            mediaType = PNG;
        } else if ((nameLower.endsWith(".jpg") || nameLower.endsWith(".jpeg")) && hasSignature(file, JPEG_SIGNATURE)) {
            mediaType = JPEG;
        }
        if (mediaType == null || (declaredType != null && !declaredType.isBlank()
                && !MediaType.APPLICATION_OCTET_STREAM_VALUE.equalsIgnoreCase(declaredType)
                && !mediaType.equalsIgnoreCase(declaredType))) {
            throw invalidFormat();
        }
        return mediaType;
    }

    private static Integer inspectDocument(Path file, String mediaType) {
        try {
            if (PDF.equals(mediaType)) {
                try (PDDocument document = Loader.loadPDF(file.toFile())) {
                    int count = document.getNumberOfPages();
                    if (document.isEncrypted() || count < 1 || count > MAX_PDF_PAGES) {
                        throw invalidFormat();
                    }
                    return count;
                }
            }
            inspectImage(file, mediaType);
            return null;
        } catch (IOException | IllegalArgumentException failure) {
            throw invalidFormat();
        }
    }

    private static void inspectImage(Path path, String mediaType) throws IOException {
        try (ImageInputStream image = ImageIO.createImageInputStream(path.toFile())) {
            if (image == null) {
                throw invalidFormat();
            }
            var readers = ImageIO.getImageReaders(image);
            if (!readers.hasNext()) {
                throw invalidFormat();
            }
            ImageReader reader = readers.next();
            try {
                String expectedFormat = PNG.equals(mediaType) ? "png" : "JPEG";
                if (!expectedFormat.equalsIgnoreCase(reader.getFormatName())) {
                    throw invalidFormat();
                }
                reader.setInput(image, true, true);
                int width = reader.getWidth(0);
                int height = reader.getHeight(0);
                if (width < 1 || height < 1 || (long) width * height > MAX_IMAGE_PIXELS) {
                    throw invalidFormat();
                }
                BufferedImage decoded = reader.read(0);
                if (decoded == null) {
                    throw invalidFormat();
                }
                decoded.flush();
            } finally {
                reader.dispose();
            }
        }
    }

    private static boolean hasSignature(Path file, byte[] signature) throws IOException {
        try (InputStream input = Files.newInputStream(file, LinkOption.NOFOLLOW_LINKS)) {
            return Arrays.equals(input.readNBytes(signature.length), signature);
        }
    }

    private static String safeName(String name) {
        if (name == null) {
            return "tai-lieu";
        }
        String clean = name.replaceAll("[/\\\\:\\p{C}]", "_").strip();
        if (clean.isEmpty() || ".".equals(clean) || "..".equals(clean)) {
            return "tai-lieu";
        }
        if (clean.length() > 255) {
            return clean.substring(clean.offsetByCodePoints(0, clean.codePointCount(0, clean.length()) - 126));
        }
        return clean;
    }

    private static String extension(String mediaType) {
        return switch (mediaType) {
            case PDF -> ".pdf";
            case PNG -> ".png";
            case JPEG -> ".jpg";
            default -> throw new IllegalArgumentException("Unsupported media type");
        };
    }

    private static MessageDigest sha256() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException failure) {
            throw new IllegalStateException("SHA-256 unavailable", failure);
        }
    }

    private static void removeUploadFile(Path path) {
        try {
            Files.deleteIfExists(path);
        } catch (IOException failure) {
            LOGGER.warn("Chưa dọn được tệp tải lên của giao dịch.");
        }
    }

    private static ResponseStatusException unavailable() {
        return new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Kho tài liệu chưa sẵn sàng.");
    }

    private static ResponseStatusException invalidFormat() {
        return new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE,
                "Tệp phải là PDF, PNG hoặc JPEG hợp lệ.");
    }

    private static ResponseStatusException tooLarge() {
        return new ResponseStatusException(HttpStatus.CONTENT_TOO_LARGE, "Tệp vượt quá 20 MiB.");
    }

    static final class StagedUpload implements AutoCloseable {
        private final Path temporary;
        private final Path target;
        private final String storageKey;
        private final String originalName;
        private final String mediaType;
        private final long sizeBytes;
        private final String sha256;
        private final Integer pageCount;
        private boolean promoted;

        StagedUpload(Path temporary, Path target, String storageKey, String originalName, String mediaType, long sizeBytes,
                     String sha256, Integer pageCount) {
            this.temporary = temporary;
            this.target = target;
            this.storageKey = storageKey;
            this.originalName = originalName;
            this.mediaType = mediaType;
            this.sizeBytes = sizeBytes;
            this.sha256 = sha256;
            this.pageCount = pageCount;
        }

        void promote() {
            try {
                Files.move(temporary, target);
                promoted = true;
            } catch (IOException failure) {
                throw unavailable();
            }
        }

        void discardPromoted() {
            if (promoted) {
                removeUploadFile(target);
            }
        }

        @Override
        public void close() {
            if (!promoted) {
                removeUploadFile(temporary);
            }
        }

        String storageKey() { return storageKey; }
        String originalName() { return originalName; }
        String mediaType() { return mediaType; }
        long sizeBytes() { return sizeBytes; }
        String sha256() { return sha256; }
        Integer pageCount() { return pageCount; }
    }
}

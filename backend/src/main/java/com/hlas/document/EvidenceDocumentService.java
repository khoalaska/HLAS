package com.hlas.document;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

import org.apache.poi.EncryptedDocumentException;
import org.apache.poi.ooxml.POIXMLException;
import org.apache.poi.ss.SpreadsheetVersion;
import org.apache.poi.ss.usermodel.Cell;
import org.apache.poi.ss.usermodel.DataFormatter;
import org.apache.poi.ss.usermodel.Row;
import org.apache.poi.ss.usermodel.Sheet;
import org.apache.poi.ss.usermodel.Workbook;
import org.apache.poi.ss.usermodel.WorkbookFactory;
import org.apache.poi.ss.util.CellRangeAddress;
import org.apache.poi.ss.util.CellReference;
import org.springframework.core.io.Resource;
import org.springframework.http.HttpStatus;
import org.springframework.http.HttpStatusCode;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

import com.hlas.document.DocumentDtos.Evidence;
import com.hlas.document.DocumentDtos.WorkbookCell;
import com.hlas.document.DocumentDtos.WorkbookPreview;
import com.hlas.document.DocumentDtos.WorkbookRow;
import com.hlas.document.DocumentRepository.SavedEvidence;

@Service
class EvidenceDocumentService {
    private static final String XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    private static final int MAX_ARCHIVE_ENTRIES = 256;
    private static final long MAX_ARCHIVE_EXPANSION = 32L * 1024 * 1024;
    private static final int MAX_PREVIEW_CELLS = 200;

    private final DocumentRepository documents;
    private final DocumentStorage storage;

    EvidenceDocumentService(DocumentRepository documents, DocumentStorage storage) {
        this.documents = documents;
        this.storage = storage;
    }

    List<DocumentRepository.BaseOriginal> unverifiedOriginals(String group) {
        if (!Set.of("CADASTRAL_1997", "CADASTRAL_2014", "GENERAL_PLANNING",
                "ZONING_PLANNING", "LAND_USE_PLANNING").contains(group)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        return documents.unverifiedOriginals(group);
    }

    ResponseEntity<Resource> unverifiedOriginal(UUID id) {
        var original = documents.unverifiedOriginal(id);
        return storage.content(original.storageKey(), original.filename(), original.mediaType(), false);
    }

    Evidence describe(UUID linkId) {
        return documents.findEvidence(linkId).evidence();
    }

    ResponseEntity<Resource> content(UUID linkId) {
        SavedEvidence saved = documents.findEvidence(linkId);
        Evidence evidence = saved.evidence();
        return storage.content(saved.storageKey(), evidence.originalName(), evidence.mediaType(), true);
    }

    WorkbookPreview workbookPreview(UUID linkId) {
        SavedEvidence saved = documents.findEvidence(linkId);
        Evidence evidence = saved.evidence();
        if (!evidence.workbookPreviewAvailable()) {
            throw new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE,
                    "Tệp chưa hỗ trợ xem trước theo ô.");
        }

        String sheetName = evidence.locator().path("sheet").asString();
        String rangeText = evidence.locator().path("range").asString();
        CellRangeAddress range = parseRange(rangeText);
        Path workbookFile = storage.readableFile(saved.storageKey());
        try {
            verifyArchiveLimits(workbookFile);
            return readWorkbook(workbookFile, sheetName, rangeText, range);
        } catch (IOException | POIXMLException | EncryptedDocumentException | IllegalArgumentException failure) {
            throw previewUnavailable();
        }
    }

    static boolean supportsWorkbookPreview(String fileName, String mediaType) {
        return XLSX.equals(mediaType) && fileName.toLowerCase(Locale.ROOT).endsWith(".xlsx");
    }

    private static CellRangeAddress parseRange(String rangeText) {
        try {
            CellRangeAddress range = CellRangeAddress.valueOf(rangeText);
            range.validate(SpreadsheetVersion.EXCEL2007);
            long rows = range.getLastRow() - range.getFirstRow() + 1L;
            long columns = range.getLastColumn() - range.getFirstColumn() + 1L;
            if (rows <= 0 || columns <= 0 || rows * columns > MAX_PREVIEW_CELLS) {
                throw previewUnavailable();
            }
            return range;
        } catch (IllegalArgumentException failure) {
            throw previewUnavailable();
        }
    }

    private static void verifyArchiveLimits(Path workbookFile) throws IOException {
        if (Files.size(workbookFile) > DocumentStorage.MAX_UPLOAD_BYTES) {
            throw previewUnavailable();
        }
        try (ZipFile zip = new ZipFile(workbookFile.toFile())) {
            if (zip.size() > MAX_ARCHIVE_ENTRIES || zip.getEntry("[Content_Types].xml") == null) {
                throw previewUnavailable();
            }
            var entries = zip.entries();
            Set<String> names = new HashSet<>();
            byte[] buffer = new byte[8192];
            long unpacked = 0;
            while (entries.hasMoreElements()) {
                ZipEntry entry = entries.nextElement();
                long entrySize = entry.getSize();
                if (!names.add(entry.getName()) || entrySize < 0 || entrySize > MAX_ARCHIVE_EXPANSION - unpacked) {
                    throw previewUnavailable();
                }
                // Đếm dữ liệu giải nén thực tế trước khi đưa vào bộ đọc workbook.
                try (InputStream input = zip.getInputStream(entry)) {
                    long actualSize = 0;
                    int read;
                    while ((read = input.read(buffer)) != -1) {
                        actualSize += read;
                        if (actualSize > entrySize) {
                            throw previewUnavailable();
                        }
                    }
                    if (actualSize != entrySize) {
                        throw previewUnavailable();
                    }
                }
                unpacked += entrySize;
            }
        }
    }

    private static WorkbookPreview readWorkbook(Path workbookFile, String sheetName, String rangeText,
                                                CellRangeAddress range) throws IOException {
        try (Workbook workbook = WorkbookFactory.create(workbookFile.toFile(), null, true)) {
            Sheet sheet = workbook.getSheet(sheetName);
            if (sheet == null || !sheetName.equals(sheet.getSheetName())) {
                throw previewUnavailable();
            }
            DataFormatter formatter = new DataFormatter(Locale.forLanguageTag("vi-VN"));
            // Dùng giá trị lưu sẵn và không thực thi công thức trong tệp.
            formatter.setUseCachedValuesForFormulaCells(true);
            List<WorkbookRow> rows = new ArrayList<>();
            for (int rowIndex = range.getFirstRow(); rowIndex <= range.getLastRow(); rowIndex++) {
                Row row = sheet.getRow(rowIndex);
                List<WorkbookCell> cells = new ArrayList<>();
                for (int column = range.getFirstColumn(); column <= range.getLastColumn(); column++) {
                    String address = new CellReference(rowIndex, column).formatAsString();
                    Cell cell = row == null ? null : row.getCell(column);
                    cells.add(new WorkbookCell(address, formatter.formatCellValue(cell)));
                }
                rows.add(new WorkbookRow(rowIndex + 1, cells));
            }
            return new WorkbookPreview(sheetName, rangeText, rows);
        }
    }

    private static ResponseStatusException previewUnavailable() {
        return new ResponseStatusException(HttpStatusCode.valueOf(422),
                "Không mở được vùng ô này. Có thể tải tệp gốc và mở theo địa chỉ đã lưu.");
    }
}

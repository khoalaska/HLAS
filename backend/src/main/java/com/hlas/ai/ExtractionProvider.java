package com.hlas.ai;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.MatchResult;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import org.springframework.stereotype.Component;

import com.hlas.ai.ExtractionDtos.Field;

interface ExtractionProvider {
    List<Span> locate(List<String> pageLines);

    record Span(Field field, int lineIndex, int start, int end) {}
}

@Component
class LabelledFieldExtraction implements ExtractionProvider {
    static final String SHEET_LABEL = "số\\h+tờ(?:\\h+bản\\h+đồ(?:\\h+địa\\h+chính)?)?"
            + "|tờ\\h+bản\\h+đồ(?:\\h+địa\\h+chính)?(?:\\h+số)?";
    static final String PARCEL_LABEL = "số\\h+thửa(?:\\h+đất)?|thửa(?:\\h+đất)?\\h+số";

    private static final Pattern LABEL = Pattern.compile(
            "(?iu)(?<![\\p{L}\\p{N}])(?<label>" + SHEET_LABEL + "|" + PARCEL_LABEL
                    + "|(?:người|chủ)\\h+sử\\h+dụng(?:\\h+đất)?"
                    + "|họ\\h+(?:và\\h+)?tên\\h+(?:của\\h+)?người\\h+(?:đăng\\h+ký|đề\\h+nghị)"
                    + "|người\\h+(?:đăng\\h+ký|đề\\h+nghị)"
                    + "|địa\\h+chỉ\\h+người\\h+đăng\\h+ký|người\\h+sử\\h+dụng\\h+chung"
                    + "|địa\\h+chỉ\\h+thửa\\h+đất|nguồn\\h+gốc(?:\\h+sử\\h+dụng)?"
                    + "|thời\\h+điểm\\h+bắt\\h+đầu\\h+sử\\h+dụng|quá\\h+trình\\h+sử\\h+dụng"
                    + "|nhà\\h+ở|công\\h+trình|số\\h+tầng|thông\\h+tin\\h+tài\\h+sản\\h+khác"
                    + "|diện\\h+tích\\h+xây\\h+dựng(?:\\h*\\(m[²2]\\))?"
                    + "|mục\\h+đích\\h+sử\\h+dụng(?:\\h+đất)?"
                    + "|(?:mã\\h+)?loại\\h+đất|diện\\h+tích(?:\\h+kê\\h+khai|\\h+khai\\h+báo)?"
                    + "(?:\\h*\\(\\h*m[²2]\\h*\\))?"
                    + "|(?:số\\h+)?(?:cccd|cmnd|định\\h+danh\\h+cá\\h+nhân)|điện\\h+thoại|sinh\\h+năm)\\h*[:：=]\\h*");
    private static final Pattern ALTERNATIVE = Pattern.compile("(?iu)\\h+hoặc\\h+");
    private static final Pattern WHITESPACE = Pattern.compile("\\h+");

    @Override
    public List<Span> locate(List<String> pageLines) {
        List<Span> proposals = new ArrayList<>();
        for (int index = 0; index < pageLines.size(); index++) {
            locateInLine(pageLines.get(index), index, proposals);
        }
        return proposals;
    }

    private static void locateInLine(String line, int lineIndex, List<Span> proposals) {
        List<MatchResult> labels = LABEL.matcher(line).results().toList();
        for (int index = 0; index < labels.size(); index++) {
            MatchResult label = labels.get(index);
            int end = line.length();
            if (index + 1 < labels.size()) {
                end = labels.get(index + 1).start();
            }
            Field field = field(label.group("label"));
            if (field == null) continue;
            Matcher alternatives = ALTERNATIVE.matcher(line).region(label.end(), end);
            int start = label.end();
            while (alternatives.find()) {
                addSpan(proposals, field, line, lineIndex, start, alternatives.start());
                start = alternatives.end();
            }
            addSpan(proposals, field, line, lineIndex, start, end);
        }
    }

    private static void addSpan(List<Span> spans, Field field, String line, int lineIndex, int start, int end) {
        while (end > start && (Character.isWhitespace(line.charAt(end - 1)) || ";|,".indexOf(line.charAt(end - 1)) >= 0)) {
            end--;
        }
        while (start < end && Character.isWhitespace(line.charAt(start))) {
            start++;
        }
        if (start < end) {
            spans.add(new Span(field, lineIndex, start, end));
        }
    }

    private static Field field(String label) {
        String key = WHITESPACE.matcher(label).replaceAll(" ").toLowerCase(java.util.Locale.ROOT);
        if (key.startsWith("số tờ") || key.startsWith("tờ bản đồ")) return Field.SHEET_NUMBER;
        if (key.startsWith("số thửa") || key.startsWith("thửa ")) return Field.PARCEL_NUMBER;
        if (key.endsWith("loại đất") || key.startsWith("mục đích")) return Field.LAND_TYPE;
        if (key.startsWith("họ ") || key.equals("người đăng ký") || key.equals("người đề nghị")) return Field.APPLICANT_NAME;
        if (key.equals("địa chỉ người đăng ký")) return Field.APPLICANT_ADDRESS;
        if (key.equals("người sử dụng chung")) return Field.SHARED_USER;
        if (key.equals("địa chỉ thửa đất")) return Field.PARCEL_ADDRESS;
        if (key.startsWith("nguồn gốc")) return Field.LAND_ORIGIN;
        if (key.startsWith("thời điểm")) return Field.FIRST_USE;
        if (key.startsWith("quá trình")) return Field.LAND_HISTORY;
        if (key.equals("nhà ở")) return Field.DWELLING;
        if (key.equals("công trình")) return Field.STRUCTURES;
        if (key.equals("số tầng")) return Field.FLOORS;
        if (key.equals("thông tin tài sản khác")) return Field.PROPERTY_DETAILS;
        if (key.startsWith("diện tích xây dựng")) return Field.BUILDING_AREA_M2;
        if (key.startsWith("diện tích")) return Field.DECLARED_AREA_M2;
        if (key.startsWith("người sử dụng") || key.startsWith("chủ sử dụng")) return Field.LAND_USER;
        // Những nhãn như CCCD chỉ đánh dấu điểm dừng khi đọc giá trị liền trước.
        return null;
    }
}

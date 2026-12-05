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
    private static final Pattern LABEL = Pattern.compile(
            "(?iu)(?<![\\p{L}\\p{N}])(?<label>số\\h+tờ(?:\\h+bản\\h+đồ)?"
                    + "|tờ\\h+bản\\h+đồ\\h+số|số\\h+thửa(?:\\h+đất)?|thửa\\h+đất\\h+số"
                    + "|(?:người|chủ)\\h+sử\\h+dụng(?:\\h+đất)?"
                    + "|(?:mã\\h+)?loại\\h+đất|diện\\h+tích(?:\\h+khai\\h+báo)?"
                    + "(?:\\h*\\(m[²2]\\))?)\\h*[:：=]\\h*");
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
        if (key.startsWith("số thửa") || key.startsWith("thửa đất")) return Field.PARCEL_NUMBER;
        if (key.endsWith("loại đất")) return Field.LAND_TYPE;
        if (key.startsWith("diện tích")) return Field.DECLARED_AREA_M2;
        return Field.LAND_USER;
    }
}

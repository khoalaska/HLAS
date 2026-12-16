package com.hlas.ai;

import java.text.Normalizer;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.List;
import java.util.regex.MatchResult;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import org.springframework.stereotype.Component;

import com.hlas.ai.ExtractionDtos.Field;

interface ExtractionProvider {
    List<Span> locate(List<String> pageLines);

    default List<Span> locateRegistration(List<String> pageLines) {
        return locate(pageLines);
    }

    record Span(Field field, int lineIndex, int lastLineIndex, int start, int end, boolean squareMeters) {
        Span(Field field, int lineIndex, int start, int end) {
            this(field, lineIndex, lineIndex, start, end, false);
        }
    }
}

@Component
class LabelledFieldExtraction implements ExtractionProvider {
    static final String SHEET_LABEL = "số\\h+tờ(?:\\h+bản\\h+đồ(?:\\h+địa\\h+chính)?)?"
            + "|tờ\\h+bản\\h+đồ(?:\\h+địa\\h+chính)?(?:\\h+số)?";
    static final String PARCEL_LABEL = "số\\h+thửa(?:\\h+đất)?|thửa(?:\\h+đất)?\\h+số";
    private static final Pattern LABEL = Pattern.compile(
            "(?iu)(?<![\\p{L}\\p{N}])(?<label>" + SHEET_LABEL + "|" + PARCEL_LABEL
                    + "|(?:người|chủ)\\h+sử\\h+dụng(?:\\h+đất)?"
                    + "|(?:tên|họ\\h+(?:và\\h+)?tên)\\h+(?:của\\h+)?người\\h+(?:đăng\\h+ký|đề\\h+nghị)"
                    + "|người\\h+(?:đăng\\h+ký|đề\\h+nghị)"
                    + "|địa\\h+chỉ\\h+người\\h+đăng\\h+ký|người\\h+sử\\h+dụng\\h+chung"
                    + "|địa\\h+chỉ\\h+(?:của\\h+)?thửa\\h+đất|nguồn\\h+gốc(?:\\h+sử\\h+dụng(?:\\h+đất)?)?"
                    + "|thời\\h+điểm\\h+bắt\\h+đầu\\h+sử\\h+dụng(?:\\h+đất)?|quá\\h+trình\\h+sử\\h+dụng(?:\\h+đất)?"
                    + "|nhà\\h+ở|công\\h+trình|số\\h+tầng|thông\\h+tin\\h+tài\\h+sản\\h+khác"
                    + "|diện\\h+tích\\h+xây\\h+dựng(?:\\h*\\(m[²2]\\))?"
                    + "|mục\\h+đích\\h+sử\\h+dụng(?:\\h+đất)?"
                    + "|(?:mã\\h+)?loại\\h+đất|diện\\h+tích(?:\\h+kê\\h+khai|\\h+khai\\h+báo)?"
                    + "(?:\\h*\\(\\h*m[²2]\\h*\\))?"
                    + "|(?:số\\h+)?(?:cccd|cmnd|định\\h+danh\\h+cá\\h+nhân)|điện\\h+thoại|sinh\\h+năm)\\h*[:：=]\\h*");
    private static final Pattern ALTERNATIVE = Pattern.compile("(?iu)\\h+hoặc\\h+");
    private static final Pattern WHITESPACE = Pattern.compile("\\h+");
    private static final Pattern SECTION = Pattern.compile("^\\h*(\\d)[.)]\\h+");
    static final int MAX_REGISTRATION_TEXT = 255;
    static final int MAX_LAND_ORIGIN_TEXT = 3000;
    private static final int MAX_CONTINUATION_LINES = 7;
    private static final String ITEM_PREFIX = "^\\h*(?:[-–•]\\h*)?(?:[.·…_]{1,12}\\h*)?(?:[\\p{L}\\p{N}\\p{S}#][.)]\\h*)?";
    private static final Pattern APPLICANT_LABEL = Pattern.compile(ITEM_PREFIX + "ho\\h+(?:va\\h+)?ten\\b"
            + "(?:\\h+(?:cua\\h+)?nguoi\\h+(?:de\\h+nghi(?:\\h+cap\\h+giay)?|dang\\h+ky))?");
    private static final Pattern SHARED_APPLICANT_LABEL = Pattern.compile(ITEM_PREFIX
            + "(?:ho\\h+(?:va\\h+)?ten\\h+)?nguoi\\h+(?:dong\\h+su\\h+dung|su\\h+dung\\h+chung)\\b");
    private static final Pattern NAME_PREFIX = Pattern.compile("\\h*(?:\\(\\h*[0-9]{1,2}[a-z]?\\h*\\)"
            + "|[('“’]?\\d{1,2}[a-z]?\\)?(?=\\h*[:：;])|\\p{L}[?*°®]+(?=[:：;]))?"
            + "[\\p{P}\\p{S}\\h]*?(?:[:：=;]\\h*|(?=\\p{L}|$))");
    private static final Pattern NAME_TITLE = Pattern.compile("(?:ong|ba)\\b\\h*[:.]?\\h+");
    private static final Pattern NAME_NEXT_FIELD = Pattern.compile(
            "\\b(?:sinh\\h+nam|nam\\h+sinh|ngay\\h+sinh|cccd|cmnd|so\\h+(?:giay|dinh\\h+danh)"
            + "|dinh\\h+danh\\h+ca\\h+nhan|dia\\h+chi|dien\\h+thoai|gioi\\h+tinh|quoc\\h+tich)\\b"
            + "|[,;]\\h*(?:sinh|nam\\h+sinh|ngay\\h+sinh)\\b");
    private static final Pattern IDENTITY_FIELD = Pattern.compile(
            "\\b(?:cccd|cmnd|can\\h+cuoc|so\\h+dinh\\h+danh|giay\\h+to\\h+nhan\\h+than)\\b");
    private static final Pattern JOINT_NAME = Pattern.compile("\\h+va\\h+(?=(?:ong|ba)\\b)");
    private static final Pattern ALTERNATE_NAME = Pattern.compile("\\h+[-–/;]\\h+");
    private static final Pattern NAME_TEXT = Pattern.compile("\\p{L}[\\p{L}\\p{M}’'\\-]*"
            + "(?:\\h+\\p{L}[\\p{L}\\p{M}’'\\-]*)+");
    private static final String VALUE_SEPARATOR = "\\h*(?:(?:[(\"'“’]\\h*)?(?:[0-9]{1,2}[a-z]?|m[²2])\\h*\\)?\\h*)?"
            + "[\\p{P}\\p{S}&&[^:：;]]{0,5}\\h*[:：;]\\h*";
    private static final Pattern TOTAL_AREA = formLabel("(?:tong\\h+)?dien\\h+tich(?:\\h+(?:ke\\h+khai|khai\\h+bao))?");
    private static final Pattern TOTAL_AREA_LABEL = Pattern.compile(ITEM_PREFIX
            + "(?:tong\\h+)?dien\\h+tich(?:\\h+(?:ke\\h+khai|khai\\h+bao))?\\b"
            + "(?!\\h+(?:xay|san|su\\h+dung|nha|rieng|chung)\\b)");
    private static final Pattern REGISTRATION_ADDRESS = formLabel("dia\\h+chi(?:\\h+(?:cua\\h+)?thua\\h+dat)?");
    private static final String PURPOSE_WORDS = "(?:su\\h+dung\\h+vao\\h+muc\\h+dich|muc\\h+dich\\h+su\\h+dung|loai\\h+dat)";
    private static final Pattern PURPOSE = formLabel(PURPOSE_WORDS);
    private static final Pattern PURPOSE_LABEL = Pattern.compile(ITEM_PREFIX + PURPOSE_WORDS + "\\b");
    private static final Pattern PURPOSE_NOTE = Pattern.compile("[,;]\\h*(?:tu\\h+thoi\\b|thoi\\h+diem\\b)");
    private static final Pattern LAND_WORD = Pattern.compile("\\bdat\\b");
    private static final Pattern FIRST_USE = Pattern.compile("\\b(?:tu\\h+thoi\\h+diem|thoi\\h+diem\\h+bat\\h+dau\\h+su\\h+dung(?:\\h+dat)?)\\h*[:：;]?\\h*");
    private static final String ORIGIN_WORDS = "nguon\\h+goc(?:\\h+va\\h+qua\\h+trinh)?\\h+su\\h+dung(?:\\h+dat)?";
    private static final Pattern ORIGIN = Pattern.compile(ITEM_PREFIX + ORIGIN_WORDS
            + "(?:" + VALUE_SEPARATOR + "|\\h*[?’”]\\h+|\\h*$)");
    private static final Pattern HISTORY = Pattern.compile("\\b(?:trong\\h+)?qua\\h+trinh\\h+su\\h+dung(?:\\h+dat)?\\h*[,;:：]?\\h*");
    private static final Pattern WRAPPED_HISTORY = Pattern.compile("^\\h*trinh\\h+su\\h+dung\\h*[,;:：]?\\h*");
    private static final Pattern CURRENT_USE = formLabel("hien\\h+trang\\h+su\\h+dung(?:\\h+dat)?");
    private static final Pattern ORIGIN_NEXT_HEADING = Pattern.compile(ITEM_PREFIX
            + "(?:hien\\h+trang\\h+su\\h+dung|tai\\h+san\\h+gan\\h+lien|de\\h+nghi\\h+cua|"
            + "cam\\h+doan|giay\\h+to\\h+kem\\h+theo|chu\\h+ky|nguoi\\h+viet\\h+don)\\b");
    private static final Pattern HOUSE = formLabel("(?:loai\\h+)?nha\\h+o(?:,\\h*cong\\h+trinh\\h+xay\\h+dung)?");
    private static final Pattern STRUCTURE = formLabel("(?:loai\\h+)?cong\\h+trinh(?:\\h+xay\\h+dung)?");
    private static final Pattern BUILDING_AREA = formLabel("dien\\h+tich\\h+xay\\h+dung");
    private static final Pattern FLOORS = formLabel("so\\h+tang");
    private static final Pattern NUMBER_WITH_AREA_UNIT = Pattern.compile(
            "\\h*(\\d{1,12}(?:[.,]\\h*\\d{1,4})?)\\h*m(?:[²2iy'’°?\"”]|\\b)(?=\\W|$)");
    private static final Pattern NUMBER_WITH_DAMAGED_UNIT = Pattern.compile(
            "\\h*(\\d{1,12}(?:[.,]\\h*\\d{1,4})?)\\h*[²'’°?\"”]{0,3}\\h*;");
    private static final Pattern ADJACENT_AREA_WITH_LABEL = Pattern.compile(
            "\\bsu\\h+dung\\h+(?:chung|rieng)\\h*[:：;]");
    private static final Pattern FLOOR_VALUE = Pattern.compile("\\h*([1-9][0-9]{0,3})\\h*tang\\b");
    private static final Pattern NEW_ITEM = Pattern.compile("^\\h*(?:[a-z][.)]\\h+|\\d[.)]\\h+)");
    private static final Pattern NEIGHBORING_RIGHTS = Pattern.compile(
            "^\\h*(?:\\S[.)]\\h*)?co\\h+quyen\\h+hoac\\h+han\\h+che\\b");
    private static final Pattern SHARED_OR_PRIVATE_USE = Pattern.compile(
            "\\bsu\\h+dung\\h+(?:chung|rieng)\\b");
    private static final Pattern TEXT_VALUE = Pattern.compile("\\p{L}{2}");
    private static final Pattern ASSET_IN_HISTORY = Pattern.compile(
            "\\bxay\\h+(nha\\h+(?:cap\\h+[1-4]|mai\\h+(?:ngoi|ton)|[1-9][0-9]?\\h+tang))\\b");
    private static final EnumSet<Field> REGISTRATION_FIELDS = EnumSet.of(Field.DECLARED_AREA_M2, Field.LAND_TYPE,
            Field.LAND_ORIGIN, Field.FIRST_USE, Field.LAND_HISTORY, Field.PROPERTY_DETAILS, Field.DWELLING,
            Field.STRUCTURES, Field.BUILDING_AREA_M2, Field.FLOORS);

    private static Pattern formLabel(String label) {
        return Pattern.compile(ITEM_PREFIX + label + VALUE_SEPARATOR);
    }

    static int totalAreaEnd(String line) {
        String key = foldLabel(line);
        var label = TOTAL_AREA_LABEL.matcher(key);
        if (!label.find()) return -1;
        var next = SHARED_OR_PRIVATE_USE.matcher(key);
        return next.find(label.end()) ? next.start() : line.length();
    }

    static List<Span> locateTotalArea(List<String> lines) {
        List<Span> spans = new ArrayList<>();
        List<String> keys = lines.stream().map(LabelledFieldExtraction::foldLabel).toList();
        for (int index = 0; index < lines.size(); index++) {
            readArea(spans, Field.DECLARED_AREA_M2, keys, index, TOTAL_AREA);
        }
        return spans;
    }

    static Field parcelTextLabel(String line) {
        String key = foldLabel(line);
        if (REGISTRATION_ADDRESS.matcher(key).find()) return Field.PARCEL_ADDRESS;
        if (PURPOSE_LABEL.matcher(key).find()) return Field.LAND_TYPE;
        return null;
    }

    static boolean landOriginLabel(String line) {
        return ORIGIN.matcher(foldLabel(line)).find();
    }

    static boolean hasUnpairedLandAreas(String text) {
        String key = foldLabel(text);
        long landTypes = LAND_WORD.matcher(key).results().count();
        if (landTypes < 2) return false;
        long areas = NUMBER_WITH_AREA_UNIT.matcher(key).results().count();
        return areas < landTypes && (areas > 0 || key.codePoints().anyMatch(Character::isDigit));
    }

    static int firstParcelSectionRow(List<String> lines) {
        for (int row = 0; row < lines.size(); row++) {
            if (isParcelSection(foldLabel(lines.get(row)))) return row;
        }
        return -1;
    }

    static boolean endsParcelSection(String line) {
        String key = foldLabel(line);
        return isAssetSection(key) || NEIGHBORING_RIGHTS.matcher(key).find()
                || ORIGIN_NEXT_HEADING.matcher(key).find() && SECTION.matcher(key).find();
    }

    static boolean assetSection(String line) {
        return isAssetSection(foldLabel(line));
    }

    static List<Span> locateParcelText(List<String> lines) {
        var result = new ArrayList<Span>();
        var keys = lines.stream().map(LabelledFieldExtraction::foldLabel).toList();
        for (int row = 0; row < lines.size(); row++) {
            readLabeledText(result, Field.PARCEL_ADDRESS, lines, keys, row, REGISTRATION_ADDRESS, 0);
            readParcelItem(result, lines, keys, row);
            readLandOrigin(result, lines, keys, row);
        }
        return result;
    }

    @Override
    public List<Span> locate(List<String> pageLines) {
        List<Span> proposals = new ArrayList<>();
        for (int index = 0; index < pageLines.size(); index++) {
            locateInLine(pageLines.get(index), index, proposals);
        }
        return proposals;
    }

    @Override
    public List<Span> locateRegistration(List<String> pageLines) {
        List<Span> proposals = locate(pageLines);
        List<String> keys = pageLines.stream().map(LabelledFieldExtraction::foldLabel).toList();
        boolean structured = keys.stream().anyMatch(line -> isParcelSection(line) || isAssetSection(line));
        if (structured) proposals.removeIf(span -> REGISTRATION_FIELDS.contains(span.field()));
        proposals.removeIf(span -> span.field() == Field.LAND_ORIGIN);
        List<Span> names = locateRegistrationNames(pageLines);
        if (!names.isEmpty()) {
            proposals.removeIf(span -> names.stream().anyMatch(name -> name.field() == span.field()));
            proposals.addAll(names);
        }
        int section = 0;
        for (int index = 0; index < pageLines.size(); index++) {
            String key = keys.get(index);
            var heading = SECTION.matcher(key);
            if (heading.find()) section = Integer.parseInt(heading.group(1));
            if (isParcelSection(key)) section = 2;
            if (isAssetSection(key)) section = 3;
            if (section == 0 && APPLICANT_LABEL.matcher(key).find()) section = 1;
            if (section == 1) {
                readLabeledText(proposals, Field.APPLICANT_ADDRESS, pageLines, keys, index, REGISTRATION_ADDRESS, 0);
            } else if (section == 2) {
                readLabeledText(proposals, Field.PARCEL_ADDRESS, pageLines, keys, index, REGISTRATION_ADDRESS, 0);
                readParcelItem(proposals, pageLines, keys, index);
            } else if (section == 3) {
                readAssetItem(proposals, pageLines, keys, index);
            }
            readLandOrigin(proposals, pageLines, keys, index);
        }
        return proposals;
    }

    record NameLabel(int row, int end, Field field) {}

    static List<NameLabel> nameLabels(List<String> lines) {
        var labels = new ArrayList<NameLabel>();
        for (int index = 0; index < lines.size(); index++) {
            String key = foldLabel(lines.get(index));
            if (isParcelSection(key) || isAssetSection(key)) break;
            var shared = SHARED_APPLICANT_LABEL.matcher(key);
            var applicant = APPLICANT_LABEL.matcher(key);
            if (shared.find()) labels.add(new NameLabel(index, shared.end(), Field.SHARED_USER));
            else if (applicant.find()) labels.add(new NameLabel(index, applicant.end(), Field.APPLICANT_NAME));
        }
        return labels;
    }

    static int firstIdentityRow(List<String> lines) {
        for (int row = 0; row < lines.size(); row++) {
            String key = foldLabel(lines.get(row));
            if (isParcelSection(key) || isAssetSection(key)) break;
            if (IDENTITY_FIELD.matcher(key).find()) return row;
        }
        return -1;
    }

    static List<Span> locateRegistrationNames(List<String> lines) {
        var spans = new ArrayList<Span>();
        for (NameLabel label : nameLabels(lines)) {
            String key = foldLabel(lines.get(label.row()));
            var prefix = NAME_PREFIX.matcher(key).region(label.end(), key.length());
            if (!prefix.lookingAt()) continue;
            int row = label.row();
            int start = prefix.end();
            if (start == key.length() && row + 1 < lines.size()) {
                String next = foldLabel(lines.get(row + 1));
                if (NEW_ITEM.matcher(next).find() || isParcelSection(next) || isAssetSection(next)) continue;
                row++;
                key = next;
                start = key.length() - key.stripLeading().length();
            }
            var joint = JOINT_NAME.matcher(key).region(start, key.length());
            if (label.field() == Field.APPLICANT_NAME && joint.find()) {
                addName(spans, Field.APPLICANT_NAME, lines.get(row), key, row, start, joint.start());
                addName(spans, Field.SHARED_USER, lines.get(row), key, row, joint.end(), key.length());
            } else {
                var metadata = NAME_NEXT_FIELD.matcher(key).region(start, key.length());
                int end = metadata.find() ? metadata.start() : key.length();
                var alternate = ALTERNATE_NAME.matcher(key).region(start, end);
                if (label.field() == Field.APPLICANT_NAME && alternate.find()) {
                    var choices = new ArrayList<Span>();
                    addName(choices, label.field(), lines.get(row), key, row, start, alternate.start());
                    addName(choices, label.field(), lines.get(row), key, row, alternate.end(), end);
                    if (choices.size() == 2) spans.addAll(choices);
                } else {
                    addName(spans, label.field(), lines.get(row), key, row, start, end);
                }
            }
        }
        return spans;
    }

    private static void addName(List<Span> spans, Field field, String source, String key, int row, int start, int end) {
        var title = NAME_TITLE.matcher(key).region(start, end);
        if (title.lookingAt()) start = title.end();
        var nextField = NAME_NEXT_FIELD.matcher(key).region(start, end);
        if (nextField.find()) end = nextField.start();
        while (end > start && (Character.isWhitespace(source.charAt(end - 1)) || ",;:.".indexOf(source.charAt(end - 1)) >= 0)) {
            end--;
        }
        if (start >= end || !NAME_TEXT.matcher(source).region(start, end).matches()) return;
        spans.add(new Span(field, row, start, end));
    }

    private static boolean isParcelSection(String key) {
        return key.matches("^\\h*(?:2|a)[.)]\\h*thua\\h+dat\\b.*");
    }

    private static boolean isAssetSection(String key) {
        return key.matches("^\\h*(?:3[.)]\\h*)?(?:nha\\h+o,\\h*cong\\h+trinh\\h+xay\\h+dung|tai\\h+san\\h+gan\\h+lien\\h+voi\\h+dat)\\b.*");
    }

    private static String foldLabel(String value) {
        // Keep UTF-16 offsets aligned with the original OCR words used by the viewer.
        var result = new StringBuilder(value.length());
        for (int index = 0; index < value.length(); index++) {
            char letter = Character.toLowerCase(value.charAt(index));
            if (letter == 'đ') letter = 'd';
            result.append(Normalizer.normalize(String.valueOf(letter), Normalizer.Form.NFD).charAt(0));
        }
        return result.toString();
    }

    private static void readParcelItem(List<Span> spans, List<String> lines, List<String> keys, int index) {
        String key = keys.get(index);
        readArea(spans, Field.DECLARED_AREA_M2, keys, index, TOTAL_AREA);
        var purpose = PURPOSE.matcher(key);
        var firstUse = FIRST_USE.matcher(key);
        if (purpose.find()) {
            int end = firstUse.find(purpose.end()) ? firstUse.start() : key.length();
            var note = PURPOSE_NOTE.matcher(key).region(purpose.end(), end);
            if (note.find()) end = note.start();
            if (end < key.length()) {
                addSpan(spans, Field.LAND_TYPE, lines.get(index), index, purpose.end(), end);
            } else {
                readText(spans, Field.LAND_TYPE, lines, keys, index, purpose.end(), 1);
            }
        }
        if (firstUse.find(0) && (purpose.reset().find() || firstUse.start() <= 4)) {
            readText(spans, Field.FIRST_USE, lines, keys, index, firstUse.end(), 1);
        }
        readLabeledText(spans, Field.PROPERTY_DETAILS, lines, keys, index, CURRENT_USE, 3);
        var origin = ORIGIN.matcher(key);
        if (!origin.find()) return;
        int last = continuationEnd(keys, index, MAX_CONTINUATION_LINES);
        for (int row = index; row <= last; row++) {
            int begin = row == index ? origin.end() : 0;
            var history = HISTORY.matcher(keys.get(row)).region(begin, keys.get(row).length());
            if (history.find()) {
                readText(spans, Field.LAND_HISTORY, lines, keys, row, history.end(), last - row);
            } else if (row > index && keys.get(row - 1).stripTrailing().endsWith(" qua")) {
                var wrapped = WRAPPED_HISTORY.matcher(keys.get(row));
                if (wrapped.find()) readText(spans, Field.LAND_HISTORY, lines, keys, row, wrapped.end(), last - row);
            }
            var house = ASSET_IN_HISTORY.matcher(keys.get(row));
            if (house.find()) addSpan(spans, Field.DWELLING, lines.get(row), row, house.start(1), house.end(1));
        }
    }

    private static void readLandOrigin(List<Span> spans, List<String> lines, List<String> keys, int index) {
        var origin = ORIGIN.matcher(keys.get(index));
        if (!origin.find()) return;
        int first = index;
        int start = origin.end();
        if (!TEXT_VALUE.matcher(lines.get(first).substring(start)).find()) {
            if (!lines.get(first).substring(start).matches("[.·…_\\h]*")) return;
            first++;
            start = 0;
        }
        int length = 0;
        int last = first - 1;
        for (int row = first; row < lines.size(); row++) {
            String key = keys.get(row);
            if (row > index && (NEW_ITEM.matcher(key).find() || ORIGIN_NEXT_HEADING.matcher(key).find()
                    || isAssetSection(key) || NEIGHBORING_RIGHTS.matcher(key).find() || ORIGIN.matcher(key).find()
                    || TOTAL_AREA.matcher(key).find() || PURPOSE.matcher(key).find()
                    || FIRST_USE.matcher(key.stripLeading()).lookingAt())) break;
            int offset = row == first ? start : 0;
            length += lines.get(row).length() - offset + (row == first ? 0 : 1);
            if (length > MAX_LAND_ORIGIN_TEXT) return;
            if (lines.get(row).substring(offset).codePoints().anyMatch(Character::isLetterOrDigit)) last = row;
        }
        if (last >= first) spans.add(new Span(Field.LAND_ORIGIN, first, last, start, lines.get(last).length(), false));
    }

    private static void readAssetItem(List<Span> spans, List<String> lines, List<String> keys, int index) {
        readLabeledText(spans, Field.DWELLING, lines, keys, index, HOUSE, 1);
        readLabeledText(spans, Field.STRUCTURES, lines, keys, index, STRUCTURE, 1);
        readArea(spans, Field.BUILDING_AREA_M2, keys, index, BUILDING_AREA);
        String key = keys.get(index);
        var label = FLOORS.matcher(key);
        if (!label.find()) return;
        var value = FLOOR_VALUE.matcher(key).region(label.end(), key.length());
        if (value.lookingAt()) addSpan(spans, Field.FLOORS, lines.get(index), index, value.start(1), value.end(1));
    }

    private static void readArea(List<Span> spans, Field field, List<String> keys, int index, Pattern label) {
        String key = keys.get(index);
        var start = label.matcher(key);
        if (!start.find()) return;
        var number = NUMBER_WITH_AREA_UNIT.matcher(key).region(start.end(), key.length());
        if (number.lookingAt()) {
            spans.add(new Span(field, index, index, number.start(1), number.end(1), true));
        } else if (field == Field.DECLARED_AREA_M2 && matchesAdjacentMetricArea(key, start.end())) {
            var damaged = NUMBER_WITH_DAMAGED_UNIT.matcher(key).region(start.end(), key.length());
            if (damaged.lookingAt()) spans.add(new Span(field, index, index, damaged.start(1), damaged.end(1), true));
        } else if (key.substring(start.end()).isBlank() && index + 1 < keys.size()) {
            var below = NUMBER_WITH_AREA_UNIT.matcher(keys.get(index + 1));
            if (below.lookingAt()) spans.add(new Span(field, index + 1, index + 1, below.start(1), below.end(1), true));
        }
    }

    private static boolean matchesAdjacentMetricArea(String key, int afterTotalLabel) {
        var adjacent = ADJACENT_AREA_WITH_LABEL.matcher(key);
        return adjacent.find(afterTotalLabel) && NUMBER_WITH_AREA_UNIT.matcher(key)
                .region(adjacent.end(), key.length()).lookingAt();
    }

    private static void readLabeledText(List<Span> spans, Field field, List<String> lines, List<String> keys,
                                        int index, Pattern label, int continuationLines) {
        var start = label.matcher(keys.get(index));
        if (start.find()) readText(spans, field, lines, keys, index, start.end(), continuationLines);
    }

    private static int continuationEnd(List<String> keys, int index, int maxLines) {
        int end = index;
        while (end + 1 < keys.size() && end - index < maxLines) {
            String next = keys.get(end + 1);
            if (next.isBlank() || NEW_ITEM.matcher(next).find() || isAssetSection(next) || NEIGHBORING_RIGHTS.matcher(next).find()
                    || TOTAL_AREA.matcher(next).find() || PURPOSE.matcher(next).find() || ORIGIN.matcher(next).find()
                    || FIRST_USE.matcher(next.stripLeading()).lookingAt()) break;
            end++;
        }
        return end;
    }

    private static void readText(List<Span> spans, Field field, List<String> lines, List<String> keys,
                                 int index, int start, int continuationLines) {
        int last = continuationEnd(keys, index, continuationLines);
        String first = lines.get(index);
        if (!TEXT_VALUE.matcher(first.substring(start)).find() && !first.substring(start).matches("\\h*\\d{4}\\h*")) {
            if (last == index || !first.substring(start).matches("[.·…_\\h]*")) return;
            start = 0;
            index++;
        }
        int length = 0;
        int endLine = index;
        int end = start;
        for (int row = index; row <= last; row++) {
            String line = lines.get(row);
            int begin = row == index ? start : 0;
            int limit = line.length();
            int available = MAX_REGISTRATION_TEXT - length;
            if (available <= 0) break;
            if (limit - begin > available) {
                int space = line.lastIndexOf(' ', begin + available);
                if (space > begin) {
                    endLine = row;
                    end = space;
                }
                break;
            }
            endLine = row;
            end = limit;
            length += limit - begin + 1;
        }
        if (endLine > index || end > start) spans.add(new Span(field, index, endLine, start, end, false));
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
        if (key.startsWith("họ ") || key.startsWith("tên ") || key.equals("người đăng ký") || key.equals("người đề nghị")) {
            return Field.APPLICANT_NAME;
        }
        if (key.equals("địa chỉ người đăng ký")) return Field.APPLICANT_ADDRESS;
        if (key.equals("người sử dụng chung")) return Field.SHARED_USER;
        if (key.equals("địa chỉ thửa đất") || key.equals("địa chỉ của thửa đất")) return Field.PARCEL_ADDRESS;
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

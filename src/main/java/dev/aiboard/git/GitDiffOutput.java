package dev.aiboard.git;

import dev.aiboard.git.LocalGitAdapter.ChangedFile;
import dev.aiboard.git.LocalGitAdapter.Diff;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

final class GitDiffOutput {
    private static final Pattern PATCH_HEADER = Pattern.compile("(?m)^diff --git ");

    private GitDiffOutput() {}

    static List<String> nulFields(String text) {
        List<String> fields = new ArrayList<>();
        for (int start = 0, end; (end = text.indexOf('\0', start)) >= 0; start = end + 1) {
            fields.add(text.substring(start, end));
        }
        return fields;
    }

    static Diff parseDiff(String text, List<String> untracked, boolean truncated) {
        int separator = text.indexOf("\0\0");
        String patch = separator < 0 ? "" : text.substring(separator + 2);
        List<String> fields = nulFields(separator < 0 ? text : text.substring(0, separator + 1));
        List<ChangedFile> files = new ArrayList<>();
        int index = 0;
        while (index + 1 < fields.size() && fields.get(index).startsWith(":")) {
            String metadata = fields.get(index++);
            int statusStart = metadata.lastIndexOf(' ') + 1;
            String status = metadata.startsWith("::") ? "U" : metadata.substring(statusStart, statusStart + 1);
            String path = fields.get(index++);
            String previous = null;
            if (status.equals("R") || status.equals("C")) {
                if (index == fields.size()) {
                    break;
                }
                previous = path;
                path = fields.get(index++);
            }
            files.add(new ChangedFile(path, previous, status, null, null, false, ""));
        }

        Map<String, int[]> counts = new HashMap<>();
        while (index < fields.size()) {
            String[] parts = fields.get(index++).split("\t", 3);
            if (parts.length != 3) {
                break;
            }
            String path = parts[2];
            if (path.isEmpty()) {
                if (index + 1 >= fields.size()) {
                    break;
                }
                index++;
                path = fields.get(index++);
            }
            counts.put(path, new int[]{parseCount(parts[0]), parseCount(parts[1])});
        }

        Map<String, String> patches = patchesByHeader(patch);
        List<ChangedFile> results = files.stream().map(file -> {
            int[] count = counts.get(file.path());
            String old = file.previousPath() == null ? file.path() : file.previousPath();
            String header = "diff --git " + quotePath("a/" + old) + " " + quotePath("b/" + file.path());
            String content = patches.getOrDefault(header, "");
            return new ChangedFile(file.path(), file.previousPath(), file.status(),
                    count == null || count[0] < 0 ? null : count[0],
                    count == null || count[1] < 0 ? null : count[1],
                    count != null && count[0] < 0, content);
        }).toList();
        return new Diff(results, patch, untracked, truncated);
    }

    private static Map<String, String> patchesByHeader(String patch) {
        Map<String, String> result = new HashMap<>();
        var matches = PATCH_HEADER.matcher(patch);
        List<Integer> boundaries = new ArrayList<>();
        while (matches.find()) {
            boundaries.add(matches.start());
        }
        boundaries.add(patch.length());
        for (int i = 0; i + 1 < boundaries.size(); i++) {
            String section = patch.substring(boundaries.get(i), boundaries.get(i + 1));
            int newline = section.indexOf('\n');
            if (newline >= 0) {
                result.merge(section.substring(0, newline), section, String::concat);
            }
        }
        return result;
    }

    private static String quotePath(String path) {
        if (path.codePoints().noneMatch(ch -> ch < 32 || ch == 127 || ch == '\\' || ch == '"')) {
            return path;
        }
        StringBuilder quoted = new StringBuilder("\"");
        for (int index = 0; index < path.length(); index++) {
            char ch = path.charAt(index);
            quoted.append(switch (ch) {
                case '\n' -> "\\n";
                case '\r' -> "\\r";
                case '\t' -> "\\t";
                case '\b' -> "\\b";
                case '\f' -> "\\f";
                case 7 -> "\\a";
                case 11 -> "\\v";
                case '"' -> "\\\"";
                case '\\' -> "\\\\";
                default -> ch < 32 || ch == 127 ? String.format("\\%03o", (int) ch) : String.valueOf(ch);
            });
        }
        return quoted.append('"').toString();
    }

    private static int parseCount(String value) {
        try {
            return Integer.parseInt(value);
        } catch (NumberFormatException exception) {
            return -1;
        }
    }

}

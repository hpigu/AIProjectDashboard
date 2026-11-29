package dev.aiboard.knowledge;

import dev.aiboard.common.BoardException;
import dev.aiboard.project.ProjectService;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.GeneratedKeyHolder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeFormatterBuilder;
import java.time.temporal.ChronoUnit;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

@Service
@Transactional(readOnly = true)
public class KnowledgeService {
    private static final Set<String> KINDS = Set.of("DECISION", "CONVENTION", "PITFALL", "TROUBLESHOOTING");
    private static final Set<String> STATES = Set.of("DRAFT", "ACTIVE", "DEPRECATED");
    private static final String SUMMARY_COLUMNS =
            "id, kind, title, tags, source_task_id, source_commit, created_by, created_at, revision, status";
    private static final int SUMMARY_LENGTH = 160;
    private static final DateTimeFormatter CREATED_AT_FORMAT = new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
    // Broaden credential separators to cover Workers' JavaScript whitespace without narrowing value matches.
    private static final String CREDENTIAL_WHITESPACE = "\\p{Z}\\x09-\\x0D\\x{FEFF}";
    private static final Pattern SENSITIVE = Pattern.compile(
            "(?i)-----BEGIN [^-]*PRIVATE KEY-----|\\bbearer[" + CREDENTIAL_WHITESPACE + "]+[a-z0-9._~+/=-]+"
            + "|(?:password|passwd|secret|token|api[_-]?key|signing[_-]?key)[" + CREDENTIAL_WHITESPACE + "\"']*[:=]"
            + "[" + CREDENTIAL_WHITESPACE + "]*[^\\s,;}]+"
            + "|(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA)[a-z0-9_-]{12,}"
            + "|[a-z][a-z0-9+.-]*://[^\\s/@:]+:[^\\s/@]+@");

    private final JdbcTemplate db;
    private final ProjectService projects;

    public KnowledgeService(JdbcTemplate db, ProjectService projects) {
        this.db = db;
        this.projects = projects;
    }

    public List<Map<String, Object>> search(String projectName, String query, Integer limit, String status) {
        return search(projectId(projectName), query, limit, status);
    }

    public List<Map<String, Object>> search(long projectId, String query, Integer limit, String status) {
        projects.assertExists(projectId);
        String term = query == null ? "" : query.strip().toLowerCase(Locale.ROOT);
        int size = limit == null ? 10 : limit;
        if (term.length() > 200 || size < 1 || size > 30) {
            throw new IllegalArgumentException("query 最多 200 字，limit 必須介於 1 與 30");
        }
        String state = status == null ? "ACTIVE" : status;
        if (!STATES.contains(state)) throw new IllegalArgumentException("知識狀態無效");
        return db.query("SELECT " + SUMMARY_COLUMNS + ", LEFT(content, " + 2 * SUMMARY_LENGTH
                + ") AS content_preview" + """
                 FROM project_knowledge WHERE project_id=? AND status=?
                 AND (POSITION(? IN LOWER(title))>0 OR POSITION(? IN LOWER(content))>0
                      OR (POSITION(CHAR(10) IN ?)=0 AND POSITION(? IN LOWER(tags))>0))
                 ORDER BY id DESC FETCH FIRST ? ROWS ONLY
                """, (row, n) -> view(row, false), projectId, state, term, term, term, term, size);
    }

    public Map<String, Object> detail(String projectName, long knowledgeId) {
        return detail(projectId(projectName), knowledgeId, false);
    }

    public Map<String, Object> detail(long projectId, long knowledgeId, boolean activeOnly) {
        String sql = "SELECT " + SUMMARY_COLUMNS + ", content FROM project_knowledge WHERE project_id=? AND id=?"
                + (activeOnly ? " AND status='ACTIVE'" : "");
        return db.query(sql, (row, n) -> view(row, true), projectId, knowledgeId).stream()
                .findFirst().orElseThrow(() -> new BoardException("找不到該專案的知識條目"));
    }

    @Transactional
    public Map<String, Object> submit(String projectName, String kind, String title, String content, List<String> tags,
                                      Long sourceTaskId, String sourceCommit, String createdBy) {
        long projectId = projectId(projectName);
        projects.assertActiveForUpdate(projectId);
        Draft draft = validate(projectId, kind, title, content, tags, sourceTaskId, sourceCommit);
        String author = field(createdBy, 60);
        LocalDateTime createdAt = LocalDateTime.ofInstant(Instant.now().truncatedTo(ChronoUnit.MILLIS), ZoneOffset.UTC);
        var keys = new GeneratedKeyHolder();
        db.update(connection -> {
            var stmt = connection.prepareStatement("""
                    INSERT INTO project_knowledge (project_id, kind, title, content, tags, source_task_id, source_commit,
                                                   created_by, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """, new String[]{"id"});
            stmt.setLong(1, projectId);
            stmt.setString(2, kind);
            stmt.setString(3, draft.title());
            stmt.setString(4, draft.content());
            stmt.setString(5, draft.tags());
            stmt.setObject(6, sourceTaskId);
            stmt.setString(7, sourceCommit);
            stmt.setString(8, author);
            stmt.setObject(9, createdAt);
            return stmt;
        }, keys);
        return detail(projectId, keys.getKey().longValue(), false);
    }

    private record Draft(String title, String content, String tags) {}

    private Draft validate(long projectId, String kind, String title, String content, List<String> tags,
                           Long sourceTaskId, String sourceCommit) {
        if (kind == null || !KINDS.contains(kind)) throw new IllegalArgumentException("知識分類無效");
        String safeTitle = field(title, 200);
        String safeContent = field(content, 8000);
        List<String> cleanTags = tags == null ? List.of() : tags;
        if (cleanTags.size() > 10) throw new IllegalArgumentException("標籤最多 10 個");
        String storedTags = String.join("\n", cleanTags.stream().map(tag -> {
            String label = field(tag, 40);
            if (label.chars().anyMatch(Character::isISOControl)) throw new IllegalArgumentException("標籤含控制字元");
            return label;
        }).distinct().toList());
        if (sourceCommit != null && !sourceCommit.matches("[a-fA-F0-9]{7,64}")) {
            throw new IllegalArgumentException("來源 commit 必須是 7 至 64 碼十六進位識別碼");
        }
        if (sourceTaskId != null && db.queryForObject("SELECT COUNT(*) FROM task WHERE id=? AND project_id=?",
                Integer.class, sourceTaskId, projectId) != 1) throw new BoardException("找不到該專案的來源任務");
        return new Draft(safeTitle, safeContent, storedTags);
    }

    @Transactional
    public Map<String, Object> revise(String projectName, long knowledgeId, long expectedRevision, String kind,
                                      String title, String content, List<String> tags, Long sourceTaskId, String sourceCommit) {
        long projectId = projectId(projectName);
        projects.assertActiveForUpdate(projectId);
        Draft draft = validate(projectId, kind, title, content, tags, sourceTaskId, sourceCommit);
        int changed = db.update("""
                UPDATE project_knowledge SET kind=?, title=?, content=?, tags=?, source_task_id=?, source_commit=?,
                    revision=revision+1 WHERE project_id=? AND id=? AND revision=? AND status='DRAFT'
                """, kind, draft.title(), draft.content(), draft.tags(), sourceTaskId, sourceCommit,
                projectId, knowledgeId, expectedRevision);
        if (changed != 1) throw new BoardException("找不到可編輯的草稿或版本已變更");
        return detail(projectId, knowledgeId, false);
    }

    @Transactional
    public Map<String, Object> review(String projectName, long knowledgeId, long expectedRevision, String status) {
        long projectId = projectId(projectName);
        projects.assertActiveForUpdate(projectId);
        if (!"ACTIVE".equals(status) && !"DEPRECATED".equals(status)) {
            throw new IllegalArgumentException("審核目標必須為 ACTIVE 或 DEPRECATED");
        }
        int changed = db.update("""
                UPDATE project_knowledge SET status=?, revision=revision+1 WHERE project_id=? AND id=? AND revision=?
                AND (status='DRAFT' OR (status='ACTIVE' AND ?='DEPRECATED'))
                """, status, projectId, knowledgeId, expectedRevision, status);
        if (changed != 1) throw new BoardException("找不到條目或目前狀態不允許此轉換");
        return detail(projectId, knowledgeId, false);
    }

    private long projectId(String projectName) {
        return projects.findByNameIgnoreCase(projectName).orElseThrow(() -> new BoardException("找不到指定專案")).id();
    }

    private static String field(String value, int max) {
        if (value == null || value.isBlank() || value.strip().length() > max || SENSITIVE.matcher(value).find()) {
            throw new IllegalArgumentException("知識欄位空白、超過長度或含疑似憑證");
        }
        return value.strip();
    }

    private static Map<String, Object> view(ResultSet row, boolean full) throws SQLException {
        var result = new LinkedHashMap<String, Object>();
        result.put("id", row.getLong("id"));
        result.put("kind", row.getString("kind"));
        result.put("title", row.getString("title"));
        String tags = row.getString("tags");
        result.put("tags", tags.isEmpty() ? List.of() : List.of(tags.split("\n")));
        result.put("sourceTaskId", row.getObject("source_task_id", Long.class));
        result.put("sourceCommit", row.getString("source_commit"));
        result.put("createdBy", row.getString("created_by"));
        var createdAt = row.getObject("created_at", LocalDateTime.class);
        result.put("createdAt", CREATED_AT_FORMAT.format(createdAt.toInstant(ZoneOffset.UTC)));
        result.put("status", row.getString("status"));
        result.put("revision", row.getLong("revision"));
        if (full) {
            result.put("content", row.getString("content"));
        } else {
            String preview = row.getString("content_preview");
            int length = Math.min(SUMMARY_LENGTH, preview.codePointCount(0, preview.length()));
            result.put("summary", preview.substring(0, preview.offsetByCodePoints(0, length)));
        }
        return result;
    }
}

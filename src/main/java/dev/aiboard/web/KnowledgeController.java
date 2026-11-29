package dev.aiboard.web;

import dev.aiboard.common.BoardException;
import dev.aiboard.knowledge.KnowledgeService;
import org.springframework.http.HttpStatus;
import org.springframework.util.MultiValueMap;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

@RestController
@RequestMapping("/api/projects/{projectId}/knowledge")
public class KnowledgeController {
    // Match Workers' trimming of URL parameters before validating ASCII decimal digits.
    private static final String URL_WHITESPACE = "[\\p{Zs}\\x09-\\x0D\\x{2028}\\x{2029}\\x{FEFF}]";
    private static final Pattern DECIMAL_LIMIT = Pattern.compile(
            URL_WHITESPACE + "*+([+-]?[0-9]+)?" + URL_WHITESPACE + "*+");

    private final KnowledgeService knowledge;

    public KnowledgeController(KnowledgeService knowledge) {
        this.knowledge = knowledge;
    }

    @GetMapping
    public List<Map<String, Object>> search(@PathVariable long projectId, @RequestParam(required = false) String query,
                                             @RequestParam MultiValueMap<String, String> parameters) {
        return knowledge.search(projectId, query, decimalLimit(parameters.getFirst("limit")), "ACTIVE");
    }

    private static Integer decimalLimit(String raw) {
        if (raw == null) return null;
        var match = DECIMAL_LIMIT.matcher(raw);
        if (!match.matches()) throw new IllegalArgumentException("limit 必須是十進位整數");
        String digits = match.group(1);
        return digits == null ? null : Integer.valueOf(digits);
    }

    @GetMapping("/{knowledgeId}")
    public Map<String, Object> detail(@PathVariable long projectId, @PathVariable long knowledgeId) {
        return knowledge.detail(projectId, knowledgeId, true);
    }

    @ExceptionHandler(BoardException.class)
    @ResponseStatus(HttpStatus.NOT_FOUND)
    public void missing() {}

    @ExceptionHandler(IllegalArgumentException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public void invalid() {}
}

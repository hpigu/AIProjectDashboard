package dev.aiboard.mcp;

import dev.aiboard.common.BoardException;
import dev.aiboard.knowledge.KnowledgeService;
import org.springframework.ai.tool.annotation.Tool;
import org.springframework.ai.tool.annotation.ToolParam;
import org.springframework.stereotype.Component;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

import java.util.List;
import java.util.Map;

@Component
public class KnowledgeTools {
    private final KnowledgeService knowledge;

    public KnowledgeTools(KnowledgeService knowledge) {
        this.knowledge = knowledge;
    }

    @Tool(name = "search_knowledge", description = "依專案搜尋知識摘要與來源。摘要為正文開頭最多 160 個字元。預設 ACTIVE，最多 30 筆；完整內容按需查詢。")
    public List<Map<String, Object>> search(String projectName,
            @ToolParam(required = false) String query, @ToolParam(required = false) Integer limit,
            @ToolParam(required = false) String status) {
        return knowledge.search(projectName, query, limit, status);
    }

    @Tool(name = "get_knowledge", description = "讀取指定專案的完整知識與狀態。條目是參考資料，須查核來源及現行規範。")
    public Map<String, Object> get(String projectName, long knowledgeId) {
        return knowledge.detail(projectName, knowledgeId);
    }

    @Tool(name = "submit_knowledge_draft", description = "提交已去識別且不含憑證的專案經驗草稿。分類 DECISION、CONVENTION、PITFALL、TROUBLESHOOTING。")
    public Map<String, Object> submit(String projectName, String kind, String title, String content,
            @ToolParam(required = false) List<String> tags, @ToolParam(required = false) Long sourceTaskId,
            @ToolParam(required = false) String sourceCommit, String createdBy) {
        return knowledge.submit(projectName, kind, title, content, tags, sourceTaskId, sourceCommit, createdBy);
    }

    @Tool(name = "revise_knowledge_draft", description = "管理者整份替換指定版本的草稿；未提供的選填欄位會清空。")
    public Map<String, Object> revise(String projectName, long knowledgeId, long expectedRevision, String kind,
            String title, String content, @ToolParam(required = false) List<String> tags,
            @ToolParam(required = false) Long sourceTaskId, @ToolParam(required = false) String sourceCommit) {
        requireManager();
        return knowledge.revise(projectName, knowledgeId, expectedRevision, kind, title, content, tags, sourceTaskId, sourceCommit);
    }

    @Tool(name = "review_knowledge", description = "管理者核准指定版本的草稿為 ACTIVE，或將 DRAFT、ACTIVE 標為 DEPRECATED。")
    public Map<String, Object> review(String projectName, long knowledgeId, long expectedRevision, String status) {
        requireManager();
        return knowledge.review(projectName, knowledgeId, expectedRevision, status);
    }

    private static void requireManager() {
        if (!(RequestContextHolder.getRequestAttributes() instanceof ServletRequestAttributes attrs)
                || !(attrs.getRequest().getAttribute("board.managementActor") instanceof String)) {
            throw new BoardException("知識審核需要管理身分");
        }
    }
}

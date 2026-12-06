package dev.aiboard.mcp;

import dev.aiboard.git.TaskGitException;
import dev.aiboard.git.TaskGitService;
import org.springframework.ai.tool.annotation.Tool;
import org.springframework.ai.tool.annotation.ToolParam;
import org.springframework.stereotype.Component;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

import java.util.List;

@Component
public class TaskGitTools {
    private final TaskGitService git;

    public TaskGitTools(TaskGitService git) {
        this.git = git;
    }

    @Tool(name = "register_local_git_repository", description = "管理工具。以伺服器預先授權的代號登錄本機 Git 儲存庫，回傳識別碼與狀態。")
    public TaskGitService.RepositoryInfo register(
            @ToolParam(description = "專案 ID") long projectId,
            @ToolParam(description = "BOARD_GIT_REPOSITORIES 的代號") String repositoryKey,
            @ToolParam(description = "看板顯示名稱") String name) {
        requireManagement();
        return git.register(projectId, repositoryKey, name);
    }

    @Tool(name = "list_local_git_repositories", description = "列出專案登錄的本機 Git 儲存庫與可用狀態，不包含作業系統路徑。")
    public List<TaskGitService.RepositoryInfo> list(@ToolParam(description = "專案 ID") long projectId) {
        return git.listProject(projectId);
    }

    @Tool(name = "link_task_git_repository", description = "管理工具。把任務連到同專案已登錄的本機 Git 儲存庫。")
    public TaskGitService.RepositoryLink link(
            @ToolParam(description = "任務 ID") long taskId,
            @ToolParam(description = "已登錄的儲存庫 ID") long repositoryId,
            @ToolParam(description = "任務分支，選填", required = false) String branch,
            @ToolParam(description = "任務預設工作樹 ID，選填", required = false) String worktreeId) {
        requireManagement();
        return git.linkRepository(taskId, repositoryId, branch, worktreeId);
    }

    @Tool(name = "link_task_git_commit", description = "管理工具。以完整 SHA 將 commit 連到任務已關聯的儲存庫。物件找不到時顯示為未驗證。")
    public TaskGitService.CommitView linkCommit(
            @ToolParam(description = "任務 ID") long taskId,
            @ToolParam(description = "已關聯的儲存庫 ID") long repositoryId,
            @ToolParam(description = "完整 SHA-1 或 SHA-256") String sha,
            @ToolParam(description = "回報當時的分支", required = false) String branch,
            @ToolParam(description = "get_task_git_references 提供的工作樹 ID", required = false) String worktreeId) {
        requireManagement();
        return git.linkCommit(taskId, repositoryId, sha, branch, worktreeId);
    }

    @Tool(name = "get_task_git_references", description = "列出任務的本機儲存庫、工作樹及 Git 版本，回傳本機驗證狀態。")
    public TaskGitService.References references(@ToolParam(description = "任務 ID") long taskId) {
        return git.references(taskId);
    }

    private void requireManagement() {
        if (!(RequestContextHolder.getRequestAttributes() instanceof ServletRequestAttributes attrs)
                || !(attrs.getRequest().getAttribute("board.managementActor") instanceof String)) {
            throw new TaskGitException("MANAGEMENT_CREDENTIAL_REQUIRED");
        }
    }
}

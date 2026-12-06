package dev.aiboard.web;

import dev.aiboard.git.TaskGitException;
import dev.aiboard.git.TaskGitService;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.Locale;
import java.util.Set;

@RestController
public class TaskGitController {
    private static final Set<String> LOOPBACK = Set.of("localhost", "127.0.0.1", "::1", "[::1]",
            "0:0:0:0:0:0:0:1", "[0:0:0:0:0:0:0:1]");
    private final TaskGitService git;

    public TaskGitController(TaskGitService git) {
        this.git = git;
    }

    @GetMapping("/api/tasks/{taskId}/git")
    public ResponseEntity<TaskGitService.References> references(@PathVariable long taskId, HttpServletRequest request) {
        requireLoopback(request);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(git.references(taskId));
    }

    @GetMapping("/api/tasks/{taskId}/git/diff")
    public ResponseEntity<TaskGitService.DiffView> diff(@PathVariable long taskId, @RequestParam long repositoryId,
            @RequestParam String source, @RequestParam(required = false) String sha,
            @RequestParam(required = false) String worktreeId, HttpServletRequest request) {
        requireLoopback(request);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(git.diff(taskId, repositoryId, source, sha, worktreeId));
    }

    @ExceptionHandler(TaskGitException.class)
    public ResponseEntity<GitError> handle(TaskGitException exception) {
        String code = exception.getMessage();
        var status = switch (code) {
            case "LOCAL_GIT_UNAVAILABLE" -> HttpStatus.NOT_IMPLEMENTED;
            case "TASK_NOT_FOUND", "REPOSITORY_NOT_FOUND", "COMMIT_NOT_LINKED", "COMMIT_NOT_FOUND" -> HttpStatus.NOT_FOUND;
            case "REPOSITORY_NOT_AUTHORIZED" -> HttpStatus.FORBIDDEN;
            case "REPOSITORY_UNAVAILABLE", "INVALID_REPOSITORY", "WORKTREE_UNAVAILABLE" -> HttpStatus.CONFLICT;
            case "GIT_BUSY", "GIT_TIMEOUT", "GIT_UNAVAILABLE", "GIT_ERROR" -> HttpStatus.SERVICE_UNAVAILABLE;
            default -> HttpStatus.BAD_REQUEST;
        };
        return ResponseEntity.status(status).cacheControl(CacheControl.noStore()).body(new GitError(code));
    }

    private void requireLoopback(HttpServletRequest request) {
        if (!LOOPBACK.contains(request.getRemoteAddr())
                || !LOOPBACK.contains(request.getServerName().toLowerCase(Locale.ROOT))
                || request.getHeader("Forwarded") != null || request.getHeader("X-Forwarded-For") != null
                || request.getHeader("X-Forwarded-Host") != null) {
            throw new TaskGitException("LOCAL_GIT_UNAVAILABLE");
        }
    }

    public record GitError(String error) {}
}

package dev.aiboard.git;

import dev.aiboard.git.LocalGitAdapter.GitAccessException;
import dev.aiboard.project.ProjectService;
import dev.aiboard.task.TaskRepository;
import jakarta.annotation.PreDestroy;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.nio.file.Path;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

@Service
public class TaskGitService {
    private final TaskGitRepository repository;
    private final TaskRepository tasks;
    private final ProjectService projects;
    private final LocalGitSettings settings;
    private final LocalGitAdapter git;
    private final ThreadPoolExecutor reads = new ThreadPoolExecutor(0, 3, 30, TimeUnit.SECONDS,
            new SynchronousQueue<>(), Thread.ofPlatform().daemon().name("board-local-git-", 0).factory());

    TaskGitService(TaskGitRepository repository, TaskRepository tasks, ProjectService projects,
                   LocalGitSettings settings, LocalGitAdapter git) {
        this.repository = repository;
        this.tasks = tasks;
        this.projects = projects;
        this.settings = settings;
        this.git = git;
    }

    @PreDestroy
    void close() {
        reads.shutdownNow();
    }

    @Transactional
    public RepositoryInfo register(long projectId, String repositoryKey, String name) {
        requireSupported();
        Path root = settings.path(repositoryKey);
        if (root == null) throw new TaskGitException("REPOSITORY_NOT_AUTHORIZED");
        String displayName = optionalText(name, 200);
        if (displayName == null) throw new TaskGitException("INVALID_REPOSITORY_NAME");
        runGit(() -> git.repository(root, settings.approvedRoots()));
        projects.assertActiveForUpdate(projectId);
        return info(repository.register(projectId, repositoryKey, root.toString(), displayName), "AVAILABLE");
    }

    public List<RepositoryInfo> listProject(long projectId) {
        requireSupported();
        projects.assertExists(projectId);
        return runGit(() -> repository.listProject(projectId).stream().map(row -> {
            try {
                git.repository(requireRoot(row), settings.approvedRoots());
                return info(row, "AVAILABLE");
            } catch (TaskGitException e) {
                return info(row, e.getMessage());
            } catch (GitAccessException e) {
                return info(row, e.code());
            }
        }).toList());
    }

    @Transactional
    public RepositoryLink linkRepository(long taskId, long repositoryId, String branch, String worktreeId) {
        requireSupported();
        long projectId = taskProject(taskId);
        var row = repository.find(repositoryId).filter(item -> item.projectId() == projectId)
                .orElseThrow(() -> new TaskGitException("REPOSITORY_NOT_FOUND"));
        Path root = requireRoot(row);
        String branchName = branchLabel(branch);
        String worktree = optionalText(worktreeId, 128);
        if (worktree != null) {
            runGit(() -> {
                requireWorktree(git.repository(root, settings.approvedRoots()), worktree);
                return null;
            });
        }
        projects.assertActiveForUpdate(projectId);
        repository.link(projectId, taskId, repositoryId, branchName, worktree);
        return new RepositoryLink(taskId, repositoryId);
    }

    @Transactional
    public CommitView linkCommit(long taskId, long repositoryId, String sha, String branch, String worktreeId) {
        requireSupported();
        String commitSha = requiredSha(sha);
        String branchName = branchLabel(branch);
        String worktree = optionalText(worktreeId, 128);
        long projectId = taskProject(taskId);
        var row = linkedRepository(taskId, repositoryId);
        Path root = requireRoot(row.registry());
        var details = runGit(() -> git.repository(root, settings.approvedRoots()));
        if (worktree != null) requireWorktree(details, worktree);
        Optional<LocalGitAdapter.Commit> metadata = runGit(() -> git.commit(root, settings.approvedRoots(), commitSha));
        projects.assertActiveForUpdate(projectId);
        repository.linkCommit(taskId, repositoryId, commitSha, branchName, worktree);
        var saved = repository.commits(taskId).stream()
                .filter(item -> item.repositoryId() == repositoryId && item.sha().equals(commitSha))
                .findFirst().orElseThrow();
        return commitView(commitSha, saved.branch(), saved.worktreeId(), metadata, "LINKED", branchAvailable(details, saved.branch()));
    }

    public References references(long taskId) {
        requireSupported();
        taskProject(taskId);
        var linked = repository.listLinked(taskId);
        var commits = repository.commits(taskId);
        var refs = repository.evidenceRefs(taskId);
        return runGit(() -> {
            List<RepositoryView> views = new ArrayList<>();
            for (var link : linked) {
                var candidates = candidates(link.registry().id(), commits, refs);
                try {
                    Path root = requireRoot(link.registry());
                    var details = git.repository(root, settings.approvedRoots());
                    var shas = List.copyOf(candidates.keySet());
                    var metadata = new HashMap<String, LocalGitAdapter.Commit>();
                    for (int start = 0; start < shas.size(); start += LocalGitAdapter.COMMIT_BATCH_SIZE) {
                        int end = Math.min(start + LocalGitAdapter.COMMIT_BATCH_SIZE, shas.size());
                        metadata.putAll(git.commits(root, settings.approvedRoots(), shas.subList(start, end)));
                    }
                    var history = candidates.values().stream().map(entry -> commitView(entry.sha(), entry.branch(),
                            entry.worktree(), Optional.ofNullable(metadata.get(entry.sha())), entry.origin(),
                            branchAvailable(details, entry.branch()))).toList();
                    views.add(view(link, "AVAILABLE", details.branch(), details.worktrees(), history));
                } catch (TaskGitException e) {
                    views.add(view(link, e.getMessage(), null, List.of(), List.copyOf(candidates.values())));
                } catch (GitAccessException e) {
                    views.add(view(link, e.code(), null, List.of(), List.copyOf(candidates.values())));
                }
            }
            return new References(true, views, refs.isEmpty() ? null : refs.getFirst(), refs.stream().distinct().toList());
        });
    }

    public DiffView diff(long taskId, long repositoryId, String source, String sha, String worktreeId) {
        requireSupported();
        var row = linkedRepository(taskId, repositoryId);
        Path root = requireRoot(row.registry());
        LocalGitAdapter.Source kind = switch (source) {
            case "COMMIT" -> LocalGitAdapter.Source.COMMIT;
            case "STAGED" -> LocalGitAdapter.Source.STAGED;
            case "WORKING" -> LocalGitAdapter.Source.WORKING_TREE;
            default -> throw new TaskGitException("INVALID_DIFF_SOURCE");
        };
        String commitSha = kind == LocalGitAdapter.Source.COMMIT ? requiredSha(sha) : null;
        if (commitSha != null && !candidates(repositoryId, repository.commits(taskId), repository.evidenceRefs(taskId))
                .containsKey(commitSha)) {
            throw new TaskGitException("COMMIT_NOT_LINKED");
        }
        String selectedWorktree = kind == LocalGitAdapter.Source.COMMIT ? null
                : worktreeId == null ? row.worktree() : optionalText(worktreeId, 128);
        var diff = runGit(() -> git.diff(root, settings.approvedRoots(), selectedWorktree, kind, commitSha, null));
        return new DiffView(diff.files().stream().map(file -> new DiffFile(file.path(), file.previousPath(),
                file.status(), file.additions(), file.deletions(), file.binary(), file.patch())).toList(),
                diff.truncated(), diff.untracked());
    }

    private LinkedHashMap<String, CommitView> candidates(long repositoryId, List<TaskGitRepository.CommitRow> links,
                                                        List<String> refs) {
        var candidates = new LinkedHashMap<String, CommitView>();
        for (var link : links) {
            if (link.repositoryId() == repositoryId) {
                candidates.put(link.sha(), commitView(link.sha(), link.branch(), link.worktreeId(), Optional.empty(), "LINKED", null));
            }
        }
        for (String raw : refs) {
            if (LocalGitAdapter.isCommitSha(raw)) {
                String sha = raw.toLowerCase(Locale.ROOT);
                candidates.putIfAbsent(sha, commitView(sha, null, null, Optional.empty(), "EVIDENCE", null));
            }
        }
        return candidates;
    }

    private CommitView commitView(String sha, String branch, String worktree, Optional<LocalGitAdapter.Commit> metadata,
                                  String origin, Boolean branchAvailable) {
        return metadata.map(commit -> new CommitView(sha, true, commit.subject(), commit.author(), commit.authoredAt(),
                        branch, worktree, origin, branchAvailable))
                .orElseGet(() -> new CommitView(sha, false, null, null, null, branch, worktree, origin, branchAvailable));
    }

    private Boolean branchAvailable(LocalGitAdapter.Repository details, String branch) {
        return branch == null ? null : details.branches().contains(branch);
    }

    private void requireWorktree(LocalGitAdapter.Repository details, String worktreeId) {
        if (details.worktrees().stream().noneMatch(tree -> tree.available() && tree.id().equals(worktreeId))) {
            throw new TaskGitException("WORKTREE_UNAVAILABLE");
        }
    }

    private String branchLabel(String branch) {
        String label = optionalText(branch, 255);
        return label != null && label.startsWith("refs/heads/")
                ? optionalText(label.substring("refs/heads/".length()), 255) : label;
    }

    private RepositoryView view(TaskGitRepository.LinkedRow link, String status, String branch,
                                List<LocalGitAdapter.Worktree> worktrees, List<CommitView> commits) {
        var row = link.registry();
        String current = LocalGitAdapter.worktreeId(Path.of(row.localPath()));
        var views = worktrees.stream().map(tree -> new WorktreeView(tree.id(), tree.name(), tree.branch(),
                tree.head(), tree.id().equals(current), tree.available())).toList();
        return new RepositoryView(row.id(), row.name(), status, branch, link.branch(), link.worktree(), views, commits);
    }

    private RepositoryInfo info(TaskGitRepository.RegistryRow row, String status) {
        return new RepositoryInfo(row.id(), row.projectId(), row.key(), row.name(), status, row.createdAt(), row.updatedAt());
    }

    private long taskProject(long taskId) {
        return tasks.findById(taskId).orElseThrow(() -> new TaskGitException("TASK_NOT_FOUND")).getProjectId();
    }

    private TaskGitRepository.LinkedRow linkedRepository(long taskId, long repositoryId) {
        return repository.findLinked(taskId, repositoryId)
                .orElseThrow(() -> new TaskGitException("REPOSITORY_NOT_FOUND"));
    }

    private Path requireRoot(TaskGitRepository.RegistryRow row) {
        Path root = settings.path(row.key());
        if (root == null || !row.localPath().equals(root.toString())) {
            throw new TaskGitException("REPOSITORY_NOT_AUTHORIZED");
        }
        return root;
    }

    private void requireSupported() {
        if (!settings.supported()) throw new TaskGitException("LOCAL_GIT_UNAVAILABLE");
    }

    private String requiredSha(String sha) {
        if (!LocalGitAdapter.isCommitSha(sha)) throw new TaskGitException("INVALID_REVISION");
        return sha.toLowerCase(Locale.ROOT);
    }

    private String optionalText(String value, int max) {
        if (value == null || value.isBlank()) return null;
        String trimmed = value.strip();
        if (trimmed.length() > max || trimmed.codePoints().anyMatch(Character::isISOControl)) {
            throw new TaskGitException("INVALID_GIT_INPUT");
        }
        return trimmed;
    }

    private <T> T runGit(Callable<T> action) {
        try {
            var operation = reads.submit(action);
            try {
                return operation.get(9, TimeUnit.SECONDS);
            } catch (TimeoutException e) {
                operation.cancel(true);
                throw new TaskGitException("GIT_TIMEOUT");
            } catch (InterruptedException e) {
                operation.cancel(true);
                Thread.currentThread().interrupt();
                throw new TaskGitException("GIT_BUSY");
            } catch (ExecutionException e) {
                if (e.getCause() instanceof TaskGitException taskError) throw taskError;
                if (e.getCause() instanceof GitAccessException gitError) throw new TaskGitException(gitError.code());
                if (e.getCause() instanceof RuntimeException unexpected) throw unexpected;
                throw new IllegalStateException("Local Git worker failed", e.getCause());
            }
        } catch (RejectedExecutionException e) {
            throw new TaskGitException("GIT_BUSY");
        }
    }

    public record RepositoryInfo(long id, long projectId, String key, String name, String status,
                                 LocalDateTime createdAt, LocalDateTime updatedAt) {}
    public record RepositoryLink(long taskId, long repositoryId) {}
    public record References(boolean supported, List<RepositoryView> repositories,
                             String legacyCommitRef, List<String> evidenceRefs) {}
    public record RepositoryView(long id, String name, String status, String branch, String linkedBranch,
                                 String linkedWorktree, List<WorktreeView> worktrees, List<CommitView> commits) {}
    public record WorktreeView(String id, String name, String branch, String head, boolean current, boolean available) {}
    public record CommitView(String sha, boolean verified, String message, String author, String authoredAt,
                             String branch, String worktree, String origin, Boolean branchAvailable) {}
    public record DiffView(List<DiffFile> files, boolean truncated, List<String> untracked) {}
    public record DiffFile(String path, String oldPath, String status, Integer additions, Integer deletions,
                           boolean binary, String patch) {}
}

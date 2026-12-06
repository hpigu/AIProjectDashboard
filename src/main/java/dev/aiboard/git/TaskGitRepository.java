package dev.aiboard.git;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.LocalDateTime;
import java.util.List;
import java.util.Optional;

@Repository
class TaskGitRepository {
    private final JdbcClient jdbc;

    TaskGitRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    RegistryRow register(long projectId, String key, String path, String name) {
        try {
            jdbc.sql("""
                    INSERT INTO local_git_repository
                        (project_id, repository_key, local_path, display_name, created_at, updated_at)
                    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                    """).params(projectId, key, path, name).update();
        } catch (DuplicateKeyException e) {
            var existing = findByKey(projectId, key)
                    .filter(row -> row.localPath().equals(path))
                    .orElseThrow(() -> new TaskGitException("REPOSITORY_REGISTRATION_CONFLICT"));
            if (!existing.name().equals(name)) {
                jdbc.sql("""
                        UPDATE local_git_repository SET display_name = ?, updated_at = CURRENT_TIMESTAMP
                        WHERE id = ?
                        """).params(name, existing.id()).update();
            }
        }
        return findByKey(projectId, key).orElseThrow();
    }

    private Optional<RegistryRow> findByKey(long projectId, String key) {
        return jdbc.sql("SELECT * FROM local_git_repository WHERE project_id = ? AND repository_key = ?")
                .params(projectId, key).query(TaskGitRepository::registryRow).optional();
    }

    Optional<RegistryRow> find(long id) {
        return jdbc.sql("SELECT * FROM local_git_repository WHERE id = ?").param(id)
                .query(TaskGitRepository::registryRow).optional();
    }

    List<RegistryRow> listProject(long projectId) {
        return jdbc.sql("SELECT * FROM local_git_repository WHERE project_id = ? ORDER BY id")
                .param(projectId).query(TaskGitRepository::registryRow).list();
    }

    void link(long projectId, long taskId, long repositoryId, String branch, String worktreeId) {
        try {
            jdbc.sql("""
                    INSERT INTO task_git_repository (project_id, task_id, repository_id, branch_name, worktree_id)
                    VALUES (?, ?, ?, ?, ?)
                    """).param(projectId).param(taskId).param(repositoryId).param(branch).param(worktreeId).update();
        } catch (DuplicateKeyException e) {
            if (branch != null || worktreeId != null) {
                jdbc.sql("""
                        UPDATE task_git_repository SET branch_name = COALESCE(?, branch_name),
                            worktree_id = COALESCE(?, worktree_id)
                        WHERE task_id = ? AND repository_id = ?
                        """).param(branch).param(worktreeId).param(taskId).param(repositoryId).update();
            }
        }
    }

    private static final String LINK_SELECT = """
            SELECT r.*, t.branch_name, t.worktree_id FROM local_git_repository r
            JOIN task_git_repository t ON t.repository_id = r.id
            WHERE t.task_id = ?
            """;

    Optional<LinkedRow> findLinked(long taskId, long repositoryId) {
        return jdbc.sql(LINK_SELECT + " AND r.id = ?").params(taskId, repositoryId)
                .query(TaskGitRepository::linkedRow).optional();
    }

    List<LinkedRow> listLinked(long taskId) {
        return jdbc.sql(LINK_SELECT + " ORDER BY r.id").param(taskId)
                .query(TaskGitRepository::linkedRow).list();
    }

    private static LinkedRow linkedRow(ResultSet rs, int row) throws SQLException {
        return new LinkedRow(registryRow(rs, row), rs.getString("branch_name"), rs.getString("worktree_id"));
    }

    void linkCommit(long taskId, long repositoryId, String sha, String branch, String worktreeId) {
        try {
            jdbc.sql("""
                    INSERT INTO task_git_commit (task_id, repository_id, commit_sha, branch_name, worktree_id, created_at)
                    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                    """).param(taskId).param(repositoryId).param(sha).param(branch).param(worktreeId).update();
        } catch (DuplicateKeyException e) {
            // Preserve the recorded context and fill any fields absent on the original link.
            jdbc.sql("""
                    UPDATE task_git_commit SET branch_name = COALESCE(branch_name, ?),
                        worktree_id = COALESCE(worktree_id, ?)
                    WHERE task_id = ? AND repository_id = ? AND commit_sha = ?
                    """).param(branch).param(worktreeId).param(taskId).param(repositoryId).param(sha).update();
        }
    }

    List<CommitRow> commits(long taskId) {
        return jdbc.sql("""
                SELECT repository_id, commit_sha, branch_name, worktree_id FROM task_git_commit
                WHERE task_id = ? ORDER BY created_at DESC, commit_sha
                """).param(taskId).query((rs, row) -> new CommitRow(rs.getLong("repository_id"),
                rs.getString("commit_sha"), rs.getString("branch_name"), rs.getString("worktree_id"))).list();
    }

    List<String> evidenceRefs(long taskId) {
        return jdbc.sql("""
                SELECT commit_ref FROM task_completion_evidence
                WHERE task_id = ? AND commit_ref IS NOT NULL ORDER BY id DESC
                """).param(taskId).query(String.class).list();
    }

    private static RegistryRow registryRow(ResultSet rs, int row) throws SQLException {
        return new RegistryRow(rs.getLong("id"), rs.getLong("project_id"), rs.getString("repository_key"),
                rs.getString("local_path"), rs.getString("display_name"),
                rs.getObject("created_at", LocalDateTime.class), rs.getObject("updated_at", LocalDateTime.class));
    }

    record RegistryRow(long id, long projectId, String key, String localPath, String name,
                       LocalDateTime createdAt, LocalDateTime updatedAt) {}

    record LinkedRow(RegistryRow registry, String branch, String worktree) {}

    record CommitRow(long repositoryId, String sha, String branch, String worktreeId) {}
}

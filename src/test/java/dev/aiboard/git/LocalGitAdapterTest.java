package dev.aiboard.git;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;

import static dev.aiboard.git.LocalGitAdapter.Source.COMMIT;
import static dev.aiboard.git.LocalGitAdapter.Source.STAGED;
import static dev.aiboard.git.LocalGitAdapter.Source.WORKING_TREE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

class LocalGitAdapterTest {
    @TempDir
    Path temporary;
    private final LocalGitAdapter adapter = new LocalGitAdapter("git");

    @Test
    void readsRealCommitsRenamesBinaryAndLiteralPaths() throws Exception {
        Path repository = init("測試 repo");
        Files.writeString(repository.resolve("舊名字.txt"), "rename unchanged\n");
        Files.writeString(repository.resolve("deleted.txt"), "remove this\n");
        Files.writeString(repository.resolve("modify.txt"), "before\n");
        String first = commitAll(repository, "first");
        git(repository, "mv", "舊名字.txt", "[新] 名字.txt");
        Files.delete(repository.resolve("deleted.txt"));
        Files.writeString(repository.resolve("modify.txt"), "after\n");
        Files.write(repository.resolve("binary.bin"), new byte[]{0, 1, 0, 2});
        Files.writeString(repository.resolve("-新.txt"), "add me\n");
        String second = commitAll(repository, "second");
        String third = commitAll(repository, "empty");

        Set<Path> allowed = Set.of(repository);
        assertThat(adapter.commit(repository, allowed, first).orElseThrow().subject()).isEqualTo("first");
        assertThat(adapter.commit(repository, allowed, second).orElseThrow().sha()).isEqualTo(second);
        assertThat(adapter.commit(repository, allowed, "0".repeat(40))).isEmpty();
        assertThat(adapter.commits(repository, allowed, List.of(first, second, "0".repeat(40))).keySet())
                .containsExactly(first, second);
        assertThat(adapter.diff(repository, allowed, null, COMMIT, third, null).files()).isEmpty();
        assertThatThrownBy(() -> adapter.commit(repository, allowed, "--all"))
                .hasMessage("INVALID_REVISION");

        var changes = adapter.diff(repository, allowed, null, COMMIT, second, null);
        assertThat(changes.files()).hasSize(5).anySatisfy(file -> {
            assertThat(file.path()).isEqualTo("[新] 名字.txt");
            assertThat(file.previousPath()).isEqualTo("舊名字.txt");
            assertThat(file.status()).isEqualTo("R");
            assertThat(file.patch()).contains("rename from");
        }).anySatisfy(file -> {
            assertThat(file.path()).isEqualTo("deleted.txt");
            assertThat(file.status()).isEqualTo("D");
            assertThat(file.deletions()).isEqualTo(1);
        }).anySatisfy(file -> {
            assertThat(file.path()).isEqualTo("modify.txt");
            assertThat(file.patch()).contains("-before", "+after");
            assertThat(file.additions()).isEqualTo(1);
            assertThat(file.deletions()).isEqualTo(1);
        }).anySatisfy(file -> {
            assertThat(file.path()).isEqualTo("binary.bin");
            assertThat(file.binary()).isTrue();
        });
        assertThat(adapter.diff(repository, allowed, null, COMMIT, second, "-新.txt").files())
                .singleElement().extracting(LocalGitAdapter.ChangedFile::path).isEqualTo("-新.txt");
        assertThatThrownBy(() -> adapter.diff(repository, allowed, null, COMMIT, second, "../outside"))
                .hasMessage("INVALID_GIT_PATH");
    }

    @Test
    void separatesWorktreesAndNeverReturnsUntrackedContents() throws Exception {
        Path repository = init("repo");
        Files.writeString(repository.resolve("shared.txt"), "first\n");
        String initial = commitAll(repository, "initial");
        Path worktree = temporary.toRealPath().resolve("worktree");
        git(repository, "worktree", "add", "-b", "linked", worktree.toString());
        Files.writeString(worktree.resolve("shared.txt"), "staged\n");
        git(worktree, "add", "shared.txt");
        Files.writeString(worktree.resolve("shared.txt"), "working\n");
        Files.writeString(worktree.resolve("untracked.txt"), "fixture secret contents");
        Set<Path> allowed = Set.of(repository, worktree);

        var entries = adapter.repository(repository, allowed);
        assertThat(entries.worktrees()).hasSize(2);
        String id = entries.worktrees().stream().filter(entry -> "linked".equals(entry.branch()))
                .findFirst().orElseThrow().id();
        assertThat(adapter.diff(repository, allowed, id, STAGED, null, null).patch())
                .contains("-first", "+staged").doesNotContain("+working");
        var work = adapter.diff(repository, allowed, id, WORKING_TREE, null, null);
        assertThat(work.patch()).contains("-staged", "+working").doesNotContain("fixture secret");
        assertThat(work.untracked()).containsExactly("untracked.txt");
        assertThat(adapter.diff(repository, allowed, null, WORKING_TREE, null, null).files()).isEmpty();
        assertThat(adapter.repository(repository, Set.of(repository)).worktrees()).hasSize(1);
        assertThatThrownBy(() -> adapter.diff(repository, Set.of(repository), id, WORKING_TREE, null, null))
                .hasMessage("WORKTREE_UNAVAILABLE");
        assertThat(adapter.commit(worktree, allowed, initial)).isPresent();
        assertThatThrownBy(() -> adapter.repository(worktree, Set.of(worktree)))
                .hasMessage("REPOSITORY_NOT_AUTHORIZED");

        git(repository, "branch", "packed/branch");
        git(repository, "pack-refs", "--all");
        assertThat(adapter.repository(repository, allowed).branches()).contains("linked", "packed/branch");
        git(repository, "branch", "-D", "packed/branch");
        assertThat(adapter.repository(repository, allowed).branches()).doesNotContain("packed/branch");
        assertThat(adapter.commit(repository, allowed, initial)).isPresent();
    }

    @Test
    void respectsRepositoryLineEndingsWithoutLoadingExternalConfig() throws Exception {
        Path repository = init("repo");
        git(repository, "config", "core.autocrlf", "true");
        Path text = repository.resolve("normalized.txt");
        Files.writeString(text, "first\r\nsecond\r\n");
        commitAll(repository, "initial");
        Files.writeString(text, "first\r\nsecond\r\n");
        assertThat(adapter.diff(repository, Set.of(repository), null, WORKING_TREE, null, null).files()).isEmpty();
        Files.writeString(text, "first\r\nthird\r\n");
        assertThat(adapter.diff(repository, Set.of(repository), null, WORKING_TREE, null, null).patch())
                .contains("-second\n", "+third\n").doesNotContain("\r");
    }

    @Test
    void workingTreeDiffDoesNotFollowDirectorySymlinksOrWriteIndex() throws Exception {
        Path repository = init("repo");
        Path nested = Files.createDirectory(repository.resolve("nested"));
        Path tracked = nested.resolve("tracked.txt");
        Files.writeString(tracked, "tracked text\n");
        commitAll(repository, "initial");
        Files.delete(tracked);
        Files.delete(nested);
        Path outside = Files.createDirectory(temporary.resolve("outside"));
        Files.writeString(outside.resolve("tracked.txt"), "external fixture text\n");
        try {
            Files.createSymbolicLink(nested, outside);
        } catch (IOException | UnsupportedOperationException exception) {
            assumeTrue(false, "Symbolic links unavailable on this temporary volume");
        }

        Path index = repository.resolve(".git/index");
        byte[] before = Files.readAllBytes(index);
        var work = adapter.diff(repository, Set.of(repository), null, WORKING_TREE, null, null);
        assertThat(work.patch()).contains("-tracked text").doesNotContain("external fixture text");
        assertThat(work.untracked()).doesNotContain("nested/tracked.txt");
        assertThat(Files.readAllBytes(index)).isEqualTo(before);
        assertThat(repository.resolve(".git/index.lock")).doesNotExist();
    }

    @Test
    void configuredRepositoryCommandsAreIgnoredAndLargePatchesAreBounded() throws Exception {
        Path repository = init("repo");
        git(repository, "config", "include.path", temporary.resolve("unreadable-config").toString());
        git(repository, "config", "diff.untrusted.command", "board-nonexistent-command");
        git(repository, "config", "diff.untrusted.textconv", "board-nonexistent-command");
        Files.writeString(repository.resolve(".gitattributes"), "big.txt diff=untrusted\n");
        Path big = repository.resolve("big.txt");
        Files.writeString(big, "a".repeat(100) + "\n");
        commitAll(repository, "initial");
        Files.writeString(big, ("line added " + "b".repeat(100) + "\n").repeat(6000));
        git(repository, "config", "filter.untrusted.clean", "board-nonexistent-command");
        git(repository, "config", "filter.untrusted.required", "true");
        Files.writeString(repository.resolve(".gitattributes"), "big.txt diff=untrusted filter=untrusted\n");
        var delta = adapter.diff(repository, Set.of(repository), null, WORKING_TREE, null, null);
        assertThat(delta.truncated()).isTrue();
        assertThat(delta.patch()).contains("+line added").hasSizeLessThanOrEqualTo(512 * 1024);
        assertThat(delta.files()).anySatisfy(file -> assertThat(file.path()).isEqualTo("big.txt"));
    }

    @Test
    void rejectsMissingReposTraversalAndObjectStoreEscapes() throws Exception {
        Path root = temporary.toRealPath();
        Path repository = init("test");
        Files.writeString(repository.resolve("test"), "one\n");
        commitAll(repository, "first");
        Path missing = root.resolve("missing");
        Path notRepository = Files.createDirectory(root.resolve("ordinary"));
        assertThatThrownBy(() -> adapter.repository(missing, Set.of(missing)))
                .hasMessage("REPOSITORY_UNAVAILABLE");
        assertThatThrownBy(() -> adapter.repository(notRepository, Set.of(notRepository)))
                .hasMessage("INVALID_REPOSITORY");
        assertThatThrownBy(() -> LocalGitAdapter.approveRoot("relative/path"))
                .hasMessage("REPOSITORY_NOT_AUTHORIZED");
        Path traversal = root.resolve("test/../test");
        assertThatThrownBy(() -> adapter.repository(traversal, Set.of(traversal)))
                .hasMessage("REPOSITORY_NOT_AUTHORIZED");

        Path another = init("outside");
        Path alternates = repository.resolve(".git/objects/info/alternates");
        Files.writeString(alternates, another.resolve(".git/objects") + "\n");
        assertThatThrownBy(() -> adapter.repository(repository, Set.of(repository)))
                .hasMessage("REPOSITORY_NOT_AUTHORIZED");
        Files.delete(alternates);
        try {
            Files.createSymbolicLink(repository.resolve(".git/objects/symlink"), another.resolve(".git/objects"));
        } catch (IOException | UnsupportedOperationException exception) {
            assumeTrue(false, "Symbolic links unavailable on this temporary volume");
        }
        assertThatThrownBy(() -> adapter.repository(repository, Set.of(repository)))
                .hasMessage("REPOSITORY_NOT_AUTHORIZED");
    }

    private Path init(String name) throws Exception {
        Path repository = Files.createDirectory(temporary.toRealPath().resolve(name));
        git(repository, "init", "-q");
        git(repository, "config", "user.name", "Fixture");
        git(repository, "config", "user.email", "fixture@example.test");
        git(repository, "config", "commit.gpgSign", "false");
        return repository;
    }

    private String commitAll(Path repository, String message) throws Exception {
        git(repository, "add", "--all");
        git(repository, "-c", "core.hooksPath=" + temporary.resolve("no-hooks"), "commit",
                "--allow-empty", "-qm", message);
        return git(repository, "rev-parse", "HEAD").strip();
    }

    private static String git(Path directory, String... arguments) throws Exception {
        List<String> command = new ArrayList<>(List.of("git", "-C", directory.toString()));
        command.addAll(List.of(arguments));
        ProcessBuilder builder = new ProcessBuilder(command).redirectErrorStream(true);
        builder.environment().put("GIT_CONFIG_NOSYSTEM", "1");
        builder.environment().put("GIT_CONFIG_GLOBAL", java.io.File.separatorChar == '\\' ? "NUL" : "/dev/null");
        Process process = builder.start();
        String output = new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertThat(process.waitFor()).as("Git fixture command output: %s", output).isZero();
        return output;
    }
}

package dev.aiboard.git;

import org.springframework.stereotype.Component;

import static dev.aiboard.git.GitDiffOutput.nulFields;
import static dev.aiboard.git.GitDiffOutput.parseDiff;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;
import java.util.stream.Stream;

@Component
public class LocalGitAdapter {
    public static final int COMMIT_BATCH_SIZE = 200;

    private static final Pattern SHA = Pattern.compile("[0-9a-fA-F]{40}|[0-9a-fA-F]{64}");
    private static final Pattern REF = Pattern.compile("refs/heads/[^\\p{Cntrl}]+");
    private static final int OUTPUT_BYTES = 512 * 1024;
    private static final int METADATA_ENTRIES = 50_000;
    private static final int OTHER_FILES = 500;
    private static final long TIMEOUT_SECONDS = 5;
    private static final LinkOption NOFOLLOW = LinkOption.NOFOLLOW_LINKS;
    private static final Set<String> CORE_BOOLEAN_SETTINGS = Set.of("filemode", "ignorecase",
            "precomposeunicode", "symlinks", "sparsecheckout", "sparsecheckoutcone");
    private static final List<String> DIFF_OPTIONS = List.of("--no-color", "--no-ext-diff",
            "--no-textconv", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/",
            "--unified=3", "--find-renames", "-l100", "--raw", "--numstat", "-z", "--patch");

    private final Semaphore slots = new Semaphore(2);
    private final String executable;

    public LocalGitAdapter() {
        this(System.getenv().getOrDefault("BOARD_GIT_EXECUTABLE", "git"));
    }

    LocalGitAdapter(String executable) {
        this.executable = locateExecutable(executable);
    }

    private static String locateExecutable(String name) {
        try {
            Path supplied = Path.of(name);
            if (supplied.isAbsolute()) {
                return Files.isExecutable(supplied) && Files.isRegularFile(supplied) ? supplied.toString() : null;
            }
            if (!name.equals("git")) {
                return null;
            }
            String file = java.io.File.separatorChar == '\\' ? "git.exe" : "git";
            for (String item : System.getenv().getOrDefault("PATH", "").split(java.io.File.pathSeparator)) {
                Path folder = Path.of(item);
                if (folder.isAbsolute()) {
                    Path candidate = folder.resolve(file);
                    if (Files.isExecutable(candidate) && Files.isRegularFile(candidate)) {
                        return candidate.toString();
                    }
                }
            }
        } catch (InvalidPathException ignored) {
            // A missing or invalid executable leaves local Git unavailable.
        }
        return null;
    }

    public record Repository(String branch, List<Worktree> worktrees, Set<String> branches) {}
    public record Worktree(String id, String name, String branch, String head, boolean available) {}
    public record Commit(String sha, String subject, String author, String authoredAt) {}
    public record ChangedFile(String path, String previousPath, String status, Integer additions,
                              Integer deletions, boolean binary, String patch) {}
    public record Diff(List<ChangedFile> files, String patch, List<String> untracked, boolean truncated) {}
    public enum Source { COMMIT, STAGED, WORKING_TREE }

    public static class GitAccessException extends RuntimeException {
        private final String code;

        private GitAccessException(String code) {
            super(code);
            this.code = code;
        }

        public String code() {
            return code;
        }
    }

    public static boolean isCommitSha(String value) {
        return value != null && SHA.matcher(value).matches();
    }

    /** The operator allowlist uses exact existing roots, never recursive directory grants. */
    public static Path approveRoot(String configuredPath) {
        try {
            Path path = Path.of(configuredPath);
            if (!path.isAbsolute() || hasTraversal(path)) {
                throw failure("REPOSITORY_NOT_AUTHORIZED");
            }
            return path.toRealPath();
        } catch (IOException | InvalidPathException exception) {
            throw failure("REPOSITORY_UNAVAILABLE");
        }
    }

    public Repository repository(Path root, Set<Path> approvedRoots) {
        return bounded(() -> {
            Checkout checkout = checkout(root, approvedRoots);
            List<Checkout> checkouts = worktrees(checkout, approvedRoots);
            try (GitEnvironment git = new GitEnvironment(checkout, false)) {
                if (git.run(List.of("rev-parse", "--is-inside-work-tree"), 128).exit() != 0) {
                    throw failure("INVALID_REPOSITORY");
                }
            }
            return new Repository(checkout.branch(), checkouts.stream().map(entry ->
                    new Worktree(worktreeId(entry.root()), safeWorktreeName(entry.root()), entry.branch(),
                            entry.head(), true)).toList(), branches(checkout.common()));
        });
    }

    public Optional<Commit> commit(Path root, Set<Path> approvedRoots, String sha) {
        requireSha(sha);
        return bounded(() -> {
            try (GitEnvironment git = new GitEnvironment(checkout(root, approvedRoots), false)) {
                return readCommit(git, sha);
            }
        });
    }

    public Map<String, Commit> commits(Path root, Set<Path> approvedRoots, Collection<String> shas) {
        if (shas.size() > COMMIT_BATCH_SIZE) {
            throw failure("GIT_LIMIT");
        }
        List<String> candidates = shas.stream().filter(LocalGitAdapter::isCommitSha)
                .map(sha -> sha.toLowerCase(Locale.ROOT)).distinct().toList();
        if (candidates.isEmpty()) {
            return Map.of();
        }
        return bounded(() -> {
            try (GitEnvironment git = new GitEnvironment(checkout(root, approvedRoots), false)) {
                Output types = git.run(List.of("cat-file", "--batch-check=%(objectname) %(objecttype)"),
                        32 * 1024, String.join("\n", candidates) + "\n");
                requireSuccess(types);
                List<String> args = new ArrayList<>(List.of("show", "--no-walk=unsorted", "--no-patch",
                        "--no-notes", "--no-show-signature", "--format=%H%x00%s%x00%an%x00%aI%x00"));
                List<String> found = types.text().lines().filter(line -> line.endsWith(" commit"))
                        .map(line -> line.substring(0, line.length() - " commit".length()))
                        .filter(candidates::contains).toList();
                if (found.isEmpty()) {
                    return Map.of();
                }
                args.addAll(found);
                args.add("--");
                Output details = git.run(args, OUTPUT_BYTES);
                requireSuccess(details);
                List<String> fields = nulFields(details.text());
                Map<String, Commit> records = new LinkedHashMap<>();
                for (int index = 0; index + 3 < fields.size(); index += 4) {
                    String sha = fields.get(index).strip();
                    if (found.contains(sha)) {
                        records.put(sha, new Commit(sha, fields.get(index + 1), fields.get(index + 2),
                                fields.get(index + 3)));
                    }
                }
                return records;
            }
        });
    }

    public Diff diff(Path root, Set<Path> approvedRoots, String worktreeId, Source source, String sha, String path) {
        if (source == Source.COMMIT) {
            requireSha(sha);
        }
        return bounded(() -> {
            Checkout checkout = checkout(root, approvedRoots);
            if (source != Source.COMMIT && worktreeId != null && !worktreeId.isEmpty()
                    && !worktreeId(checkout.root()).equals(worktreeId)) {
                checkout = worktrees(checkout, approvedRoots).stream()
                        .filter(candidate -> worktreeId(candidate.root()).equals(worktreeId))
                        .findFirst().orElseThrow(() -> failure("WORKTREE_UNAVAILABLE"));
            }
            try (GitEnvironment git = new GitEnvironment(checkout, source != Source.COMMIT)) {
                List<String> args = new ArrayList<>();
                if (source == Source.COMMIT) {
                    if (readCommit(git, sha).isEmpty()) {
                        throw failure("COMMIT_NOT_FOUND");
                    }
                    args.addAll(List.of("show", "--format=", "--first-parent", "--diff-merges=first-parent",
                            "--no-notes", "--no-show-signature"));
                } else {
                    args.add("diff");
                    if (source == Source.STAGED) {
                        args.add("--cached");
                    }
                }
                args.addAll(DIFF_OPTIONS);
                args.add(source == Source.WORKING_TREE ? "--ignore-submodules=all" : "--ignore-submodules=dirty");
                if (source == Source.COMMIT) {
                    args.add(sha.toLowerCase(Locale.ROOT));
                }
                args.add("--");
                if (path != null && !path.isEmpty()) {
                    validateRelative(path);
                    args.add(path);
                }

                Output delta = git.run(args, OUTPUT_BYTES);
                requireSuccess(delta);
                Output untracked = source == Source.WORKING_TREE
                        ? git.run(List.of("ls-files", "--others", "--exclude-standard", "-z"), OUTPUT_BYTES)
                        : new Output(0, "", false);
                requireSuccess(untracked);
                List<String> names = nulFields(untracked.text());
                boolean truncated = delta.truncated() || untracked.truncated() || names.size() > OTHER_FILES;
                return parseDiff(delta.text(), names.stream().limit(OTHER_FILES).toList(), truncated);
            }
        });
    }

    private Optional<Commit> readCommit(GitEnvironment git, String supplied) throws IOException {
        String sha = supplied.toLowerCase(Locale.ROOT);
        Output type = git.run(List.of("cat-file", "-t", sha), 64);
        if (type.exit() != 0 || !"commit".equals(type.text().strip())) {
            return Optional.empty();
        }
        Output info = git.run(List.of("show", "--no-patch", "--no-notes", "--no-show-signature",
                "--format=%H%x00%s%x00%an%x00%aI%x00", sha, "--"), OUTPUT_BYTES);
        requireSuccess(info);
        List<String> fields = nulFields(info.text());
        if (fields.size() != 4 || !fields.getFirst().equals(sha)) {
            return Optional.empty();
        }
        return Optional.of(new Commit(sha, fields.get(1), fields.get(2), fields.get(3)));
    }

    private Checkout checkout(Path root, Set<Path> approvedRoots) throws IOException {
        Path current = checkedRoot(root, approvedRoots);
        Path marker = current.resolve(".git");
        Path gitDir;
        Path common;
        if (Files.isDirectory(marker, NOFOLLOW)) {
            gitDir = checkedDirectory(marker);
            common = gitDir;
        } else {
            gitDir = pathFromFile(marker, "gitdir: ");
            if (!insideApprovedMetadata(gitDir, approvedRoots)) {
                throw failure("REPOSITORY_NOT_AUTHORIZED");
            }
            checkedRoot(gitDir.getParent().getParent().getParent(), approvedRoots);
            checkedDirectory(gitDir.getParent().getParent());
            gitDir = checkedDirectory(gitDir);
            common = pathFromFile(gitDir.resolve("commondir"), "");
            if (!gitDir.getParent().equals(common.resolve("worktrees"))
                    || common.getParent() == null || !approvedRoots.contains(common.getParent())
                    || !common.equals(common.getParent().resolve(".git"))
                    || !pathFromFile(gitDir.resolve("gitdir"), "").equals(marker)) {
                throw failure("REPOSITORY_NOT_AUTHORIZED");
            }
            checkedDirectory(common);
        }
        validateStorage(common);
        return readCheckout(current, gitDir, common);
    }

    private static boolean insideApprovedMetadata(Path gitDir, Set<Path> approvedRoots) {
        Path worktrees = gitDir.getParent();
        if (worktrees == null || worktrees.getParent() == null) {
            return false;
        }
        Path common = worktrees.getParent();
        return common.getParent() != null && approvedRoots.contains(common.getParent())
                && worktrees.equals(common.resolve("worktrees"))
                && common.equals(common.getParent().resolve(".git"));
    }

    private static Checkout readCheckout(Path root, Path gitDir, Path common) throws IOException {
        String head = smallFile(gitDir.resolve("HEAD"), 4096);
        if (isCommitSha(head)) {
            return new Checkout(root, gitDir, common, null, head);
        }
        if (!head.startsWith("ref: ") || !REF.matcher(head.substring(5)).matches()) {
            throw failure("INVALID_REPOSITORY");
        }
        String branchRef = head.substring(5);
        validateRelative(branchRef);
        Path ref = common.resolve(branchRef);
        String sha = null;
        if (Files.exists(ref, NOFOLLOW)) {
            sha = smallFile(ref, 4096);
        } else if (Files.exists(common.resolve("packed-refs"), NOFOLLOW)) {
            String packedRefs = smallFile(common.resolve("packed-refs"), 4 * 1024 * 1024);
            sha = packedRefs.lines().filter(line -> line.endsWith(" " + branchRef))
                    .map(line -> line.substring(0, line.indexOf(' '))).filter(LocalGitAdapter::isCommitSha)
                    .findFirst().orElse(null);
        }
        if (sha != null && !isCommitSha(sha)) {
            throw failure("INVALID_REPOSITORY");
        }
        return new Checkout(root, gitDir, common, branchRef.substring("refs/heads/".length()), sha);
    }

    private static Set<String> branches(Path common) throws IOException {
        Set<String> names = new LinkedHashSet<>();
        Path heads = common.resolve("refs/heads");
        if (Files.isDirectory(heads, NOFOLLOW)) {
            try (Stream<Path> paths = Files.walk(heads)) {
                for (var iterator = paths.iterator(); iterator.hasNext();) {
                    Path path = iterator.next();
                    if (!Files.isRegularFile(path, NOFOLLOW)) {
                        continue;
                    }
                    String name = heads.relativize(path).toString().replace(java.io.File.separatorChar, '/');
                    if (!name.endsWith(".lock") && REF.matcher("refs/heads/" + name).matches()
                            && Files.size(path) <= 4096 && isCommitSha(smallFile(path, 4096))) {
                        names.add(name);
                    }
                }
            }
        }
        Path packed = common.resolve("packed-refs");
        if (Files.exists(packed, NOFOLLOW)) {
            String marker = " refs/heads/";
            smallFile(packed, 4 * 1024 * 1024).lines().forEach(line -> {
                int position = line.indexOf(marker);
                if (position >= 0 && isCommitSha(line.substring(0, position))) {
                    names.add(line.substring(position + marker.length()));
                }
            });
        }
        return Set.copyOf(names);
    }

    private static List<Checkout> worktrees(Checkout checkout, Set<Path> approvedRoots) throws IOException {
        Map<Path, Checkout> entries = new LinkedHashMap<>();
        entries.put(checkout.root(), checkout);
        Path main = checkout.common().getParent();
        if (!main.equals(checkout.root())) {
            entries.put(main, readCheckout(checkedRoot(main, approvedRoots), checkout.common(), checkout.common()));
        }
        Path linked = checkout.common().resolve("worktrees");
        if (!Files.isDirectory(linked, NOFOLLOW)) {
            return List.copyOf(entries.values());
        }
        try (Stream<Path> candidates = Files.list(linked)) {
            for (Path candidate : candidates.limit(201).toList()) {
                if (entries.size() == 200 || !Files.isDirectory(candidate, NOFOLLOW)) {
                    continue;
                }
                try {
                    Path gitFile = pathFromFile(candidate.resolve("gitdir"), "");
                    Path root = gitFile.getParent();
                    if (root != null && approvedRoots.contains(root) && gitFile.equals(root.resolve(".git"))
                            && !entries.containsKey(root) && checkedRoot(root, approvedRoots).equals(root)
                            && pathFromFile(gitFile, "gitdir: ").equals(candidate)
                            && pathFromFile(candidate.resolve("commondir"), "").equals(checkout.common())) {
                        entries.put(root, readCheckout(root, candidate, checkout.common()));
                    }
                } catch (GitAccessException | IOException ignored) {
                    // Stale worktree registrations do not make the selected repository unusable.
                }
            }
        }
        return List.copyOf(entries.values());
    }

    private static Path checkedRoot(Path root, Set<Path> approvedRoots) throws IOException {
        if (!root.isAbsolute() || hasTraversal(root) || !approvedRoots.contains(root)) {
            throw failure("REPOSITORY_NOT_AUTHORIZED");
        }
        if (!Files.isDirectory(root, NOFOLLOW)) {
            throw failure("REPOSITORY_UNAVAILABLE");
        }
        if (!root.equals(root.toRealPath())) {
            throw failure("REPOSITORY_NOT_AUTHORIZED");
        }
        return root;
    }

    private static Path checkedDirectory(Path path) throws IOException {
        if (!Files.isDirectory(path, NOFOLLOW) || !path.equals(path.toRealPath())) {
            throw failure("REPOSITORY_NOT_AUTHORIZED");
        }
        return path;
    }

    private static void validateStorage(Path common) throws IOException {
        checkedDirectory(common.resolve("objects"));
        for (String directory : List.of("objects", "refs", "worktrees", "info")) {
            Path area = common.resolve(directory);
            if (!Files.exists(area, NOFOLLOW)) {
                continue;
            }
            try (Stream<Path> paths = Files.walk(area)) {
                int seen = 0;
                for (var iterator = paths.iterator(); iterator.hasNext();) {
                    Path path = iterator.next();
                    if (Thread.currentThread().isInterrupted()) {
                        throw failure("GIT_TIMEOUT");
                    }
                    if (++seen > METADATA_ENTRIES) {
                        throw failure("GIT_LIMIT");
                    }
                    BasicFileAttributes attrs = Files.readAttributes(path, BasicFileAttributes.class, NOFOLLOW);
                    if ((!attrs.isDirectory() && !attrs.isRegularFile())
                            || path.equals(common.resolve("objects/info/alternates"))
                            || path.equals(common.resolve("objects/info/http-alternates"))) {
                        throw failure("REPOSITORY_NOT_AUTHORIZED");
                    }
                }
            }
        }
    }

    private static boolean hasTraversal(Path path) {
        for (Path part : path) {
            if (part.toString().equals("..")) {
                return true;
            }
        }
        return false;
    }

    private static void validateRelative(String path) {
        try {
            Path parsed = Path.of(path);
            if (parsed.isAbsolute() || hasTraversal(parsed) || parsed.getRoot() != null) {
                throw failure("INVALID_GIT_PATH");
            }
        } catch (InvalidPathException exception) {
            throw failure("INVALID_GIT_PATH");
        }
    }

    // Relative gitdir and commondir pointers are interpreted by Git relative to the marker directory.
    private static Path pathFromFile(Path marker, String prefix) throws IOException {
        String value = smallFile(marker, 8192);
        if (!value.startsWith(prefix) || value.length() == prefix.length()) {
            throw failure("INVALID_REPOSITORY");
        }
        try {
            Path path = Path.of(value.substring(prefix.length()));
            return marker.getParent().resolve(path).normalize();
        } catch (InvalidPathException exception) {
            throw failure("INVALID_REPOSITORY");
        }
    }

    private static String smallFile(Path file, int maxBytes) throws IOException {
        if (!Files.isRegularFile(file, NOFOLLOW)) {
            throw failure("INVALID_REPOSITORY");
        }
        try (InputStream input = Files.newInputStream(file, NOFOLLOW)) {
            byte[] bytes = input.readNBytes(maxBytes + 1);
            if (bytes.length > maxBytes) {
                throw failure("GIT_LIMIT");
            }
            String text = new String(bytes, StandardCharsets.UTF_8);
            if (text.endsWith("\r\n")) {
                return text.substring(0, text.length() - 2);
            }
            return text.endsWith("\n") ? text.substring(0, text.length() - 1) : text;
        }
    }

    private static void requireSha(String sha) {
        if (!isCommitSha(sha)) {
            throw failure("INVALID_REVISION");
        }
    }

    public static String worktreeId(Path root) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(root.toString().getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException(exception);
        }
    }

    private static String safeWorktreeName(Path root) {
        return root.getFileName() == null ? "worktree" : root.getFileName().toString();
    }

    private record Checkout(Path root, Path gitDir, Path common, String branch, String head) {}
    private record Output(int exit, String text, boolean truncated) {}

    private class GitEnvironment implements AutoCloseable {
        private final Checkout checkout;
        private final Path temp;
        private final boolean useIndex;

        GitEnvironment(Checkout checkout, boolean useIndex) throws IOException {
            this.checkout = checkout;
            this.temp = Files.createTempDirectory("board-git-read-");
            this.useIndex = useIndex;
            try {
                initialize();
            } catch (IOException | RuntimeException exception) {
                close();
                throw exception;
            }
        }

        private void initialize() throws IOException {
            Path config = checkout.common().resolve("config");
            Map<String, String> original = readConfig(config);
            String repoFormat = original.getOrDefault("extensions.objectformat", "sha1");
            if ((!repoFormat.equals("sha1") && !repoFormat.equals("sha256"))
                    || !original.getOrDefault("extensions.refstorage", "files").equals("files")) {
                throw failure("INVALID_REPOSITORY");
            }
            if (booleanValue(original.get("extensions.worktreeconfig")).orElse(false)) {
                Path perWorktree = checkout.gitDir().resolve("config.worktree");
                if (Files.exists(perWorktree, NOFOLLOW)) {
                    original.putAll(readConfig(perWorktree));
                }
            }
            Files.createDirectories(temp.resolve("refs"));
            Files.createDirectories(temp.resolve("objects"));
            Files.createDirectories(temp.resolve("info"));
            Files.writeString(temp.resolve("HEAD"), checkout.head() == null ? "ref: refs/heads/unborn\n"
                    : checkout.head() + "\n");
            Files.writeString(temp.resolve("config"), safeConfig(repoFormat, original));
            copySmall(checkout.common().resolve("shallow"), temp.resolve("shallow"));
            copySmall(checkout.common().resolve("info/exclude"), temp.resolve("info/exclude"));
            copySmall(checkout.common().resolve("info/attributes"), temp.resolve("info/attributes"));
            if (useIndex) {
                copySmall(checkout.gitDir().resolve("info/sparse-checkout"), temp.resolve("info/sparse-checkout"));
                checkIndex();
            }
        }

        private Map<String, String> readConfig(Path config) throws IOException {
            if (!Files.isRegularFile(config, NOFOLLOW) || Files.size(config) > 1024 * 1024) {
                throw failure("INVALID_REPOSITORY");
            }
            // The original config is only parsed with includes disabled. Commands that open
            // objects, attributes, the index or working files use a generated config.
            Path copy = temp.resolve("source-config");
            Output entries;
            try {
                copySmall(config, copy);
                entries = launch(temp, List.of("config", "--file", copy.toString(), "--no-includes",
                        "--null", "--list"), Map.of(), 1024 * 1024);
            } finally {
                Files.deleteIfExists(copy);
            }
            if (entries.exit() != 0 || entries.truncated()) {
                throw failure("INVALID_REPOSITORY");
            }
            Map<String, String> values = new HashMap<>();
            for (String entry : nulFields(entries.text())) {
                int split = entry.indexOf('\n');
                values.put(split < 0 ? entry : entry.substring(0, split),
                        split < 0 ? "true" : entry.substring(split + 1).toLowerCase(Locale.ROOT));
            }
            return values;
        }

        private String safeConfig(String repoFormat, Map<String, String> original) {
            StringBuilder config = new StringBuilder("[core]\nrepositoryformatversion = ");
            config.append(repoFormat.equals("sha256") ? "1\n" : "0\n");
            for (String key : CORE_BOOLEAN_SETTINGS) {
                booleanValue(original.get("core." + key)).ifPresent(value ->
                        config.append(key).append(" = ").append(value).append('\n'));
            }
            String autocrlf = original.getOrDefault("core.autocrlf", "false");
            if (autocrlf.equals("input")) {
                config.append("autocrlf = input\n");
            } else {
                booleanValue(autocrlf).ifPresent(value -> config.append("autocrlf = ").append(value).append('\n'));
            }
            String eol = original.getOrDefault("core.eol", "native");
            if (Set.of("crlf", "lf", "native").contains(eol)) {
                config.append("eol = ").append(eol).append('\n');
            }
            booleanValue(original.get("index.sparse")).ifPresent(value ->
                    config.append("[index]\nsparse = ").append(value).append('\n'));
            if (repoFormat.equals("sha256")) {
                config.append("[extensions]\nobjectformat = sha256\n");
            }
            return config.toString();
        }

        private void checkIndex() throws IOException {
            Path index = checkout.gitDir().resolve("index");
            if (Files.exists(index, NOFOLLOW)
                    && (!Files.isRegularFile(index, NOFOLLOW) || Files.size(index) > 64L * 1024 * 1024)) {
                throw failure("GIT_LIMIT");
            }
            for (Path directory : List.of(checkout.gitDir(), checkout.common()).stream().distinct().toList()) {
                try (var shared = Files.newDirectoryStream(directory, "sharedindex.*")) {
                    int copied = 0;
                    for (Path file : shared) {
                        if (++copied > 4) {
                            throw failure("GIT_LIMIT");
                        }
                        Path target = temp.resolve(file.getFileName().toString());
                        if (!Files.exists(target)) {
                            copySmall(file, target);
                        }
                    }
                }
            }
        }

        private void copySmall(Path source, Path target) throws IOException {
            if (Files.exists(source, NOFOLLOW)) {
                int maxBytes = 4 * 1024 * 1024;
                if (!Files.isRegularFile(source, NOFOLLOW) || Files.size(source) > maxBytes) {
                    throw failure("GIT_LIMIT");
                }
                try (InputStream input = Files.newInputStream(source, NOFOLLOW)) {
                    byte[] bytes = input.readNBytes(maxBytes + 1);
                    if (bytes.length > maxBytes) {
                        throw failure("GIT_LIMIT");
                    }
                    Files.write(target, bytes);
                }
            }
        }

        Output run(List<String> gitArgs, int maxBytes) throws IOException {
            return run(gitArgs, maxBytes, "");
        }

        Output run(List<String> gitArgs, int maxBytes, String input) throws IOException {
            List<String> args = new ArrayList<>(List.of("--git-dir=" + temp, "--work-tree=" + checkout.root()));
            args.addAll(gitArgs);
            Map<String, String> env = new HashMap<>();
            env.put("GIT_OBJECT_DIRECTORY", checkout.common().resolve("objects").toString());
            if (useIndex) {
                env.put("GIT_INDEX_FILE", checkout.gitDir().resolve("index").toString());
            }
            return launch(checkout.root(), args, env, maxBytes, input);
        }

        @Override
        public void close() throws IOException {
            try (Stream<Path> paths = Files.walk(temp)) {
                for (Path path : paths.sorted(java.util.Comparator.reverseOrder()).toList()) {
                    Files.deleteIfExists(path);
                }
            }
        }
    }

    private Output launch(Path cwd, List<String> args, Map<String, String> additions, int maxBytes)
            throws IOException {
        return launch(cwd, args, additions, maxBytes, "");
    }

    private Output launch(Path cwd, List<String> args, Map<String, String> additions, int maxBytes, String input)
            throws IOException {
        if (executable == null) {
            throw failure("GIT_UNAVAILABLE");
        }
        List<String> command = new ArrayList<>(List.of(executable, "--no-pager", "--literal-pathspecs",
                "-c", "core.fsmonitor=false",
                "-c", "core.quotePath=false", "-c", "core.bigFileThreshold=1m", "-c", "core.attributesFile=",
                "-c", "core.deltaBaseCacheLimit=16m", "-c", "core.packedGitLimit=32m",
                "-c", "protocol.allow=never"));
        command.addAll(args);
        ProcessBuilder builder = new ProcessBuilder(command).directory(cwd.toFile());
        Map<String, String> env = builder.environment();
        env.keySet().removeIf(key -> key.toUpperCase(Locale.ROOT).startsWith("GIT_"));
        env.put("LC_ALL", "C");
        env.put("GIT_CONFIG_NOSYSTEM", "1");
        env.put("GIT_CONFIG_GLOBAL", java.io.File.separatorChar == '\\' ? "NUL" : "/dev/null");
        env.put("GIT_OPTIONAL_LOCKS", "0");
        env.put("GIT_TERMINAL_PROMPT", "0");
        env.put("GIT_NO_REPLACE_OBJECTS", "1");
        env.put("GIT_NO_LAZY_FETCH", "1");
        env.put("GIT_ATTR_NOSYSTEM", "1");
        env.putAll(additions);
        builder.redirectError(ProcessBuilder.Redirect.DISCARD);
        Process process;
        try {
            process = builder.start();
        } catch (IOException exception) {
            throw failure("GIT_UNAVAILABLE");
        }
        FutureTask<byte[]> reader = new FutureTask<>(() -> {
            try (InputStream stdout = process.getInputStream()) {
                return stdout.readNBytes(maxBytes + 1);
            }
        });
        Thread.ofVirtual().start(reader);
        try {
            try (var stdin = process.getOutputStream()) {
                stdin.write(input.getBytes(StandardCharsets.UTF_8));
            }
            byte[] output = reader.get(TIMEOUT_SECONDS, TimeUnit.SECONDS);
            if (output.length > maxBytes) {
                return new Output(0, new String(output, 0, maxBytes, StandardCharsets.UTF_8), true);
            }
            if (!process.waitFor(1, TimeUnit.SECONDS)) {
                throw failure("GIT_TIMEOUT");
            }
            return new Output(process.exitValue(), new String(output, StandardCharsets.UTF_8), false);
        } catch (TimeoutException exception) {
            throw failure("GIT_TIMEOUT");
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            throw failure("GIT_ERROR");
        } catch (ExecutionException exception) {
            throw failure("GIT_ERROR");
        } finally {
            if (process.isAlive()) {
                try {
                    process.descendants().forEach(ProcessHandle::destroyForcibly);
                } catch (RuntimeException ignored) {
                    // Some process sandboxes forbid enumerating child processes.
                } finally {
                    process.destroyForcibly();
                }
            }
            reader.cancel(true);
        }
    }

    private static void requireSuccess(Output output) {
        if (output.exit() != 0) {
            throw failure("GIT_ERROR");
        }
    }

    private static Optional<Boolean> booleanValue(String value) {
        if (value == null) {
            return Optional.empty();
        }
        return switch (value) {
            case "true", "yes", "on", "1" -> Optional.of(true);
            case "false", "no", "off", "0", "" -> Optional.of(false);
            default -> Optional.empty();
        };
    }

    @FunctionalInterface
    private interface GitOperation<T> {
        T run() throws IOException;
    }

    private <T> T bounded(GitOperation<T> operation) {
        if (!slots.tryAcquire()) {
            throw failure("GIT_BUSY");
        }
        try {
            return operation.run();
        } catch (IOException | java.io.UncheckedIOException exception) {
            throw failure("REPOSITORY_UNAVAILABLE");
        } finally {
            slots.release();
        }
    }

    private static GitAccessException failure(String code) {
        return new GitAccessException(code);
    }
}

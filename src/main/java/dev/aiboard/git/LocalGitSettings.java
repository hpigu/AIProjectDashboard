package dev.aiboard.git;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import tools.jackson.databind.json.JsonMapper;

import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

@Component
class LocalGitSettings {
    private static final Set<String> LOOPBACK = Set.of("127.0.0.1", "::1", "0:0:0:0:0:0:0:1", "localhost");
    private final Map<String, Path> paths;
    private final boolean supported;

    LocalGitSettings(@Value("${BOARD_GIT_REPOSITORIES:}") String json,
                     @Value("${board.cloud.enabled:false}") boolean cloud,
                     @Value("${server.address:127.0.0.1}") String address) {
        supported = !cloud && LOOPBACK.contains(address);
        if (!supported) {
            paths = Map.of();
            return;
        }
        paths = json.isBlank() ? Map.of() : readPaths(json);
    }

    private static Map<String, Path> readPaths(String json) {
        try {
            var node = JsonMapper.builder().build().readTree(json);
            if (!node.isObject() || node.size() > 64) throw new IllegalArgumentException();
            Map<String, Path> result = new LinkedHashMap<>();
            for (var entry : node.properties()) {
                if (!entry.getKey().matches("[A-Za-z0-9][A-Za-z0-9._-]{0,79}") || !entry.getValue().isString()) {
                    throw new IllegalArgumentException();
                }
                Path path = Path.of(entry.getValue().asString());
                if (!path.isAbsolute() || path.getRoot().equals(path) || !path.equals(path.normalize())
                        || path.toString().length() > 4096) {
                    throw new IllegalArgumentException();
                }
                result.put(entry.getKey(), path);
            }
            return Map.copyOf(result);
        } catch (RuntimeException e) {
            throw new IllegalArgumentException("BOARD_GIT_REPOSITORIES requires a JSON object of aliases and exact absolute repository paths");
        }
    }

    boolean supported() {
        return supported;
    }

    Path path(String key) {
        return key == null ? null : paths.get(key);
    }

    Set<Path> approvedRoots() {
        return Set.copyOf(paths.values());
    }

}

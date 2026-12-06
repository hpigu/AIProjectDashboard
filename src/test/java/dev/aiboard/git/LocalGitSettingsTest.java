package dev.aiboard.git;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.json.JsonMapper;

import java.nio.file.Path;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class LocalGitSettingsTest {
    @TempDir
    Path folder;

    @Test
    void aliasesAuthorizeExactRootsAndNeverAcceptInputAsAPath() {
        String config = JsonMapper.builder().build().writeValueAsString(Map.of("application", folder.toString()));
        var settings = new LocalGitSettings(config, false, "127.0.0.1");

        assertThat(settings.supported()).isTrue();
        assertThat(settings.path("application")).isEqualTo(folder);
        assertThat(settings.path(folder.toString())).isNull();
        assertThat(settings.path("application/..")).isNull();
        assertThat(settings.approvedRoots()).containsExactly(folder);
    }

    @Test
    void invalidPathsFailWithoutIncludingTheSettingInTheError() {
        var mapper = JsonMapper.builder().build();
        for (String path : new String[]{"relative-secret", folder.resolve("..").toString(), folder.getRoot().toString()}) {
            String config = mapper.writeValueAsString(Map.of("app", path));
            assertThatThrownBy(() -> new LocalGitSettings(config, false, "127.0.0.1"))
                    .isInstanceOf(IllegalArgumentException.class)
                    .hasMessageStartingWith("BOARD_GIT_REPOSITORIES requires")
                    .hasNoCause();
        }
    }

    @Test
    void cloudAndNonLoopbackBindingsDisableRepositoryReads() {
        for (var settings : new LocalGitSettings[]{
                new LocalGitSettings("ignored", true, "127.0.0.1"),
                new LocalGitSettings("ignored", false, "0.0.0.0")
        }) {
            assertThat(settings.supported()).isFalse();
            assertThat(settings.approvedRoots()).isEmpty();
        }
    }
}

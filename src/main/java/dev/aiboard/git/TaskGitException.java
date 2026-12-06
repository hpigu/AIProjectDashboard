package dev.aiboard.git;

import dev.aiboard.common.BoardException;

/** Stable public error codes. Never put a local path or Git stderr in an error response. */
public class TaskGitException extends BoardException {
    public TaskGitException(String code) {
        super(code);
    }
}

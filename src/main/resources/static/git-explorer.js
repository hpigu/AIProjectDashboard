// Git paths and patch text are rendered as text by Vue. No patch content is HTML.
function parseGitPatch(patch) {
  const unified = [];
  const before = [];
  const after = [];
  let oldLine;
  let newLine;
  let removed = [];
  let added = [];
  let notes = [];
  const spacer = { kind: 'spacer' };

  function pairChanges() {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      before.push(removed[i] ?? spacer);
      after.push(added[i] ?? spacer);
    }
    before.push(...notes);
    after.push(...notes);
    removed = [];
    added = [];
    notes = [];
  }

  // A legal @@ header is emitted before every hunk, including a root commit.
  // Git prints one leading marker per content line. Preserve the rest verbatim.
  const lines = patch.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
    } else if (oldLine === undefined) {
      continue;
    }

    let row;
    if (hunk || line.startsWith('\\ ')) {
      row = { kind: 'note', text: line };
    } else {
      const marker = line[0];
      if (marker === '-') row = { kind: 'removed', oldLine: oldLine++, marker, text: line.slice(1) };
      if (marker === '+') row = { kind: 'added', newLine: newLine++, marker, text: line.slice(1) };
      if (marker === ' ') row = { kind: 'context', oldLine: oldLine++, newLine: newLine++, marker, text: line.slice(1) };
    }
    if (!row) continue;
    unified.push(row);
    if (row.kind === 'removed') removed.push(row);
    else if (row.kind === 'added') added.push(row);
    else if (!hunk && (removed.length || added.length)) notes.push(row);
    else {
      pairChanges();
      before.push(row);
      after.push(row);
    }
  }
  pairChanges();
  return { unified, before, after };
}

const GitPatchPane = {
  props: ['rows', 'side', 'label'],
  template: `
    <div class="git-patch-pane" tabindex="0" role="region" :aria-label="label">
      <div class="git-patch-lines" :class="'git-patch-' + side">
        <div v-for="(row, i) in rows" :key="i" class="git-patch-row" :class="'git-line-' + row.kind">
          <span v-if="side !== 'after'" class="git-line-number">{{ row.oldLine }}</span>
          <span v-if="side !== 'before'" class="git-line-number">{{ row.newLine }}</span>
          <code><span class="git-line-marker">{{ row.marker }}</span>{{ row.text }}</code>
        </div>
      </div>
    </div>
  `,
};

const GIT_DIFF_PAGE_LINES = 200;
const GitExplorer = {
  components: { GitPatchPane },
  props: { taskId: { type: Number, required: true } },
  data() {
    return {
      expanded: false, metadata: null, metadataError: '', metadataLoading: false,
      repositoryId: null, sha: null, worktreeId: null, source: 'COMMIT',
      result: null, diffError: '', diffLoading: false, fileIndex: 0,
      layout: 'unified', visibleLines: GIT_DIFF_PAGE_LINES,
      sources: ['COMMIT', 'STAGED', 'WORKING'],
    };
  },
  computed: {
    endpoint() { return `/api/tasks/${this.taskId}/git`; },
    evidenceRefs() { return this.metadata?.evidenceRefs ?? [this.metadata?.legacyCommitRef].filter(Boolean); },
    repositories() { return this.metadata?.repositories ?? []; },
    repository() { return this.repositories.find(repo => repo.id === this.repositoryId); },
    commits() { return this.repository?.commits ?? []; },
    commit() { return this.commits.find(commit => commit.sha === this.sha); },
    commitWorktree() { return this.worktrees.find(tree => tree.id === this.commit?.worktree); },
    worktrees() { return this.repository?.worktrees ?? []; },
    worktree() { return this.worktrees.find(tree => tree.id === this.worktreeId); },
    branch() {
      if (this.source === 'COMMIT') return this.commit?.branch;
      return this.worktree?.branch ?? this.repository?.branch;
    },
    diffPath() {
      if (!this.expanded || this.metadataLoading || this.repository?.status !== 'AVAILABLE') return null;
      const parameters = new URLSearchParams({ repositoryId: this.repositoryId, source: this.source });
      if (this.source === 'COMMIT') {
        if (!this.commit?.verified) return null;
        parameters.set('sha', this.sha);
      } else {
        if (!this.worktree || this.worktree.available === false) return null;
        parameters.set('worktreeId', this.worktreeId);
      }
      return this.endpoint + '/diff?' + parameters.toString();
    },
    files() { return this.result?.files ?? []; },
    file() { return this.files[this.fileIndex]; },
    patch() { return parseGitPatch(this.file?.patch ?? ''); },
    rowCount() { return this.layout === 'unified' ? this.patch.unified.length : this.patch.before.length; },
    hasMore() { return this.rowCount > this.visibleLines; },
  },
  watch: {
    diffPath(next) { this.scheduleDiff(next, 150); },
    fileIndex() { this.visibleLines = GIT_DIFF_PAGE_LINES; },
    layout() { this.visibleLines = GIT_DIFF_PAGE_LINES; },
  },
  beforeUnmount() {
    this._metadataController?.abort();
    this._diffController?.abort();
    clearTimeout(this._diffTimer);
  },
  methods: {
    t(key, values) { return window.__i18n.t(key, values); },
    toggle() {
      this.expanded = !this.expanded;
      if (this.expanded) this.loadMetadata();
      if (!this.expanded) {
        this._metadataController?.abort();
        this.metadataLoading = false;
      }
    },
    async loadMetadata() {
      this._metadataController?.abort();
      const controller = new AbortController();
      this._metadataController = controller;
      this.metadataLoading = true;
      this.metadataError = '';
      try {
        const response = await fetchJson(this.endpoint, { cache: 'no-store', signal: controller.signal });
        if (controller.signal.aborted) return;
        if (response.supported === false) {
          this.metadataError = 'git.unsupported';
          return;
        }
        this.metadata = response;
        const repository = this.repository ?? (this.repositories.find(repo => repo.status === 'AVAILABLE') ?? this.repositories[0]);
        this.selectRepository(repository?.id ?? null, true);
      } catch (error) {
        if (!controller.signal.aborted) this.metadataError = error.status === 501 ? 'git.unsupported' : 'git.loadFailed';
      } finally {
        if (!controller.signal.aborted) this.metadataLoading = false;
      }
    },
    selectRepository(id, preserveSelection = false) {
      this.repositoryId = id;
      if (!preserveSelection || !this.commit) {
        this.sha = (this.commits.find(commit => commit.verified) ?? this.commits[0])?.sha ?? null;
      }
      if (!preserveSelection || !this.worktree) {
        const worktrees = this.worktrees.filter(tree => tree.available !== false);
        this.worktreeId = (worktrees.find(tree => tree.id === this.repository?.linkedWorktree)
          ?? worktrees.find(tree => tree.current) ?? worktrees[0] ?? this.worktrees[0])?.id ?? null;
      }
    },
    scheduleDiff(path = this.diffPath, delay = 0) {
      clearTimeout(this._diffTimer);
      this._diffController?.abort();
      this.result = null;
      this.diffError = '';
      this.fileIndex = 0;
      this.visibleLines = GIT_DIFF_PAGE_LINES;
      this.diffLoading = Boolean(path);
      if (path) this._diffTimer = setTimeout(() => this.loadDiff(path), delay);
    },
    async loadDiff(path) {
      const controller = new AbortController();
      this._diffController = controller;
      try {
        const result = await fetchJson(path, { cache: 'no-store', signal: controller.signal });
        if (!controller.signal.aborted) this.result = result;
      } catch (error) {
        if (!controller.signal.aborted) this.diffError = error.status === 503 ? 'git.busy' : 'git.diffFailed';
      } finally {
        if (!controller.signal.aborted) this.diffLoading = false;
      }
    },
    shortSha(sha) { return sha?.slice(0, 12) ?? ''; },
    commitLabel(commit) {
      const title = commit.message?.split('\n', 1)[0];
      const label = title ? this.shortSha(commit.sha) + ' · ' + title : this.shortSha(commit.sha);
      return commit.verified ? label : this.t('git.unverifiedOption', { label });
    },
    worktreeLabel(tree) {
      const label = tree.name || tree.branch || this.shortSha(tree.head) || this.t('git.detached');
      if (tree.available === false) return this.t('git.unavailableOption', { label });
      return tree.current ? this.t('git.currentWorktree', { label }) : label;
    },
    repositoryError(status) {
      const key = {
        REPOSITORY_UNAVAILABLE: 'git.repositoryMissing',
        REPOSITORY_NOT_AUTHORIZED: 'git.repositoryDenied',
        INVALID_REPOSITORY: 'git.repositoryUnsafe',
        INVALID_GIT_PATH: 'git.repositoryUnsafe',
      }[status] ?? 'git.repositoryUnavailable';
      return this.t(key);
    },
    fileStatus(file) {
      const status = { A: 'added', D: 'deleted', R: 'renamed', C: 'copied', M: 'modified', T: 'typeChanged',
        ADDED: 'added', ADD: 'added', DELETED: 'deleted', DELETE: 'deleted',
        RENAMED: 'renamed', RENAME: 'renamed', COPIED: 'copied', COPY: 'copied',
        MODIFIED: 'modified', MODIFY: 'modified', TYPE_CHANGED: 'typeChanged' }[file.status];
      return status ? this.t('git.change.' + status) : file.status;
    },
    formatDate(date) {
      if (!date || Number.isNaN(Date.parse(date))) return '';
      return new Intl.DateTimeFormat(window.__i18n.state.locale, {
        dateStyle: 'medium', timeStyle: 'short',
      }).format(new Date(date));
    },
  },
  template: `
    <section class="detail-section git-explorer">
      <h3>
        <button type="button" class="git-explorer-toggle" @click="toggle"
          :aria-expanded="expanded" :aria-controls="'git-content-' + taskId">{{ t('git.title') }}</button>
      </h3>
      <div v-if="expanded" :id="'git-content-' + taskId" class="git-explorer-content">
        <p v-if="metadataLoading" role="status" class="detail-empty">{{ t('git.loading') }}</p>
        <div v-else-if="metadataError" role="alert" class="git-error">
          <p>{{ t(metadataError) }}</p>
          <button v-if="metadataError !== 'git.unsupported'" type="button" @click="loadMetadata">
            {{ t('levelTwo.reload') }}
          </button>
        </div>
        <template v-else-if="metadata">
          <details v-if="evidenceRefs.length > 1" class="git-history-refs">
            <summary>{{ t('git.legacyRefs', { count: evidenceRefs.length }) }}</summary>
            <ul><li v-for="reference in evidenceRefs" :key="reference"><code>{{ reference }}</code></li></ul>
          </details>
          <div v-else-if="evidenceRefs.length" class="git-legacy">
            <span>{{ t('git.legacyRef') }}</span>
            <code>{{ evidenceRefs[0] }}</code>
          </div>
          <p v-if="!repositories.length" class="detail-empty">{{ t('git.noRepositories') }}</p>
          <template v-else>
            <div class="git-fields">
              <label>
                <span>{{ t('git.repository') }}</span>
                <select v-model="repositoryId" class="git-repository" @change="selectRepository(repositoryId)">
                  <option v-for="repo in repositories" :key="repo.id" :value="repo.id">{{ repo.name }}</option>
                </select>
              </label>
              <label>
                <span>{{ t('git.source') }}</span>
                <select v-model="source" class="git-source">
                  <option v-for="option in sources" :key="option" :value="option">{{ t('git.sources.' + option) }}</option>
                </select>
              </label>
              <label v-if="source === 'COMMIT' && commits.length" class="git-selection-wide">
                <span>{{ t('git.commitHistory', { count: commits.length }) }}</span>
                <select v-model="sha" class="git-commit">
                  <option v-for="item in commits" :key="item.sha" :value="item.sha">{{ commitLabel(item) }}</option>
                </select>
              </label>
              <label v-else-if="source !== 'COMMIT' && worktrees.length" class="git-selection-wide">
                <span>{{ t('git.worktree') }}</span>
                <select v-model="worktreeId" class="git-worktree">
                  <option v-for="tree in worktrees" :key="tree.id" :value="tree.id">{{ worktreeLabel(tree) }}</option>
                </select>
              </label>
            </div>

            <dl v-if="repository.status === 'AVAILABLE'" class="git-ref-info">
              <template v-if="source === 'COMMIT' && commit">
                <div><dt>{{ t('git.sha') }}</dt><dd><code>{{ commit.sha }}</code></dd></div>
                <div v-if="commit.author"><dt>{{ t('git.author') }}</dt><dd>{{ commit.author }}</dd></div>
                <div v-if="formatDate(commit.authoredAt)"><dt>{{ t('git.authoredAt') }}</dt><dd>{{ formatDate(commit.authoredAt) }}</dd></div>
                <div v-if="commit.worktree"><dt>{{ t('git.worktree') }}</dt>
                  <dd>{{ commitWorktree ? worktreeLabel(commitWorktree) : t('git.worktreeUnavailable') }}</dd></div>
              </template>
              <div v-if="branch"><dt>{{ t('git.branch') }}</dt><dd>{{ branch }}
                <span v-if="source === 'COMMIT' && (commit?.branchAvailable === false || commit?.branchStatus === 'MISSING')"> · {{ t('git.branchMissing') }}</span>
              </dd></div>
              <div v-if="repository.linkedBranch && repository.linkedBranch !== branch">
                <dt>{{ t('git.taskBranch') }}</dt><dd>{{ repository.linkedBranch }}</dd>
              </div>
              <div v-if="source !== 'COMMIT' && worktree?.head"><dt>HEAD</dt><dd><code>{{ shortSha(worktree.head) }}</code></dd></div>
            </dl>
            <p v-if="source === 'COMMIT' && commit?.message" class="git-commit-message">{{ commit.message }}</p>
            <p v-if="repository.status !== 'AVAILABLE'" class="git-error" role="alert">{{ repositoryError(repository.status) }}</p>
            <p v-else-if="source === 'COMMIT' && !commits.length" class="detail-empty">{{ t('git.noCommits') }}</p>
            <p v-else-if="source === 'COMMIT' && !commit?.verified" class="git-error" role="status">{{ t('git.unverified') }}</p>
            <p v-else-if="source !== 'COMMIT' && !worktree" class="detail-empty">{{ t('git.noWorktrees') }}</p>
            <p v-else-if="source !== 'COMMIT' && worktree.available === false" class="git-error" role="status">{{ t('git.worktreeUnavailable') }}</p>
            <template v-else>
              <div class="git-diff-heading">
                <h4>{{ t('git.changedFiles', { count: files.length }) }}</h4>
                <button type="button" :disabled="diffLoading" @click="scheduleDiff()">{{ t('git.refreshDiff') }}</button>
              </div>
              <p v-if="diffLoading" role="status" class="detail-empty">{{ t('git.loadingDiff') }}</p>
              <p v-else-if="diffError" class="git-error" role="alert">{{ t(diffError) }}</p>
              <template v-else-if="result">
                <p v-if="result.truncated" class="git-error" role="status">{{ t('git.truncated') }}</p>
                <p v-if="!files.length && !result.truncated" class="detail-empty">{{ t('git.noChanges') }}</p>
                <ul v-if="files.length" class="git-file-list">
                  <li v-for="(item, index) in files" :key="index">
                    <button type="button" :aria-pressed="fileIndex === index" @click="fileIndex = index">
                      <span class="git-file-label">
                        <span class="git-file-status">{{ fileStatus(item) }}</span>
                        <code><template v-if="item.oldPath && item.oldPath !== item.path">{{ item.oldPath }} → </template>{{ item.path }}</code>
                      </span>
                      <span v-if="item.binary" class="git-file-stats">{{ t('git.binary') }}</span>
                      <span v-else-if="Number.isInteger(item.additions) && Number.isInteger(item.deletions)" class="git-file-stats">
                        <span class="git-added-count" :aria-label="t('git.additions', { count: item.additions })">+{{ item.additions }}</span>
                        <span class="git-deleted-count" :aria-label="t('git.deletions', { count: item.deletions })">−{{ item.deletions }}</span>
                      </span>
                    </button>
                  </li>
                </ul>
                <template v-if="file">
                  <p v-if="file.binary" class="detail-empty">{{ t('git.binaryNoPatch') }}</p>
                  <p v-else-if="!patch.unified.length" class="detail-empty">{{ t('git.noPatch') }}</p>
                  <template v-else>
                    <div class="git-diff-heading">
                      <h4 class="git-patch-filename">{{ file.path }}</h4>
                      <div role="group" :aria-label="t('git.layout')" class="git-layout">
                        <button type="button" :aria-pressed="layout === 'unified'" @click="layout = 'unified'">{{ t('git.unified') }}</button>
                        <button type="button" :aria-pressed="layout === 'split'" @click="layout = 'split'">{{ t('git.split') }}</button>
                      </div>
                    </div>
                    <git-patch-pane v-if="layout === 'unified'" :key="'unified-' + fileIndex"
                      :rows="patch.unified.slice(0, visibleLines)" side="unified" :label="t('git.unified')"></git-patch-pane>
                    <div v-else class="git-patch-split">
                      <div>
                        <h5>{{ t('git.before') }}</h5>
                        <git-patch-pane :key="'before-' + fileIndex" :rows="patch.before.slice(0, visibleLines)"
                          side="before" :label="t('git.before')"></git-patch-pane>
                      </div>
                      <div>
                        <h5>{{ t('git.after') }}</h5>
                        <git-patch-pane :key="'after-' + fileIndex" :rows="patch.after.slice(0, visibleLines)"
                          side="after" :label="t('git.after')"></git-patch-pane>
                      </div>
                    </div>
                    <div v-if="rowCount > ${GIT_DIFF_PAGE_LINES}" class="git-patch-pagination">
                      <span role="status">{{ t('git.visibleLines', { shown: Math.min(rowCount, visibleLines), total: rowCount }) }}</span>
                      <button v-if="hasMore" type="button" @click="visibleLines += ${GIT_DIFF_PAGE_LINES}">{{ t('git.moreLines') }}</button>
                    </div>
                  </template>
                </template>
                <div v-if="source === 'WORKING' && result.untracked?.length" class="git-untracked">
                  <h4>{{ t('git.untracked', { count: result.untracked.length }) }}</h4>
                  <p class="detail-empty">{{ t('git.untrackedNamesOnly') }}</p>
                  <ul><li v-for="(path, index) in result.untracked" :key="index"><code>{{ path }}</code></li></ul>
                </div>
              </template>
            </template>
          </template>
        </template>
      </div>
    </section>
  `,
};

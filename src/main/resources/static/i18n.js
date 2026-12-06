// ---- i18n（#143） ----
// 零建置環境下的最小國際化實作：不引入任何函式庫，純物件字典 + 字串插值。
//
// 設計取捨：
//  - 兩份字典（zh-TW / en）結構完全對稱（同一組巢狀 key），方便 #145 用程式
//    掃描做 key parity 檢查（缺 key、多 key、value 型別不一致）。
//  - key 一律用「畫面區塊.語意」的巢狀物件，不用扁平字串串接，避免大檔案裡
//    key 衝突或誤植。
//  - t(key, params) 找不到 key 時，開發模式下會在 console.warn 並回傳
//    `⚠key` 這種明顯可見的 raw key 標記，方便測試與人工抓漏；不會讓整頁
//    炸掉。
//  - 語言判斷優先序：localStorage 記住的使用者選擇 > 瀏覽器語言（
//    navigator.languages 依序比對） > fallback 'zh-TW'。
//  - 只支援 zh-TW 与 en 兩者；navigator.language 若是 zh-CN / zh-HK 等其他
//    中文變體，一律視為未支援語言、fallback 到 zh-TW（不是「猜測」，是明確
//    落在支援清單之外）。
//  - html lang 屬性跟著切換，供螢幕閱讀器與瀏覽器功能（例如翻譯建議）使用。
(function () {
  const STORAGE_KEY = 'board.locale';
  const SUPPORTED_LOCALES = ['zh-TW', 'en'];
  const DEFAULT_LOCALE = 'zh-TW';

  // html lang 屬性的慣用值（zh-TW 用 BCP47 完整標籤，en 用短碼）。
  const HTML_LANG = {
    'zh-TW': 'zh-Hant-TW',
    'en': 'en',
  };

  const dictionaries = {
    'zh-TW': {
      git: {
        title: 'Git 異動',
        loading: '正在載入 Git 版本紀錄…',
        loadFailed: '目前無法載入 Git 版本紀錄，請稍後再試。',
        unsupported: 'Git 異動需要已啟用本機 Git 的 Java 看板。雲端看板無法讀取本機儲存庫。',
        legacyRef: '歷史完成紀錄',
        legacyRefs: '歷史完成紀錄（{count}）',
        noRepositories: '這張任務還沒有關聯的本機 Git 儲存庫。',
        repository: '儲存庫',
        repositoryMissing: '找不到這個儲存庫。可能已搬移、刪除，或磁碟未掛載。',
        repositoryDenied: '這個儲存庫已不在伺服器核准的範圍內。',
        repositoryUnsafe: '這個儲存庫的設定未通過本機讀取檢查。',
        repositoryUnavailable: '目前無法讀取這個儲存庫。',
        source: '異動來源',
        sources: { COMMIT: '單次 Commit', STAGED: '已暫存', WORKING: '工作目錄（未暫存）' },
        commitHistory: 'Commit 紀錄（{count}）',
        sha: 'Commit SHA',
        author: '作者',
        authoredAt: '作者日期',
        branch: '分支',
        taskBranch: '任務分支',
        branchMissing: '分支已不存在',
        worktree: 'Worktree',
        currentWorktree: '{label}（登錄目錄）',
        worktreeUnavailable: '這個 Worktree 已無法讀取。',
        detached: '分離的 HEAD',
        noWorktrees: '目前沒有可讀取的 Worktree。',
        noCommits: '這張任務在此儲存庫尚無 Commit 紀錄。',
        unverified: '此 Commit 在本機儲存庫尚未驗證，無法顯示 Diff。',
        unverifiedOption: '{label}（未驗證）',
        unavailableOption: '{label}（無法讀取）',
        loadingDiff: '正在讀取 Git 異動…',
        diffFailed: '目前無法讀取這份 Diff，請重新讀取或選擇另一個版本。',
        busy: 'Git 讀取暫時無法完成，請稍後重新讀取。',
        refreshDiff: '重新讀取',
        changedFiles: '異動檔案（{count}）',
        noChanges: '這個來源沒有已追蹤檔案的異動。',
        change: { added: '新增', deleted: '刪除', renamed: '重新命名', copied: '複製', modified: '修改', typeChanged: '類型變更' },
        binary: '二進位',
        binaryNoPatch: '二進位檔案無法顯示文字 Diff。',
        noPatch: '這個檔案沒有可顯示的文字異動。',
        additions: '新增 {count} 行',
        deletions: '刪除 {count} 行',
        layout: 'Diff 顯示方式',
        unified: '單欄',
        split: '並排',
        before: '修改前',
        after: '修改後',
        visibleLines: '已顯示 {shown} / {total} 行',
        moreLines: '顯示更多',
        truncated: '異動超出本機讀取上限，以下只顯示可取得的部分。',
        untracked: '未追蹤檔案（{count}）',
        untrackedNamesOnly: '未追蹤檔案只顯示名稱，避免讀取尚未納入 Git 的內容。',
      },
      knowledge: {
        title: '知識庫', query: '搜尋已核准知識', placeholder: '輸入關鍵字或標籤', search: '搜尋',
        loading: '讀取知識中…', noMatches: '找不到符合的知識，請試試其他關鍵字。', empty: '此專案尚無已核准的知識。',
        results: '顯示 {count} 筆已核准知識（最多 30 筆）', by: '建立者 {name}', sourceTask: '來源任務 #{id}', commit: 'Commit {ref}',
        kind: { DECISION: '技術決策', CONVENTION: '開發規範', PITFALL: '踩雷紀錄', TROUBLESHOOTING: '問題排查' },
      },
      app: {
        title: 'AI PROJECT BOARD',
      },
      conn: {
        connected: '連線中',
        reconnecting: '重新連線中',
        polling: '即時連線中斷，定期重新整理',
      },
      notify: {
        blocked: '阻塞通知：已封鎖',
        on: '阻塞通知：開',
        off: '阻塞通知：關',
        hintBlocked: '瀏覽器已封鎖這個站台的通知權限。請到網址列旁的站台設定改為「允許」後再試。',
        hintOn: '任務轉為 BLOCKED 時發送桌面通知。這個視窗在前景時不發（畫面上已經看得到）。',
        hintOff: '開啟後，任務轉為 BLOCKED 會發送桌面通知，不需要一直盯著看板。',
        titleWithTask: 'BLOCKED：{title}',
        titleWithId: 'BLOCKED：任務 #{id}',
        bodyWithProject: '{project}　任務 #{id}',
        bodyWithProjectId: '專案 #{projectId}　任務 #{id}',
        unavailable: '無法發送桌面通知',
      },
      lang: {
        label: '語言',
        'zh-TW': '中文',
        'en': 'English',
      },
      relTime: {
        justNow: '剛剛',
        secondsAgo: '{n} 秒前',
        minutesAgo: '{n} 分鐘前',
        hoursAgo: '{n} 小時前',
        daysAgo: '{n} 天前',
      },
      error: {
        apiError: 'API 錯誤 {status}：{url}',
        apiTimeout: '看板回應逾時，請稍後再試。',
      },
      projectStatus: {
        ACTIVE: '啟用中',
        ARCHIVED: '已封存',
        ALL: '全部',
      },
      taskStatus: {
        TODO: '待辦',
        IN_PROGRESS: '進行中',
        BLOCKED: '已阻塞',
        DONE: '已完成',
      },
      levelOne: {
        overview: '專案總覽',
        activeSummary: '進行中專案統計',
        activeProjects: '啟用中專案',
        inProgressTasks: '進行中任務',
        blockedProjects: '有阻塞的專案',
        completedTasks: '已完成任務',
        projects: '專案列表',
        resultCount: '{count} 個專案',
        loadingProjects: '正在載入專案…',
        completedCount: '已完成 {done} / {total}',
        filterLabel: '專案篩選',
        queryLabel: '專案名稱前綴',
        queryPlaceholder: '輸入專案名稱',
        statusLabel: '狀態',
        statusGroupLabel: '專案狀態',
        blockedOnly: '只看有阻塞',
        sortLabel: '排序',
        sortUpdatedDesc: '最近更新',
        sortName: '名稱',
        sortProgress: '完成比例',
        clearFilters: '清除條件',
        onboardingLabel: '開始使用',
        onboardingTitle: '看板還是空的',
        onboardingLead: '這是正常的：專案與任務只能由 AI agent 透過 MCP 工具寫入，這裡的 REST 端點全部唯讀，不會有種子資料。照下面三步就會看到第一張卡片。',
        step1Title: '確認已接上看板',
        step1Hint: 'Claude Code 或 Codex 的 MCP 端點指向：',
        copy: '複製',
        copied: '已複製',
        copyManually: '請手動複製',
        step2Title: '請 agent 建立專案',
        step2Hint: '在 chat 裡說「建立一個叫 <專案名> 的專案」，agent 會呼叫 create_project。',
        step3Title: '請 agent 拆任務',
        step3Hint: '接著說「幫這個專案拆幾張任務卡片」，agent 會呼叫 create_tasks。',
        onboardingFoot: '建立後這一頁會即時更新，不需要重新整理。',
        noMatch: '還沒有符合條件的專案。',
        blockedBadge: '有阻塞',
      },
      levelTwo: {
        verificationByAssignee: '驗證結果由認領人回報。',
        projectProgress: '專案完成進度',
        statusNavigation: '依任務狀態切換',
        matchCount: '顯示 {count} / {total} 項任務',
        noMatchingTasks: '沒有符合篩選條件的任務。',
        noMatchingInLane: '此狀態沒有符合條件的任務。',
        emptyLane: '目前沒有任務',
        otherBlocked: '其他有阻塞的專案',
        loadingBoard: '正在載入看板…',
        back: '← 總覽',
        archivedReadOnly: '已封存 · 唯讀',
        viewSwitchLabel: '專案檢視方式',
        viewKanban: '看板',
        viewDependencies: '相依圖',
        noTasks: '這個專案還沒有任務。',
        filterLabel: '任務篩選',
        taskQueryLabel: '搜尋任務',
        taskQueryPlaceholder: '輸入標題關鍵字或任務編號',
        categoryLabel: '主要類別',
        allCategories: '所有類別',
        advancedTrigger: '進階條件',
        clearFilters: '清除條件',
        advancedFilterLabel: '進階任務篩選',
        assigneeLabel: '負責人',
        allAssignees: '所有負責人',
        unassigned: '未指派',
        waitingOnly: '等待前置',
        claimableOnly: '可認領',
        claimableHelp: '依狀態與前置任務判斷。實際認領仍須符合專案規則。',
        viewTaskAria: '查看任務 #{id}：{title}',
        waitingHint: '前置任務符合條件後才能認領',
        waitingFor: '等待 {ids}',
        dependencyViewLabel: '任務相依圖',
        dependencyTitle: '相依關係',
        dependencyLead: '箭頭由前置任務指向下游任務。',
        expandFull: '展開完整圖（{count}）',
        collapsePartial: '顯示局部關係',
        loadingGraph: '正在載入相依圖…',
        reload: '重新載入',
        categoryFilterLabel: '依類別顯示或隱藏',
        showAllCategories: '全部顯示',
        longestChain: '最長相依鏈：{chain}',
        partialScope: '目前顯示可進行工作及其直接關係；可展開完整圖。',
        noEdges: '此專案尚未設定任務相依。',
        noVisibleNodes: '目前的篩選條件或類別設定沒有可顯示的任務。',
        claimable: '可認領',
        legendLabel: '相依圖圖例',
        legendWaiting: '等待前置',
        legendLongest: '最長鏈',
        detailTaskLabel: '任務 #{id}',
        closeDetail: '關閉任務詳情',
        loadingDetail: '正在載入任務詳情',
        description: '說明',
        noDescription: '沒有說明',
        currentBlocker: '目前阻塞',
        blockedBy: '回報者',
        blockedAt: '回報時間',
        duration: '持續時間',
        blockingTasks: '造成阻塞的任務',
        prerequisites: '前置任務',
        none: '無',
        downstreamTasks: '下游任務',
        completionEvidence: '完成證據',
        lastCompletionEvidence: '最近一次完成證據',
        completedBy: 'COMPLETED BY',
        completedAt: 'COMPLETED AT',
        changedFiles: 'CHANGED FILES',
        commitOrPr: 'COMMIT / PR',
        fullHistory: '完整歷史',
        noHistory: '沒有歷史紀錄',
        createdAs: '建立為 {status}',
        assignee: '負責人',
        claimed: '認領時間',
        updated: '最後更新',
        sort: '排序',
        emptyValue: '—',
      },
      blockerReason: {
        DEPENDENCY: '等待任務',
        USER_INPUT: '等待使用者',
        TECHNICAL: '技術問題',
        EXTERNAL: '外部因素',
        OTHER: '其他原因',
        unknown: '未分類',
      },
      duration: {
        lessThanMinute: '不到 1 分鐘',
        minutes: '{n} 分鐘',
        hoursMinutes: '{h} 小時 {m} 分鐘',
        daysHours: '{d} 天 {h} 小時',
      },
    },
    'en': {
      git: {
        title: 'Git changes',
        loading: 'Loading Git history…',
        loadFailed: 'Git history could not be loaded. Try again shortly.',
        unsupported: 'Git changes require a Java board with local Git enabled. Cloud boards cannot read local repositories.',
        legacyRef: 'Historical completion reference',
        legacyRefs: 'Historical completion references ({count})',
        noRepositories: 'This task has no linked local Git repositories.',
        repository: 'Repository',
        repositoryMissing: 'This repository is missing. It may have moved, been deleted, or its volume may be offline.',
        repositoryDenied: 'This repository is outside the server’s authorized paths.',
        repositoryUnsafe: 'This repository did not pass local read checks.',
        repositoryUnavailable: 'This repository is currently unavailable.',
        source: 'Source',
        sources: { COMMIT: 'Single commit', STAGED: 'Staged', WORKING: 'Working tree (unstaged)' },
        commitHistory: 'Commit history ({count})',
        sha: 'Commit SHA',
        author: 'Author',
        authoredAt: 'Author date',
        branch: 'Branch',
        taskBranch: 'Task branch',
        branchMissing: 'Branch is missing',
        worktree: 'Worktree',
        currentWorktree: '{label} (registered checkout)',
        worktreeUnavailable: 'This worktree is unavailable.',
        detached: 'Detached HEAD',
        noWorktrees: 'No worktrees are available to read.',
        noCommits: 'This task has no commit references in this repository.',
        unverified: 'This commit is unverified in the local repository. Its diff is unavailable.',
        unverifiedOption: '{label} (unverified)',
        unavailableOption: '{label} (unavailable)',
        loadingDiff: 'Loading Git changes…',
        diffFailed: 'This diff could not be loaded. Refresh or select another version.',
        busy: 'Git is temporarily unable to read this diff. Try refreshing shortly.',
        refreshDiff: 'Refresh',
        changedFiles: 'Changed files ({count})',
        noChanges: 'This source has no changes to tracked files.',
        change: { added: 'Added', deleted: 'Deleted', renamed: 'Renamed', copied: 'Copied', modified: 'Modified', typeChanged: 'Type changed' },
        binary: 'Binary',
        binaryNoPatch: 'Text diff is unavailable for this binary file.',
        noPatch: 'There are no displayable text changes for this file.',
        additions: '{count} lines added',
        deletions: '{count} lines deleted',
        layout: 'Diff layout',
        unified: 'Unified',
        split: 'Side by side',
        before: 'Before',
        after: 'After',
        visibleLines: 'Showing {shown} of {total} lines',
        moreLines: 'Show more',
        truncated: 'Changes exceeded the local read limit. Only the available portion is shown.',
        untracked: 'Untracked files ({count})',
        untrackedNamesOnly: 'Untracked files are listed by name. Their contents are kept private.',
      },
      knowledge: {
        title: 'Knowledge', query: 'Search approved knowledge', placeholder: 'Keyword or tag', search: 'Search',
        loading: 'Loading knowledge…', noMatches: 'No matching entries. Try a different keyword.', empty: 'This project has no approved knowledge yet.',
        results: 'Showing {count} approved entries (up to 30)', by: 'Created by {name}', sourceTask: 'Source task #{id}', commit: 'Commit {ref}',
        kind: { DECISION: 'Technical decision', CONVENTION: 'Development convention', PITFALL: 'Pitfall', TROUBLESHOOTING: 'Troubleshooting' },
      },
      app: {
        title: 'AI PROJECT BOARD',
      },
      conn: {
        connected: 'Connected',
        reconnecting: 'Reconnecting',
        polling: 'Live connection lost, refreshing periodically',
      },
      notify: {
        blocked: 'BLOCKED alerts: blocked',
        on: 'BLOCKED alerts: on',
        off: 'BLOCKED alerts: off',
        hintBlocked: 'Notifications for this site are blocked by your browser. Allow them from the site settings next to the address bar, then try again.',
        hintOn: 'Sends a desktop notification when a task turns BLOCKED. Skipped while this window is in the foreground (you can already see it on screen).',
        hintOff: 'Turn on to get a desktop notification when a task turns BLOCKED, so you do not have to watch the board.',
        titleWithTask: 'BLOCKED: {title}',
        titleWithId: 'BLOCKED: Task #{id}',
        bodyWithProject: '{project}  Task #{id}',
        bodyWithProjectId: 'Project #{projectId}  Task #{id}',
        unavailable: 'Could not send desktop notification',
      },
      lang: {
        label: 'Language',
        'zh-TW': '中文',
        'en': 'English',
      },
      relTime: {
        justNow: 'just now',
        secondsAgo: '{n}s ago',
        minutesAgo: '{n}m ago',
        hoursAgo: '{n}h ago',
        daysAgo: '{n}d ago',
      },
      error: {
        apiError: 'API error {status}: {url}',
        apiTimeout: 'The board took too long to respond. Please try again.',
      },
      projectStatus: {
        ACTIVE: 'Active',
        ARCHIVED: 'Archived',
        ALL: 'All',
      },
      taskStatus: {
        TODO: 'To do',
        IN_PROGRESS: 'In progress',
        BLOCKED: 'Blocked',
        DONE: 'Done',
      },
      levelOne: {
        overview: 'Project overview',
        activeSummary: 'Active project statistics',
        activeProjects: 'Active projects',
        inProgressTasks: 'Tasks in progress',
        blockedProjects: 'Projects with blockers',
        completedTasks: 'Tasks completed',
        projects: 'Projects',
        resultCount: '{count} projects',
        loadingProjects: 'Loading projects…',
        completedCount: '{done} / {total} complete',
        filterLabel: 'Project filters',
        queryLabel: 'Project name prefix',
        queryPlaceholder: 'Type a project name',
        statusLabel: 'Status',
        statusGroupLabel: 'Project status',
        blockedOnly: 'With blockers only',
        sortLabel: 'Sort',
        sortUpdatedDesc: 'Recently updated',
        sortName: 'Name',
        sortProgress: 'Progress',
        clearFilters: 'Clear filters',
        onboardingLabel: 'Get started',
        onboardingTitle: 'The board is empty',
        onboardingLead: 'That is expected: projects and tasks can only be written through MCP tools by an AI agent — every REST endpoint here is read-only, so there is no seed data. Follow the three steps below to see the first card.',
        step1Title: 'Confirm the board is connected',
        step1Hint: 'Point the Claude Code or Codex MCP endpoint at:',
        copy: 'Copy',
        copied: 'Copied',
        copyManually: 'Copy manually',
        step2Title: 'Ask the agent to create a project',
        step2Hint: 'Say "create a project named <name>" in chat; the agent will call create_project.',
        step3Title: 'Ask the agent to break down tasks',
        step3Hint: 'Then say "split this project into a few task cards"; the agent will call create_tasks.',
        onboardingFoot: 'This page updates live once created — no need to refresh.',
        noMatch: 'No projects match the current filters.',
        blockedBadge: 'Has blockers',
      },
      levelTwo: {
        verificationByAssignee: 'Verification results reported by the assignee.',
        projectProgress: 'Project progress',
        statusNavigation: 'Switch task status',
        matchCount: 'Showing {count} of {total} tasks',
        noMatchingTasks: 'No tasks match the filters.',
        noMatchingInLane: 'No matching tasks in this status.',
        emptyLane: 'No tasks yet',
        otherBlocked: 'Other projects with blockers',
        loadingBoard: 'Loading board…',
        back: '← Overview',
        archivedReadOnly: 'Archived · Read-only',
        viewSwitchLabel: 'Project view mode',
        viewKanban: 'Kanban',
        viewDependencies: 'Dependency graph',
        noTasks: 'This project has no tasks yet.',
        filterLabel: 'Task filters',
        taskQueryLabel: 'Search tasks',
        taskQueryPlaceholder: 'Search by title or task ID',
        categoryLabel: 'Category',
        allCategories: 'All categories',
        advancedTrigger: 'Advanced filters',
        clearFilters: 'Clear filters',
        advancedFilterLabel: 'Advanced task filters',
        assigneeLabel: 'Assignee',
        allAssignees: 'All assignees',
        unassigned: 'Unassigned',
        waitingOnly: 'Waiting on prerequisites',
        claimableOnly: 'Claimable',
        claimableHelp: 'Based on status and prerequisites. Project rules also apply when claiming.',
        viewTaskAria: 'View task #{id}: {title}',
        waitingHint: 'Cannot be claimed until prerequisites are satisfied',
        waitingFor: 'Waiting on {ids}',
        dependencyViewLabel: 'Task dependency graph',
        dependencyTitle: 'Dependencies',
        dependencyLead: 'Arrows point from prerequisite tasks to downstream tasks.',
        expandFull: 'Expand full graph ({count})',
        collapsePartial: 'Show local view',
        loadingGraph: 'Loading dependency graph…',
        reload: 'Reload',
        categoryFilterLabel: 'Show or hide by category',
        showAllCategories: 'Show all',
        longestChain: 'Longest dependency chain: {chain}',
        partialScope: 'Showing actionable work and its direct relations; you can expand the full graph.',
        noEdges: 'This project has no task dependencies.',
        noVisibleNodes: 'No tasks match the current filters or category settings.',
        claimable: 'Claimable',
        legendLabel: 'Dependency graph legend',
        legendWaiting: 'Waiting on prerequisites',
        legendLongest: 'Longest chain',
        detailTaskLabel: 'TASK #{id}',
        closeDetail: 'Close task detail',
        loadingDetail: 'Loading task detail',
        description: 'Description',
        noDescription: 'No description',
        currentBlocker: 'Current blocker',
        blockedBy: 'Blocked by',
        blockedAt: 'Blocked at',
        duration: 'Duration',
        blockingTasks: 'Blocking tasks',
        prerequisites: 'Prerequisites',
        none: 'None',
        downstreamTasks: 'Downstream tasks',
        completionEvidence: 'Completion evidence',
        lastCompletionEvidence: 'Latest completion evidence',
        completedBy: 'COMPLETED BY',
        completedAt: 'COMPLETED AT',
        changedFiles: 'CHANGED FILES',
        commitOrPr: 'COMMIT / PR',
        fullHistory: 'Full history',
        noHistory: 'No history yet',
        createdAs: 'Created as {status}',
        assignee: 'ASSIGNEE',
        claimed: 'CLAIMED',
        updated: 'UPDATED',
        sort: 'SORT',
        emptyValue: '—',
      },
      blockerReason: {
        DEPENDENCY: 'Waiting on task',
        USER_INPUT: 'Waiting on user',
        TECHNICAL: 'Technical issue',
        EXTERNAL: 'External factor',
        OTHER: 'Other reason',
        unknown: 'Uncategorized',
      },
      duration: {
        lessThanMinute: 'less than 1 minute',
        minutes: '{n} min',
        hoursMinutes: '{h}h {m}m',
        daysHours: '{d}d {h}h',
      },
    },
  };

  function detectLocale() {
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored && SUPPORTED_LOCALES.includes(stored)) return stored;
    } catch (e) {
      // localStorage 不可用（例如部分隱私模式）時忽略，改看瀏覽器語言。
    }

    const candidates = (navigator.languages && navigator.languages.length)
      ? navigator.languages
      : [navigator.language].filter(Boolean);

    for (const raw of candidates) {
      if (!raw) continue;
      const lower = raw.toLowerCase();
      if (lower.startsWith('zh')) {
        // zh-TW / zh-Hant(-*) 視為支援的正體中文；zh-CN、zh-Hans、zh 等其他
        // 中文變體不強行對應，落回 DEFAULT_LOCALE（zh-TW），這本來就是預設值。
        if (lower.includes('tw') || lower.includes('hant')) return 'zh-TW';
        return DEFAULT_LOCALE;
      }
      if (lower.startsWith('en')) return 'en';
    }
    return DEFAULT_LOCALE;
  }

  function persistLocale(locale) {
    try {
      window.localStorage.setItem(STORAGE_KEY, locale);
    } catch (e) {
      // 存不起來只影響下次是否記得住，不阻斷本次切換。
    }
  }

  function applyHtmlLang(locale) {
    document.documentElement.setAttribute('lang', HTML_LANG[locale] || locale);
  }

  function resolvePath(dict, key) {
    return key.split('.').reduce((acc, part) => (acc && typeof acc === 'object') ? acc[part] : undefined, dict);
  }

  function interpolate(template, params) {
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
  }

  const state = Vue.reactive({ locale: detectLocale() });
  applyHtmlLang(state.locale);

  function t(key, params) {
    const dict = dictionaries[state.locale] || dictionaries[DEFAULT_LOCALE];
    let value = resolvePath(dict, key);
    if (value === undefined) {
      // fallback 到預設語言，避免單一語言漏翻直接開天窗。
      value = resolvePath(dictionaries[DEFAULT_LOCALE], key);
    }
    if (value === undefined) {
      console.warn(`[i18n] missing key: ${key}`);
      return `⚠${key}`;
    }
    return typeof value === 'string' ? interpolate(value, params) : value;
  }

  function setLocale(locale) {
    if (!SUPPORTED_LOCALES.includes(locale) || locale === state.locale) return;
    state.locale = locale;
    persistLocale(locale);
    applyHtmlLang(locale);
  }

  window.__i18n = {
    t,
    setLocale,
    state,
    SUPPORTED_LOCALES,
    dictionaries,
  };
})();

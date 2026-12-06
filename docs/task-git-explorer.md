# 任務 Git Explorer

在 Java 本機看板開啟任務詳情，展開「Git 異動」，即可檢視已關聯的儲存庫和實際程式碼差異。看板只讀取本機資料，可在離線環境使用。

## 資料庫升級

Java 會依 Flyway 編號套用資料表變更。整合版保留 main 的
`V16__project_knowledge.sql`，並以 `V17__task_git_explorer.sql` 建立 Git 關聯。
若有資料庫已套用試作版的 Git Explorer `V16`，應另外用副本評估遷移。見[版本與路線圖](roadmap.md)。

## 啟用與登錄

1. 在啟動 Java 看板的環境設定 `BOARD_GIT_REPOSITORIES`。值是 JSON 物件，key 是儲存庫代號，value 是該工作目錄的絕對實體路徑。每個可讀的 linked worktree 也要逐一列在設定中。
2. 使用本機 Git 2.31 以上。預設從伺服器的 `PATH` 找到 `git`，也可由伺服器操作者透過 `BOARD_GIT_EXECUTABLE` 指定信任的執行檔。
3. 由持有本機管理 Bearer 憑證的呼叫端登錄儲存庫並建立任務關聯。MCP 呼叫使用設定代號，REST 和 UI 使用登錄回傳的數字 ID。

macOS／Linux 的設定範例：

```sh
export BOARD_GIT_REPOSITORIES='{"app":"/work/app","app-review":"/work/app-review"}'
```

PowerShell 的設定範例：

```powershell
$env:BOARD_GIT_REPOSITORIES = '{"app":"C:\\work\\app","app-review":"C:\\work\\app-review"}'
```

請使用作業系統解析後的完整路徑。相對路徑、含 `..` 的路徑、磁碟根目錄，以及路徑與實體目錄不符的別名會被拒絕。同一 Project 可以登錄多個儲存庫。若原實體目錄已搬移，畫面會顯示該項目不可用。要改用新位置，加入新的設定代號，再用新代號重新登錄與關聯。

## MCP 使用方式

| 工具 | 參數與動作 |
| --- | --- |
| `register_local_git_repository` | `projectId`、`repositoryKey`、`name`。驗證預先授權的儲存庫並回傳 `id`。需要管理 Bearer 憑證。 |
| `list_local_git_repositories` | `projectId`。讀取登錄項目與可用狀態，回應省略檔案系統路徑。 |
| `link_task_git_repository` | `taskId`、`repositoryId`，以及選用的 `branch`、`worktreeId`。連結同專案的儲存庫，也可設定任務分支與預設工作樹。需要管理 Bearer 憑證。 |
| `link_task_git_commit` | `taskId`、`repositoryId`、`sha`，以及選用的 `branch`、`worktreeId`。每次連結一個完整 commit SHA，重送同一關聯不會多建一筆。需要管理 Bearer 憑證。 |
| `get_task_git_references` | `taskId`。讀取關聯、工作樹、本機查到的版本資訊與目前的驗證狀態。 |

例如先登錄 `{ "projectId": 4, "repositoryKey": "app", "name": "應用程式" }`，取得 `id: 7` 後，用 `{ "taskId": 128, "repositoryId": 7 }` 建立關聯。重複呼叫 commit 關聯工具即可為同一任務附上多個 SHA。同一 SHA 也可以關聯多張任務。

Worker 繼續透過原本的 claim token 與 `report_implementation`、`complete_task` 回報。Git Explorer 直接讀取既有證據的 `commitRef`。完整 SHA 會到已連結的儲存庫確認 commit 是否存在，找不到則標為未驗證。較舊的短 SHA 或分支等文字參照仍可查看。這裡的驗證只表示該 commit 存在於本機。任務結案條件以實際執行的版本為準。

## 看板與 REST

選擇任務的儲存庫及來源：

- **已提交**顯示單次 commit。一般 commit 與其第一個 parent 比較，合併 commit 也以第一個 parent 為基準。根 commit 與空樹比較。
- **已暫存**顯示工作樹的 index 相對於 HEAD 的差異。
- **工作樹**顯示工作目錄相對於 index 的已追蹤修改，並另外列出未追蹤檔名。

選擇檔案即可檢視 Unified 或左右並排差異。清單顯示新增、刪除與重新命名等狀態，以及可取得的行數。二進位檔案與大型差異會顯示對應提示。

| 唯讀端點 | 參數與回應 |
| --- | --- |
| `GET /api/tasks/{taskId}/git` | 傳回儲存庫狀態、關聯版本、工作樹代號與既有證據參照。 |
| `GET /api/tasks/{taskId}/git/diff` | 必填 `repositoryId` 與 `source=COMMIT\|STAGED\|WORKING`。Commit 來源需對應到任務的完整 `sha`。其他來源可指定 `worktreeId`，省略時優先使用任務的預設工作樹，其次是登錄的工作目錄。回傳 `files`、`truncated` 與 `untracked`。 |

## 本機讀取範圍

- Git Explorer 以固定參數呼叫 Git。單次命令設有 5 秒讀取時間與 512 KiB 輸出上限，大 patch 會顯示截斷。請求整體上限為 9 秒。超過 1 MiB 的檔案可能被 Git 當作二進位檔。未追蹤檔案只列名稱，最多 500 筆。[Git 大型檔案設定](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corebigFileThreshold)
- 支援使用 files refs 的一般工作目錄與已逐一授權的 linked worktree。Git Explorer 會略過 submodule。要查看該專案內容，可另外登錄有自己 `.git` 目錄的獨立 clone。
- Git 資料只提供給 loopback 看板，回應設定不快取。對本機使用者仍等同開放讀取已授權儲存庫的追蹤內容，包括已追蹤的敏感檔案。請只登錄你願意讓本機看板顯示的儲存庫，並避免代理轉送 Git 路由。
- 設定與資料庫保留絕對路徑。登錄、工作樹與差異資料不提供伺服器檔案系統位置。已追蹤的程式內容、Git commit 訊息與一般使用者填寫的欄位本身可能含路徑或秘密，請依專案慣例管理。
- Workers／D1 沒有到使用者電腦檔案系統的存取。雲端看板會顯示本機 Git 功能不適用，Java 的 cloud mode 也停用這項功能。
- 未來的 GitHub／GitLab 整合可延用專案、任務關聯與完整 SHA 的概念，以及唯讀文件差異的 UI 資料結構。遠端儲存庫識別、授權與讀取方式需由各平台實作。

## 重跑驗收

先在隔離的原始碼副本建置 Java JAR，再從 repo 執行：

```sh
CHROME_BIN='/path/to/chrome' node scripts/task-git-check/browser.mjs --jar /absolute/path/to/isolated.jar
```

需可執行 Java 21、Git、Chrome／Chromium 與 Node.js 22 以上。腳本會在作業系統暫存目錄建立 Git、H2、日誌和 Chrome profile，並啟動自己控制的 loopback 測試程序。它會列出逐項結果，並將 `results.json` 和桌機／手機畫面存到終端機顯示的目錄。

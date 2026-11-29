# 工作專案流程卡範例

將確認後的流程卡放在各工作專案的版本控制，例如 `docs/qa/flows/`。公司專屬行為由公司需求負責人確認，不存進通用角色指引。下方是模板，範例通過不代表任何真實公司系統已驗收。

## 流程卡模板

```yaml
id: user-role-permission
status: DRAFT # CONFIRMED 僅在需求負責人確認後使用
sourceRef: docs/requirements/access-control.md
sourceVersion: <需求檔的 commit 或不可變版本>
flowVersion: <本卡的 commit 或不可變版本>
applicableCodeRef: <完整受測 commit／內容 digest>
owner: <需求負責人>
confirmedBy: <確認紀錄>
confirmedRules:
  - <附需求出處的已確認規則>
assumptions:
  - <代理推測，不能視為需求>
questions:
  - <尚需人類決定的業務問題及受影響條件>
preconditions:
  - <隔離環境、測試資料、必要權限>
steps:
  - 新增使用者
  - 指派角色
  - 設定角色權限
  - 用新帳號登入
  - 執行允許的操作，確認資料儲存、重新整理仍正確及下游可使用
  - 直接送出禁止操作的請求，確認拒絕且資料未變動
cases:
  - <對應需求 ID、正常／錯誤／邊界／權限／失敗情境與具體預期>
evidence:
  - <caseId、runId、實際結果、步驟、環境、版本、artifact URI 及 SHA-256>
```

QA 先自行探索需求、文件、畫面與程式，整理出以上卡片；實作只能作線索。尚未確認的業務問題阻擋對應驗收。截圖輔助說明，必須配合資料與後續行為斷言；錄影不能單獨當正確性證明。變更需求或程式後，重新確認案例與舊證據是否適用。

## 證據接收與授權

`record_acceptance_event(actor, payload, signature)` 接收簽署事件；payload 是原始 JSON，含 `eventId`、`projectId`、`taskId`、`expectedRevision`、`kind`、`body`。讀取使用 `get_acceptance` 或 `GET /api/projects/{id}/tasks/{taskId}/acceptance`。CONTRACT 連結來源版本、受測 codeRef、taskDigest、流程卡、需求與案例；RUN、REVIEW、EXCEPTION、INTEGRATION 分別保留執行、獨立結論、核准例外與整合紀錄。

`BOARD_ACCEPTANCE_AUTHORITIES` 設定可信 actor 的 secret（至少 32 字元）、projectIds、permissions 與 runnerProfiles。金鑰只放獨立受控環境，開發代理不可取得。受控執行器使用預先核准的固定執行方式與隔離資料；看板不直接執行代理提交的 shell。部署前應由人類配置權責不同的簽署者；單純填寫 PASSED、簽一份自述，或附一張截圖都不能提升成可信執行證據。

完整事件、權限與舊任務相容性見 [驗收協定](acceptance-protocol.md)。HMAC 證明設定的簽署身分，不自動證明敘述真實；CI 簽署端需隔離於開發代理與受測程式。

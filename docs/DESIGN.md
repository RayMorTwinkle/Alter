# Web 界面規範

Alter 的網頁和 Mac App 共用 `apps/web`。新增或修改頁面時按這份規範寫，不要逐頁發明樣式。

## 基調

- 像一個普通的好用 App：紙色底、白色卡片、黑字，一個強調色（`--accent` 朱紅）只用於出錯和需要你處理的事。
- 沒有描邊卡片、漸變、陰影堆疊；層次靠底色（`--paper` → `--surface` → `--fill`）和留白。
- 每頁只有一個主按鈕（`.btn.primary`，黑底）。其他動作用 `.btn`（灰底）、`.text-btn`（純文字）或 `.icon-btn`。

## Token

全部定義在 `styles.css` 的 `:root`，深色模式在 `prefers-color-scheme: dark` 裡逐個重定義。組件裡不寫十六進制顏色。

| Token | 用途 |
|---|---|
| `--paper` | 頁面底色；抽屜（Sheet）裡的列表底色 |
| `--surface` | 卡片、列表、抽屜 |
| `--fill` / `--fill-strong` | 輸入框、分段控件、灰按鈕、hover |
| `--ink` / `--ink-2` | 標題 / 正文 |
| `--muted` / `--faint` | 說明 / 次要標註（地址、計數、來源） |
| `--accent` / `--accent-soft` | 出錯、待你處理 |
| `--radius` 12px / `--radius-s` 8px | 卡片 / 控件 |

## 頁面骨架

```tsx
<section className="page wide">
  <header className="page-head"><h1>標題</h1><Lead text={一句話說明} /></header>
  <div className="page-body">
    <Section title="分組" count={n} hint="分組說明" action={<button className="btn">…</button>}>
      <ul className="list">…</ul>
    </Section>
  </div>
</section>
```

- **Lead**：只顯示第一句，其餘收進 ⓘ。所以第一句要能獨立成立，用「；」連接而不是句號斷開短句。
- **Section**（`components/Ui.tsx`）：所有分組都用它。標題 + 可選計數 + 說明 + 右上角動作。不要再手寫 `settings-block` / `h3`。
- 被嵌進 Section 的面板（Adapters、ExtPlugins 等）自己不再渲染標題，標題由外層 Section 給。
- **Tabs**：同一頁內切換視圖（連接頁、供應商的「已選 / 全部」）。徽標只標**出錯**數量，「待配置」不算等你處理。
- **Empty**：空狀態。只有一句話時是安靜的灰字卡片；有說明或動作時是完整卡片，動作放引導按鈕。

## 列表行

`.list > .list-row`，內部固定為：

```
[ItemIcon] [list-main: list-title(b + small) / list-meta] [list-trail: 控件、row-actions]
```

- `list-title small` 放歸屬信息（在哪台機器、哪個供應商、地址）。
- `list-meta` 一行摘要，多項用 ` · ` 連接；出錯時加 `.alert`。
- 整行可點（打開抽屜）時用 `<button className="list-row">` + 右側 `CaretRight.row-caret`。
- 刪除、上移下移等次要動作放 `.row-actions` 裡的 `.icon-btn`。
- 開關一律用 `Switch`，設置項一律用 `SettingRow`。
- `ItemIcon` 狀態：`on` 正常可用、`off` 關閉或未配置、`alert` 出錯。

## 抽屜（Sheet）

詳情和表單放右側抽屜，不在列表裡就地展開大塊表單。例：模型頁點供應商打開供應商抽屜，「添加模型」打開選擇器抽屜。抽屜裡同樣用 Section 分組。

## 控件

- 原生 `select`、checkbox、`input[type=search]`、`details` 已在 `styles.css` 的 Foundation 段統一外觀，直接用，不要再單獨覆蓋。
- 緊湊下拉（列表行內）加 `className="compact"`。
- 模型 ID、路徑、地址用 `.mono`。

## 文案

- 繁體界面不出現簡體字，反之亦然。所有界面文字分別放在 `strings-hant.ts` 和 `strings-hans.ts`，兩份同時改。
- 後端返回的名稱和說明（插件名、預設說明）在前端按 id 查表翻譯（如 `pluginNames`、`adapters.presets`），查不到才用後端原文。
- 說人話：寫「在哪裡、做什麼、會怎樣」，不寫實現細節；按鈕用動詞（添加、打開、測試連接）。

## 信息架構

| 導航 | 內容 |
|---|---|
| 對話 | 主會話 |
| 任務 | Alter 派的任務、電腦上的會話 |
| 節點 | 設備、文件夾、執行器（harness） |
| 能力 | 插件（內置、外部工具、Alter 寫的插件：開關與詳情）／對話渠道／消息來源／工具（每個工具的描述和參數）／技能 |
| 設置 | 模型／審批與安全／主動提醒／本機／用量／高級（後台運行、調用記錄）／通用 |

一個插件按它註冊的能力出現在能力頁的多個分頁裡（例如飛書同時是對話渠道、消息來源和工具），每個分頁只顯示該能力的摘要；點插件打開詳情抽屜，裡面有狀態開關、提供的能力（點擊跳到對應分頁）、設置和工具清單。

詳情頁（電腦、本機）同樣用 Section 分組，頂部是返回、名稱和狀態膠囊（`.status-pill`），危險操作放在最後一個「移除」分組。列表末尾的「添加…」用 `button.list-row.add-row`。

## 驗收

改完界面後在淺色、深色和 390px 寬度下各截圖看一遍：無重複標題、無簡體混入、無原生控件外觀、空狀態有說明。

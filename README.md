# BPX 裝置中心

戰鬥陀螺轉速器 BPX PRO 與第一代 BPX 的網頁工具：韌體更新、參數設定、TFT 配色與自訂開機畫面。純靜態網站，發布於 <https://printfchins.github.io/BPX-PRO-Web/>。

| 頁面 | 內容 |
| --- | --- |
| `/` | BPX PRO：USB 或藍牙連線、韌體更新、參數與配色設定、自訂開機畫面、直接燒錄 |
| `/bpx/` | 第一代 BPX：USB 燒錄、藍牙 OTA，以及經藍牙或 USB（V2.1.0 起）的參數設定 |
| `/about/` | 關於我（`/support/` 是舊網址，會轉到這裡） |

兩代產品頁使用同一套版面：連線前是產品首頁（連線方式與說明），連線後是裝置工作區，左側為裝置欄，右側為功能分頁（韌體更新、TFT 配色、開機畫面、裝置參數；一代 BPX 沒有配色與開機畫面）。共用的介面程式在 `hub.mjs`，樣式在 `style.css`。

說明書是獨立網站：<https://printfchins.github.io/BPX-PRO-MANUAL/>。

## 瀏覽器

- USB：桌面版 Chrome 或 Edge（Web Serial），Android 版 Chrome（WebUSB）。
- 藍牙：支援 Web Bluetooth 的瀏覽器；iPhone 可用 Bluefy。
- 網站必須以 HTTPS 或 `localhost` 開啟，瀏覽器才會提供 USB 與藍牙。

## 連線規則

- **USB 燒錄**：連上裝置後一律可以燒錄。讀不到或對不上型號、版本時，先顯示警告並請使用者確認，不會擋下燒錄。燒錄檔本身仍要通過型號與校驗檢查，燒錄中途重新連線時也必須是同一台裝置。
- **藍牙連線、OTA 更新、USB 參數設定**：必須先確認裝置型號與韌體版本。
  - 不會回報版本的早期韌體仍可 OTA 更新：PRO 有型號特徵、沒有版本（或內容不是版本號）時當作 V1.0.2；一代 V1.2～V1.4.2 由藍牙名稱辨識；手機快取了新名稱（例如 `BEYBLADE_TOOL01`）時，改由「有設定服務但沒有版本特徵 `c7570005`」辨識（PRO 從 V1.0.0 起都有 `c7570005`）。
  - 版本特徵不存在時，Chrome 回報 `NotFoundError`，Bluefy 只回報一般錯誤，兩者都視為沒有版本。能取得 OTA 服務的特徵清單時直接查表，不探測舊韌體沒有的特徵。

## 開機畫面

BPX PRO V1.1.0 起可以自訂開機畫面。使用者選擇圖片或 GIF，在網頁上調整構圖（填滿／完整顯示、縮放、拖曳、旋轉、翻轉、背景色）與色彩（亮度、對比、飽和度、抖色）。GIF 還能選擇幀範圍、抽幀、速度與播放次數。預覽即是裝置上的 160 × 80 RGB565 畫面，開機時整段最多播放 8 秒。

| 檔案 | 內容 |
| --- | --- |
| `boot-logo-editor.mjs` | 編輯器：載入圖片、互動調整、預覽動畫 |
| `boot-logo.mjs` | 開機畫面檔案的編碼與解碼、色彩轉換、時間軸，以及經藍牙或 USB 寫入的 `BootLogoClient` |
| `gif-decoder.mjs` | GIF 解碼（LZW、透明色、處置方式、交錯） |

檔案格式和傳輸協定與 BPX_PRO_FW 的 `main/brd_boot_logo_format.h`、`main/brd_boot_logo.h` 相同。只用藍牙 OTA 更新到 V1.1.0 的裝置仍是舊分區表，開機畫面只有 64 KB；用 USB 更新或重新燒錄後才有 704 KB。

## 在裝置上預覽

BPX PRO V1.2.0 起，TFT 配色與開機畫面都能先在裝置上預覽，再決定要不要儲存。

- **配色**：按「在裝置上預覽」後，網頁上的調整逐筆暫存到裝置，TFT 立即改用新配色。匯入配色檔時自動開始預覽。按「儲存到裝置」寫入；按「結束裝置預覽」時裝置恢復已儲存的配色，網頁上的調整保留。
- **開機畫面**：按「在裝置上預覽」後，檔案只傳到裝置 RAM 並在 TFT 循環播放，之後每次調整都自動重傳（第一個檔案傳送期間也能調整），直到按「結束裝置預覽」或離開開機畫面設定。傳送偶爾失敗或裝置自行結束預覽時自動重送，連續失敗三次才結束預覽。按「寫入裝置」時，若裝置正在播放完整檔案就直接寫入 Flash，不必再傳一次。檔案大於裝置可預覽的空間時只預覽前面幾幀，寫入時照常上傳完整檔案。
- 預覽期間網頁每 3 秒送一次預覽命令。裝置 15 秒沒收到或連線中斷時，預覽結束並恢復原本的畫面。開機畫面預覽期間裝置暫停測速；配色預覽期間可以量測，但量測中無法修改配色。

| 檔案 | 內容 |
| --- | --- |
| `palette-preview.mjs` | 配色預覽：比對網頁與裝置草稿的差異，只送出變更 |
| `logo-preview.mjs` | 開機畫面預覽：合併連續調整、截斷過大的檔案、預覽後直接寫入 |

## 韌體檔案

每個產品一個資料夾，都放在 `firmware/` 下：

| 資料夾 | 內容 | 來源 |
| --- | --- | --- |
| `firmware/bpx-pro/` | BPX PRO：`usb-manifest.json` 與四個 USB 燒錄檔；其中的應用程式也用於藍牙 OTA | BPX_PRO_FW 的 `node tools/sync_web_firmware.mjs` |
| `firmware/bpx/` | 第一代 BPX：`manifest.json`，以及各版本的 OTA 應用程式與 4 MB USB 映像 | BPX_FW 的建置輸出 |

網站只發布在實機驗證過的版本。

## 本機預覽與測試

```powershell
python -m http.server 8080 --bind 127.0.0.1   # 開啟 http://localhost:8080/
node --test "tests/*.mjs"
```

修改 `.mjs` 後，請同步更新引用它的 `?v=` 標記，讓瀏覽器載入新版。同一個模組在全站只用一個標記。

## 第三方元件

- `vendor/esptool-js-0.7.1.mjs`：Espressif 的 esptool-js（Apache-2.0）。
- `fonts/bpx-ui-tc.woff2`：Adobe Source 系列字型的子集（SIL Open Font License 1.1，全文見 `fonts/OFL.txt`）。

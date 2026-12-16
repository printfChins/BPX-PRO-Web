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

## 開機畫面

BPX PRO V1.1.0 起可以自訂開機畫面。使用者選擇圖片或 GIF，在網頁上調整構圖（填滿／完整顯示、縮放、拖曳、旋轉、翻轉、背景色）與色彩（亮度、對比、飽和度、抖色）。GIF 還能選擇幀範圍、抽幀、速度與播放次數。預覽即是裝置上的 160 × 80 RGB565 畫面，開機時整段最多播放 8 秒。

| 檔案 | 內容 |
| --- | --- |
| `boot-logo-editor.mjs` | 編輯器：載入圖片、互動調整、預覽動畫 |
| `boot-logo.mjs` | 開機畫面檔案的編碼與解碼、色彩轉換、時間軸，以及經藍牙或 USB 寫入的 `BootLogoClient` |
| `gif-decoder.mjs` | GIF 解碼（LZW、透明色、處置方式、交錯） |

檔案格式和傳輸協定與 BPX_PRO_FW 的 `main/brd_boot_logo_format.h`、`main/brd_boot_logo.h` 相同。只用藍牙 OTA 更新到 V1.1.0 的裝置仍是舊分區表，開機畫面只有 64 KB；用 USB 更新或重新燒錄後才有 704 KB。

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

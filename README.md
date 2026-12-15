# BPX 裝置中心

戰鬥陀螺轉速器 BPX PRO 與第一代 BPX 的網頁工具：韌體更新、參數設定與 TFT 配色。純靜態網站，發布於 <https://printfchins.github.io/BPX-PRO-Web/>。

| 頁面 | 內容 |
| --- | --- |
| `/` | BPX PRO：USB 或藍牙連線、韌體更新、參數與配色設定、直接燒錄 |
| `/bpx/` | 第一代 BPX：USB 燒錄、藍牙 OTA 與參數設定 |
| `/about/` | 關於我（`/support/` 是舊網址，會轉到這裡） |

兩代產品頁使用同一套版面：連線前是產品首頁（連線方式與說明），連線後是裝置工作區，左側為裝置欄，右側為功能分頁（韌體更新、TFT 配色、裝置參數）。共用的介面程式在 `hub.mjs`，樣式在 `style.css`。

說明書是獨立網站：<https://printfchins.github.io/BPX-PRO-MANUAL/>。

## 瀏覽器

- USB：桌面版 Chrome 或 Edge（Web Serial），Android 版 Chrome（WebUSB）。
- 藍牙：支援 Web Bluetooth 的瀏覽器；iPhone 可用 Bluefy。
- 網站必須以 HTTPS 或 `localhost` 開啟，瀏覽器才會提供 USB 與藍牙。

## 連線規則

- **USB 燒錄**：連上裝置後一律可以燒錄。讀不到或對不上型號、版本時，先顯示警告並請使用者確認，不會擋下燒錄。燒錄檔本身仍要通過型號與校驗檢查，燒錄中途重新連線時也必須是同一台裝置。
- **藍牙連線、OTA 更新、USB 參數設定**：必須先確認裝置型號與韌體版本。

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

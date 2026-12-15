// 一代 BPX 與 BPX PRO 共用的裝置中心介面：元素查找、狀態訊息、功能分頁與參數欄位。

// 依 id 取得頁面元素，回傳 { id: element }。
export function collectElements(ids) {
  return Object.fromEntries(ids.map(id => [id, document.getElementById(id)]));
}

// 顯示狀態文字，tone 為 info、success、warning 或 error。
export function showMessage(element, text, tone = 'info') {
  element.textContent = text;
  element.dataset.tone = tone;
}

// 功能分頁按鈕以 data-panel 標記分頁名稱，aria-controls 指向對應的內容區塊。
export function panelButtons() {
  return [...document.querySelectorAll('[data-panel]')];
}

// 標示目前分頁並只顯示對應的內容區塊。
export function showPanel(buttons, panel) {
  for (const button of buttons) {
    const selected = button.dataset.panel === panel;
    button.setAttribute('aria-pressed', String(selected));
    document.getElementById(button.getAttribute('aria-controls')).hidden = !selected;
  }
}

// 依參數定義建立一列設定欄位；有 options 時用下拉選單，否則用數字輸入與單位。
export function createSettingField(container, parameter) {
  const row = document.createElement('label');
  row.className = 'setting-row';
  const title = document.createElement('span');
  title.className = 'setting-label';
  title.textContent = parameter.label;
  row.append(title);
  const choices = [];
  let input;
  if (parameter.options) {
    input = document.createElement('select');
    for (const [value, label, minVersion] of parameter.options) {
      choices.push({ option: new Option(label, String(value)), value, minVersion });
    }
    input.append(...choices.map(choice => choice.option));
    row.append(input);
  } else {
    input = document.createElement('input');
    input.type = 'number';
    input.inputMode = 'numeric';
    input.min = parameter.min;
    input.max = parameter.max;
    input.step = parameter.step;
    const control = document.createElement('span');
    control.className = 'setting-control';
    const unit = document.createElement('span');
    unit.className = 'setting-unit';
    unit.textContent = parameter.unit ?? '';
    control.append(input, unit);
    row.append(control);
  }
  input.required = true;
  container.append(row);
  return { row, input, choices };
}

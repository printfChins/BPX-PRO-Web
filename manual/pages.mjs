function field(value, name, limit, required = false) {
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) {
    throw new Error(`請檢查「${name}」欄位，長度上限為 ${limit} 字。`);
  }
  return value.trim();
}

export function readManual(value) {
  if (value?.version !== 1 || !Array.isArray(value.pages) || value.pages.length === 0) {
    throw new Error('請選擇此說明書匯出的分頁 JSON，並保留至少一個分頁。');
  }
  const ids = new Set();
  const pages = value.pages.map((page, index) => {
    if (typeof page?.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(page.id) || ids.has(page.id)) {
      throw new Error(`第 ${index + 1} 個分頁的網址代碼無效或重複。`);
    }
    ids.add(page.id);
    return {
      id: page.id,
      title: field(page.title, `第 ${index + 1} 個分頁名稱`, 36, true),
      heading: field(page.heading, `第 ${index + 1} 個頁面標題`, 80, true),
      summary: field(page.summary, '簡介', 260),
      content: field(page.content, '頁面內容', 18000),
    };
  });
  return { version: 1, firmware: field(value.firmware, '韌體版本', 32, true), pages };
}

export function contentBlocks(content) {
  const blocks = [];
  let current;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      current = undefined;
      continue;
    }
    const preview = /^\[\[preview:([a-z0-9-]+(?:,\s*[a-z0-9-]+)*)\]\]$/.exec(line);
    if (preview) {
      blocks.push({ type: 'preview', ids: preview[1].split(',').map(id => id.trim()) });
      current = undefined;
      continue;
    }
    const heading = /^(#{2,3})\s+(.+)$/.exec(line);
    if (heading) {
      blocks.push({ type: heading[1].length === 2 ? 'h2' : 'h3', text: heading[2] });
      current = undefined;
      continue;
    }
    const list = /^(-|\d+\.)\s+(.+)$/.exec(line);
    if (list) {
      const type = list[1] === '-' ? 'ul' : 'ol';
      if (current?.type !== type) {
        current = { type, items: [] };
        blocks.push(current);
      }
      current.items.push(list[2]);
    } else if (current?.type === 'p') {
      current.text += `\n${line}`;
    } else {
      current = { type: 'p', text: line };
      blocks.push(current);
    }
  }
  return blocks;
}

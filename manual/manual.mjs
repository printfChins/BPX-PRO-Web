import { readManual } from './pages.mjs';
import { element, renderArticle } from './manual-view.mjs';

const byId = id => document.getElementById(id);
const article = byId('article');
const chapterNav = byId('chapter-nav');
const adjacent = byId('adjacent');
const pageMessage = byId('page-message');
const manager = byId('manager');
const editor = byId('editor');
const editPages = byId('edit-pages');
const editorStatus = byId('editor-status');
const fields = Object.fromEntries(['title', 'heading', 'summary', 'content'].map(key => [key, byId(`edit-${key}`)]));
const dataUrl = new URL('./pages.json', import.meta.url);
const storageKey = `bpx-pro-manual:${new URL('./', dataUrl).pathname}`;
const localPreview = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const contentAnchor = '#manual.content';

let published;
let manual;
let activeId;
let editing;

function chapterLink(page, className) {
  const link = element('a', className, page.title);
  link.href = `#${page.id}`;
  return link;
}

function render(focus = false) {
  const requested = location.hash === contentAnchor ? activeId : location.hash.slice(1);
  const pages = manual.pages;
  const page = pages.find(item => item.id === requested) ?? pages[0];
  activeId = page.id;
  if (requested && requested !== page.id && location.hash !== contentAnchor) {
    history.replaceState(null, '', `#${page.id}`);
  }
  document.title = `${page.heading}｜BPX PRO 操作說明書`;
  chapterNav.replaceChildren(...pages.map(item => {
    const link = chapterLink(item, 'chapter-link');
    if (item.id === activeId) link.setAttribute('aria-current', 'page');
    return link;
  }));
  if (focus) chapterNav.querySelector('[aria-current="page"]').scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const index = pages.indexOf(page);
  adjacent.replaceChildren();
  for (const [item, label, side] of [[pages[index - 1], '上一頁', 'previous'], [pages[index + 1], '下一頁', 'next']]) {
    if (!item) continue;
    const link = chapterLink(item, `adjacent-link ${side}`);
    link.prepend(element('span', '', label));
    adjacent.append(link);
  }
  adjacent.hidden = adjacent.childElementCount === 0;
  const version = byId('firmware-version');
  version.textContent = `韌體 ${published.firmware}`;
  version.hidden = false;
  const heading = renderArticle(article, page);
  article.hidden = false;
  if (focus) {
    heading.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
}

function reportEdit(message, error = false) {
  editorStatus.textContent = message;
  editorStatus.dataset.error = String(error);
}

function draftPage() {
  return editing.data.pages.find(page => page.id === editing.id);
}

function renderEditor() {
  const pages = editing.data.pages;
  editPages.replaceChildren(...pages.map(page => {
    const button = element('button', 'edit-page', page.title.trim() || '未命名分頁');
    button.type = 'button';
    button.dataset.id = page.id;
    button.setAttribute('aria-pressed', String(page.id === editing.id));
    return button;
  }));
  const page = draftPage();
  const index = pages.indexOf(page);
  for (const [key, input] of Object.entries(fields)) input.value = page[key];
  byId('move-up').disabled = index === 0;
  byId('move-down').disabled = index === pages.length - 1;
  byId('remove-page').disabled = pages.length < 2;
}

function changed(message = '有尚未儲存的變更。') {
  editing.dirty = true;
  reportEdit(message);
}

function openEditor() {
  if (!localPreview) return;
  editing = { data: structuredClone(manual), id: activeId, dirty: false };
  renderEditor();
  reportEdit('');
  byId('import-pages').disabled = false;
  manager.showModal();
}

function closeEditor() {
  if (editing.dirty && !window.confirm('要捨棄尚未儲存的分頁變更嗎？')) return;
  manager.close();
  editing = undefined;
}

byId('manage').addEventListener('click', openEditor);
byId('close-manager').addEventListener('click', closeEditor);
manager.addEventListener('cancel', event => {
  event.preventDefault();
  closeEditor();
});

editPages.addEventListener('click', event => {
  const button = event.target.closest('button[data-id]');
  if (!button || button.dataset.id === editing.id) return;
  editing.id = button.dataset.id;
  renderEditor();
  editPages.querySelector('[aria-pressed="true"]').focus();
});

for (const [key, input] of Object.entries(fields)) {
  input.addEventListener('input', () => {
    draftPage()[key] = input.value;
    if (key === 'title') {
      editPages.querySelector('[aria-pressed="true"]').textContent = input.value.trim() || '未命名分頁';
    }
    changed();
  });
}

byId('add-page').addEventListener('click', () => {
  const pages = editing.data.pages;
  const ids = new Set(pages.map(page => page.id));
  let number = 1;
  while (ids.has(`custom-${number}`)) number++;
  const id = `custom-${number}`;
  pages.push({ id, title: '新分頁', heading: '新分頁', summary: '', content: '' });
  editing.id = id;
  changed();
  renderEditor();
  fields.title.select();
});

function movePage(direction) {
  const pages = editing.data.pages;
  const before = pages.indexOf(draftPage());
  const after = before + direction;
  if (after < 0 || after >= pages.length) return;
  const [page] = pages.splice(before, 1);
  pages.splice(after, 0, page);
  changed();
  renderEditor();
}

byId('move-up').addEventListener('click', () => movePage(-1));
byId('move-down').addEventListener('click', () => movePage(1));
byId('remove-page').addEventListener('click', () => {
  const pages = editing.data.pages;
  if (pages.length < 2) return;
  const index = pages.indexOf(draftPage());
  pages.splice(index, 1);
  editing.id = pages[Math.min(index, pages.length - 1)].id;
  changed('已從草稿移除這個分頁。儲存變更後套用。');
  renderEditor();
});

editor.addEventListener('submit', event => {
  event.preventDefault();
  try {
    manual = readManual(editing.data);
  } catch (error) {
    reportEdit(error.message, true);
    return;
  }
  editing.data = structuredClone(manual);
  editing.dirty = false;
  render();
  renderEditor();
  try {
    localStorage.setItem(storageKey, JSON.stringify(manual));
    pageMessage.hidden = true;
    reportEdit('已儲存到這個瀏覽器。');
  } catch {
    reportEdit('已在本次開啟期間套用。瀏覽器儲存空間無法使用，請匯出 JSON 留存。', true);
  }
});

const pagesFile = byId('pages-file');
const importButton = byId('import-pages');
importButton.addEventListener('click', () => pagesFile.click());
pagesFile.addEventListener('change', async () => {
  const [file] = pagesFile.files;
  pagesFile.value = '';
  if (!file) return;
  const session = editing;
  importButton.disabled = true;
  try {
    const text = (await file.text()).replace(/^\uFEFF/, '');
    const data = readManual(JSON.parse(text));
    if (editing !== session) return;
    editing.data = data;
    editing.id = data.pages[0].id;
    changed('已載入匯入內容。檢查後可儲存變更。');
    renderEditor();
  } catch (error) {
    if (editing === session) reportEdit(`匯入失敗。${error instanceof SyntaxError ? 'JSON 格式有誤。' : error.message}`, true);
  } finally {
    if (editing === session) importButton.disabled = false;
  }
});

byId('export-pages').addEventListener('click', () => {
  try {
    const data = readManual(editing.data);
    const url = URL.createObjectURL(new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json' }));
    const link = element('a');
    link.href = url;
    link.download = 'pages.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    reportEdit('已匯出 pages.json。可用此檔案更新發布內容。');
  } catch (error) {
    reportEdit(error.message, true);
  }
});

byId('restore-pages').addEventListener('click', () => {
  editing.data = structuredClone(published);
  editing.id = editing.data.pages[0].id;
  changed('已載入網站的發布版。儲存變更後套用。');
  renderEditor();
});

window.addEventListener('hashchange', () => {
  if (manual && location.hash !== contentAnchor) render(true);
});

async function load() {
  try {
    const response = await fetch(dataUrl, { cache: 'no-cache' });
    if (!response.ok) throw new Error('說明書資料下載失敗。');
    published = readManual(await response.json());
    manual = published;
    pageMessage.hidden = true;
    if (localPreview) {
      try {
        const saved = localStorage.getItem(storageKey);
        if (saved) manual = readManual(JSON.parse(saved));
      } catch {
        pageMessage.textContent = '目前顯示網站發布版，本機分頁資料無法讀取。';
        pageMessage.hidden = false;
      }
    }
    render();
    if (localPreview) {
      const manage = byId('manage');
      manage.disabled = false;
      manage.hidden = false;
    }
  } catch {
    pageMessage.textContent = '說明書載入失敗。請透過 GitHub Pages 或本機 HTTP 網址開啟。';
    pageMessage.hidden = false;
  }
}

load();

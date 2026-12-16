import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// getElementById 只會拿到第一個同名元素；重複的 id 會讓按鈕綁到別的元素上。
for (const page of ['index.html', 'bpx/index.html']) {
  test(`${page} gives every element its own id`, () => {
    const html = readFileSync(new URL(`../${page}`, import.meta.url), 'utf8');
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
    const repeated = ids.filter((id, index) => ids.indexOf(id) !== index);
    assert.deepEqual(repeated, []);
  });
}

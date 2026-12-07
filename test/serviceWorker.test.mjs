// test/serviceWorker.test.mjs — sw.js's APP_SHELL (dev/IMPROVEMENT_BACKLOG.md C.4).
//
// The offline copy is only as complete as that hand-kept list: a module left
// off it is a page that fails to start offline, and a stale entry makes the
// service worker's install fail outright (cache.addAll rejects on a 404).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, access } from 'node:fs/promises';

import { repoPath } from './helpers/env.mjs';

const swText = await readFile(repoPath('sw.js'), 'utf8');
const appShell = JSON.parse(swText.match(/const APP_SHELL = (\[[\s\S]*?\]);/)[1].replaceAll("'", '"').replace(/,\s*\]/, ']'));

test('APP_SHELL lists every file the page loads', async () => {
  const shipped = ['index.html', 'manifest.webmanifest', 'icon.svg', 'css/main.css'];
  for (const dir of ['js/core', 'js/ui', 'themes', 'export-profiles']) {
    for (const name of await readdir(repoPath(dir))) if (/\.(js|json)$/.test(name)) shipped.push(`${dir}/${name}`);
  }
  const missing = shipped.filter((f) => !appShell.includes(f));
  assert.deepEqual(missing, [], 'add these to sw.js APP_SHELL');
});

test('every APP_SHELL entry exists', async () => {
  for (const entry of appShell.filter((e) => e !== './')) {
    await assert.doesNotReject(access(repoPath(entry)), `${entry} is in APP_SHELL but not in the repo`);
  }
});

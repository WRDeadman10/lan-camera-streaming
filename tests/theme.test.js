import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { Houses, WizardTexts } from '../src/public/js/theme-texts.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '../src/public');
const readPublic = (file) => fs.readFileSync(path.join(publicDir, file), 'utf8');
const bootScript = readPublic('js/theme-boot.js');
const Pages = ['index.html', 'sender.html', 'viewer.html', 'admin.html'];
const Themes = [...Object.keys(Houses), 'classic'];

let moduleCount = 0;

/** Opens a page the way a browser with this stored theme does. */
async function openPage(page, storedTheme) {
  const { window } = new JSDOM(readPublic(page), { url: 'http://localhost:3000/' });
  if (storedTheme) {
    window.localStorage.setItem('lancam_theme', storedTheme);
  }
  global.window = window;
  global.document = window.document;
  global.localStorage = window.localStorage;
  new Function('document', 'localStorage', 'setTimeout', bootScript)(window.document, window.localStorage, () => {});
  moduleCount += 1;
  const theme = await import(`../src/public/js/theme.js?page=${moduleCount}`);
  return { window, document: window.document, theme };
}

const visibleText = (document) => {
  const body = document.body.cloneNode(true);
  body.querySelectorAll('script, .theme-picker').forEach((element) => element.remove());
  return body.textContent.replace(/\s+/g, ' ');
};

test('Classic shows the pages with their normal wording and icon', async () => {
  for (const page of Pages) {
    const untouched = new JSDOM(readPublic(page)).window.document;
    const { document } = await openPage(page, 'classic');
    assert.equal(visibleText(document), visibleText(untouched), page);
    assert.match(document.querySelector('.brand-logo').src, /icon-classic\.svg$/);
    assert.equal(document.documentElement.dataset.theme, 'classic');
  }
});

test('every house has its own words on every page and shows no placeholder', async () => {
  for (const [id, house] of Object.entries(Houses)) {
    for (const page of Pages) {
      const { document } = await openPage(page, id);
      const text = visibleText(document);
      assert.ok(text.includes(house.terms.brand), `${id} ${page}`);
      assert.doesNotMatch(document.documentElement.outerHTML.replace(/<script[\s\S]*?<\/script>/g, ''), /\{(brand|sender|viewer|room|Room|start|\d)\}/, `${id} ${page}`);
      assert.equal(document.documentElement.classList.contains('theme-pending'), false);
    }
    const { document } = await openPage('sender.html', id);
    assert.equal(document.getElementById('btnStart').textContent, house.terms.start);
    assert.equal(document.querySelector('label[for="roomId"]').textContent, `${house.terms.Room} ID`);
  }
});

test('a missing or unknown stored theme gives Slytherin', async () => {
  for (const stored of ['', 'durmstrang']) {
    const { theme } = await openPage('index.html', stored);
    assert.equal(theme.getTheme(), 'slytherin');
  }
});

test('values are filled in once and never read as placeholders', async () => {
  const { theme } = await openPage('index.html', 'gryffindor');
  assert.equal(theme.themeText('You are in room "{0}".', 'a{room}{1}'), 'You are in the common room "a{room}{1}".');
  assert.equal(theme.themeText('A text without an entry {0}', 5), 'A text without an entry 5');
  const classic = await openPage('index.html', 'classic');
  assert.equal(classic.theme.themeText('Live ({0} viewer{1})', 2, 's'), 'Live (2 viewers)');
  assert.equal(classic.theme.getThemeNicknames(), null);
});

test('the picker lists every theme and stores the choice', async () => {
  const { document, window } = await openPage('index.html', 'ravenclaw');
  const picker = document.getElementById('themePicker');
  assert.deepEqual(Array.from(picker.options, (option) => option.value), Themes);
  assert.equal(picker.value, 'ravenclaw');
  picker.value = 'hufflepuff';
  picker.dispatchEvent(new window.Event('change')); // jsdom does not reload pages
  assert.equal(window.localStorage.getItem('lancam_theme'), 'hufflepuff');
});

test('during a stream the change of the theme asks first', async () => {
  const { document, window } = await openPage('sender.html', 'classic');
  document.getElementById('appWorkspace').classList.add('streaming-active');
  window.confirm = () => false;
  const picker = document.getElementById('themePicker');
  picker.value = 'slytherin';
  picker.dispatchEvent(new window.Event('change'));
  assert.equal(picker.value, 'classic');
  assert.equal(window.localStorage.getItem('lancam_theme'), 'classic');
});

test('every entry of the wording belongs to a text of the app, and every house replaces the same texts', () => {
  const scripts = fs.readdirSync(path.join(publicDir, 'js')).filter((file) => !file.startsWith('theme-')).map((file) => readPublic(`js/${file}`).replace(/\\'/g, "'"));
  const source = [...scripts, ...Pages.map((page) => readPublic(page).replace(/\s+/g, ' '))].join('\n');
  const houseTexts = Object.keys(Houses.slytherin.texts);
  for (const text of [...Object.keys(WizardTexts), ...houseTexts]) {
    assert.ok(source.includes(text), `no longer used: ${text}`);
  }
  for (const house of Object.values(Houses)) {
    assert.deepEqual(Object.keys(house.texts), houseTexts);
    assert.deepEqual(Object.keys(house.terms), Object.keys(Houses.slytherin.terms));
  }
});

test('every theme sets the same colours and has its pictures', () => {
  const themes = readPublic('css/themes.css');
  const variablesOf = (id) => {
    const block = new RegExp(`:root\\[data-theme="${id}"\\] \\{([^}]*)\\}`).exec(themes)[1];
    return new Set(Array.from(block.matchAll(/(--[\w-]+):/g), ([, name]) => name));
  };
  const expected = variablesOf('gryffindor');
  for (const id of ['hufflepuff', 'ravenclaw']) {
    assert.deepEqual(variablesOf(id), expected);
  }
  const defaults = /^:root \{([^}]*)\}/m.exec(readPublic('css/style.css'))[1];
  for (const name of expected) {
    assert.ok(defaults.includes(`${name}:`), `${name} has no default`);
    assert.ok(variablesOf('classic').has(name) || name === '--on-accent', `${name} is missing in Classic`);
  }
  for (const id of Object.keys(Houses)) {
    assert.ok(fs.existsSync(path.join(publicDir, `assets/hall-${id}.svg`)));
    assert.ok(id === 'slytherin' || fs.existsSync(path.join(publicDir, `assets/icon-${id}.svg`)));
  }
});

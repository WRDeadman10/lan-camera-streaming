/**
 * @file theme.js
 * Theme of this browser: one of the four houses, or Classic with the normal look and wording.
 * Every script imports themeText() from here for texts that the user reads.
 */

import { Houses, WizardTexts } from './theme-texts.js';

const ThemeStorageKey = 'lancam_theme';
const ClassicTheme = 'classic';
const DefaultTheme = 'slytherin';
const TranslatedAttributes = ['title', 'placeholder', 'aria-label', 'alt'];
const ThemeSymbols = { slytherin: '🐍', gryffindor: '🦁', hufflepuff: '🦡', ravenclaw: '🦅', classic: '⚪' };

function readTheme() {
  const theme = typeof document === 'undefined' ? '' : document.documentElement.dataset.theme;
  return theme === ClassicTheme || Object.hasOwn(Houses, theme || '') ? theme : DefaultTheme;
}

const currentTheme = readTheme(); // changing it reloads the page
const house = currentTheme === ClassicTheme ? null : Houses[currentTheme];

export function getTheme() {
  return currentTheme;
}

/** Nicknames of the house for the chat, or null in the Classic theme. */
export function getThemeNicknames() {
  return house ? { adjectives: house.adjectives, nouns: house.nouns } : null;
}

/** Path of a picture that exists once per theme, for example getThemeAsset('icon') */
export function getThemeAsset(name) {
  return `/assets/${name}-${currentTheme}.svg`;
}

function findTemplate(text) {
  if (!house) {
    return text;
  }
  if (Object.hasOwn(house.texts, text)) {
    return house.texts[text];
  }
  return Object.hasOwn(WizardTexts, text) ? WizardTexts[text] : text;
}

/**
 * @param {string} text - The normal wording, with {0}, {1} ... where the values belong
 * @param {...*} values
 * @returns {string} The wording of the current theme
 */
export function themeText(text, ...values) {
  return findTemplate(text).replace(/\{(\w+)\}/g, (placeholder, name) => {
    if (/^\d+$/.test(name)) {
      return Number(name) < values.length ? String(values[Number(name)]) : placeholder;
    }
    return house && Object.hasOwn(house.terms, name) ? house.terms[name] : placeholder;
  });
}

function translateKeepingSpaces(text) {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const translated = normalized ? themeText(normalized) : normalized;
  return translated === normalized ? text : `${/^\s/.test(text) ? ' ' : ''}${translated}${/\s$/.test(text) ? ' ' : ''}`;
}

/** Replaces the normal wording of a page. Only for markup of this app, never for content that users typed. */
function translatePage() {
  const walker = document.createTreeWalker(document.documentElement, 4); // NodeFilter.SHOW_TEXT
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!['SCRIPT', 'STYLE'].includes(node.parentNode.nodeName)) {
      const translated = translateKeepingSpaces(node.data);
      if (translated !== node.data) {
        node.data = translated;
      }
    }
  }
  for (const attribute of TranslatedAttributes) {
    for (const element of document.querySelectorAll(`[${attribute}]`)) {
      element.setAttribute(attribute, translateKeepingSpaces(element.getAttribute(attribute)));
    }
  }
}

function showThemeIcon() {
  if (currentTheme === DefaultTheme) {
    return; // the icon files of the pages
  }
  const icon = getThemeAsset('icon');
  document.querySelectorAll('link[rel="icon"]').forEach((link) => {
    link.type = 'image/svg+xml';
    link.href = icon;
  });
  document.querySelectorAll('.brand-logo').forEach((logo) => {
    logo.src = icon;
  });
}

function changeTheme(theme) {
  try {
    localStorage.setItem(ThemeStorageKey, theme);
  } catch (err) {
    return false;
  }
  window.location.reload();
  return true;
}

function addThemePicker() {
  const navigation = document.querySelector('.header-nav');
  if (!navigation) {
    return;
  }
  const picker = document.createElement('select');
  picker.id = 'themePicker';
  picker.className = 'theme-picker';
  picker.title = 'Theme';
  picker.setAttribute('aria-label', 'Theme');
  for (const theme of [...Object.keys(Houses), ClassicTheme]) {
    const option = document.createElement('option');
    option.value = theme;
    option.textContent = `${ThemeSymbols[theme]} ${theme === ClassicTheme ? 'Classic' : Houses[theme].label}`;
    option.selected = theme === currentTheme;
    picker.appendChild(option);
  }
  picker.addEventListener('change', () => {
    const isStreaming = document.querySelector('.streaming-active') !== null;
    if ((isStreaming && !window.confirm('Changing the theme reloads the page and interrupts the stream. Continue?')) || !changeTheme(picker.value)) {
      picker.value = currentTheme;
    }
  });
  navigation.prepend(picker);
}

if (typeof document !== 'undefined') {
  if (house) {
    translatePage();
  }
  showThemeIcon();
  addThemePicker();
  document.documentElement.classList.remove('theme-pending');
}

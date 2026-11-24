import { englishUi } from './ui-en.js';
import { englishErrors } from './errors-en.js';

const storageKey = 'chery-hrkpi-language';

function storedLanguage() {
  try { return globalThis.localStorage?.getItem(storageKey) === 'en' ? 'en' : 'ru'; }
  catch { return 'ru'; }
}

let language = storedLanguage();

export function currentLanguage() {
  return language;
}

export function localeId() {
  return language === 'en' ? 'en-GB' : 'ru-RU';
}

export function setLanguage(value) {
  if (value !== 'ru' && value !== 'en') return false;
  if (value === language) return false;
  language = value;
  try { globalThis.localStorage?.setItem(storageKey, value); }
  catch { /* The current page still uses the selected language. */ }
  return true;
}

function translated(value, catalog) {
  if (typeof value !== 'string' || language !== 'en') return value;
  const key = value.trim();
  if (!key || !Object.hasOwn(catalog, key)) return value;
  return value.slice(0, value.indexOf(key)) + catalog[key] + value.slice(value.indexOf(key) + key.length);
}

export function t(value) {
  return translated(value, englishUi);
}

const errorPatterns = [
  [/^Допустимо до (\d+) символов\.$/, (_, max) => `Use up to ${max} characters.`],
  [/^Допустимо от (\d+) до (\d+) символов\.$/, (_, min, max) => `Use ${min} to ${max} characters.`],
  [/^(Недопустимое поле:|Недопустимый параметр:|Неизвестный фильтр:|В книге отсутствует лист)\s+(.+)$/, (_, prefix, part) => `${englishErrors[prefix]} ${part}`],
];

export function translateMessage(value) {
  if (typeof value !== 'string' || language !== 'en') return value;
  const direct = translated(translated(value, englishErrors), englishUi);
  if (direct !== value) return direct;
  for (const [pattern, message] of errorPatterns) {
    const parts = value.match(pattern);
    if (parts) return message(...parts);
  }
  return value;
}

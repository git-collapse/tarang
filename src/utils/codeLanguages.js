export const MAX_CODE_CHARS = 20000;

export const SUPPORTED_LANGUAGES = [
  { id: 'python', label: 'Python', ext: 'py', aliases: ['py', 'python3'] },
  { id: 'javascript', label: 'JavaScript', ext: 'js', aliases: ['js', 'node', 'nodejs', 'jsx', 'mjs', 'cjs'] },
  { id: 'typescript', label: 'TypeScript', ext: 'ts', aliases: ['ts', 'tsx'] },
  { id: 'java', label: 'Java', ext: 'java', aliases: [] },
  { id: 'cpp', label: 'C++', ext: 'cpp', aliases: ['c++', 'cc', 'cxx', 'hpp', 'hh'] },
  { id: 'c', label: 'C', ext: 'c', aliases: ['h'] },
  { id: 'csharp', label: 'C#', ext: 'cs', aliases: ['c#', 'cs'] },
  { id: 'go', label: 'Go', ext: 'go', aliases: ['golang'] },
  { id: 'rust', label: 'Rust', ext: 'rs', aliases: ['rs'] },
  { id: 'ruby', label: 'Ruby', ext: 'rb', aliases: ['rb'] },
  { id: 'php', label: 'PHP', ext: 'php', aliases: [] },
  { id: 'swift', label: 'Swift', ext: 'swift', aliases: [] },
  { id: 'kotlin', label: 'Kotlin', ext: 'kt', aliases: ['kt', 'kts'] },
  { id: 'sql', label: 'SQL', ext: 'sql', aliases: [] },
  { id: 'bash', label: 'Bash', ext: 'sh', aliases: ['sh', 'shell', 'zsh'] },
];

const BY_ID = new Map();
const BY_ALIAS = new Map();
const BY_EXT = new Map();

for (const lang of SUPPORTED_LANGUAGES) {
  BY_ID.set(lang.id, lang);
  BY_ALIAS.set(lang.id, lang.id);
  BY_ALIAS.set(lang.label.toLowerCase(), lang.id);
  BY_EXT.set(lang.ext, lang.id);
  for (const alias of lang.aliases) {
    BY_ALIAS.set(alias.toLowerCase(), lang.id);
    BY_EXT.set(alias.toLowerCase(), lang.id);
  }
}

export function normalizeLanguageId(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim().toLowerCase();
  if (!cleaned) return '';
  if (cleaned === 'auto' || cleaned === 'auto-detect') return 'auto';
  return BY_ALIAS.get(cleaned) || '';
}

export function isSupportedTargetLanguage(value) {
  const id = normalizeLanguageId(value);
  return Boolean(id && id !== 'auto' && BY_ID.has(id));
}

export function isSupportedSourceLanguage(value) {
  const id = normalizeLanguageId(value);
  return id === 'auto' || Boolean(id && BY_ID.has(id));
}

export function getLanguageMeta(value) {
  const id = normalizeLanguageId(value);
  return BY_ID.get(id) || null;
}

export function getLanguageLabel(value) {
  if (value === 'auto') return 'Auto-detect';
  return getLanguageMeta(value)?.label || value || 'Unknown';
}

export function getExtensionForLanguage(value) {
  return getLanguageMeta(value)?.ext || 'txt';
}

export function inferLanguageFromFilename(filename = '') {
  const idx = String(filename).lastIndexOf('.');
  if (idx === -1 || idx === filename.length - 1) return 'auto';
  const ext = filename.slice(idx + 1).toLowerCase();
  return BY_EXT.get(ext) || 'auto';
}

const EXTRA_TEXT_CODE_EXTENSIONS = new Set([
  'txt', 'json', 'yaml', 'yml', 'toml', 'xml', 'md', 'csv', 'env', 'ini', 'conf', 'gradle',
]);

export function isConvertibleFile(file) {
  if (!file) return false;
  if (file.mimeType && (file.mimeType.startsWith('text/') || file.mimeType === 'application/json' || file.mimeType === 'application/javascript' || file.mimeType === 'application/xml')) {
    return true;
  }
  const name = String(file.name || '');
  const idx = name.lastIndexOf('.');
  if (idx === -1) return false;
  const ext = name.slice(idx + 1).toLowerCase();
  return BY_EXT.has(ext) || EXTRA_TEXT_CODE_EXTENSIONS.has(ext);
}

import { uiText } from "./core/i18n.js";
export const ENVIRONMENT_MAX_BYTES = 128 * 1024;

// Keep values as written in the file, including quotes, comments and '=' signs.
// This editor does not expand variables or interpret shell expressions.
export function parseEnvironmentDocument(content) {
  if (typeof content !== 'string' || new TextEncoder().encode(content).length > ENVIRONMENT_MAX_BYTES) {
    throw new Error(uiText("The .env file must be 128 KB or smaller"));
  }
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const seen = new Set();
  const variables = [];
  const lines = normalized.split('\n').map((text, index) => {
    if (/[\u0000\r]/.test(text)) throw new Error(uiText("Line {0} contains an unsupported character", index + 1));
    if (!text.trim() || text.trimStart().startsWith('#')) return { text };
    const match = text.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=(.*)$/);
    if (!match) throw new Error(uiText("Line {0} must use KEY=value with an uppercase key and a single-line value", index + 1));
    const [, key, value] = match;
    if (seen.has(key)) throw new Error(uiText("Line {0} repeats the key {1}", index + 1, key));
    seen.add(key);
    variables.push({ key, value });
    return { text, key, value };
  });
  return { content: normalized, lines, variables };
}

export function updateEnvironmentDocument(content, variables) {
  const document = parseEnvironmentDocument(content);
  const remaining = new Map(variables.map((variable) => [variable.key, variable.value]));
  if (remaining.size !== variables.length) throw new Error(uiText("Environment variable names must be unique"));
  if (document.variables.length === variables.length && document.variables.every(({ key, value }) => remaining.get(key) === value)) return document.content;
  const lines = document.lines.flatMap((line) => {
    if (!line.key) return [line.text];
    if (!remaining.has(line.key)) return [];
    const value = remaining.get(line.key);
    remaining.delete(line.key);
    return [value === line.value ? line.text : `${line.key}=${value}`];
  });
  while (lines.at(-1) === '') lines.pop();
  for (const [key, value] of remaining) lines.push(`${key}=${value}`);
  return parseEnvironmentDocument(lines.join('\n') + (lines.length ? '\n' : '')).content;
}

export function mergeEnvironmentDocument(content, incoming) {
  const current = parseEnvironmentDocument(content);
  const uploaded = parseEnvironmentDocument(incoming);
  if (!uploaded.variables.length) throw new Error(uiText("The uploaded file contains no environment variables"));
  if (!current.variables.length && !current.content.trim()) return uploaded.content;
  const variables = new Map(current.variables.map((item) => [item.key, item]));
  for (const item of uploaded.variables) variables.set(item.key, item);
  return updateEnvironmentDocument(current.content, [...variables.values()]);
}

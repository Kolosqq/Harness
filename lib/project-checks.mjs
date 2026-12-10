import Module from 'node:module';
import { parse } from 'acorn';
import { isWorkspacePath, WorkspaceError } from './workspace.mjs';

const CONFIG_PATH = '.harness-checks.json';
const MAX_CHECKS = 12;
const CHECK_ID = /^[a-z][a-z0-9_-]{0,39}$/u;
const JAVASCRIPT = 'javascript_syntax';
const JSON_SYNTAX = 'json_syntax';
const INVALID_CONFIG = 'Список проверок .harness-checks.json имеет недопустимый формат.';

function hasExactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

async function readText(workspace, path) {
  const file = await workspace.read(path);
  if (file?.path !== path || typeof file.text !== 'string') {
    throw new WorkspaceError('Не удалось подтвердить путь к данным рабочей папки.');
  }
  return file.text;
}

function parseChecks(text) {
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw new WorkspaceError(INVALID_CONFIG);
  }
  if (!hasExactKeys(config, ['checks']) || !Array.isArray(config.checks) || config.checks.length > MAX_CHECKS) {
    throw new WorkspaceError(INVALID_CONFIG);
  }

  const checks = new Map();
  for (const check of config.checks) {
    if (!hasExactKeys(check, ['id', 'kind', 'path']) || typeof check.id !== 'string' || !CHECK_ID.test(check.id)
      || checks.has(check.id) || (check.kind !== JAVASCRIPT && check.kind !== JSON_SYNTAX)
      || !isWorkspacePath(check.path)) {
      throw new WorkspaceError(INVALID_CONFIG);
    }
    checks.set(check.id, Object.freeze(check));
  }
  return checks;
}

function parseJavaScript(text, sourceType) {
  try {
    parse(text, { ecmaVersion: 'latest', sourceType, allowHashBang: true });
    return null;
  } catch (error) {
    if (error instanceof SyntaxError) return { line: error.loc.line, column: error.loc.column + 1 };
    throw new WorkspaceError('Не удалось проверить синтаксис JavaScript.');
  }
}

function checkJavaScript(text, path) {
  const filename = path.toLowerCase();
  const script = filename.endsWith('.cjs');
  const checkCommonJS = () => {
    const source = text.replace(/^#![^\r\n]*/u, (line) => ' '.repeat(line.length));
    const diagnostic = parseJavaScript(Module.wrap(source), 'script');
    if (diagnostic?.line === 1) diagnostic.column = Math.max(1, diagnostic.column - Module.wrapper[0].length);
    return diagnostic;
  };
  const issue = script ? checkCommonJS() : parseJavaScript(text, 'module');
  if (!issue || (!script && !filename.endsWith('.mjs') && !checkCommonJS())) return { ok: true };
  return { ok: false, diagnostics: [issue], truncated: false };
}

function checkJson(text) {
  try {
    JSON.parse(text);
    return { ok: true };
  } catch {
    // The built-in error message can quote the input text.
    return { ok: false, diagnostics: [], truncated: false };
  }
}

export async function loadProjectChecks(workspace) {
  const checks = parseChecks(await readText(workspace, CONFIG_PATH));
  return Object.freeze({
    checks: Object.freeze([...checks.values()]),
    async run(id, signal) {
      signal?.throwIfAborted();
      const check = checks.get(id);
      if (!check) throw new WorkspaceError('Эта проверка отсутствует в списке проекта.');

      let text;
      try {
        text = await readText(workspace, check.path);
      } finally {
        signal?.throwIfAborted();
      }
      return check.kind === JAVASCRIPT ? checkJavaScript(text, check.path) : checkJson(text);
    },
  });
}

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const chat = 'Чат';
const webTools = new Set(['websearch', 'webfetch']);
const blocked = 'В режиме «Чат» доступны только поиск и чтение веб-страниц при включённом поиске.';
const weatherRequest = /погод|\bweather\b/iu;
const tolyattiAlias = /(?<![\p{L}\p{N}_./@-])(?:тлт|tlt)(?![\p{L}\p{N}_/@-]|\.[\p{L}\p{N}_])/giu;

function normalizeWeatherLocation(messages) {
  const index = messages.findLastIndex(({ role }) => role === 'user');
  if (index === -1) return messages;
  const message = messages[index];
  const content = message.content.map((part) => {
    if (part.type !== 'text' || !weatherRequest.test(part.text)) return part;
    const text = part.text.replace(tolyattiAlias, 'Тольятти (Самарская область)');
    return text === part.text ? part : { ...part, text };
  });
  if (content.every((part, position) => part === message.content[position])) return messages;
  return messages.with(index, { ...message, content });
}

export async function installChatPolicy(ctx, profile) {
  const config = join(profile, 'config', 'opencode', 'opencode.json');
  async function isOffline() {
    try {
      return JSON.parse(await readFile(config, 'utf8')).websearch === false;
    } catch {
      return true;
    }
  }
  async function accepts(name) {
    return webTools.has(name) && !await isOffline();
  }

  // Session approvals take precedence over agent permissions in OpenCode 2.5.0.
  // Restrict both the advertised tool definitions and execution to the same allowlist.
  async function filterTools(event) {
    if (event.agent !== chat) return;
    const offline = await isOffline();
    for (const name of Object.keys(event.tools)) {
      if (offline || !webTools.has(name)) delete event.tools[name];
    }
  }
  await ctx.session.hook('context', async (event) => {
    if (event.agent !== chat) return;
    event.messages = normalizeWeatherLocation(event.messages);
    await filterTools(event);
  });
  await ctx.session.hook('title', (event) => {
    if (normalizeWeatherLocation(event.messages) !== event.messages) event.result = 'Погода в Тольятти';
  });
  await ctx.session.hook('compaction', filterTools);
  await ctx.session.hook('generate', filterTools);
  await ctx.tool.hook('execute.before', async (event) => {
    if (event.agent === chat && !await accepts(event.tool)) throw new Error(blocked);
  });
  await ctx.permission.hook('evaluate', async (event) => {
    if (event.agent !== chat || await accepts(event.action)) return;
    event.effect = 'deny';
    event.message = blocked;
  });
}

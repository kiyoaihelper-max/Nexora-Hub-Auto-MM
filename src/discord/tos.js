import { readFileSync } from 'node:fs';
import { ContainerBuilder, TextDisplayBuilder, MediaGalleryBuilder } from 'discord.js';
import { BRAND, lineFile } from './ui.js';

// The terms live in docs/TERMS.md; the panel is built from its "## " sections so the file and the Discord post never drift apart.
const DOC = new URL('../../docs/TERMS.md', import.meta.url);
const LIMIT = 3600; // Discord allows 4000 characters of text per message

export function tosSections(text = readFileSync(DOC, 'utf8')) {
  const parts = text.split(/^## /m);
  return parts.slice(1).map((p) => { const [title, ...rest] = p.split('\n'); return [title.trim(), rest.join('\n').trim()]; });
}

const card = ([title, body]) => new ContainerBuilder().setAccentColor(BRAND.blue)
  .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${title}\n${body}`))
  .addMediaGalleryComponents(new MediaGalleryBuilder().addItems({ media: { url: 'attachment://line.png' } }));

/** The terms as several messages, one card per section, packed under Discord's size limit. */
export function tosPayloads(sections = tosSections()) {
  const msgs = []; let cur = []; let len = 0;
  for (const s of sections) {
    const n = s[0].length + s[1].length + 10;
    if (cur.length && len + n > LIMIT) { msgs.push(cur); cur = []; len = 0; }
    cur.push(s); len += n;
  }
  if (cur.length) msgs.push(cur);
  return msgs.map((part) => ({ flags: 1 << 15, components: part.map(card), files: [lineFile()], allowedMentions: { parse: [] } }));
}

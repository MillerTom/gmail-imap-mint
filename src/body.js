import { buffer } from 'node:stream/consumers';
import { simpleParser } from 'mailparser';
import { MintError } from './errors.js';

// Never descend into attached messages, named parts or file attachments.
// Prefer a plain alternative anywhere within the message's inline body.
function bodyPart(node) {
  if (!node || node.disposition === 'attachment' || node.parameters?.name || node.dispositionParameters?.filename) return;
  if (node.type === 'text/plain' || node.type === 'text/html') return node;
  if (!node.type?.startsWith('multipart/')) return;
  let html;
  for (const child of node.childNodes ?? []) {
    const part = bodyPart(child);
    if (part?.type === 'text/plain') return part;
    html ??= part;
  }
  return html;
}

export async function messageText(client, message, maxChars) {
  const part = bodyPart(message.bodyStructure);
  if (!part || part.size === 0) return { text: '', truncated: false };

  // ImapFlow decodes the selected MIME part and its charset as a stream.
  // Leave room for UTF-8 and HTML markup while bounding the decoded bytes.
  const budget = Math.min(512 * 1024, Math.max(16 * 1024, maxChars * 12));
  const { content } = await client.download(String(message.uid), part.part || 'TEXT', {
    uid: true, maxBytes: budget + 1, chunkSize: Math.min(64 * 1024, budget + 1),
  });
  if (!content) throw new MintError('NOT_FOUND', 'Message body is no longer available. Search again.');

  const bytes = await buffer(content);
  let text = bytes.subarray(0, budget).toString('utf8');
  if (part.type === 'text/html') {
    // Only parse a bounded HTML body. No original headers or attachments.
    const headers = 'Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n';
    const parsed = await simpleParser(headers + text, { skipTextToHtml: true });
    text = parsed.text || '';
  }
  // Slice by Unicode code point so an emoji cannot become a lone surrogate.
  const chars = Array.from(text);
  return { text: chars.slice(0, maxChars).join(''), truncated: bytes.length > budget || chars.length > maxChars };
}

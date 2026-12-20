import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const rawLog = /console\.log\s*\(\s*["']Resultado (?:reenvío )?WhatsApp aprobación organizador:["']\s*,\s*JSON\.stringify\(whatsappResult\s*,\s*null\s*,\s*2\)/g;

const safeLog = /console\.log\s*\(\s*["']Resultado (?:reenvío )?WhatsApp aprobación organizador:["']\s*,\s*whatsappResult\?\.ok === true\s*\)/g;

test('organizer WhatsApp logs only boolean outcomes', () => {
  assert.equal([...source.matchAll(rawLog)].length, 0, 'Raw provider response must not be logged');
  assert.equal([...source.matchAll(safeLog)].length, 2, 'Both approval paths must log only boolean outcomes');
});

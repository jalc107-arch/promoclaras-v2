// Audit baseline: 16ed7bbb8f77ff2e2267fc3074a32eeb6877748f, 2026-12-19.
// Railway main 9b62200b2d90; staging ac57ad39a8cf; Supabase staging INACTIVE.
// Existing push workflow succeeded on baseline; this test is not yet validated in CI.
// No network, credentials, purchases or application startup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const rawLog = /console\.log\s*\(\s*["']Resultado (?:reenvío )?WhatsApp aprobación organizador:["']\s*,\s*JSON\.stringify\(whatsappResult\s*,\s*null\s*,\s*2\)/g;

test('organizer WhatsApp raw response logging: known privacy debt', (t) => {
  const matches = [...source.matchAll(rawLog)];
  if (matches.length) {
    t.todo('Replace raw provider responses with allowlisted outcome fields; then remove TODO');
  }
  assert.equal(matches.length, 0, 'Raw provider response must not be logged');
});

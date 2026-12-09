import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * The client keeps its own copy of these schemas (src/lib/validators) so each folder stands alone.
 * This keeps the two copies the same code: edit here, then copy the change to the client.
 * Formatting is ignored, since each side has its own prettier config (quotes, indent).
 */
const here = fileURLToPath(new URL('.', import.meta.url));
const client = fileURLToPath(
  new URL('../../../../varinzxify-client/src/lib/validators/', import.meta.url),
);
const files = readdirSync(here).filter(
  (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'),
);

const code = (file: string) =>
  readFileSync(file, 'utf8')
    .replace(/'/g, '"')
    .replace(/,(\s*[)\]}])/g, '$1')
    .replace(/[\s()]+/g, '');

describe.skipIf(!existsSync(client))(
  'validators copy in varinzxify-client',
  () => {
    it.each(files)('%s matches', (file) => {
      expect(code(client + file)).toBe(code(here + file));
    });
  },
);

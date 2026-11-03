// Node-only evidence boundary. The checked-in manifest/catalog form the local trust baseline;
// replacing that baseline is a review operation, not something this check can authenticate.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { doorInterfaces } from '../../tools/gen-door-interfaces.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Recompute features from hash-checked root .dat files, never from the supplied evidence. */
export function verifyDoorInterfaceEvidence(ifaceFile, { root = ROOT } = {}) {
  try {
    const catalog = JSON.parse(fs.readFileSync(path.join(root, 'catalog/parts.json'), 'utf8'));
    const expected = doorInterfaces(catalog, { root });
    if (ifaceFile?.version !== 1 || !isDeepStrictEqual(ifaceFile.parts, expected)) {
      return { ok: false, reason: 'evidence-mismatch' };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'evidence-source-mismatch' };
  }
}

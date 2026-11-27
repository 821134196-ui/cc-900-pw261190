import { generateDataset } from './dataset.js';

/**
 * Yields sort-ready records in arrival order. The key is parsed out of the
 * generated JSON line exactly once; the sorter then never re-parses input.
 * @param {{lines:string[]}} dataset
 */
export function* makeSource(dataset) {
  const lines = dataset.lines;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const key = keyOf(line);
    yield { key, line };
  }
}

export async function* makeSourceAsync(dataset) {
  yield* makeSource(dataset);
}

// The generator writes `{"k":...,"a":...}`; extract the key with a narrow
// scan rather than a full JSON.parse per record.
export function keyOf(line) {
  const m = KEY_RE.exec(line);
  if (m === null) throw new Error('generated line lacks key: ' + line.slice(0, 80));
  return m[1];
}

const KEY_RE = /^\{"k":"([^"]+)"/;

export function datasetLines(opts) {
  return generateDataset(opts);
}

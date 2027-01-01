import YAML from 'yaml';
import type { KtxFileStorePort } from '../core/file-store.js';

interface ParsedFile {
  content: string;
  value: unknown;
}

const parsedFiles = new WeakMap<object, Map<string, ParsedFile>>();

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

/**
 * Parses YAML, or returns the previous result while the file's content is unchanged:
 * a large schema takes seconds to parse. The value is shared between callers, hence frozen.
 */
export function parseStoredYaml(
  fileStore: Pick<KtxFileStorePort, 'readFile'>,
  path: string,
  content: string,
): unknown {
  let files = parsedFiles.get(fileStore);
  if (!files) {
    files = new Map();
    parsedFiles.set(fileStore, files);
  }
  const known = files.get(path);
  if (known?.content === content) {
    return known.value;
  }
  const value: unknown = deepFreeze(YAML.parse(content));
  files.set(path, { content, value });
  return value;
}

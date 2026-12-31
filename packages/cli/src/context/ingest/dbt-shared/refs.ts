const REF_PATTERN =
  /ref\s*\(\s*['"]([^'"]+)['"]\s*(?:,\s*['"]([^'"]+)['"]\s*)?(?:,\s*(?:v|version)\s*=\s*['"]?([^'"\s,)]+)['"]?\s*)?\)/;
const SOURCE_PATTERN = /source\s*\(\s*['"][^'"]+['"]\s*,\s*['"]([^'"]+)['"]\s*\)/;

/** The table behind a dbt `ref()` or `source()` call, or null when the text has neither. */
export function dbtTableName(text: string): string | null {
  const ref = REF_PATTERN.exec(text);
  if (!ref) {
    return SOURCE_PATTERN.exec(text)?.[1] ?? null;
  }
  const [, projectOrModel, modelInProject, version] = ref;
  const model = modelInProject ?? projectOrModel;
  // dbt's default alias for a versioned model, see `generate_alias_name`.
  return version ? `${model}_v${version.replaceAll('.', '_')}` : model;
}

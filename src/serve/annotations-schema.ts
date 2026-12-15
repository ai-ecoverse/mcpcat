export const ANNOTATION_BYTES = 65_536;

export const ANNOTATION_KEYS = [
  'id',
  'kind',
  'url',
  'title',
  'target',
  'text',
  'metadata',
  'comment',
  'controlsHeading',
  'controls',
  'createdAt',
] as const;

export function acceptAnnotation(payload: unknown): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id.length === 0 || record.id.length > 64)
    return undefined;
  if (!['element', 'page', 'text', 'virtual'].includes(String(record.kind))) return undefined;
  const kept: Record<string, unknown> = {};
  for (const key of ANNOTATION_KEYS) if (record[key] !== undefined) kept[key] = record[key];
  let text: string;
  try {
    text = JSON.stringify(kept);
  } catch {
    return undefined;
  }
  if (new TextEncoder().encode(text).length > ANNOTATION_BYTES) return undefined;
  return JSON.parse(text) as Record<string, unknown>;
}

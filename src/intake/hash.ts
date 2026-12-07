import { createHash } from 'node:crypto';
import { compareIds } from '../capture/schema.js';

/** 键排序的稳定 JSON 序列化，保证同一内容在任何进程/运行次序下摘要一致。 */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.keys(item).sort(compareIds).map(key => [key, (item as Record<string, unknown>)[key]]));
    }
    return item;
  });
}

export function digest(value: unknown | string): string {
  const body = typeof value === 'string' ? value : canonical(value);
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

export class BusinessError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message);
  }
}

export function check(value: unknown, code: string, message: string, status = 409): asserts value {
  if (!value) {
    throw new BusinessError(code,message,status);
  }
}

export function object(value: unknown): Record<string,unknown> {
  check(value !== null && typeof value === 'object' && !Array.isArray(value),
    'invalid_record','请提供对象',400);
  return value as Record<string,unknown>;
}

export function only(data: Record<string,unknown>, keys: string[]): void {
  const extras = Object.keys(data).filter((key) => !keys.includes(key));
  check(!extras.length,'extra_fields','未识别字段 '+extras.join('、'),400);
}

export function id(value: unknown, label: string): string {
  check(typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value) &&
    !Object.hasOwn(Object.prototype,value),'invalid_id',label+'编号无效',400);
  return value;
}

export function string(value: unknown, label: string, max = 150): string {
  check(typeof value === 'string' && value.trim().length > 0 && value.length <= max &&
    !/[\x00-\x1f\x7f]/.test(value),'invalid_text',label+'文字无效',400);
  return value.trim();
}

export function number(value: unknown, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max,
    'invalid_number',label+'超出整数范围',400);
  return value;
}

export function choice<const T extends readonly string[]>(value: unknown, label: string, values: T): T[number] {
  check(typeof value === 'string' && values.includes(value),'invalid_choice',label+'不在允许范围',400);
  return value;
}

export function found<T>(map: Record<string,T>, key: string, label: string): T {
  check(Object.hasOwn(map,key),'not_found',label+'不存在',404);
  return map[key];
}

export function unused<T>(map: Record<string,T>, key: string, label: string): void {
  check(!Object.hasOwn(map,key),'duplicate_id',label+'已存在');
}

export function version(value: unknown, expected: number): void {
  check(number(value,'版本',1) === expected,'stale_revision','业务已更新，请重新获取当前版本');
}

export function ids(value: unknown, label: string, maximum = 200): string[] {
  check(Array.isArray(value) && value.length > 0 && value.length <= maximum,
    'invalid_list',label+'数量无效',400);
  const list = value.map((item) => id(item,label));
  check(new Set(list).size === list.length,'duplicate_item',label+'含重复编号',400);
  return list;
}

export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key,item]) => [key,canonical(item)]));
  }
  return value;
}

export function stable(value: unknown): string {
  return JSON.stringify(canonical(value));
}

/**
 * 解析配料/过敏原标签：接受字符串数组，或用逗号、顿号、分号、斜杠分隔的字符串。
 * 标签保留原文用于展示，匹配时对 ASCII 大小写不敏感。
 */
export function tagList(value: unknown, label: string, maximum = 30): string[] {
  if (value === undefined || value === null) return [];
  let raw: unknown[];
  if (Array.isArray(value)) {
    raw = value;
  } else if (typeof value === 'string') {
    raw = value.split(/[,，、;；/|]/);
  } else {
    throw new BusinessError('invalid_tags', label+'必须是标签清单',400);
  }
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    check(typeof item === 'string','invalid_tags',label+'含非文字标签',400);
    const tag = item.trim();
    check(tag.length >= 1 && tag.length <= 24 && !/[\x00-\x1f\x7f]/.test(tag),
      'invalid_tags',label+'标签文字无效',400);
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tags.push(tag);
    }
    check(tags.length <= maximum,'invalid_tags',label+'标签过多',400);
  }
  return tags;
}

export function tagMatches(tag: string, restriction: string): boolean {
  return tag.trim().toLowerCase() === restriction.trim().toLowerCase();
}

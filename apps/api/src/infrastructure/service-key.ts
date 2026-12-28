import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (value: string) => createHash('sha256').update(value).digest();

export function serviceKeyCheck(serviceKey: string): (presented: string | null) => boolean {
  if (serviceKey.length < 32) throw new Error('Service key must have at least 32 characters.');
  const expected = digest(serviceKey);
  return (presented) => presented !== null && timingSafeEqual(digest(presented), expected);
}

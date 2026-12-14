import { expect, it, vi } from 'vitest';

import { cached, invalidate } from './cache';

vi.mock('./redis', () => ({ getRedis: () => null }));

it('shares concurrent loads and forgets a pending load after invalidation', async () => {
  let complete!: (value: string) => void;
  const load = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        complete = resolve;
      }),
  );
  const first = cached('catalog:v1:item', 60, load);
  const second = cached('catalog:v1:item', 60, load);
  await Promise.resolve();
  expect(load).toHaveBeenCalledTimes(1);
  await invalidate('catalog:v1:*');
  expect(await cached('catalog:v1:item', 60, async () => 'new')).toBe('new');
  complete('old');
  await expect(Promise.all([first, second])).resolves.toEqual(['old', 'old']);
});

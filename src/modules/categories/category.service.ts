import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { cached, invalidate } from '../../shared/cache/cache';

import { categoryRepository } from './category.repository';
import { categoryUpsert } from './dtos/category.dto';

export const categoryService = {
  list: () =>
    cached('catalog:v1:categories', 300, () => categoryRepository.listActive()),

  async upsert(actor: Actor | null, input: unknown, id?: string) {
    requirePermission(actor, 'products.manage');
    const saved = await categoryRepository.upsert(
      categoryUpsert.parse(input),
      id,
    );
    await invalidate('catalog:v1:*');
    return saved;
  },
};

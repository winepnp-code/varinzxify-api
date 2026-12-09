import type { Category } from '../../../database';

export interface CategoryWithCount extends Category {
  product_count: number;
}

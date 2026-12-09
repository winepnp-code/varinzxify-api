import { z } from 'zod';

// Shared with the web checkout/lookup forms
export { checkoutInput, orderLookup } from '../../../shared/validators/forms';

export const adminOrderQuery = z.object({
  status: z
    .enum([
      'pending',
      'paid',
      'processing',
      'delivered',
      'failed',
      'expired',
      'cancelled',
      'refunded',
    ])
    .optional(),
  q: z.string().trim().max(60).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

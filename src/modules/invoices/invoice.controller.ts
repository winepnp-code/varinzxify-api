import { routes } from '../../common/router/router';

import { invoiceService } from './invoice.service';

/** Tax invoices (rate-limited inside the service) */
const r = routes('/invoices');

r.post(
  '',
  async (c) => invoiceService.request(await c.actor(), await c.body()),
  { status: 201 },
);

export const invoiceController = r.list;

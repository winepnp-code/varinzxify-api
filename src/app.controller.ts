import { routes } from './common/router/router';

/** System: health check */
const r = routes();

r.get('/health', async () => ({
  status: 'ok',
  time: new Date().toISOString(),
}));

export const appController = r.list;

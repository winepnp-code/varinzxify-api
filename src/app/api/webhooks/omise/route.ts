import { handleOmiseWebhook } from '../../../../modules/webhooks';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export const POST = (request: Request) => handleOmiseWebhook(request);

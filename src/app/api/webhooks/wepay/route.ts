// webhook ผลเติมเกมจาก wePAY → modules/game-topup/wepay.callback.ts
import { handleWepayCallback } from '../../../../modules/game-topup/wepay.callback';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export const POST = (request: Request) => handleWepayCallback(request);

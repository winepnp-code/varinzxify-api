import { errorResponse } from '../../../../common/http/http';
import { confirmFeelFreePay } from '../../../../modules/payments/feelfreepay.service';
import { confirmCreditQr, isCreditQrNotice } from '../../../../modules/wallet/credit-qr';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const payload = await request.json();
    if (isCreditQrNotice(payload)) await confirmCreditQr(payload);
    else await confirmFeelFreePay(payload);
    return Response.json({ ok: true });
  } catch (error) {
    if (error instanceof SyntaxError)
      return Response.json({ ok: false }, { status: 400 });
    return errorResponse(error);
  }
}

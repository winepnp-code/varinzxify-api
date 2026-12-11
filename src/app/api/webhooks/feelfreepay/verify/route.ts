import { verifyFeelFreePay } from '../../../../../modules/payments/feelfreepay.service';
import { isCreditQrNotice, verifyCreditQr } from '../../../../../modules/wallet/credit-qr';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  let body: { referenceNo?: unknown; ffpReferenceNo?: unknown } | undefined;
  try {
    body = await request.json();
    return Response.json(isCreditQrNotice(body) ? await verifyCreditQr(body) : await verifyFeelFreePay(body));
  } catch {
    return Response.json({
      resultCode: '90',
      referenceNo:
        typeof body?.referenceNo === 'string'
          ? body.referenceNo.slice(0, 15)
          : '',
      ffpReferenceNo:
        typeof body?.ffpReferenceNo === 'string'
          ? body.ffpReferenceNo.slice(0, 64)
          : '',
    });
  }
}

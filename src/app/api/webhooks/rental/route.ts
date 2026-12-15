import { rentalNotice } from '../../../../modules/rental/billing';
export async function POST(request: Request) {
  try {
    return Response.json(await rentalNotice(await request.json(), false));
  } catch {
    return Response.json({ ok: false }, { status: 503 });
  }
}

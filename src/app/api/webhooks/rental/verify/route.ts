import { rentalNotice } from '../../../../../modules/rental/billing';
export async function POST(request: Request) {
  try {
    return Response.json(await rentalNotice(await request.json(), true));
  } catch {
    return Response.json({ resultCode: '90' });
  }
}

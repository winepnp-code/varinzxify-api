import { dispatch } from '../../../../app.module';

export const dynamic = 'force-dynamic';

type P = { params: Promise<{ path: string[] }> };
const handle = async (request: Request, { params }: P) =>
  dispatch(request, (await params).path);

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;

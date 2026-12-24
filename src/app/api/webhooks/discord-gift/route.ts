import { receiveDiscordGift } from '../../../../modules/discord-gifts/discord-gift-delivery';

export async function POST(request: Request) {
  try {
    const accepted = await receiveDiscordGift(request);
    return new Response(null, { status: accepted ? 204 : 401 });
  } catch {
    return new Response(null, { status: 503 });
  }
}

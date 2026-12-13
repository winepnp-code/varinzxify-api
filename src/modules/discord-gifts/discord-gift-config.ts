export function discordGiftEnabled() {
  return process.env.DISCORD_GIFT_ENABLED === 'true' && Boolean(process.env.DISCORD_GIFT_API_KEY)
    && (process.env.DISCORD_GIFT_WEBHOOK_SECRET?.length ?? 0) >= 16
    && Buffer.from(process.env.INVENTORY_ENCRYPTION_KEY ?? '', 'base64').length === 32;
}

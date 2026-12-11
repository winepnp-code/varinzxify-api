# Site updates and notification bell

The storefront bell is a separate feed from account order/payment notifications.
It contains only restocks, important announcements, and website updates.

- `GET /storefront/updates` returns active items within their scheduled window.
- The header refreshes on open, focus, and every minute while visible.
- `POST /storefront/updates/:id/read` and `/read-all` persist read state for signed-in members.
- Guests keep read IDs in browser `localStorage`; they only receive items with audience `all`.
- Admins manage announcements and updates at `/admin/r/site_updates` with `content.manage`.
- `publish_restock_site_updates()` compares current sellable stock to its saved state.
  It publishes one member-only item when an active variant changes from unavailable to available.
  The Vercel cron runs every five minutes; the migration seeds existing stock to avoid a launch-time burst.
- Restock items expire after 14 days. Manually authored items can be scheduled, expired, or hidden in the admin form.

Possible later extensions are opt-in web push, email digests, and per-category preferences.
They should remain separate from this in-site feed and require explicit consent before sending off-site messages.

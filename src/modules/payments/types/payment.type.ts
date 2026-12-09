export type PaymentNext =
  | { type: 'qr'; qr_url: string; expires_at: string | null }
  | { type: 'redirect'; url: string }
  | { type: 'bank_transfer'; payment_id: string }
  | { type: 'paid' };

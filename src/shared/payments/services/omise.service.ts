import { createOmiseClient, type OmiseClient } from '..';

import { requireEnv } from '../../../config/env.validation';

let client: OmiseClient | undefined;

export function getOmise(): OmiseClient {
  client ??= createOmiseClient({ secretKey: requireEnv('OMISE_SECRET_KEY') });
  return client;
}

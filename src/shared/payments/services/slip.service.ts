import {
  createRdcwVerifier,
  createSlipOkVerifier,
  type SlipVerifier,
} from '..';

import { env } from '../../../config/env.validation';

let verifier: SlipVerifier | null | undefined;

/** ผู้ให้บริการตรวจสลิปตาม SLIP_PROVIDER — null = ไม่มี (แอดมินตรวจเองทุกใบ) */
export function getSlipVerifier(): SlipVerifier | null {
  if (verifier !== undefined) return verifier;
  const e = env();
  if (e.SLIP_PROVIDER === 'slipok' && e.SLIPOK_BRANCH_ID && e.SLIPOK_API_KEY) {
    verifier = createSlipOkVerifier({
      branchId: e.SLIPOK_BRANCH_ID,
      apiKey: e.SLIPOK_API_KEY,
    });
  } else if (
    e.SLIP_PROVIDER === 'rdcw' &&
    e.RDCW_CLIENT_ID &&
    e.RDCW_CLIENT_SECRET
  ) {
    verifier = createRdcwVerifier({
      clientId: e.RDCW_CLIENT_ID,
      clientSecret: e.RDCW_CLIENT_SECRET,
    });
  } else {
    verifier = null;
  }
  return verifier;
}

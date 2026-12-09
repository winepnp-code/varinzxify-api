import { type Actor, requirePermission } from '../../common/guards/actor.guard';

export const productPermissions = {
  /** อ่านสินค้าที่เปิดขาย: ทุกคน */
  read: (_actor: Actor | null) => true,
  manage: (actor: Actor | null) => requirePermission(actor, 'products.manage'),
  /** ต้นทุนเห็นเฉพาะผู้มีสิทธิ์รายงานการเงิน */
  viewCost: (actor: Actor | null) =>
    Boolean(actor?.permissions.has('reports.financial')),
};

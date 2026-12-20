import { appController } from './app.controller';
import { createRouter } from './common/router/router';
import { adminController } from './modules/admin/admin.controller';
import { cartController } from './modules/cart/cart.controller';
import { categoryController } from './modules/categories/category.controller';
// ช่องทางขาย/โหมดหน้าเว็บ (ร้านค้า เติมเงิน เติมเกม ฟอนต์) → modules/channels/README.md
import { channelController } from './modules/channels/channel.controller';
import { couponController } from './modules/coupons/coupon.controller';
import { fontController } from './modules/fonts/font.controller';
import { discordGiftsController } from './modules/discord-gifts/discord-gifts.controller';
import { inventoryController } from './modules/inventory/inventory.controller';
// เติมเกมผ่าน wePAY (ช่องทางแยก /game-topup) → modules/game-topup/README.md
import { gameTopupController } from './modules/game-topup/game-topup.controller';
// ศูนย์คู่มือ (บทความจากหลังบ้าน) → modules/help/README.md
import { helpController } from './modules/help';
import { lineStickersController } from './modules/line-stickers/line-stickers.controller';
import { mailCodeController } from './modules/mail-codes/mail-code.controller';
import { invoiceController } from './modules/invoices/invoice.controller';
import { membershipController } from './modules/memberships/membership.controller';
import { orderController } from './modules/orders/order.controller';
import { paymentController } from './modules/payments/payment.controller';
import { productController } from './modules/products/product.controller';
// แอปพรีเมียม: แม่แบบ/คลังกฎ/สต๊อกรายจอ/ซื้อทันที → modules/premium/README.md
import { premiumController } from './modules/premium/premium.controller';
import { rentalController } from './modules/rental/rental.controller';
import { reviewController } from './modules/reviews/review.controller';
import { rewardController } from './modules/rewards/reward.controller';
import { secretaryController } from './modules/secretary/secretary-controller';
import { settingsController } from './modules/settings/settings.controller';
import { siteUpdateController } from './modules/site-updates';
import { supportController } from './modules/support/support.controller';
import { userController } from './modules/users/user.controller';
import { walletController } from './modules/wallet/wallet.controller';

/** Every /api/v1 endpoint, one controller per module. Webhooks and cron live in src/app/api. */
export const ROUTES = [
  ...rentalController,
  ...appController,
  ...settingsController,
  ...siteUpdateController,
  ...helpController,
  ...categoryController,
  ...productController,
  ...channelController,
  ...fontController,
  ...gameTopupController,
  ...lineStickersController,
  ...premiumController,
  ...mailCodeController,
  ...reviewController,
  ...cartController,
  ...couponController,
  ...discordGiftsController,
  ...orderController,
  ...inventoryController,
  ...paymentController,
  ...rewardController,
  ...membershipController,
  ...supportController,
  ...secretaryController,
  ...invoiceController,
  ...userController,
  ...walletController,
  ...adminController,
];

export const dispatch = createRouter(ROUTES);

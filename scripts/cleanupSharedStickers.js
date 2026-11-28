import 'dotenv/config';
import { collectExpiredStickers } from '../services/sharedStickerService.js';

collectExpiredStickers()
  .then((result) => { console.log(`[sticker-cleanup] inspected=${result.inspected} deleted=${result.deleted}`); process.exit(0); })
  .catch((error) => { console.error('[sticker-cleanup] failed', error); process.exit(1); });

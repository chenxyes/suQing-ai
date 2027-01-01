/**
 * 主入口：multi-tenant polling pool
 *
 * 为每个 active 微信账号开一个独立的 getUpdates 长轮询。
 * 启动时从 DB 加载，运行时通过 registerBotAccount() 动态加入。
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */

import 'dotenv/config';
import { getDb, upsertPollBuf, getPollBuf, getActiveBotAccounts, deactivateBindingIfNoCompanion } from './src/db.mjs';
import { recoverPhotoAlbumOnStartup } from './src/photo_album.mjs';
import {
  getUpdates,
  notifyStart,
  readLegacyCredentials,
  startIlinkSendDrainLoop,
  DEFAULT_BASE_URL,
} from './src/ilink.mjs';
import { handleMessage } from './src/bot.mjs';
import { startApiServer, setBotPoolHandle } from './src/api.mjs';
import { startProactiveScheduler } from './src/proactive.mjs';
import { startPlanTasks } from './src/plan_tasks.mjs';
import { loadAdminCredentials } from './src/admin.mjs';
import { log } from './src/logger.mjs';

import { createBotPool } from './src/bot_pool.mjs';

const { registerBotAccount, unregisterBotAccount, listBotPool, shutdownAll } = createBotPool({
  getUpdates, notifyStart, getPollBuf, upsertPollBuf, deactivateBindingIfNoCompanion, handleMessage, log,
});
export { registerBotAccount, unregisterBotAccount, listBotPool };

function hasBot(id) { return listBotPool().some(entry => entry.botId === String(id).trim()); }

async function bootstrap() {
  getDb();
  recoverPhotoAlbumOnStartup();
  log('info', '[Main] 数据库初始化完成');

  // 初始化管理员凭据（首次启动会生成并打印一次密码）
  loadAdminCredentials();

  // 启动 REST API
  startApiServer();
  setBotPoolHandle({ registerBotAccount, unregisterBotAccount, listBotPool });

  // 主动消息 + 计划任务
  startProactiveScheduler();
  startPlanTasks();
  // v1.10.12: iLink send 限速队列 drain loop（撞 quota 时延后重发，不丢消息）
  startIlinkSendDrainLoop();

  // 加载 DB 里所有 active 绑定
  const accounts = getActiveBotAccounts();
  log('info', `[Main] 加载 active 绑定 count=${accounts.length}`);
  for (const account of accounts) {
    registerBotAccount({
      token: account.bot_token,
      botId: account.bot_id,
      userId: account.wechat_user_id,
      accountId: account.account_id,
    });
  }

  // ── iLink 凭据加载（优先级：env > .weixin-credentials.json） ────────────
  // env 配置：ILINK_BASE_URL / ILINK_BOT_TOKEN / ILINK_BOT_ID / ILINK_USER_ID
  // 若 env 没配，则尝试读取 ./.weixin-credentials.json（由 `npm run ilink:login` 生成）
  // 两者都没有时，服务仍会启动，仅微信功能 disabled
  if (process.env.ILINK_BOT_TOKEN && process.env.ILINK_BOT_ID) {
    const envBotId = String(process.env.ILINK_BOT_ID).trim();
    if (!hasBot(envBotId)) {
      log('info', `[Main] 加载 env iLink 凭据 bot=${shortBot(envBotId)} (source=env)`);
      registerBotAccount({
        token: process.env.ILINK_BOT_TOKEN,
        botId: envBotId,
        userId: process.env.ILINK_USER_ID || '',
        baseUrl: process.env.ILINK_BASE_URL || DEFAULT_BASE_URL,
        accountId: null,
      });
    }
  } else {
    const legacy = readLegacyCredentials();
    if (legacy?.botId && legacy?.token && !hasBot(legacy.botId)) {
      log('info', `[Main] 加载 iLink 凭据文件 bot=${shortBot(legacy.botId)} (source=credentials_file)`);
      registerBotAccount({
        token: legacy.token,
        botId: legacy.botId,
        userId: legacy.userId,
        baseUrl: legacy.baseUrl,
        accountId: null,
      });
    } else {
      log('info', '[Main] 未检测到 iLink 凭据（env 或 .weixin-credentials.json）。微信功能 disabled。可运行 `npm run ilink:login` 接入。');
    }
  }

  log('info', `[Main] bot pool size=${listBotPool().length}`);
}

function shortBot(botId) { return String(botId || '').slice(0, 12); }

process.on('SIGTERM', () => {
  log('info', '[Main] SIGTERM 收到，退出中...');
  shutdownAll();
  setTimeout(() => process.exit(0), 3000);
});
process.on('SIGINT', () => {
  log('info', '[Main] SIGINT 收到，退出中...');
  shutdownAll();
  setTimeout(() => process.exit(0), 3000);
});

bootstrap().catch(err => {
  log('error', `[Main] 启动失败: ${err.message}\n${err.stack}`);
  process.exit(1);
});

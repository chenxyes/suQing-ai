/**
 * voice_pipeline.mjs — TTS → SILK 转码管线 (v1.4.0 Sprint 1)
 *
 * 调用链：
 *   text → ttsSynthesize() → mp3 Buffer → wx-voice encode → SILK Buffer + duration_ms
 *
 * v1.4.0 SILK 输出原本是为微信发语音准备的；但 iLink 协议禁止 bot outbound voice
 * （HTTP 200 静默丢弃，官方 SDK 没有 sendVoice）。所以 SILK 路径目前不在生产
 * 链路里跑，留着是为协议层将来放开后能即插即用。生产用的是 mp3 路径（浏览器
 * 端 playground 朗读 / dashboard 试听 / diary 朗读都直接播 mp3）。
 *
 * 临时文件策略：所有 mp3/silk 临时文件都在 os.tmpdir() 下，用随机名，try/finally
 * 必删。任何一步失败都不能留垃圾。
 *
 * 失败语义：抛 Error 让 caller 决定降级（不在这里 fallback 到文本）。
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */

import { log } from './logger.mjs';
import { ttsSynthesize } from './providers/tts.mjs';

/**
 * 仅做 TTS，不转 SILK。给前端"试听"路由用 (T1.5)。
 */
export async function synthesizeMp3Only(text, opts = {}) {
  if (!text || typeof text !== 'string') throw new Error('[voice_pipeline] text 必填');
  const { audio: mp3, format, provider, voice_id } = await ttsSynthesize(text, opts);
  if (format !== 'mp3') throw new Error(`[voice_pipeline] 期望 mp3 但收到 ${format}`);
  log('info', `[voice_pipeline] mp3-only provider=${provider} chars=${text.length} bytes=${mp3.length}`);
  return { mp3, provider, voice_id };
}

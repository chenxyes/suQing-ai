#!/usr/bin/env node
/**
 * 一键将本地存量静态媒体（抖音工作台素材、表情包、人物定妆照、本人形象照、约会照、衣橱图）
 * 幂等同步镜像至 Cloudflare R2 并回填 CDN 直链（保留本地热缓存）。
 *
 * 用法：
 *   node scripts/sync_media_to_r2.mjs          # 执行同步
 *   node scripts/sync_media_to_r2.mjs --dry    # 仅预览待同步项
 */
import 'dotenv/config';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  getDb,
  updateSocialDraft,
  getAppSetting,
  setAppSetting,
} from '../src/db.mjs';
import {
  getStorageStatus,
  isR2Configured,
  mirrorBufferToR2Quietly,
  mimeFromFilename,
} from '../src/storage.mjs';
import {
  getStudioMediaDir,
  getStudioMediaR2Key,
} from '../src/plugins/publishers/douyin_studio.mjs';
import {
  seedLegacyStickersIfNeeded,
  reloadStickers,
} from '../src/stickers.mjs';
import { getStickerR2Key } from '../src/sticker_studio.mjs';
import { selectReferenceImage } from '../src/visual_identity.mjs';
import {
  getUserPortraitReference,
  getUserPortraitPublicUrl,
  mirrorUserPortraitToR2,
  resolveDateImagePath,
  getDatePhotoPublicUrlMap,
  saveDatePhotoPublicUrl,
} from '../src/date_mode.mjs';
import { resolveWardrobeImagePath } from '../src/wardrobe.mjs';

const DRY = process.argv.includes('--dry');

function contentTypeForFile(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  return mimeFromFilename(lower);
}

async function main() {
  const status = getStorageStatus();
  if (!isR2Configured()) {
    console.error('❌ 未检测到 Cloudflare R2 配置（请先配置 R2_ENDPOINT / R2_BUCKET / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_PUBLIC_URL）');
    process.exit(1);
  }
  console.log(`☁️  目标 R2: bucket=${status.bucket} publicUrl=${status.publicUrl || '(未配置公开域名)'} mode=${DRY ? 'DRY-RUN' : 'SYNC'}`);

  const db = getDb();
  const stats = { studio: 0, stickers: 0, identity: 0, userPortrait: 0, dates: 0, wardrobe: 0 };

  // 1. 抖音工作台草稿素材（配图 + 配音 + 视频）
  const drafts = db.prepare('SELECT id, companion_id, media_paths_json, media_public_urls_json, audio_path, video_path FROM companion_social_drafts').all();
  for (const row of drafts) {
    let mediaList = [];
    let pubMap = {};
    try { mediaList = JSON.parse(row.media_paths_json || '[]'); } catch {}
    try { pubMap = JSON.parse(row.media_public_urls_json || '{}'); } catch {}
    if (!pubMap || typeof pubMap !== 'object' || Array.isArray(pubMap)) pubMap = {};

    const files = [...(Array.isArray(mediaList) ? mediaList : [])];
    if (row.audio_path) files.push(row.audio_path);
    if (row.video_path) files.push(row.video_path);

    let changed = false;
    const dir = getStudioMediaDir(row.companion_id, row.id);
    for (const f of files) {
      if (!f || pubMap[f]) continue;
      const abs = path.join(dir, path.basename(f));
      if (!existsSync(abs)) continue;
      const key = getStudioMediaR2Key(row.companion_id, row.id, f);
      if (DRY) {
        console.log(`[dry][studio] ${abs} -> ${key}`);
        stats.studio++;
        continue;
      }
      const r2 = await mirrorBufferToR2Quietly(key, readFileSync(abs), contentTypeForFile(f));
      if (r2?.publicUrl) {
        pubMap[f] = r2.publicUrl;
        changed = true;
        stats.studio++;
      }
    }
    if (changed && !DRY) {
      updateSocialDraft(row.id, { media_public_urls_json: pubMap });
    }
  }

  // 2. 表情包库与心愿候选图
  const stickersDir = seedLegacyStickersIfNeeded();
  const manifestPath = path.join(stickersDir, 'manifest.json');
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    let changed = false;
    for (const s of (manifest.stickers || [])) {
      if (!s?.file || s.public_url) continue;
      const abs = path.join(stickersDir, s.file);
      if (!existsSync(abs)) continue;
      const key = getStickerR2Key(s.file, { candidate: false });
      if (DRY) {
        console.log(`[dry][sticker] ${abs} -> ${key}`);
        stats.stickers++;
        continue;
      }
      const r2 = await mirrorBufferToR2Quietly(key, readFileSync(abs), mimeFromFilename(s.file));
      if (r2?.publicUrl) {
        s.public_url = r2.publicUrl;
        s.r2_ref = r2.storageRef;
        changed = true;
        stats.stickers++;
      }
    }
    if (changed && !DRY) {
      writeFileSync(manifestPath, JSON.stringify({ stickers: manifest.stickers }, null, 2) + '\n', 'utf8');
      reloadStickers();
    }
  }

  // 3. 角色定妆参考照 / 本人形象照 / 约会照 / 衣橱图
  const companions = db.prepare('SELECT id FROM companions').all();
  for (const { id } of companions) {
    // 3a. 角色定妆照
    if (!getAppSetting(`visual_ref_public_url:${id}`)) {
      const refPath = selectReferenceImage(id);
      if (refPath && existsSync(refPath)) {
        const ext = path.extname(refPath) || '.png';
        const key = `companions/${id}/identity/ref_${Date.now()}${ext}`;
        if (DRY) {
          console.log(`[dry][identity] ${refPath} -> ${key}`);
          stats.identity++;
        } else {
          const r2 = await mirrorBufferToR2Quietly(key, readFileSync(refPath), mimeFromFilename(refPath));
          if (r2?.publicUrl) {
            setAppSetting(`visual_ref_public_url:${id}`, r2.publicUrl, { secret: 0 });
            if (r2.storageRef) setAppSetting(`visual_ref_r2_ref:${id}`, r2.storageRef, { secret: 0 });
            stats.identity++;
          }
        }
      }
    }

    // 3b. 本人形象照
    if (!getUserPortraitPublicUrl(id)) {
      const userRef = getUserPortraitReference(id);
      if (userRef?.fullPath && existsSync(userRef.fullPath)) {
        if (DRY) {
          console.log(`[dry][user_portrait] ${userRef.fullPath} -> companions/${id}/user_reference/...`);
          stats.userPortrait++;
        } else {
          const r2 = await mirrorUserPortraitToR2(id, readFileSync(userRef.fullPath), mimeFromFilename(userRef.fullPath));
          if (r2?.publicUrl) stats.userPortrait++;
        }
      }
    }

    // 3c. 约会打卡照 / 赛博合影
    const sessions = db.prepare('SELECT photo_paths_json FROM companion_date_sessions WHERE companion_id = ?').all(id);
    const urlMap = getDatePhotoPublicUrlMap(id);
    for (const s of sessions) {
      let arr = [];
      try { arr = JSON.parse(s.photo_paths_json || '[]'); } catch {}
      for (const fn of arr) {
        const base = path.basename(String(fn || ''));
        if (!base || urlMap[base]) continue;
        const abs = resolveDateImagePath(id, base);
        if (!abs || !existsSync(abs)) continue;
        const key = `companions/${id}/dates/${base}`;
        if (DRY) {
          console.log(`[dry][date] ${abs} -> ${key}`);
          stats.dates++;
        } else {
          const r2 = await mirrorBufferToR2Quietly(key, readFileSync(abs), mimeFromFilename(abs));
          if (r2?.publicUrl) {
            saveDatePhotoPublicUrl(id, base, r2.publicUrl);
            urlMap[base] = r2.publicUrl;
            stats.dates++;
          }
        }
      }
    }

    // 3d. 衣橱单品图 & 试穿照补缺
    const wItems = db.prepare('SELECT id, source_image_path, source_public_url, tryon_image_path, tryon_public_url FROM companion_wardrobe WHERE companion_id = ?').all(id);
    for (const it of wItems) {
      if (it.source_image_path && !it.source_public_url) {
        const abs = resolveWardrobeImagePath(id, it.source_image_path);
        if (abs && existsSync(abs)) {
          const key = `companions/${id}/wardrobe/${path.basename(abs)}`;
          if (DRY) {
            console.log(`[dry][wardrobe-src] ${abs} -> ${key}`);
            stats.wardrobe++;
          } else {
            const r2 = await mirrorBufferToR2Quietly(key, readFileSync(abs), mimeFromFilename(abs));
            if (r2?.publicUrl) {
              db.prepare('UPDATE companion_wardrobe SET source_public_url = ? WHERE id = ?').run(r2.publicUrl, it.id);
              stats.wardrobe++;
            }
          }
        }
      }
      if (it.tryon_image_path && !it.tryon_public_url) {
        const abs = resolveWardrobeImagePath(id, it.tryon_image_path);
        if (abs && existsSync(abs)) {
          const key = `companions/${id}/wardrobe/${path.basename(abs)}`;
          if (DRY) {
            console.log(`[dry][wardrobe-tryon] ${abs} -> ${key}`);
            stats.wardrobe++;
          } else {
            const r2 = await mirrorBufferToR2Quietly(key, readFileSync(abs), mimeFromFilename(abs));
            if (r2?.publicUrl) {
              db.prepare('UPDATE companion_wardrobe SET tryon_public_url = ? WHERE id = ?').run(r2.publicUrl, it.id);
              stats.wardrobe++;
            }
          }
        }
      }
    }
  }

  console.log(`✅ R2 媒体同步完成:`, JSON.stringify(stats));
}

main().catch((e) => {
  console.error('❌ R2 同步失败:', e.message);
  process.exit(1);
});

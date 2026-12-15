/** 相册离线验收：真实 SQLite、Sharp、衣橱与投递流程，仅替换模型、时钟和外部网络。 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import sharp from 'sharp';

const root = mkdtempSync(join(tmpdir(), 'suqing-album-'));
Object.assign(process.env, {
  DB_PATH: join(root, 'album.db'), LOG_DIR: join(root, 'logs'), LOG_LEVEL: 'error',
  PHOTO_VISUAL_IDENTITY_DIR: join(root, 'visuals'), PHOTO_VISUAL_IDENTITY_ENABLED: '0',
  PHOTO_GEN_TIMEOUT_MS: '90000', PHOTO_PROGRESS_NOTICE_MS: '50000', PHOTO_TRYON_HARD_TIMEOUT_MS: '300000',
  PHOTO_AUTO_SEND_WINDOW_MS: '600000', R2_ENDPOINT: '', WEATHER_LIVE_ENABLED: '0',
  PHOTO_SEND_ENABLED: '1', PHOTO_DAILY_LIMIT_PER_COMPANION: '0', OPENROUTER_API_KEY: 'fixture', IMAGE_BEAUTIFY_ENABLED: 'false', IMAGE_PROVIDER: 'openrouter', IMAGE_MAX_REFS: '4',
});

const cwd = process.cwd();
let db;
try {
  process.chdir(root);
  const dao = await import('../src/db.mjs');
  const wardrobe = await import('../src/wardrobe.mjs');
  const { runAlbumPhotoJob, deliverAlbumPhoto, recoverPhotoAlbumOnStartup } = await import('../src/photo_album.mjs');
  db = dao.getDb();
  db.exec(`
    INSERT INTO users(id,wechat_user_id) VALUES (1,'wx');
    INSERT INTO companions(id,user_id,bot_id) VALUES (1,1,'bot');
    INSERT INTO wechat_accounts(bot_id, bot_token, wechat_user_id, companion_id) VALUES ('bot','test','wx',1);
  `);
  const png = await sharp({ create: { width: 160, height: 200, channels: 3, background: '#4983c2' } }).png().toBuffer();
  const dataUrl = 'data:image/png;base64,' + png.toString('base64');
  const scope = { companionId: 1, botId: 'bot', recipientId: 'wx' };
  const ctx = { botId: 'bot', token: 'fixture' };
  const uploads = [], messages = [];
  const deps = {
    sendAndRecord: async () => true,
    async uploadFile(options) {
      uploads.push(options);
      return { item: { type: 2 } };
    },
    async sendMessageItemDetailed(_ctx, recipient, item, token, options) {
      messages.push({ recipient, item, token, options });
      return { ok: true, status: 'accepted', clientId: 'client-' + messages.length, httpStatus: 200 };
    },
  };
  const { firePhotoTask, executeWechatAlbumCall, recordPhotoPromise } = await import('../src/bot.mjs');
  const job = { ...scope, ctx, contextToken: 'token', kind: 'wardrobe_tryon', deps };
  const { buildAlbumToolContext, classifyAlbumActionFallback, detectAlbumExplicitFastPath } = await import('../src/photo_album_tools.mjs');
  // 模型输出固定，重拍、投递、状态查询与取消走生产执行器。
  async function route(userText, { inboundImages = [], recentMessages = [] } = {}) {
    if (inboundImages.length) return null;
    const companion = { id: 1 };
    const albumContext = buildAlbumToolContext({ companion, scope });
    const explicit = detectAlbumExplicitFastPath(userText);
    const call = explicit || await classifyAlbumActionFallback({ userText, recentMessages, albumContext, deps: {
      extractStructuredInfo() {
        if (['照片呢', '還沒好嗎', '拍完沒'].includes(userText)) return { action: 'photo_status' };
        if (userText.startsWith('照片 ID: ')) return { action: 'photo_status', photo_id: userText.split(' ')[2] };
        if (['再發一次剛才那張', '再发一次刚才那张'].includes(userText)) return { action: 'resend_photo' };
        if (['不用发了', '算了不用發了'].includes(userText)) return { action: 'cancel_photo' };
        if (albumContext.hasRecentContext && ['坐著拍一張', '换个姿势看看'].includes(userText)) {
          return { action: 'retake_photo', confidence: 'high', pose_id: userText === '坐著拍一張' ? 'sitting_cafe' : 'none' };
        }
        return { action: 'none' };
      },
    } });
    if (!call) return null;
    const result = await executeWechatAlbumCall({ companion, job, userText, recentMessages, call, albumContext,
      source: explicit ? 'fast_path' : 'fallback_classifier' });
    if (!explicit && result.status === 'nothing_to_cancel') return null;
    return result.status === 'delivered' ? '' : result.fallbackReply;
  }
  const resend = (photoId, overrides) => deliverAlbumPhoto({
    photoId, ctx, contextToken: 'token', reason: 'manual_resend', deps: { ...deps, ...overrides },
  });
  const history = id => db.prepare('SELECT * FROM companion_photo_deliveries WHERE photo_id=? ORDER BY id').all(id);
  function original({ photo }) {
    const filePath = join(root, photo.id + '.png');
    writeFileSync(filePath, png, { flag: 'wx' });
    return { filePath, r2Key: 'photo/' + photo.id };
  }

  // 有新图时不能截走试穿/合影，陈旧的历史也不足以解释新拍请求。
  const archived = dao.createAlbumPhotoJob({ ...job, autoSend: false, requestId: 'days-ago', createdAt: Date.now() - 3 * 86400_000 });
  dao.markAlbumPhotoFailed(archived.id, { errorMessage: 'offline' });
  for (const text of ['靠墙拍一张', '换个姿势看看', '再拍一张', '不要拍桌子']) {
    assert.equal(await route(text, { recentMessages: [{ content: '拍张照片', created_at: '2020-01-01 00:00:00' }] }), null, text);
  }
  assert.equal(dao.getAlbumPhotoById(archived.id).is_superseded, 0);
  assert.equal(await route('先别拍了'), null);
  assert.match(await route('取消照片 ID: ' + archived.id), /没有待取消/);

  // 1–2. 实际推进定时器越过 90 秒，50 秒提示不影响后台任务；催图和并发调用均不重拍。
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let generated = 0, notices = 0;
  const slow = {
    ...job, requestId: 'slow', onProgress: () => { notices++; },
    async generate(args) {
      generated++;
      await new Promise(resolve => setTimeout(resolve, 105_000));
      return original(args);
    },
  };
  const first = runAlbumPhotoJob(slow);
  await Promise.resolve();
  const inboundImages = [{ buffer: png }];
  for (const text of ['穿这个坐着拍一张', '换个姿势看看', '算了不用发了', '照片呢']) {
    assert.equal(await route(text, { inboundImages }), null, text);
  }
  assert.equal(await route('别拍马屁了'), null);
  assert.equal(dao.getActiveGeneratingAlbumJob(scope).auto_send, 1);
  mock.timers.tick(49_999);
  assert.equal(notices, 0);
  mock.timers.tick(1);
  assert.equal(notices, 1);
  const attached = [];
  for (let i = 0; i < 3; i++) {
    assert.equal(dao.getActiveGeneratingAlbumJob(scope).request_id, 'slow');
    assert.ok(await route(['照片呢', '還沒好嗎', '拍完沒'][i]));
    attached.push(runAlbumPhotoJob(slow));
  }
  mock.timers.tick(54_999);
  assert.equal(messages.length, 0);
  assert.equal(generated, 1);
  mock.timers.tick(1);
  const { photo } = await first;
  mock.timers.reset();
  for (const task of attached) assert.equal((await task).photo.id, photo.id);
  assert.equal(photo.ready_at - photo.created_at, 105_000);
  assert.equal(photo.generation_status, 'ready');
  assert.equal(history(photo.id)[0].reason, 'auto_makeup');
  assert.equal(dao.hasAcceptedDelivery(photo.id), true);
  assert.equal(messages.length, 1);
  assert.equal(await route('不用发了'), null);

  // 3. 五次重发不另存原图、不追加生成日志、禁止进入通用重试队列。
  const files = readdirSync(root);
  for (let i = 0; i < 5; i++) assert.equal(await route('再發一次剛才那張'), '');
  assert.equal(generated, 1);
  assert.equal(history(photo.id).filter(row => row.reason === 'manual_resend' && row.status === 'accepted').length, 5);
  assert.equal(db.prepare('SELECT count(*) AS n FROM companion_photo_log').get().n, 1);
  assert.deepEqual(readdirSync(root), files);
  assert.deepEqual(readFileSync(photo.file_path), png);
  assert.equal((await sharp(uploads[0].data).metadata()).format, 'jpeg');
  assert.equal(messages.length, 6);
  assert.ok(messages.every(m => m.recipient === 'wx' && m.token === 'token' && m.options._allowQueue === false));

  // 4–5. 限流、CDN 异常绝不能被算作 accepted，失败后可继续重发。
  const retry = dao.createAlbumPhotoJob({ ...job, requestId: 'retry' });
  dao.markAlbumPhotoReady(retry.id, original({ photo: retry }));
  await resend(retry.id, {
    sendMessageItemDetailed: async () => ({ ok: false, status: 'rate_limited', httpStatus: 429, errcode: -2 }),
  });
  await resend(retry.id, { uploadFile: async () => { throw new Error('CDN unavailable'); } });
  assert.deepEqual(history(retry.id).map(row => row.status), ['rate_limited', 'failed']);
  assert.equal(history(retry.id)[0].http_status, 429);
  assert.equal(dao.hasAcceptedDelivery(retry.id), false);
  assert.deepEqual(readFileSync(dao.getAlbumPhotoById(retry.id).file_path), png);
  assert.equal(await route('照片呢'), '');
  assert.equal(dao.hasAcceptedDelivery(retry.id), true);
  assert.equal((await route('照片呢')).includes('发过'), true);

  // 6. 区分原图双端缺失、临时故障、成功从 R2 恢复。
  rmSync(photo.file_path);
  assert.equal((await resend(photo.id, { readAssetBuffer: async () => null })).code, 'asset_missing');
  const outage = await resend(photo.id, { readAssetBuffer: async () => { throw new Error('R2 unavailable'); } });
  assert.equal(outage.ok, false);
  assert.notEqual(outage.code, 'asset_missing');
  let readKey;
  assert.ok((await resend(photo.id, { readAssetBuffer: async key => { readKey = key; return { buffer: png }; } })).ok);
  assert.equal(readKey, 'r2://' + photo.r2_key);
  assert.deepEqual(readFileSync(photo.file_path), png);

  // 7–8. 真正走试穿路径，使新版先完成，检查旧版不得回写单品与组合封面。
  const companion = dao.getCompanionById(1);
  const items = ['top', 'bottom', 'shoes', 'bag', 'headwear'].map(slot => dao.createWardrobeItem({
    companionId: 1, name: slot, slot, sourceImagePath: photo.file_path,
  }));
  const render = ({ shouldUpdateCover, onTwoPass }, generateImage, outfit = [items[0]]) =>
    wardrobe.generateOutfitTryonImage(companion, outfit, { autoExpression: false, shouldUpdateCover, onTwoPass },
      { generateImage });
  const pair = { ...job, requestId: 'race', itemIds: [items[0].id] };
  let unblock;
  const pending = new Promise(resolve => { unblock = resolve; });
  const oldTask = runAlbumPhotoJob({ ...pair, poseId: 'old', generate: args => render(args, () => pending) });
  const old = dao.getActiveGeneratingAlbumJob(scope);
  assert.throws(() => dao.createAlbumPhotoJob(pair), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
  assert.throws(() => dao.supersedeActiveAlbumJobsAndCreate({ ...pair, id: old.id }));
  assert.equal(dao.getActiveGeneratingAlbumJob(scope).id, old.id);
  let replacements = 0;
  deps.generateImage = async () => { replacements++; return dataUrl; };
  const answer = await route('坐著拍一張');
  assert.match(answer, /再拍/);
  const fresh = { photo: dao.findLatestAlbumCandidate(scope) };
  assert.equal(fresh.photo.pose_id, 'sitting_cafe');
  // 等待后台重拍完成，不让旧版本提前解锁。
  async function waitFor(check) {
    const until = Date.now() + 5_000;
    while (!check() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(check(), '后台任务未按期完成');
  }
  await waitFor(() => dao.hasAcceptedDelivery(fresh.photo.id));
  fresh.photo = dao.getAlbumPhotoById(fresh.photo.id);
  assert.equal(replacements, 1);
  delete deps.generateImage;
  unblock(dataUrl);
  const stale = await oldTask;
  assert.equal(stale.photo.generation_status, 'ready');
  assert.equal(stale.photo.superseded_by, fresh.photo.id);
  assert.equal(stale.photo.auto_send, 0);
  assert.equal(history(old.id).length, 0);
  assert.equal(fresh.photo.revision, 2);
  assert.equal(dao.hasAcceptedDelivery(fresh.photo.id), true);
  assert.notEqual(stale.photo.file_path, fresh.photo.file_path);
  assert.equal(dao.getWardrobeItem(1, items[0].id).tryon_image_path, fresh.photo.file_path);
  assert.equal(wardrobe.getWardrobeComboRender(1, [items[0]]).file_path, fresh.photo.file_path);

  // 反向顺序：连续重拍，旧任务先完成时，新任务仍应阻止普通索图。
  const releases = [];
  deps.generateImage = () => new Promise(resolve => releases.push(resolve));
  assert.match(await route('换个姿势看看'), /再拍/);
  const firstRetake = dao.getActiveGeneratingAlbumJob(scope);
  await waitFor(() => releases.length === 1);
  assert.match(await route('换个姿势看看'), /再拍/);
  const secondRetake = dao.getActiveGeneratingAlbumJob(scope);
  assert.notEqual(firstRetake.pose_id, fresh.photo.pose_id);
  assert.notEqual(secondRetake.pose_id, firstRetake.pose_id);
  await waitFor(() => releases.length === 2);
  releases[0](dataUrl);
  await waitFor(() => dao.getAlbumPhotoById(firstRetake.id).generation_status === 'ready');
  assert.match(await route('取消照片 ID: ' + firstRetake.id), /换掉/);
  assert.equal(dao.getAlbumPhotoById(secondRetake.id).auto_send, 1);
  assert.equal(firePhotoTask({ companion }), undefined, '旧任务完成不应解锁普通索图');
  assert.equal(dao.getActiveGeneratingAlbumJob(scope).id, secondRetake.id);
  releases[1](dataUrl);
  await waitFor(() => dao.hasAcceptedDelivery(secondRetake.id));
  delete deps.generateImage;

  // 9. 重启只恢复状态，不重扣费，也不主动发出待投递照片。
  const interrupted = dao.createAlbumPhotoJob({ ...job, requestId: 'interrupted' });
  const ready = dao.createAlbumPhotoJob({ ...job, requestId: 'unsent' });
  dao.markAlbumPhotoReady(ready.id, original({ photo: ready }));
  const before = messages.length;
  recoverPhotoAlbumOnStartup();
  assert.equal(dao.getAlbumPhotoById(interrupted.id).generation_status, 'unknown');
  assert.match(await route('照片 ID: ' + interrupted.id + ' 呢，拍完沒'), /断了/);
  assert.equal(messages.length, before);
  assert.deepEqual(dao.listUndeliveredReadyAlbumPhotos(scope).map(row => row.id), [ready.id]);
  assert.ok((await resend(ready.id)).ok);

  // 10. 生成时解绑，或上传期间切换人设，均不可错发。
  const sentCount = messages.length;
  const switchJob = await runAlbumPhotoJob({ ...job, requestId: 'switch', generate(args) {
    db.exec('UPDATE wechat_accounts SET is_active=0');
    return original(args);
  } });
  assert.equal(history(switchJob.photo.id)[0].status, 'skipped_binding');
  db.exec('UPDATE wechat_accounts SET is_active=1');
  let binding = 1;
  await resend(ready.id, {
    getActiveWechatBinding: () => ({ companion_id: binding }),
    uploadFile: async () => { binding = 2; return { item: { type: 2 } }; },
  });
  assert.equal(history(ready.id).at(-1).status, 'skipped_binding');
  assert.equal(messages.length, sentCount);

  // 11. 超出单轮参考图预算，第二轮失败，第一轮成品仍可投递。
  const edits = [];
  const partial = await runAlbumPhotoJob({ ...job, requestId: 'two-pass', generate: args =>
    render(args, (_prompt, opts) => {
      edits.push(opts);
      if (edits.length === 2) throw new Error('pass two unavailable');
      return dataUrl;
    }, items) });
  assert.equal(edits.length, 2);
  assert.ok(edits.every(opts => opts.allowGenerationFallback === false));
  assert.equal(partial.photo.generation_status, 'degraded_ready');
  assert.equal(partial.photo.degraded_reason, 'two_pass_second_pass_failed');
  assert.deepEqual(readFileSync(partial.photo.file_path), png);
  assert.equal(dao.hasAcceptedDelivery(partial.photo.id), true);

  // 12. 自拍软超时写承诺；即使巡检与生图重叠，也只能兑现一次。
  const { deliverPhotoPromiseMakeup } = await import('../src/proactive.mjs');
  const recipient = { ...companion, last_photo_at: null, wechat_user_id: 'wx' };
  const due = () => dao.listDueHerPromises(1, { now: '2099-01-01T00:00:00.000Z' });
  const record = row => recordPhotoPromise(1, { userText: '拍张自拍', reason: 'timeout', photo: row });
  const selfie = { ...job, kind: 'selfie', requestId: 'late-selfie' };
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() - 120_000 });
  // 工具自身只启动拍摄，planner 婉拒时由本轮主模型统一回复。
  let planned = 0, duplicateLines = 0;
  const toolStart = await executeWechatAlbumCall({
    call: { name: 'take_new_photo', arguments: { confidence: 'high' } },
    companion: recipient, binding: {}, userText: '拍张新的自拍', msg: { fromUser: 'wx', contextToken: 'token' },
    job: { ...job, deps: { ...deps,
      planPhotoMessage: async () => { planned++; return { shouldSendPhoto: false, declineCaption: '稍等' }; },
      sendAndRecord: async () => { duplicateLines++; },
    } },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(toolStart.status, 'new_photo_started');
  assert.equal(planned, 1);
  assert.equal(duplicateLines, 0);
  const noticesSent = [];
  let selfies = 0;
  let notifyModel;
  const started = new Promise(resolve => { notifyModel = resolve; });
  mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === dataUrl) return new Response(png);
    if (url !== 'https://openrouter.ai/api/v1/chat/completions' || !JSON.parse(options.body).modalities?.includes('image')) {
      throw new Error('offline');
    }
    selfies++;
    notifyModel();
    await new Promise(resolve => setTimeout(resolve, 120_000));
    return Response.json({ choices: [{ message: { images: [dataUrl] } }] });
  });
  const late = firePhotoTask({
    companion, photoCompanion: recipient, ctx, botId: scope.botId, binding: {}, gate: {},
    msg: { fromUser: scope.recipientId, contextToken: 'token', msgId: selfie.requestId }, userText: '拍张自拍',
  }, {
    ...deps, sleep: async () => {},
    sendAndRecord: async (_ctx, _to, text) => { noticesSent.push(text); return true; },
    planPhotoMessage: async () => ({ shouldSendPhoto: true, shotMode: 'SELFIE',
      imagePrompt: 'A natural selfie in a light blue sweater by a sunny window' }),
  });
  await Promise.race([started, late]);
  assert.equal(selfies, 1);
  mock.timers.tick(50_000);
  assert.match(noticesSent.at(-1), /找角度/);
  mock.timers.tick(39_999);
  assert.equal(due().length, 0);
  mock.timers.tick(1);
  const [promise] = due();
  assert.equal(JSON.parse(promise.promise_payload).reason, 'timeout');
  assert.equal(JSON.parse(promise.promise_payload).request_id, selfie.requestId);
  assert.equal(dao.getActiveGeneratingAlbumJob(selfie).promise_loop_id, promise.id);
  const other = dao.createAlbumPhotoJob({ ...selfie, requestId: 'cancel-selfie' });
  record(other);
  assert.equal(due().length, 2, '同一时刻的两项拍摄承诺不能合并');
  dao.cancelActiveAlbumAutoSend({ ...scope, requestId: other.request_id });
  assert.deepEqual(due().map(row => row.id), [promise.id]);
  dao.markAlbumPhotoReady(other.id, original({ photo: other }));
  await deliverPhotoPromiseMakeup(recipient, ctx, promise, deps);
  assert.equal(dao.listAlbumCandidates(selfie).length, 1);
  mock.timers.tick(30_000);
  const delivered = await late;
  mock.timers.reset();
  assert.equal(delivered.photo.kind, 'selfie');
  assert.deepEqual(readFileSync(delivered.photo.file_path), png);
  assert.equal(selfies, 1);
  assert.ok(delivered.delivery.ok);
  assert.equal(due().length, 0);
  assert.equal(db.prepare('SELECT status FROM companion_open_loops WHERE id=?').get(promise.id).status, 'resolved');
  // 模拟 accepted 落库后、承诺结案前进程中断。下次巡检须直接结案。
  db.prepare("UPDATE companion_open_loops SET status='open' WHERE id=?").run(promise.id);
  await deliverPhotoPromiseMakeup(recipient, ctx, due()[0], deps);
  assert.equal(due().length, 0);
  assert.equal(history(delivered.photo.id).length, 1);
  // 中途重启的承诺不得触发自动补拍，也不能挡住下一笔承诺。
  const lost = dao.createAlbumPhotoJob({ ...selfie, requestId: 'lost' });
  record(lost);
  assert.equal(due().length, 1);
  recoverPhotoAlbumOnStartup();
  assert.equal(due().length, 0);
  // 未曾投递的成品走纯投递，重叠巡检不重复发送。
  const owed = dao.createAlbumPhotoJob({ ...selfie, requestId: 'owed' });
  record(owed);
  dao.markAlbumPhotoReady(owed.id, original({ photo: owed }));
  const [unfulfilled] = due();
  await Promise.all([1, 2].map(() => deliverPhotoPromiseMakeup(recipient, ctx, unfulfilled, deps)));
  assert.deepEqual(history(owed.id).map(row => row.reason), ['promise_makeup']);
  assert.equal(dao.hasAcceptedDelivery(owed.id), true);
  assert.equal(selfies, 1, '承诺巡检不应重复生图');
  assert.equal(due().length, 0);

  // 取消和超过自动补发窗口均静默入册。
  for (const requestId of ['cancel', 'expired']) {
    let finish;
    const generation = new Promise(resolve => { finish = resolve; });
    const task = runAlbumPhotoJob({
      ...job, requestId, createdAt: requestId === 'expired' ? Date.now() - 600_001 : Date.now(),
      generate: async args => { await generation; assert.ok(!args.shouldUpdateCover()); return original(args); },
    });
    if (requestId === 'cancel') assert.match(await route('算了不用發了'), /不发/);
    finish();
    const { photo: silent } = await task;
    assert.equal(silent.generation_status, 'ready');
    assert.equal(history(silent.id).length, 0);
  }
  // 非穿搭照片即使元数据相似也不可跨请求投递。穿搭仅复用同指纹原图。
  for (const kind of ['scenery', 'date_photo', 'selfie', 'wardrobe_tryon', 'today_ootd', 'delivery_unbox']) {
    const wardrobeKind = !['scenery', 'date_photo', 'selfie'].includes(kind);
    const common = { ...job, kind, comboKey: wardrobeKind || kind === 'selfie' ? '42' : '' };
    const prior = dao.createAlbumPhotoJob({ ...common, activity: '公园' });
    dao.markAlbumPhotoReady(prior.id, original({ photo: prior }));
    const latest = dao.createAlbumPhotoJob({ ...common, activity: '海边' });
    dao.markAlbumPhotoFailed(latest.id, { errorMessage: 'offline' });
    const answer = await route('再发一次刚才那张');
    if (wardrobeKind) assert.equal(answer, '');
    else assert.match(answer, /没拍成功/);
    assert.equal(history(prior.id).length, wardrobeKind ? 1 : 0);
  }
  const unknown = dao.createAlbumPhotoJob({ ...job, kind: 'scenery', comboKey: '' });
  recoverPhotoAlbumOnStartup();
  assert.match(await route('再发一次刚才那张'), /没法确认/);
  assert.equal(history(unknown.id).length, 0);

  // 非关键流水写入失败，不应让已入册照片错过投递。
  db.exec("CREATE TRIGGER reject_log BEFORE INSERT ON companion_photo_log BEGIN SELECT RAISE(ABORT, 'log unavailable'); END");
  const logFailure = await runAlbumPhotoJob({ ...job, requestId: 'bad-log', generate: original });
  db.exec('DROP TRIGGER reject_log');
  assert.equal(logFailure.photo.generation_status, 'ready');
  assert.ok(logFailure.delivery.ok);

  // 单轮硬超时不会释放过期结果去覆盖封面，双轮延长至 360 秒。
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let release;
  const timeout = runAlbumPhotoJob({
    ...job, requestId: 'hard-limit', generate: args => new Promise(resolve => {
      release = () => {
        assert.ok(!args.shouldUpdateCover());
        resolve(original(args));
      };
    }),
  });
  await Promise.resolve();
  const cutoff = dao.getActiveGeneratingAlbumJob(scope);
  mock.timers.tick(300_000);
  await assert.rejects(timeout, /album_generation_timeout/);
  assert.equal(dao.getAlbumPhotoById(cutoff.id).generation_status, 'gen_failed');
  release();
  const double = runAlbumPhotoJob({
    ...job, requestId: 'extended-limit', generate: async args => {
      args.onTwoPass();
      await new Promise(resolve => setTimeout(resolve, 330_000));
      return original(args);
    },
  });
  await Promise.resolve();
  mock.timers.tick(330_000);
  assert.ok((await double).delivery.ok);
  process.env.PHOTO_TRYON_HARD_TIMEOUT_MS = '420000';
  const extended = runAlbumPhotoJob({
    ...job, requestId: 'custom-limit', generate: async args => {
      args.onTwoPass();
      await new Promise(resolve => setTimeout(resolve, 390_000));
      return original(args);
    },
  });
  await Promise.resolve();
  mock.timers.tick(390_000);
  assert.ok((await extended).delivery.ok);
  mock.timers.reset();
  assert.ok(!readdirSync(root).includes(cutoff.id + '.png'));
  assert.equal(history(cutoff.id).length, 0);
  assert.throws(() => dao.deleteCompanionForAccount(2, 1), { code: 'FORBIDDEN' });
  const deleted = dao.deleteCompanionForAccount(1, 1);
  assert.ok(deleted.albumAssets.includes(photo.file_path));
  assert.ok(deleted.albumAssets.includes('r2://' + photo.r2_key));
  assert.ok(deleted.cleaned.companion_photo_deliveries > 0);
  assert.equal(dao.getAlbumPhotoById(photo.id), null);
  console.log('photo album: scenarios 1–12, cancellation, expiry and deletion passed');
} finally {
  mock.timers.reset();
  mock.restoreAll();
  db?.close();
  process.chdir(cwd);
  rmSync(root, { recursive: true, force: true });
}

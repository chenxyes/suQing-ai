/**
 * Phase 1 回归验证：状态同步（/today 约会接管、区间防污染、前端单一权威）与日程防重/节假日/昼间天气/服饰解耦。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiyu-state-sync-'));
process.env.XIYU_DATA_DIR = tmpDir;
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.LOG_DIR = path.join(tmpDir, 'logs');
process.env.AUTH_SECRET = 'state-sync-test-secret';
process.env.TZ = 'Asia/Shanghai';

function invokeApp(app, { method = 'GET', url, headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = '127.0.0.1';
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    let jsonBuf = null;
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      jsonBuf = Buffer.from(JSON.stringify(body), 'utf8');
      if (!req.headers['content-type']) req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(jsonBuf.length);
    }
    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    const chunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    res.write = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      return origWrite(chunk, encoding, cb);
    };
    res.end = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      origEnd(chunk, encoding, cb);
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = raw ? JSON.parse(raw) : null; } catch {}
      resolve({ status: res.statusCode, text: raw, json });
    };
    res.on('error', reject);
    app.handle(req, res);
    setImmediate(() => {
      if (jsonBuf) req.push(jsonBuf);
      req.push(null);
    });
  });
}

try {
  const {
    getDb,
    getCompanionById,
    createWardrobeItem,
    saveDailySchedule,
    getDateSessionById,
    createUserAccount,
    createCompanionForAccount,
  } = await import('../src/db.mjs');
  const { signToken } = await import('../src/auth.mjs');
  const { createApiApp } = await import('../src/api.mjs');
  const {
    buildTodayViewState,
    isScheduleItemOverlappedByDateSessions,
    getFreshActiveDateSession,
    startDateSession,
    settleDateSession,
  } = await import('../src/date_mode.mjs');
  const {
    isStatutoryHolidayDate,
    buildScheduleOutfitRuleHint,
    buildRecentSchedulesDedupHint,
    buildScheduleDaytimeWeatherHint,
  } = await import('../src/plan_tasks.mjs');
  const {
    setCachedWeatherForTest,
    clearWeatherCacheForTest,
  } = await import('../src/utils/weather.mjs');

  const db = getDb();
  db.pragma('foreign_keys = OFF');
  db.prepare('INSERT OR IGNORE INTO users (id, wechat_user_id) VALUES (99, ?)').run('wx-state-sync');
  db.prepare("INSERT OR IGNORE INTO companions (id, user_id, bot_id, name, age, role_title) VALUES (99, 99, 'bot-state-sync', '溪语', 22, '插画师')").run();
  const comp = getCompanionById(99);
  assert.ok(comp?.id);

  const sched = {
    mood_arc: '自在开心',
    mood_segments: {
      morning: '早起伸个懒腰',
      afternoon: '和闺蜜逛商场超开心',
      evening: '回家敷个面膜追剧',
    },
    items: [
      { time: '09:00', activity: '吃早饭喝热豆浆', importance: 4 },
      { time: '12:00', activity: '午饭吃妈妈做的番茄牛腩面', importance: 6 },
      { time: '14:23', activity: '穿棕色针织开衫出门，和闺蜜逛商场', importance: 7 },
      { time: '15:00', activity: '和闺蜜逛商场挑新包', importance: 7 },
      { time: '19:00', activity: '晚饭后散步听歌', importance: 5 },
    ],
  };

  // 1. 活跃约会覆盖 /today：有日程、有穿搭快照、屏蔽独处 mood、正确回溯约会前“刚才”
  const activeSession = {
    id: 11,
    status: 'active',
    activity_type: 'custom',
    title: '元旦閒逛',
    scene: '和他一起元旦閒逛',
    started_at: '2027-01-01T14:00:00+08:00',
    outfit_snapshot: [
      { name: '冬季象牙白毛衣', color: '象牙白' },
      { name: '牛仔裤', color: '' },
    ],
  };
  const duringDate = buildTodayViewState({
    sched,
    activeSession,
    recentSessions: [activeSession],
    now: new Date('2027-01-01T14:23:00+08:00'),
  });
  assert.equal(duringDate.has_schedule, true);
  assert.equal(duringDate.active_date_session?.short_label, '约会：元旦閒逛');
  assert.equal(duringDate.active_date_session?.missing_label, '正在身边 💕');
  assert.equal(duringDate.outfit_summary, '本次搭配：冬季象牙白毛衣 + 牛仔裤');
  assert.equal(duringDate.current_activity?.is_date, true);
  assert.equal(duringDate.current_activity?.activity, '和他一起元旦閒逛');
  assert.equal(duringDate.previous_activity?.activity, '午饭吃妈妈做的番茄牛腩面');
  assert.equal(duringDate.segment_mood, null, '约会中不回退独处情绪段');
  assert.equal(duringDate.mood_arc, null);

  // 2. 无日程 + 空穿搭快照：has_schedule 保持 false，约会照常显示且不编造衣服
  const noOutfitSession = {
    id: 12,
    status: 'active',
    activity_type: 'custom',
    title: '午后散步',
    scene: '和他一起江边散步',
    started_at: '2027-01-01T14:10:00+08:00',
    outfit_snapshot: [],
  };
  const noSchedActive = buildTodayViewState({
    sched: null,
    activeSession: noOutfitSession,
    recentSessions: [noOutfitSession],
    now: new Date('2027-01-01T14:30:00+08:00'),
  });
  assert.equal(noSchedActive.has_schedule, false);
  assert.equal(noSchedActive.outfit_summary, '', '空快照不得编造服装');
  assert.equal(noSchedActive.current_activity?.is_date, true);

  // 3. 跨午夜（23:50 开始，次日 00:10 查看）：不按 HH:mm 误抓次日计划作为“刚才”，隐藏 previous_activity
  const overnightSession = {
    id: 13,
    status: 'active',
    title: '跨年散步',
    scene: '和他一起跨年散步',
    started_at: '2027-01-01T23:50:00+08:00',
    outfit_snapshot: [],
  };
  const nextDaySched = {
    items: [
      { time: '00:05', activity: '凌晨放烟花', importance: 6 },
      { time: '08:30', activity: '睡醒吃早点', importance: 4 },
    ],
  };
  const crossMidnight = buildTodayViewState({
    sched: nextDaySched,
    activeSession: overnightSession,
    recentSessions: [overnightSession],
    now: new Date('2027-01-02T00:10:00+08:00'),
  });
  assert.equal(crossMidnight.previous_activity, null, '跨午夜时不误抓当日 HH:mm 作为刚才');

  // 4. 已结束约会（14:00–16:00）覆盖 15:00 逛商场：16:05 不得退回 15:00 逛商场
  const endedSession = {
    id: 14,
    status: 'settled',
    title: '元旦閒逛',
    scene: '和他一起元旦閒逛',
    started_at: '2027-01-01T14:00:00+08:00',
    ended_at: '2027-01-01T16:00:00+08:00',
  };
  const afterDate = buildTodayViewState({
    sched,
    activeSession: null,
    recentSessions: [endedSession],
    now: new Date('2027-01-01T16:05:00+08:00'),
  });
  assert.equal(afterDate.active_date_session, null);
  assert.equal(afterDate.current_activity?.is_post_date, true);
  assert.ok(afterDate.current_activity?.activity?.includes('刚结束约会'));
  assert.equal(afterDate.previous_activity?.activity, '午饭吃妈妈做的番茄牛腩面');
  assert.equal(afterDate.segment_mood, null, '刚结束约会不得透出冲突独处情绪段');
  assert.equal(afterDate.mood_arc, null, '刚结束约会不得透出冲突全天 mood_arc');

  // 4b. P2-1 反例：约会区间内没有计划（只有 12:00 午饭与 17:00 晚饭），16:01 不得退回 12:00 午饭，17:05 正常恢复晚饭
  const sparseSched = {
    mood_arc: '自在开心',
    mood_segments: {
      morning: '早起伸懒腰',
      afternoon: '下午原本宅家看剧',
      evening: '晚上散步很舒服',
    },
    items: [
      { time: '12:00', activity: '午饭吃番茄牛腩面', importance: 6 },
      { time: '17:00', activity: '傍晚出门吃晚饭', importance: 6 },
    ],
  };
  const postDateNoGapItem = buildTodayViewState({
    sched: sparseSched,
    activeSession: null,
    recentSessions: [endedSession],
    now: new Date('2027-01-01T16:01:00+08:00'),
  });
  assert.equal(postDateNoGapItem.current_activity?.is_post_date, true, '16:01 应显示刚结束约会而非退回 12:00 午饭');
  assert.ok(postDateNoGapItem.current_activity?.activity?.includes('刚结束约会'));
  assert.equal(postDateNoGapItem.previous_activity?.activity, '午饭吃番茄牛腩面');
  assert.equal(postDateNoGapItem.segment_mood, null);
  assert.equal(postDateNoGapItem.mood_arc, null);

  const resumedAfterNextItem = buildTodayViewState({
    sched: sparseSched,
    activeSession: null,
    recentSessions: [endedSession],
    now: new Date('2027-01-01T17:05:00+08:00'),
  });
  assert.equal(resumedAfterNextItem.current_activity?.activity, '傍晚出门吃晚饭', '17:00 到达后恢复正常日程');
  assert.equal(resumedAfterNextItem.segment_mood, '下午原本宅家看剧');
  assert.equal(resumedAfterNextItem.mood_arc, '自在开心');

  // 无日程时结束后不残留卡片
  const afterNoSched = buildTodayViewState({
    sched: null,
    activeSession: null,
    recentSessions: [endedSession],
    now: new Date('2027-01-01T16:05:00+08:00'),
  });
  assert.equal(afterNoSched.has_schedule, false);
  assert.equal(afterNoSched.current_activity, null);

  // 5. 区间重叠判定
  assert.equal(isScheduleItemOverlappedByDateSessions('2027-01-01', '15:00', [endedSession]), true);
  assert.equal(isScheduleItemOverlappedByDateSessions('2027-01-01', '12:00', [endedSession]), false);
  assert.equal(isScheduleItemOverlappedByDateSessions('2027-01-01', '19:00', [endedSession]), false);

  // 5b. P1 过期约会截止时间封顶与延迟清理（未访问面板 + 23:31 延迟清理 + 跨日 05:00 + 手动结算）
  const staleStart = new Date('2027-01-01T08:00:00+08:00');
  const staleActive = startDateSession(comp.id, { title: '早起逛西湖', scene: '和他逛西湖', now: staleStart });
  db.prepare('UPDATE companion_date_sessions SET updated_at = ? WHERE id = ?').run(staleStart.toISOString(), staleActive.id);
  const staleRow = getDateSessionById(comp.id, staleActive.id);
  const check2330 = new Date('2027-01-01T23:30:00+08:00').getTime();
  // 未访问面板、仍为 status='active' 时，23:30 归档判定应将有效结束时间封顶在 +8h (16:00)，保留 07:00 与 19:00
  assert.equal(isScheduleItemOverlappedByDateSessions('2027-01-01', '07:00', [staleRow], { nowMs: check2330 }), false);
  assert.equal(isScheduleItemOverlappedByDateSessions('2027-01-01', '10:00', [staleRow], { nowMs: check2330 }), true);
  assert.equal(isScheduleItemOverlappedByDateSessions('2027-01-01', '19:00', [staleRow], { nowMs: check2330 }), false);

  // 23:31 延迟调用 getFreshActiveDateSession：自动转 abandoned，且 ended_at 记在 16:00+08:00 (08:00Z)，不记为 23:31
  const cleanedAt2331 = getFreshActiveDateSession(comp.id, { now: new Date('2027-01-01T23:31:00+08:00') });
  assert.equal(cleanedAt2331, null);
  const abandonedRow = getDateSessionById(comp.id, staleActive.id);
  assert.equal(abandonedRow.status, 'abandoned');
  assert.equal(abandonedRow.ended_at, '2027-01-01T08:00:00.000Z');
  assert.equal(isScheduleItemOverlappedByDateSessions('2027-01-01', '07:00', [abandonedRow]), false);
  assert.equal(isScheduleItemOverlappedByDateSessions('2027-01-01', '10:00', [abandonedRow]), true);
  assert.equal(isScheduleItemOverlappedByDateSessions('2027-01-01', '19:00', [abandonedRow]), false);

  // 跨日 05:00 截止：23:50 开始、04:00 仍有互动，06:00 触发清理时 ended_at 应记在次日 05:00+08:00 (2027-01-01T21:00:00.000Z)
  const nightSession = startDateSession(comp.id, { title: '跨夜散步', scene: '跨夜聊天', now: new Date('2027-01-01T23:50:00+08:00') });
  db.prepare('UPDATE companion_date_sessions SET updated_at = ? WHERE id = ?').run('2027-01-02T04:00:00+08:00', nightSession.id);
  assert.equal(getFreshActiveDateSession(comp.id, { now: new Date('2027-01-02T06:00:00+08:00') }), null);
  const crossDayAbandoned = getDateSessionById(comp.id, nightSession.id);
  assert.equal(crossDayAbandoned.status, 'abandoned');
  assert.equal(crossDayAbandoned.ended_at, '2027-01-01T21:00:00.000Z');

  // 手动正常结算仍尊重实际结束时间
  const manualStart = new Date('2027-01-02T10:00:00+08:00');
  const manualSession = startDateSession(comp.id, { title: '下午茶', scene: '喝下午茶', now: manualStart });
  const manualEnd = new Date('2027-01-02T12:15:00+08:00');
  const settledRes = await settleDateSession(comp.id, { sessionId: manualSession.id, now: manualEnd, skipEmbedding: true });
  assert.equal(settledRes.settled, true);
  assert.equal(settledRes.session.ended_at, manualEnd.toISOString());

  // 5c. P2 反例：未先调用 getFreshActiveDateSession，21:00 直接开第二场约会时，08:00 过期旧会话应按 16:00 归档，不吞掉 19:00 晚间活动
  const oldExpiredStart = new Date('2027-01-01T08:00:00+08:00');
  const oldExpiredSession = startDateSession(comp.id, { title: '早起约会', scene: '早起散步', now: oldExpiredStart });
  db.prepare('UPDATE companion_date_sessions SET updated_at = ? WHERE id = ?').run(oldExpiredStart.toISOString(), oldExpiredSession.id);
  const eveningStart = new Date('2027-01-01T21:00:00+08:00');
  const secondSession = startDateSession(comp.id, { title: '晚间散步', scene: '和他一起晚间散步', now: eveningStart });
  const oldAfterSecond = getDateSessionById(comp.id, oldExpiredSession.id);
  assert.equal(oldAfterSecond.status, 'abandoned');
  assert.equal(oldAfterSecond.ended_at, '2027-01-01T08:00:00.000Z', '直接开新约会时旧超时会话 ended_at 不得被写成 21:00');
  const checkAt2330 = new Date('2027-01-01T23:30:00+08:00').getTime();
  assert.equal(isScheduleItemOverlappedByDateSessions('2027-01-01', '07:00', [oldAfterSecond, secondSession], { nowMs: checkAt2330 }), false);
  assert.equal(isScheduleItemOverlappedByDateSessions('2027-01-01', '10:00', [oldAfterSecond, secondSession], { nowMs: checkAt2330 }), true);
  assert.equal(isScheduleItemOverlappedByDateSessions('2027-01-01', '19:00', [oldAfterSecond, secondSession], { nowMs: checkAt2330 }), false);
  // 清理避免影响后续 HTTP 测试
  await settleDateSession(comp.id, { sessionId: secondSession.id, now: new Date('2027-01-01T22:00:00+08:00'), skipEmbedding: true });

  // 直接手动结算已超时会话时，ended_at 同样封顶至过期截止时间
  const expiredManualStart = new Date('2027-01-03T08:00:00+08:00');
  const expiredManual = startDateSession(comp.id, { title: '清晨散步', scene: '清晨散步', now: expiredManualStart });
  db.prepare('UPDATE companion_date_sessions SET updated_at = ? WHERE id = ?').run(expiredManualStart.toISOString(), expiredManual.id);
  const expiredSettled = await settleDateSession(comp.id, { sessionId: expiredManual.id, now: new Date('2027-01-03T21:00:00+08:00'), skipEmbedding: true });
  assert.equal(expiredSettled.settled, true);
  assert.equal(expiredSettled.session.ended_at, '2027-01-03T08:00:00.000Z');

  // 5d. P1 完整应用挂载 HTTP 闭环回归：start (201) -> /today (200) -> end (200, 非 404) -> /today (200, 清空活跃会话)
  const app = createApiApp();
  const acc = createUserAccount({ username: 'date_http_user', email: 'date-http@example.invalid', passwordHash: 'x' });
  const tok = signToken({ id: acc.id, username: acc.username });
  const httpComp = createCompanionForAccount(acc.id, { name: '素清', age: 22, role_title: '插画师' });
  const authHeaders = { Authorization: `Bearer ${tok}` };

  const resStart = await invokeApp(app, {
    method: 'POST',
    url: `/api/companions/${httpComp.id}/date-mode/start`,
    headers: authHeaders,
    body: { activity_type: 'custom', title: '江边吹风', scene: '和他一起江边吹风' },
  });
  assert.equal(resStart.status, 201, `start 应返回 201，实测 ${resStart.status} ${resStart.text}`);
  const httpSessionId = resStart.json?.data?.session?.id;
  assert.ok(httpSessionId);

  const resTodayDuring = await invokeApp(app, {
    method: 'GET',
    url: `/api/companions/${httpComp.id}/today`,
    headers: authHeaders,
  });
  assert.equal(resTodayDuring.status, 200);
  assert.equal(resTodayDuring.json?.data?.active_date_session?.id, httpSessionId);

  const resEnd = await invokeApp(app, {
    method: 'POST',
    url: `/api/companions/${httpComp.id}/date-mode/end`,
    headers: authHeaders,
    body: { session_id: httpSessionId, note: '散步很开心' },
  });
  assert.equal(resEnd.status, 200, `end 不得返回 404，实测 ${resEnd.status} ${resEnd.text}`);
  assert.equal(resEnd.json?.data?.settled, true);
  assert.equal(getDateSessionById(httpComp.id, httpSessionId)?.status, 'settled');

  const resTodayAfter = await invokeApp(app, {
    method: 'GET',
    url: `/api/companions/${httpComp.id}/today`,
    headers: authHeaders,
  });
  assert.equal(resTodayAfter.status, 200);
  assert.equal(resTodayAfter.json?.data?.active_date_session, null);
  assert.equal(resTodayAfter.json?.data?.current_activity, null);

  // 6. 法定放假与节日气氛拆分
  assert.deepEqual(isStatutoryHolidayDate('2027-01-01'), { isHolidayOff: true, festivalName: '元旦' });
  assert.deepEqual(isStatutoryHolidayDate('2027-10-02'), { isHolidayOff: true, festivalName: '' });
  assert.deepEqual(isStatutoryHolidayDate('2027-05-20'), { isHolidayOff: false, festivalName: '520' });
  assert.deepEqual(isStatutoryHolidayDate('2027-12-24'), { isHolidayOff: false, festivalName: '平安夜' });

  // 7. 近 5 天去重严格过滤超窗历史
  saveDailySchedule(comp.id, '2026-12-20', [{ time: '12:00', activity: '十几天前去吃火锅', importance: 6 }], null);
  saveDailySchedule(comp.id, '2026-12-30', [{ time: '12:00', activity: '两天前去天目里喝美式', importance: 6 }], null);
  const dedupHint = buildRecentSchedulesDedupHint(comp.id, '2027-01-01', { days: 5 });
  assert.ok(dedupHint.includes('两天前去天目里喝美式'), '保留 5 天内日程去重参考');
  assert.ok(!dedupHint.includes('十几天前去吃火锅'), '过滤超过 5 天窗口的历史日程');

  // 8. 日程服饰解耦：禁止具体服饰名，即使休息日有用户礼物也不在日程注入具体单品名
  createWardrobeItem({
    companionId: comp.id,
    slot: 'outerwear',
    category: '外套',
    name: '草莓熊毛绒开衫',
    color: '奶粉色',
    giftedBy: 'user',
    status: 'wearing',
  });
  const outfitRule = buildScheduleOutfitRuleHint(comp.id, { isRestDay: true });
  assert.ok(outfitRule.includes('严禁在日程中凭空编造具体衣服款式、材质或颜色'));
  assert.ok(!outfitRule.includes('草莓熊毛绒开衫'), '日程规则不得写死具体单品名');

  // 9. 时段天气：凌晨 00:30 不注入，白天 10:00 有有效快照才注入
  const morningNow = new Date('2027-01-01T10:00:00+08:00');
  setCachedWeatherForTest({
    city: '杭州',
    conditionZh: '晴',
    tempC: 11,
    apparentTempC: 10,
    tempMinC: 4,
    tempMaxC: 13,
  }, { now: morningNow });
  assert.equal(buildScheduleDaytimeWeatherHint('2027-01-01', new Date('2027-01-01T00:30:00+08:00')), '');
  const daytimeWeatherHint = buildScheduleDaytimeWeatherHint('2027-01-01', morningNow);
  assert.ok(daytimeWeatherHint.includes('杭州') && daytimeWeatherHint.includes('11℃'));
  clearWeatherCacheForTest();

  // 10. 前端接线静态断言
  const dashHtml = fs.readFileSync(new URL('../public/app/dashboard.html', import.meta.url), 'utf8');
  const dashJs = fs.readFileSync(new URL('../public/app/dashboard.js', import.meta.url), 'utf8');
  assert.ok(dashHtml.includes('id="daily-thought-title"'));
  assert.ok(dashHtml.includes('id="now-date-badge"'));
  assert.ok(dashHtml.includes('id="now-outfit"'));
  const thoughtPlayBtn = dashHtml.match(/<button id="btn-thought-play"[\s\S]*?<\/button>/);
  assert.ok(thoughtPlayBtn && thoughtPlayBtn[0].includes('data-lucide="volume-2"'));
  assert.ok(!thoughtPlayBtn[0].includes('🔊'), '朗读按钮不应保留糊掉的系统 emoji');
  assert.ok(dashJs.includes('_nowCardReqSeq'));
  assert.ok(dashJs.includes('visibilitychange'));
  assert.ok(dashJs.includes('__refreshCompanionLiveStatus'));
  assert.ok(dashJs.includes('__invalidateActiveDateLiveState'));
  assert.ok(dashJs.includes('_dateStatePendingMode'));
  assert.ok(!dashJs.includes('_dateStatePendingRefresh'), 'P3 应使用区分 syncing/error 的 _dateStatePendingMode');

  const planTasksSrc = fs.readFileSync(new URL('../src/plan_tasks.mjs', import.meta.url), 'utf8');
  const archiveFnSlice = planTasksSrc.slice(planTasksSrc.indexOf('async function runArchiveDailySchedule'), planTasksSrc.indexOf('async function runDailySchedules'));
  assert.ok(archiveFnSlice.includes('isScheduleItemOverlappedByDateSessions'), '23:30 归档应剔除约会区间覆盖的独处计划');

  console.log('state_sync_schedule_check: all assertions passed');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

import assert from 'node:assert/strict';
import { generateGroundedReply, usesGroundedReplies } from '../src/reply_pipeline.mjs';
import { CHAT_FALLBACK } from '../src/chat_response.mjs';

process.env.BEHAVIOR_ENABLED = 'true';
const companion = { id: 2, user_id: 3, name: '苏晴', age: 24, memory_enabled: 1, relationship_stage: '恋人', first_love: 1,
  personality_tags: ['安静', '直接'], hobbies: ['摄影'], no_pressure: true, reply_length: '简短(1-2句)',
  persona_prompt: '喜欢雨天，表达自然。', max_tokens: 400 };
const options = { companion, userText: '味道还不错', events: [],
  history: [{ id: 1, role: 'user', content: '今晚吃了番茄面' }, { id: 2, role: 'assistant', content: '自己煮的还是买的？' }],
  memories: [{ id: 1, companion_id: 2, user_id: 3, content: '不可靠的历史摘要', memory_type: 'daily_summary' }],
  shapingHint: '询问就直接问，不追加训话。' };
let generations = 0, reviews = 0;
const result = await generateGroundedReply(options, {
  search: async () => '检索资料：番茄面',
  generate: async (system, history, input, params, ctx) => {
    generations++;
    assert.equal(input, options.userText);
    assert.deepEqual(history, options.history.map(({ role, content }) => ({ role, content })));
    assert.ok(!system.includes('不可靠的历史摘要'));
    assert.ok(!system.includes(options.userText), 'current input is not duplicated in the system prompt');
    assert.ok(!system.includes('自己煮的还是买的'), 'history is passed as actual role messages, not repeated in system');
    for (const fragment of ['苏晴', '摄影', '喜欢雨天', '询问就直接问']) assert.ok(system.includes(fragment));
    assert.ok(!system.includes('最突出的特质之一'), 'legacy persona narrative is replaced');
    assert.equal(ctx.companionId, companion.id);
    assert.equal(ctx.purpose, 'reply');
    assert.equal(ctx.searchContext, '检索资料：番茄面');
    assert.equal(params.max_tokens, 400);
    return '那看来是买对了。';
  },
  review: async ({ draft, context, persona }) => {
    reviews++;
    assert.equal(draft, '那看来是买对了。');
    assert.equal(context.current.text, options.userText);
    assert.equal(context.history[1].role, 'assistant');
    assert.equal(context.facts.length, 0, 'unanswered choice and summary cannot become user facts');
    assert.equal(persona.name, '苏晴');
    assert.equal(context.webSearch, '检索资料：番茄面');
    assert.equal(context.state.shaping, options.shapingHint);
    return { reply: '好吃就好。', status: 'revised', reasons: ['unsupported_fact'] };
  },
});
assert.equal(result.reply, '好吃就好。');
assert.deepEqual(result.review, { status: 'revised', reasons: ['unsupported_fact'] });
assert.equal(generations, 1); assert.equal(reviews, 1);

const degraded = await generateGroundedReply(options, {
  generate: async () => '那看来是买对了。',
  review: async () => ({ reply: CHAT_FALLBACK, status: 'fallback', reasons: ['review_timeout'] }),
});
assert.equal(degraded.reply, CHAT_FALLBACK, 'a failed review cannot publish the original draft');
const failedDraft = await generateGroundedReply(options, {
  generate: async () => CHAT_FALLBACK,
  review: async () => { throw Error('review must not run after failed generation'); },
});
assert.equal(failedDraft.review.status, 'generation_failed');
await generateGroundedReply({ ...options, userText: '', mode: 'followup', followup: { topic: '30分钟后再问我', dueAt: 123 } }, {
  generate: async (system, history, input) => {
    assert.ok(system.includes('30分钟后再问我'));
    assert.ok(input.includes('没有新来信'));
    return '现在愿意聊聊吗？';
  },
  review: async ({ context, draft }) => {
    assert.equal(context.current.text, '');
    assert.equal(context.task.kind, 'followup');
    assert.equal(context.task.topic, '30分钟后再问我');
    return { reply: draft, status: 'kept', reasons: [] };
  },
});
assert.equal(usesGroundedReplies(companion), true);
assert.equal(usesGroundedReplies({ ...companion, safe_mode: 1 }), false);
assert.equal(usesGroundedReplies(companion, 'medium'), false);
await generateGroundedReply({
  ...options,
  userText: '你今天穿了什么呀，给我看看',
  photoState: { autoPhotoPending: true, recentlySentPhoto: false },
}, {
  generate: async (system) => {
    assert.ok(system.includes('本轮程序会自动发送真实照片'), 'autoPhotoPending 时必须明确告知程序会自动发图');
    assert.ok(system.includes('照片发不出来'), '必须明令禁止声称照片发不出来');
    return '今天穿了黑色小夹克配黑白拼色长裤，换了酷一点的感觉～';
  },
  review: async ({ context, draft }) => {
    assert.deepEqual(context.state.photoState, { autoPhotoPending: true, recentlySentPhoto: false });
    return { reply: draft, status: 'kept', reasons: [] };
  },
});
await generateGroundedReply({ ...options, companion: { ...companion, memory_enabled: 0 },
  events: [{ id: 4, title: '私密约定', status: 'open' }], userProfile: { user_name: '私密资料' } }, {
  generate: async () => '嗯。',
  review: async ({ context, draft }) => {
    assert.equal(context.events.length, 0);
    assert.equal(context.facts.length, 0);
    return { reply: draft, status: 'kept', reasons: [] };
  },
});
process.env.BEHAVIOR_ENABLED = 'false';
assert.equal(usesGroundedReplies(companion), false);

// Production regression: cross-window follow-up where review rewrites back to Turn 1 assistant reply
process.env.BEHAVIOR_ENABLED = 'true';
{
  const prodCompanion = {
    ...companion,
    current_scene: '奶茶店',
    scene_recorded_at: '2026-12-06 09:17:24',
  };
  const dailySchedule = {
    date_key: '2026-12-06',
    items: [{ time: '20:00', activity: '开王者，等他上线双排打两把' }],
  };
  const turn1Reply = '我还在外面呢，本来打算八点回家开王者等你上线的～你到家就歇着吧😊';
  const revisedDupReply = '还在外面呢，本来打算八点回家开王者等你上线的～你到家就歇着吧😊';
  const freshReply = '刚才在奶茶店那片随便转了转，这会儿正准备回去呢～';
  let regGenCalls = 0;
  let regRevCalls = 0;
  const regResult = await generateGroundedReply({
    companion: prodCompanion,
    dailySchedule,
    now: new Date('2026-12-06T12:40:40Z'),
    history: [
      { id: 8002, role: 'user', content: '回家了吗\n我回家咯', created_at: '2026-12-06 12:40:03' },
      { id: 8004, role: 'assistant', content: turn1Reply, created_at: '2026-12-06 12:40:03' },
    ],
    userText: '还在外面干嘛呢',
    events: [],
  }, {
    search: async () => '',
    generate: async (system) => {
      regGenCalls++;
      assert.ok(system.includes('lastScene') && system.includes('奶茶店'), 'prompt must preserve same-day lastScene');
      if (regGenCalls === 1) return '刚才在外面散步买东西了，马上回去呀。';
      assert.ok(system.includes('防复读重生成要求'), 'retry prompt must include anti-duplicate instruction');
      assert.ok(system.includes('unsupported_fact'), 'retry prompt must include review reasons');
      assert.ok(system.includes(turn1Reply.slice(0, 20)), 'retry prompt must include matched previous reply');
      return freshReply;
    },
    review: async ({ draft }) => {
      regRevCalls++;
      if (regRevCalls === 1) {
        return { reply: revisedDupReply, status: 'revised', reasons: ['unsupported_fact'] };
      }
      return { reply: draft, status: 'kept', reasons: [] };
    },
  });
  assert.equal(regGenCalls, 2, 'duplicate revised reply must trigger 1 regeneration');
  assert.equal(regRevCalls, 2, 'regenerated reply must be reviewed once');
  assert.equal(regResult.reply, freshReply, 'pipeline must return non-duplicate reply');
  assert.equal(regResult.review.status, 'kept');

  // Boundedness: even if 2nd review still emits a duplicate revised reply, stop at 2 calls total
  let boundedGenCalls = 0;
  let boundedRevCalls = 0;
  const boundedRes = await generateGroundedReply({
    companion: prodCompanion,
    dailySchedule,
    now: new Date('2026-12-06T12:40:40Z'),
    history: [
      { id: 8002, role: 'user', content: '回家了吗\n我回家咯', created_at: '2026-12-06 12:40:03' },
      { id: 8004, role: 'assistant', content: turn1Reply, created_at: '2026-12-06 12:40:03' },
    ],
    userText: '还在外面干嘛呢',
    events: [],
  }, {
    search: async () => '',
    generate: async () => { boundedGenCalls++; return '还在外面晃悠呢。'; },
    review: async () => {
      boundedRevCalls++;
      return { reply: revisedDupReply, status: 'revised', reasons: ['unsupported_fact'] };
    },
  });
  assert.equal(boundedGenCalls, 2, 'retry regeneration must be bounded to 1 retry (2 calls total)');
  assert.equal(boundedRevCalls, 2, 'review must be bounded to 2 calls total');
  assert.equal(boundedRes.reply, revisedDupReply);
}
process.env.BEHAVIOR_ENABLED = 'false';

console.log('reply pipeline: one evidence packet, bounded generation/review, persona, source separation, followup and fail-closed passed');

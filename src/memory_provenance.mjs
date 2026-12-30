/** Evidence checks constrain attribution, not the truth of a speaker's assertion. */
export const MEMORY_SUBJECTS = new Set(['user', 'companion', 'shared']);
export function normalizedMemoryClaim(content) {
  return String(content || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}
function standaloneAssertion(turn, quote, shared) {
  const text=String(turn.content || '').trim();
  // Fail closed for indirect/conditional language. Do not turn a substring of
  // "if I had ..." or a quoted assistant statement into personal evidence.
  if (/[“”「」『』"]|如果|假如|假设|要是|比如|例如|假装|扮演|开玩笑|听说|据说|是假的|不是真的|原话|台词|引用|转述|(?:你|他|她)(?:刚才|之前|曾经)?说|(?:if|suppose|imagine|said|says|asked|not true|false statement)\b/i.test(text)) return false;
  const clauses=text.split(/[，,。.!！；;\n]+/).map(s=>s.trim()).filter(Boolean);
  const clean=quote.replace(/[。.!！；;]+$/u,'').trim();
  if (!clauses.includes(clean) && clean !== text.replace(/[。.!！；;]+$/u,'').trim()) return false;
  if (/[?？]|(?:吗|么|呢)$/.test(clean)) return false;
  const assertion = clean.replace(/^(?:其实|不过|但是|另外|对了|昨天|今天|刚才|最近|现在|顺便说下?)[，,\s]*/, '');
  if (/^(?:我(?:觉得|以为|猜你|记得你)|I\s+(?:think|guess|heard))/.test(assertion)) return false;
  return shared ? /^(?:我们|咱们|we\b)/i.test(assertion)
    : /^(?:我(?:们)?(?:家|家里|爸妈|父母|老爸|老妈|朋友|同事|老家|对象|猫|狗)|我(?!们)|本人|咱(?!们)|I\b)/i.test(assertion);
}
export function validateMemoryEvidence({subject,evidence,turns}) {
  if (!MEMORY_SUBJECTS.has(subject) || !Array.isArray(evidence) || !evidence.length || evidence.length>6) return null;
  const byId=new Map(turns.map(t=>[t.id,t])); const checked=[];
  for (const item of evidence) {
    if (!item || !Number.isSafeInteger(item.turn_id) || typeof item.quote!=='string') return null;
    const turn=byId.get(item.turn_id); const quote=item.quote.trim();
    if (!turn || Number(turn.synthetic || 0)!==0 || Number(turn.import_unverified || 0)!==0 || !['user','assistant'].includes(turn.role)
      || quote.length<3 || quote.length>500 || !turn.content.includes(quote)) return null;
    if ((subject==='user' && turn.role!=='user') || (subject==='companion' && turn.role!=='assistant')) return null;
    if (!standaloneAssertion(turn,quote,subject==='shared')) return null;
    checked.push({turn_id:turn.id,role:turn.role,quote});
  }
  if (subject==='shared' && !['user','assistant'].every(role=>checked.some(e=>e.role===role))) return null;
  const unique=[...new Map(checked.map(e=>[`${e.turn_id}:${e.quote}`,e])).values()];
  return {subject,evidence:unique,content:unique.map(e=>subject==='shared'?`${e.role}：${e.quote}`:e.quote).join('；')};
}

export function isRelatedExplicitCorrection(previous, evidence, turns = []) {
  if (!evidence.every(e=>e.role==='user')) return false;
  const text=evidence.map(e=>e.quote).join('；');
  const preceding = evidence.map(item => {
    const turn = turns.find(t => t.id === item.turn_id && t.role === 'user');
    const index = turn?.content.indexOf(item.quote);
    if (!(index > 0)) return '';
    return turn.content.slice(0,index).split(/[，,。.!！；;？?\n]+/).map(s => s.trim()).filter(Boolean).at(-1);
  });
  if (!/更正|纠正|记错|说错|不是我|我(?:并)?没有|我(?:已经)?不再|我不是|我(?:并)?不喜欢|我撤回|我否认|我从未|\b(?:correction|incorrect|wrong|I do not|I don't|I have no)\b/i.test([text,...preceding].join('；'))) return false;
  // Require the corrected claim itself to be mentioned, not just a generic
  // "you are wrong" attached to an unrelated model-selected memory ID.
  const old=String(previous.content || '');
  if (old.length>=4 && text.includes(old)) return true;
  const topic=s=>normalizedMemoryClaim(s).replace(/用户|本人|我们|咱们|一个|一位|不是|没有|不再|已经|更正|纠正|记错|说错|喜欢|有|是|我|他|她|你|的|了|并/g,'');
  const b = topic(evidence.map(e=>e.quote).join(''));
  const claims = previous.memory_subject === 'shared'
    ? old.split(/；(?=(?:user|assistant)：)/).map(s => s.replace(/^(?:user|assistant)：/,'')) : [old];
  return claims.map(topic).some(a => a.length >= 2 && b.includes(a));
}

export function readStoredMemoryEvidence(row) {
  if (!MEMORY_SUBJECTS.has(row.memory_subject)) return null;
  let evidence = row.memory_evidence;
  if (typeof evidence === 'string') {
    if (evidence.length > 5000) return null;
    try { evidence = JSON.parse(evidence); } catch { return null; }
  }
  if (!Array.isArray(evidence) || evidence.length < 1 || evidence.length > 6) return null;
  const result = [];
  for (const item of evidence) {
    if (!item || !Number.isSafeInteger(item.turn_id) || item.turn_id <= 0
        || !['user', 'assistant'].includes(item.role) || typeof item.quote !== 'string'
        || item.quote.trim().length < 3 || item.quote.length > 500) return null;
    if ((row.memory_subject === 'user' && item.role !== 'user')
        || (row.memory_subject === 'companion' && item.role !== 'assistant')) return null;
    result.push({ turn_id: item.turn_id, role: item.role, quote: item.quote.trim() });
  }
  // Stored evidence was checked against the original source at admission. Reuse
  // its assertion rules here so corrupted/legacy metadata cannot turn a quoted
  // or hypothetical statement into a fact. This is not a new source lookup.
  const turns = new Map();
  for (const item of result) {
    const existing = turns.get(item.turn_id);
    if (existing && existing.role !== item.role) return null;
    if (existing) existing.content += `；${item.quote}`;
    else turns.set(item.turn_id, { id: item.turn_id, role: item.role, content: item.quote });
  }
  return validateMemoryEvidence({ subject: row.memory_subject, evidence: result, turns: [...turns.values()] })?.evidence || null;
}

// Keep retrieval and reply attribution on the same trust boundary.
export function memoryProof(row) {
  if (!MEMORY_SUBJECTS.has(row.memory_subject) || row.memory_origin === 'synthetic' || row.memory_source === 'synthetic') return null;
  if (row.memory_origin === 'manual') return { evidenceStatus: 'user_manual_entry', evidence: [] };
  if (row.memory_origin === 'system_event') return row.memory_subject === 'user'
    ? null : { evidenceStatus: 'system_event_record', evidence: [] };
  const evidence = readStoredMemoryEvidence(row);
  return evidence ? { evidence } : null;
}

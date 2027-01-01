/**
 * Pose Library & Curated Outfit Preset Lookbook (Phase 4-A & 4-A+)
 *
 * 借鉴社区 posewear 思路：
 *   - 10 款单人试穿/叠穿姿势 + 无限扩展自定义实图姿势（SQLite + Cloudflare R2/本地）
 *   - 6 款双人约会同框合影姿势 + 无限扩展自定义实图姿势
 *   - 12 款跨 6 大槽位的精选服装预设 + 截图一键扒同款平铺图库
 *
 * 约束：零禁用词，所有描述均为安全日常服饰与自然姿势。
 */
import {
  getDb,
  listCustomPoses,
  getCustomPoseById,
  listCustomOutfitPresets,
  getCustomOutfitPresetById,
  listCustomExpressions,
  getCustomExpressionById,
  inferWardrobeTaxonomy,
} from './db.mjs';
import { getStorageStatus, getR2Config, isR2Configured, r2PutObject } from './storage.mjs';
import { log } from './logger.mjs';

export const SOLO_POSES = Object.freeze([
  {
    id: 'mirror_peace',
    kind: 'solo',
    emoji: '✌️',
    label: '对镜比耶',
    tag: '甜美俏皮',
    framingLabel: '对镜半身',
    descZh: '单手拿手机对镜自拍，另一手在脸颊旁俏皮比耶，微歪头甜笑',
    shotMode: 'MIRROR_SELFIE',
    framingPrompt: 'Three-quarter or full-body casual mirror selfie in a softly lit sunlit bedroom, holding smartphone in one hand',
    posePrompt: 'flashing a cute playful peace sign near her cheek with her free hand, slight playful head tilt, relaxed natural stance',
    expressionPrompt: 'bright joyful open-mouth smile showing upper teeth with happily crinkled crescent eyes',
    makeupCue: 'fresh natural bare-faced complexion matching Image 1 skin tone, natural lip color',
  },
  {
    id: 'look_back',
    kind: 'solo',
    emoji: '🌸',
    label: '回眸轻笑',
    tag: '氛围感',
    framingLabel: '侧背回眸',
    descZh: '微侧背对镜头，优雅回头望向镜头轻笑，发丝自然轻扬',
    shotMode: 'FULL_BODY_MIRROR',
    framingPrompt: 'Candid three-quarter street or bright room portrait captured from a slight rear-side angle',
    posePrompt: 'turning her upper body gracefully back over her shoulder toward the camera, hair softly flowing with the motion',
    expressionPrompt: 'turning back with a lively surprised-warm smile, sparkling eyes looking over her shoulder',
    makeupCue: 'clean natural everyday skin texture matching Image 1 skin tone, natural lip tone',
  },
  {
    id: 'pocket_cool',
    kind: 'solo',
    emoji: '🖤',
    label: '插兜酷girl',
    tag: '松弛街拍',
    framingLabel: '全身街拍',
    descZh: '全身立姿、单手自然插进外套或裙袋，微侧肩松弛微笑',
    shotMode: 'FULL_BODY_MIRROR',
    framingPrompt: 'Full-body standing mirror or urban walkway fashion snapshot, head-to-toe framing showing outfit silhouette clearly',
    posePrompt: 'one hand tucked casually into her jacket or skirt pocket, subtle confident shoulder lean, slight chic chin tilt',
    expressionPrompt: 'cool poised editorial gaze directly at the camera, relaxed softly parted lips, chin slightly lifted',
    makeupCue: 'clean minimal natural everyday complexion matching Image 1 skin tone, natural lip tone',
  },
  {
    id: 'tuck_hair',
    kind: 'solo',
    emoji: '🎀',
    label: '轻撩碎发',
    tag: '温柔心动',
    framingLabel: '半身特写',
    descZh: '抬手将耳畔一缕碎发轻撩至耳后，柔和目光看向镜头浅笑',
    shotMode: 'MIRROR_SELFIE',
    framingPrompt: 'Waist-up or three-quarter candid smartphone portrait in warm afternoon indoor daylight',
    posePrompt: 'gently tucking a stray lock of hair behind her ear with slim fingers, relaxed slight body angle',
    expressionPrompt: 'glancing gently sideways with soft smiling eyes and a quiet affectionate smile',
    makeupCue: 'fresh natural everyday complexion matching Image 1 skin tone, natural soft lips',
  },
  {
    id: 'side_bag',
    kind: 'solo',
    emoji: '👜',
    label: '侧身秀包',
    tag: '穿搭展示',
    framingLabel: '侧身展示',
    descZh: '身体侧转 45° 清晰秀出包包与侧面穿搭轮廓，轻搭肩带',
    shotMode: 'SIDE_CARRY_HALF_BODY',
    framingPrompt: 'Three-quarter mirror selfie turning 45 degrees sideways in a bright tidy room so her side silhouette and bag are clearly featured',
    posePrompt: 'resting one hand lightly on her bag strap on her shoulder while holding her phone with the other hand, neat upright posture',
    expressionPrompt: 'bright satisfied teeth-showing smile looking cheerfully toward the camera',
    makeupCue: 'fresh clean natural skin texture matching Image 1 skin tone',
  },
  {
    id: 'window_chin',
    kind: 'solo',
    emoji: '☀️',
    label: '窗边托腮',
    tag: '日系清新',
    framingLabel: '近景窗光',
    descZh: '坐在透光白纱窗边，单手轻托下巴微偏头，沐浴柔和日光',
    shotMode: 'CLOSE_SELFIE',
    framingPrompt: 'Chest-up candid smartphone portrait seated beside a sunlit window with soft sheer curtains',
    posePrompt: 'resting her chin lightly on one palm on the windowsill, relaxed tilted head',
    expressionPrompt: 'dreamy thoughtful gaze looking gently off-camera toward the window light, relaxed soft lips',
    makeupCue: 'bare-faced fresh natural complexion with soft lashes matching Image 1 skin tone',
  },
  {
    id: 'sitting_cafe',
    kind: 'solo',
    emoji: '☕',
    label: '咖啡馆坐姿',
    tag: '男友视角',
    framingLabel: '对面坐姿',
    descZh: '坐在咖啡馆木桌对面，双肘轻靠桌面与冰拿铁旁，笑望镜头',
    shotMode: 'MIRROR_SELFIE',
    framingPrompt: 'Candid boyfriend-POV smartphone photo seated across a cozy wooden cafe table with soft warm ambient light',
    posePrompt: 'leaning slightly forward with elbows resting comfortably on the table beside an iced latte cup',
    expressionPrompt: 'lively conversational open smile looking warmly across the table, happy crinkled eyes',
    makeupCue: 'natural bare-faced everyday complexion matching Image 1 skin tone',
  },
  {
    id: 'full_stride',
    kind: 'solo',
    emoji: '👟',
    label: '街头抓拍',
    tag: '显腿长',
    framingLabel: '全身抓拍',
    descZh: '林荫道自然迈步抓拍，头到脚完整展现整套叠穿与鞋子',
    shotMode: 'FULL_BODY_MIRROR',
    framingPrompt: 'Full-body candid street-style snapshot on a sunny tree-lined sidewalk, full head-to-toe framing clearly showing footwear and entire layered look',
    posePrompt: 'caught mid-stride taking a light natural step forward, relaxed swinging arm, candid motion',
    expressionPrompt: 'carefree laughing smile caught mid-stride, bright crinkled eyes, joyful natural energy',
    makeupCue: 'fresh outdoor daylight natural complexion with real skin texture matching Image 1',
  },
  {
    id: 'lean_wall',
    kind: 'solo',
    emoji: '🧱',
    label: '慵懒靠墙',
    tag: '画报质感',
    framingLabel: '全身靠墙',
    descZh: '后背慵懒轻靠暖光素墙，一脚微微前伸，随性杂志画报感',
    shotMode: 'FULL_BODY_MIRROR',
    framingPrompt: 'Full-body or three-quarter casual portrait against a minimalist warm-toned sunlit wall with soft window shadows',
    posePrompt: 'leaning her back casually against the wall with one foot lightly stepped forward, relaxed hands at her sides or holding phone',
    expressionPrompt: 'calm chic relaxed gaze looking slightly off-angle, composed soft lips, poised effortless look',
    makeupCue: 'clean minimal natural everyday complexion matching Image 1 skin tone, natural lip color',
  },
  {
    id: 'playful_wink',
    kind: 'solo',
    emoji: '😉',
    label: '俏皮眨眼',
    tag: '元气满满',
    framingLabel: '近景自拍',
    descZh: '近景元气自拍，调皮眨一只眼灿烂笑，手轻碰衣领或袖口',
    shotMode: 'CLOSE_SELFIE',
    framingPrompt: 'Close chest-up or waist-up playful smartphone selfie with soft bright indoor lighting',
    posePrompt: 'tilting her head playfully with one hand lightly touching her collar or sleeve',
    expressionPrompt: 'cute playful one-eye wink with a bright lively open grin',
    makeupCue: 'fresh youthful natural complexion matching Image 1 skin tone, natural lips',
  },
]);

export const COUPLE_POSES = Object.freeze([
  {
    id: 'couple_cheek_peace',
    kind: 'couple',
    emoji: '✌️',
    label: '并肩贴贴比耶',
    tag: '高甜合影',
    framingLabel: '双人近景',
    descZh: '两人并肩微微贴近，对着镜头开心露齿笑并一起比耶',
    posePrompt: 'Both standing closely side-by-side leaning slightly toward each other, smiling happily toward the camera while flashing relaxed peace signs',
    expressionPrompt: 'bright joyful couple grins with lively genuine warmth',
  },
  {
    id: 'couple_shoulder_lean',
    kind: 'couple',
    emoji: '💕',
    label: '温柔靠肩合影',
    tag: '心动氛围',
    framingLabel: '双人半身',
    descZh: '两人并肩站立，她将头轻轻靠向你的肩头，满眼温柔笑意',
    posePrompt: 'Standing side-by-side with the woman gently resting her head slightly toward his shoulder, warm intimate relaxed couple posture',
    expressionPrompt: 'tender affectionate smiles with soft happy eyes',
  },
  {
    id: 'couple_dining_toast',
    kind: 'couple',
    emoji: '🥂',
    label: '餐桌干杯打卡',
    tag: '漂亮饭',
    framingLabel: '餐桌同框',
    descZh: '坐在满桌美食的暖光餐桌前，两人举杯轻碰笑着合影打卡',
    posePrompt: 'Seated comfortably together at a cozy restaurant table filled with dishes, both raising their drinks slightly in a cheerful casual toast toward the camera',
    expressionPrompt: 'happy lively dining date smiles, warm cozy lighting',
  },
  {
    id: 'couple_walk_back',
    kind: 'couple',
    emoji: '🌇',
    label: '牵手回头抓拍',
    tag: '电影感',
    framingLabel: '双人全身',
    descZh: '沿街并肩牵手漫步，走动中同时自然回头冲镜头灿烂笑',
    posePrompt: 'Walking side-by-side holding hands along the scenic path, both turning naturally toward the camera mid-walk in a candid travel snapshot',
    expressionPrompt: 'carefree radiant smiles caught in a genuine candid moment',
  },
  {
    id: 'couple_selfie_close',
    kind: 'couple',
    emoji: '📱',
    label: '贴近镜头自拍',
    tag: '亲密自拍',
    framingLabel: '贴脸自拍',
    descZh: '伸手举手机拍亲密双人自拍，脸颊贴近镜头俏皮甜笑',
    posePrompt: 'Close arm-length smartphone couple selfie taken together, faces close in the frame with natural relaxed shoulders',
    expressionPrompt: 'playful sweet couple smiles looking directly into the lens',
  },
  {
    id: 'couple_sunset_side',
    kind: 'couple',
    emoji: '🌅',
    label: '夕阳并肩看景',
    tag: '温柔治愈',
    framingLabel: '日落半身',
    descZh: '金色夕阳下并肩轻靠江边或天台栏杆，迎着晚风温柔合影',
    posePrompt: 'Standing side-by-side leaning lightly against a scenic railing or walkway in golden-hour sunlight, smiling warmly toward the camera',
    expressionPrompt: 'peaceful warm smiles bathed in soft golden sunset light',
  },
]);

export const OUTFIT_PRESETS = Object.freeze([
  {
    id: 'preset_jk_shirt',
    slot: 'top',
    category: '上衣',
    name: '学院风海军领JK衬衫',
    color: '白蓝',
    material: '纯棉',
    styleTags: ['学院风', 'JK', '清纯'],
    descZh: '挺括纯白海军领短袖衬衫，藏青领边配领结，校园清纯感',
    visualPrompt: 'crisp white Japanese sailor-collar JK uniform blouse with navy blue collar trim and neat navy ribbon bow tie, tailored campus fit',
    emoji: '👚',
    swatch: '#EEF4FF',
  },
  {
    id: 'preset_plaid_skirt',
    slot: 'bottom',
    category: '半身裙',
    name: '藏青格纹百褶短裙',
    color: '藏青格纹',
    material: 'TR面料',
    styleTags: ['学院风', 'JK', '百搭'],
    descZh: '高腰藏青深灰格纹百褶短裙，锋利褶裥修饰腿型超百搭',
    visualPrompt: 'high-waisted navy and charcoal plaid pleated mini skirt with crisp knife pleats, classic campus JK style',
    emoji: '👗',
    swatch: '#2D3A54',
  },
  {
    id: 'preset_cream_cardigan',
    slot: 'outerwear',
    category: '外套',
    name: '奶白色麻花针织开衫',
    color: '奶白色',
    material: '软糯针织',
    styleTags: ['温柔', '叠穿', '韩系'],
    descZh: '软糯奶白粗线麻花针织开衫，暖木扣敞开叠穿温柔满分',
    visualPrompt: 'cozy cream-white chunky cable-knit cardigan sweater with warm wooden buttons, worn casually open for layering',
    emoji: '🧥',
    swatch: '#F8F3EA',
  },
  {
    id: 'preset_camel_coat',
    slot: 'outerwear',
    category: '外套',
    name: '焦糖驼色毛呢大衣',
    color: '驼色',
    material: '双面羊绒呢',
    styleTags: ['气质', '秋冬', '叠穿'],
    descZh: '中长款暖驼双面毛呢大衣，翻领双排玳瑁扣，秋冬高级感',
    visualPrompt: 'elegant mid-length warm camel wool overcoat with structured lapel collar and double-breasted dark tortoise buttons, chic autumn-winter layering',
    emoji: '🧥',
    swatch: '#C99E72',
  },
  {
    id: 'preset_black_puffer',
    slot: 'outerwear',
    category: '外套',
    name: '炭黑色短款面包羽绒服',
    color: '炭黑色',
    material: '哑光防风面料',
    styleTags: ['保暖', '酷甜', '叠穿'],
    descZh: '哑光炭黑短款立领面包羽绒服，微廓形显高又保暖酷甜',
    visualPrompt: 'stylish cropped charcoal-black matte puffer jacket with clean stand collar, zipper front and relaxed boxy silhouette',
    emoji: '🖤',
    swatch: '#27292E',
  },
  {
    id: 'preset_mist_hoodie',
    slot: 'top',
    category: '上衣',
    name: '雾霾蓝慵懒连帽卫衣',
    color: '雾霾蓝',
    material: '重磅纯棉',
    styleTags: ['休闲', '元气', '日常'],
    descZh: '落肩宽松雾霾蓝重磅连帽卫衣，前袋抽绳日常元气松弛',
    visualPrompt: 'relaxed oversized dusty-blue cotton pullover hoodie with soft dropped shoulders and front kangaroo pocket, cozy campus streetwear',
    emoji: '👕',
    swatch: '#8AA7C7',
  },
  {
    id: 'preset_french_dress',
    slot: 'dress',
    category: '连衣裙',
    name: '奶杏色法式碎花茶歇裙',
    color: '奶杏色',
    material: '轻盈雪纺',
    styleTags: ['约会', '法式', '温柔'],
    descZh: '奶杏底碎花心形方领泡袖中长裙，收腰鱼尾约会氛围绝佳',
    visualPrompt: 'romantic cream-apricot French floral midi tea dress with sweetheart square neckline, gentle puff short sleeves and flattering cinched waist',
    emoji: '🌸',
    swatch: '#FBEBD8',
  },
  {
    id: 'preset_wide_jeans',
    slot: 'bottom',
    category: '裤子',
    name: '复古浅蓝高腰直筒牛仔裤',
    color: '复古浅蓝',
    material: '牛仔棉',
    styleTags: ['显瘦', '百搭', '通勤'],
    descZh: '复古水洗浅蓝高腰直筒阔腿牛仔裤，垂坠拉腿百搭不挑上衣',
    visualPrompt: 'vintage light-wash high-waisted wide-leg straight denim jeans with clean full-length drape, effortless everyday chic',
    emoji: '👖',
    swatch: '#9EBCE0',
  },
  {
    id: 'preset_white_sneakers',
    slot: 'shoes',
    category: '鞋子',
    name: '奶油厚底百搭小白鞋',
    color: '奶油白',
    material: '头层牛皮',
    styleTags: ['百搭', '日常', '增高'],
    descZh: '极简奶油白厚底牛皮板鞋，轻盈增高百搭裙装牛仔裤',
    visualPrompt: 'clean minimalist cream-white chunky-sole leather sneakers with white laces, crisp campus casual footwear',
    emoji: '👟',
    swatch: '#F4F4F0',
  },
  {
    id: 'preset_martin_boots',
    slot: 'shoes',
    category: '鞋子',
    name: '复古哑光黑马丁短靴',
    color: '哑光黑',
    material: '哑光皮质',
    styleTags: ['甜酷', '显腿长', '秋冬'],
    descZh: '经典八孔哑光黑系带厚底马丁短靴，配裙装甜酷显腿直',
    visualPrompt: 'classic matte-black lace-up leather ankle combat boots with chunky lug sole, stylish sweet-cool look',
    emoji: '🥾',
    swatch: '#1F1F24',
  },
  {
    id: 'preset_underarm_bag',
    slot: 'bag',
    category: '包包',
    name: '复古黑色链条腋下包',
    color: '黑色',
    material: '光泽小牛皮',
    styleTags: ['精致', '约会', '百搭'],
    descZh: '挺括光面黑小牛皮腋下包，淡金锁扣与细链条肩带精致耐看',
    visualPrompt: 'sleek structured vintage black leather shoulder underarm bag with subtle pale-gold clasp and slim chain-leather strap',
    emoji: '👜',
    swatch: '#232226',
  },
  {
    id: 'preset_plaid_scarf',
    slot: 'accessory',
    category: '配饰',
    name: '燕麦色羊绒格纹围巾',
    color: '燕麦色',
    material: '羊绒混纺',
    styleTags: ['温暖', '秋冬', '氛围感'],
    descZh: '软糯燕麦暖棕格纹流苏羊绒围巾，叠搭大衣羽绒服氛围拉满',
    visualPrompt: 'soft oatmeal-beige and warm brown plaid cashmere scarf with delicate fringed edges draped loosely around her neck',
    emoji: '🧣',
    swatch: '#DFD1BF',
  },
]);

const POSE_BY_ID = new Map([...SOLO_POSES, ...COUPLE_POSES].map(p => [p.id, p]));
const PRESET_BY_ID = new Map(OUTFIT_PRESETS.map(p => [p.id, p]));
const GENERIC_POSE_EXPRESSION_RE = /^(?:natural\s+(?:warm\s+)?(?:candid\s+)?expression(?:\s+matching\s+the\s+pose)?|warm\s+candid\s+expression)$/i;
const lastPickedExpressionByKey = new Map();

/** 判断姿势库的 expressionPrompt 是否仅为通用占位词，若是则让位于动态情绪表情池。 */
export function isGenericPoseExpression(expr) {
  const clean = String(expr || '').trim();
  return !clean || GENERIC_POSE_EXPRESSION_RE.test(clean);
}

/** 从候选表情池中抽取一条，避免同一对象连续两次命中完全相同的表情。 */
export function pickNonRepeatingExpression(pool, key = 'default') {
  if (!Array.isArray(pool) || !pool.length) return '';
  if (pool.length === 1) return pool[0];
  const k = String(key || 'default');
  const prev = lastPickedExpressionByKey.get(k);
  const candidates = prev ? pool.filter(item => item !== prev) : pool;
  const list = candidates.length ? candidates : pool;
  const picked = list[Math.floor(Math.random() * list.length)];
  lastPickedExpressionByKey.set(k, picked);
  if (lastPickedExpressionByKey.size > 500) {
    const firstKey = lastPickedExpressionByKey.keys().next().value;
    lastPickedExpressionByKey.delete(firstKey);
  }
  return picked;
}

export function listPoses({ kind = 'all' } = {}) {
  let custom = [];
  try {
    custom = listCustomPoses(kind === 'solo' || kind === 'couple' ? kind : null);
  } catch { /* db may not be initialized in pure unit tests */ }
  if (kind === 'solo') return [...custom, ...SOLO_POSES];
  if (kind === 'couple') return [...custom, ...COUPLE_POSES];
  return [...custom, ...SOLO_POSES, ...COUPLE_POSES];
}

export function getPoseById(poseId) {
  if (!poseId || typeof poseId !== 'string') return null;
  const clean = poseId.trim();
  const builtIn = POSE_BY_ID.get(clean);
  if (builtIn) return builtIn;
  try {
    return getCustomPoseById(clean);
  } catch {
    return null;
  }
}

export function getMaxImageRefs() {
  const raw = Number(process.env.IMAGE_MAX_REFS);
  if (Number.isFinite(raw) && raw >= 2) {
    return Math.min(16, Math.floor(raw));
  }
  return 8;
}

/** 清洗第三方表情提示词中可能诱发腮红/僵硬假笑/油光等瑕疵的词汇 */
export function sanitizeExpressionPrompt(text = '') {
  return String(text || '')
    .replace(/\bblush(?:ed|ing)?\b/gi, 'warm shy expression')
    .replace(/\brosy\s+cheeks?\b/gi, 'natural warm complexion')
    .replace(/\bhalf[- ]?smile\b/gi, 'subtle playful asymmetric smile')
    .replace(/\bsmirk(?:ing|s)?\b/gi, 'confident playful grin')
    .replace(/\bdewy\b/gi, 'natural')
    .replace(/\bbaby[- ]?faced?\b/gi, 'youthful')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function listExpressions({ emotion = null } = {}) {
  try {
    return listCustomExpressions(emotion || null);
  } catch {
    return [];
  }
}

export function getExpressionById(expressionId) {
  if (!expressionId || typeof expressionId !== 'string') return null;
  try {
    return getCustomExpressionById(expressionId.trim());
  } catch {
    return null;
  }
}

const AUTO_EXCLUDED_EXPR_LABELS = new Set([
  '无表情', '斗鸡眼', '夸张震惊', '惊掉下巴', '笑哭', '歪嘴笑', '尴尬', '局促',
  '作呕', '翻白眼', '惊恐尖叫', '吓呆', '暴怒', '龇牙咆哮', '怒吼', '咬牙切齿',
  '悲恸', '哭泣', '精疲力尽', '打哈欠', '缩瑟', '严厉', '厌恶', '轻蔑',
  '厌腻·强', '厌腻·弱', '怀疑', '尴尬咧嘴', '受惊·重', '倒吸气', '恐惧', '鱼嘴',
]);

function mapMoodToPoseWearEmotions(mood = '') {
  const m = String(mood || '').trim();
  if (/害羞|腼腆|脸红/.test(m)) return ['害羞', '撩人', '开心'];
  if (/撒娇|粘人|俏皮|调皮/.test(m)) return ['撩人', '搞怪', '开心', '害羞'];
  if (/疲惫|累|困|倦/.test(m)) return ['疲惫', '困惑', '开心'];
  if (/难过|伤心|委屈|失落|哭/.test(m)) return ['悲伤', '困惑'];
  if (/生气|傲娇|气鼓鼓|烦/.test(m)) return ['愤怒', '得意', '严肃', '搞怪'];
  if (/惊讶|惊喜|震惊/.test(m)) return ['惊讶', '开心', '撩人'];
  if (/平静|安静|温柔|日常|松弛/.test(m)) return ['开心', '严肃', '撩人', '得意'];
  return ['开心', '大笑', '撩人', '害羞', '得意', '搞怪'];
}

/** 筛选适合苏晴自主拍照的 PoseWear 候选项（排除斗鸡眼/嚎哭/作呕等极端搞怪与零表情，保留手选自由） */
export function listPhotogenicExpressionsForMood(mood = '', limit = 16) {
  const all = listExpressions();
  if (!all.length) return [];
  const clean = all.filter(e => !AUTO_EXCLUDED_EXPR_LABELS.has(e.label));
  const base = clean.length ? clean : all;
  const preferred = new Set(mapMoodToPoseWearEmotions(mood));
  const matched = base.filter(e => preferred.has(e.emotion));
  const rest = base.filter(e => !preferred.has(e.emotion));
  const cap = Math.max(1, Number(limit) || 16);
  return [...matched, ...rest].slice(0, cap);
}

/** 按当前心情从已同步的 PoseWear 3D 素模表情库中防重复抽选一条表情（库为空时返回 null，交由文本表情池兜底） */
export function pickExpressionForMood(mood = '', trackerKey = 'default', { poseHint = '' } = {}) {
  const all = listExpressions();
  if (!all.length) return null;
  const clean = all.filter(e => !AUTO_EXCLUDED_EXPR_LABELS.has(e.label));
  const base = clean.length ? clean : all;

  let pool = [];
  if (/\bwink\b|眨眼/i.test(String(poseHint || ''))) {
    pool = base.filter(e => /眨眼|\bwink\b/i.test(`${e.label} ${e.expressionPrompt}`));
  }
  if (!pool.length) {
    const preferred = new Set(mapMoodToPoseWearEmotions(mood));
    const filtered = base.filter(e => preferred.has(e.emotion));
    pool = filtered.length ? filtered : base;
  }
  const pickedId = pickNonRepeatingExpression(pool.map(e => e.id), `expr:${trackerKey || 'default'}`);
  return pool.find(e => e.id === pickedId) || pool[0];
}

export function listOutfitPresets({ slot = null } = {}) {
  let custom = [];
  try {
    custom = listCustomOutfitPresets(slot || null);
  } catch { /* db may not be initialized */ }
  const builtIn = slot === 'bottom_or_dress'
    ? OUTFIT_PRESETS.filter(p => p.slot === 'bottom' || p.slot === 'dress')
    : slot
      ? OUTFIT_PRESETS.filter(p => p.slot === slot)
      : [...OUTFIT_PRESETS];
  return [...custom, ...builtIn];
}

export function getOutfitPresetById(presetId) {
  if (!presetId || typeof presetId !== 'string') return null;
  const clean = presetId.trim();
  const builtIn = PRESET_BY_ID.get(clean);
  if (builtIn) return builtIn;
  try {
    return getCustomOutfitPresetById(clean);
  } catch {
    return null;
  }
}

function serializePoseForCatalog(p) {
  const isCustom = Boolean(p.isCustom);
  const previewUrl = isCustom
    ? (p.publicUrl || `/api/wardrobe/catalog/asset/pose/${encodeURIComponent(p.id)}`)
    : (p.previewUrl || null);
  return {
    id: p.id,
    kind: p.kind,
    emoji: p.emoji,
    label: p.label,
    tag: p.tag,
    framingLabel: p.framingLabel,
    descZh: p.descZh,
    shotMode: p.shotMode || undefined,
    previewUrl,
    authRequired: Boolean(isCustom && !p.publicUrl),
    isCustom,
  };
}

function serializePresetForCatalog(p) {
  const isCustom = Boolean(p.isCustom);
  const previewUrl = isCustom
    ? (p.publicUrl || `/api/wardrobe/catalog/asset/preset/${encodeURIComponent(p.id)}`)
    : (p.previewUrl || null);
  const tax = inferWardrobeTaxonomy({
    presetId: p.id,
    slot: p.slot,
    category: p.category,
    name: p.name,
    color: p.color,
    material: p.material,
    styleTags: p.styleTags,
    visualPrompt: p.visualPrompt,
    seasonGroup: p.seasonGroup || p.season_group || null,
    occasion: p.occasion || null,
  });
  return {
    id: p.id,
    slot: p.slot,
    category: p.category,
    name: p.name,
    color: p.color,
    material: p.material,
    styleTags: p.styleTags,
    descZh: p.descZh,
    visualPrompt: p.visualPrompt || '',
    emoji: p.emoji,
    swatch: p.swatch,
    previewUrl,
    authRequired: Boolean(isCustom && !p.publicUrl),
    extractedMode: p.extractedMode || null,
    isCustom,
    seasonGroup: tax.seasonGroup,
    occasion: tax.occasion,
    isFullOutfit: Boolean(tax.isFullOutfit),
  };
}

function serializeExpressionForCatalog(e) {
  const previewUrl = e.publicUrl || `/api/wardrobe/catalog/asset/expression/${encodeURIComponent(e.id)}`;
  return {
    id: e.id,
    emotion: e.emotion,
    emotionEn: e.emotionEn || '',
    intensity: e.intensity || '',
    intensityEn: e.intensityEn || '',
    label: e.label,
    tag: e.tag || e.emotion,
    framingLabel: e.framingLabel || e.intensity || e.emotion,
    descZh: e.descZh || '',
    expressionPrompt: e.expressionPrompt || '',
    previewUrl,
    authRequired: !e.publicUrl,
    isCustom: true,
  };
}

const R2_PRESET_CATALOG_DEFS = Object.freeze([
  { matchPrefix: 'fs_', sqlLike: 'fs_%', key: 'catalog/fashionstylist_presets.json' },
  { matchPrefix: 'pv_', sqlLike: 'pv_%', key: 'catalog/polyvore_spring_summer_presets.json' },
  { matchPrefix: 'pw_cos_', sqlLike: 'pw_cos_%', key: 'catalog/posewear_costumes.json' },
]);

/**
 * 删/改 custom_outfit_presets 后，把受影响的 R2 catalog/*.json 按当前 SQLite 余量重写同步，
 * 避免本地清理后未来重新执行 import_r2_wardrobe_catalog.mjs 时把已删单品导回。
 */
export async function syncR2PresetCatalogsForIds(deletedIds = [], deps = {}) {
  const ids = Array.isArray(deletedIds)
    ? deletedIds.map(x => String(x || '').trim()).filter(Boolean)
    : [];
  const defs = R2_PRESET_CATALOG_DEFS.filter(def => ids.some(id => id.startsWith(def.matchPrefix)));
  if (!defs.length) {
    return { syncedKeys: [], failedKeys: [] };
  }

  const checkConfigured = deps.isR2Configured || isR2Configured;
  if (!checkConfigured()) {
    return { syncedKeys: [], failedKeys: [], skipped: 'r2_unconfigured' };
  }

  const readConfig = deps.getR2Config || getR2Config;
  const putObject = deps.r2PutObject || r2PutObject;
  const readDb = deps.getDb || getDb;
  const r2Cfg = readConfig();
  const db = readDb();

  const syncedKeys = [];
  const failedKeys = [];
  for (const def of defs) {
    try {
      const items = db.prepare('SELECT * FROM custom_outfit_presets WHERE id LIKE ? ORDER BY rowid ASC').all(def.sqlLike);
      const payload = Buffer.from(
        JSON.stringify({ updated_at: new Date().toISOString(), count: items.length, items }, null, 2),
        'utf8',
      );
      await putObject(def.key, payload, 'application/json; charset=utf-8', r2Cfg);
      syncedKeys.push(def.key);
    } catch (e) {
      failedKeys.push(def.key);
      log('warn', `[PoseOutfitLibrary] R2 catalog sync failed key=${def.key}: ${e?.message || e}`);
    }
  }
  return { syncedKeys, failedKeys };
}

export function getPoseAndOutfitCatalog() {
  let customSolo = [];
  let customCouple = [];
  let customPresets = [];
  let customExpressions = [];
  try {
    customSolo = listCustomPoses('solo');
    customCouple = listCustomPoses('couple');
    customPresets = listCustomOutfitPresets();
    customExpressions = listCustomExpressions();
  } catch { /* fail-open when db not initialized */ }

  return {
    soloPoses: [...customSolo, ...SOLO_POSES].map(serializePoseForCatalog),
    couplePoses: [...customCouple, ...COUPLE_POSES].map(serializePoseForCatalog),
    outfitPresets: [...customPresets, ...OUTFIT_PRESETS].map(serializePresetForCatalog),
    expressions: customExpressions.map(serializeExpressionForCatalog),
    storage: getStorageStatus(),
  };
}

/**
 * weather.mjs — 杭州（人设所在城市）实时天气与穿衣温区感知（Open-Meteo 免 Key + 30 分钟缓存 + 严格 fail-open）。
 *
 * 定位：按她的人设城市坐标（默认杭州，via sun_times.cityLatLon）获取实时气温、体感、
 * 当日温差与晴雨状态，供自主穿搭（wardrobe_stylist）、主动拍照（photo_planner）
 * 与日常/主动聊天（companion / reply_pipeline）共享。
 * 拉取失败或关闭开关时自动返回 null，系统平滑退回按月份+保守天气护栏逻辑，绝不阻塞主链路。
 *
 * Copyright (c) 2026 溪语 AI Contributors. MIT License.
 */

import { cityLatLon } from './sun_times.mjs';

export const CACHE_TTL_MS = 30 * 60_000;
export const STALE_MAX_MS = 3 * 3600_000;

let cacheEntry = null; // { snapshot, fetchedAtMs, cacheKey }
let inflightPromise = null;
let inflightKey = '';

export function cityName(env = process.env) {
  return String(env?.PHOTO_CITY_NAME || '').trim() || '杭州';
}

export function isLiveWeatherEnabled(env = process.env) {
  const raw = String(env?.WEATHER_LIVE_ENABLED ?? '').trim().toLowerCase();
  return raw !== '0' && raw !== 'false';
}

export function mapWmoCode(code) {
  const n = Number(code);
  const base = {
    conditionZh: '多云',
    conditionEn: 'cloudy sky',
    isRainy: false,
    isSnowy: false,
    isFoggy: false,
    isStorm: false,
    isClear: false,
    isOvercast: false,
  };
  if (n === 0) return { ...base, conditionZh: '晴', conditionEn: 'clear sunny sky', isClear: true };
  if (n === 1 || n === 2) return { ...base, conditionZh: '多云', conditionEn: 'partly cloudy sky' };
  if (n === 3) return { ...base, conditionZh: '阴', conditionEn: 'overcast sky', isOvercast: true };
  if (n === 45 || n === 48) return { ...base, conditionZh: '有雾', conditionEn: 'foggy hazy air', isFoggy: true };
  if ([51, 53, 55, 56, 57].includes(n)) {
    return { ...base, conditionZh: '毛毛雨', conditionEn: 'light drizzle, damp ground', isRainy: true };
  }
  if ([61, 63, 80, 81].includes(n)) {
    return { ...base, conditionZh: '下雨', conditionEn: 'rainy weather, wet ground', isRainy: true };
  }
  if ([65, 66, 67, 82].includes(n)) {
    return { ...base, conditionZh: '大雨', conditionEn: 'heavy rain, wet streets', isRainy: true };
  }
  if ([71, 73, 75, 77, 85, 86].includes(n)) {
    return { ...base, conditionZh: '下雪', conditionEn: 'snowy weather', isSnowy: true };
  }
  if ([95, 96, 99].includes(n)) {
    return { ...base, conditionZh: '雷阵雨', conditionEn: 'thunderstorm with rain', isRainy: true, isStorm: true };
  }
  return base;
}

export function classifyThermalTier(tempC) {
  const t = Number(tempC);
  if (!Number.isFinite(t) || t < 10) {
    return {
      tier: 'cold',
      label: '寒冷',
      preferredSeasons: ['冬季'],
      dressGuidance: '气温寒冷，需要羽绒服/毛呢大衣/厚毛衣/加绒保暖单品/围巾等冬季保暖装，不要穿短袖吊带或轻薄夏装',
    };
  }
  if (t < 18) {
    return {
      tier: 'cool',
      label: '偏凉',
      preferredSeasons: ['秋季', '春季', '冬季'],
      dressGuidance: '体感偏凉，适合外套/风衣/针织开衫/卫衣/毛衣/长裤或秋冬裙装叠穿，避免单穿清凉短袖吊带',
    };
  }
  if (t < 26) {
    return {
      tier: 'mild',
      label: '舒适',
      preferredSeasons: ['春季', '秋季'],
      dressGuidance: '气温舒适，适合长袖衬衫/薄针织/卫衣/薄外套/牛仔裤或春秋连衣裙，避免厚重羽绒服或加绒冬装',
    };
  }
  return {
    tier: 'warm',
    label: '偏热',
    preferredSeasons: ['夏季'],
    dressGuidance: '气温偏热，适合短袖/T恤/轻薄衬衫/夏款连衣裙/短裙/短裤等清爽透气夏装，不要穿羽绒服/毛呢大衣/厚毛衣/围巾等厚冬装',
  };
}

function buildRainNote({ isSnowy, isRainy, precipProbPct, windKmh }) {
  if (isSnowy) return '正在下雪，出门注意防滑保暖';
  if (isRainy) return '正在下雨，出门需要带伞或偏室内活动';
  if (Number.isFinite(precipProbPct) && precipProbPct >= 50) return `今日降雨概率约 ${precipProbPct}%，出门可以备把伞`;
  if (Number.isFinite(windKmh) && windKmh >= 28) return '今天风比较大，注意防风';
  return '';
}

function normalizeSnapshot(raw, env = process.env) {
  if (!raw || typeof raw !== 'object') return null;
  const tempC = Number(raw.tempC);
  if (!Number.isFinite(tempC)) return null;
  const apparentTempC = Number.isFinite(Number(raw.apparentTempC)) ? Math.round(Number(raw.apparentTempC)) : Math.round(tempC);
  const wmo = raw.conditionZh && raw.conditionEn
    ? {
        conditionZh: raw.conditionZh,
        conditionEn: raw.conditionEn,
        isRainy: Boolean(raw.isRainy),
        isSnowy: Boolean(raw.isSnowy),
        isFoggy: Boolean(raw.isFoggy),
        isStorm: Boolean(raw.isStorm),
        isClear: Boolean(raw.isClear),
        isOvercast: Boolean(raw.isOvercast),
      }
    : mapWmoCode(raw.weatherCode);
  const effectiveTemp = Number.isFinite(apparentTempC)
    ? Math.round((Math.round(tempC) + apparentTempC) / 2)
    : Math.round(tempC);
  const thermal = classifyThermalTier(effectiveTemp);
  const tempMinC = raw.tempMinC != null && Number.isFinite(Number(raw.tempMinC)) ? Math.round(Number(raw.tempMinC)) : null;
  const tempMaxC = raw.tempMaxC != null && Number.isFinite(Number(raw.tempMaxC)) ? Math.round(Number(raw.tempMaxC)) : null;
  const windKmh = raw.windKmh != null && Number.isFinite(Number(raw.windKmh)) ? Math.round(Number(raw.windKmh)) : null;
  const precipMm = raw.precipMm != null && Number.isFinite(Number(raw.precipMm)) ? Number(raw.precipMm) : null;
  const precipProbPct = raw.precipProbPct != null && Number.isFinite(Number(raw.precipProbPct)) ? Math.round(Number(raw.precipProbPct)) : null;
  const loc = cityLatLon(env);
  return {
    city: String(raw.city || '').trim() || cityName(env),
    lat: Number.isFinite(Number(raw.lat)) ? Number(raw.lat) : loc.lat,
    lon: Number.isFinite(Number(raw.lon)) ? Number(raw.lon) : loc.lon,
    weatherCode: raw.weatherCode ?? null,
    tempC: Math.round(tempC),
    apparentTempC,
    tempMinC,
    tempMaxC,
    windKmh,
    precipMm,
    precipProbPct,
    ...wmo,
    thermalTier: raw.thermalTier || thermal.tier,
    thermalLabel: raw.thermalLabel || thermal.label,
    preferredSeasons: Array.isArray(raw.preferredSeasons) && raw.preferredSeasons.length ? raw.preferredSeasons : thermal.preferredSeasons,
    dressGuidance: raw.dressGuidance || thermal.dressGuidance,
    rainNote: raw.rainNote !== undefined ? String(raw.rainNote) : buildRainNote({ ...wmo, precipProbPct, windKmh }),
    fetchedAt: raw.fetchedAt || new Date().toISOString(),
  };
}

export function buildWeatherSnapshot(payload, { city, lat, lon, fetchedAt } = {}) {
  const cur = payload?.current;
  if (!cur || cur.temperature_2m == null) return null;
  const rawTemp = Number(cur.temperature_2m);
  if (!Number.isFinite(rawTemp)) return null;

  const tempC = Math.round(rawTemp);
  const apparentTempC = cur.apparent_temperature != null && Number.isFinite(Number(cur.apparent_temperature))
    ? Math.round(Number(cur.apparent_temperature))
    : tempC;
  const weatherCode = cur.weather_code != null && Number.isFinite(Number(cur.weather_code))
    ? Number(cur.weather_code)
    : null;
  const windKmh = cur.wind_speed_10m != null && Number.isFinite(Number(cur.wind_speed_10m))
    ? Math.round(Number(cur.wind_speed_10m))
    : null;
  const precipMm = cur.precipitation != null && Number.isFinite(Number(cur.precipitation))
    ? Number(cur.precipitation)
    : null;

  const daily = payload?.daily;
  const rawMax = Array.isArray(daily?.temperature_2m_max) ? daily.temperature_2m_max[0] : null;
  const rawMin = Array.isArray(daily?.temperature_2m_min) ? daily.temperature_2m_min[0] : null;
  const rawProb = Array.isArray(daily?.precipitation_probability_max) ? daily.precipitation_probability_max[0] : null;
  const tempMaxC = rawMax != null && Number.isFinite(Number(rawMax)) ? Math.round(Number(rawMax)) : null;
  const tempMinC = rawMin != null && Number.isFinite(Number(rawMin)) ? Math.round(Number(rawMin)) : null;
  const precipProbPct = rawProb != null && Number.isFinite(Number(rawProb)) ? Math.round(Number(rawProb)) : null;

  const wmo = mapWmoCode(weatherCode);
  const effectiveTemp = Number.isFinite(apparentTempC) ? Math.round((tempC + apparentTempC) / 2) : tempC;
  const thermal = classifyThermalTier(effectiveTemp);
  const loc = cityLatLon();

  return {
    city: String(city || '').trim() || cityName(),
    lat: Number.isFinite(Number(lat)) ? Number(lat) : loc.lat,
    lon: Number.isFinite(Number(lon)) ? Number(lon) : loc.lon,
    weatherCode,
    tempC,
    apparentTempC,
    tempMinC,
    tempMaxC,
    windKmh,
    precipMm,
    precipProbPct,
    ...wmo,
    thermalTier: thermal.tier,
    thermalLabel: thermal.label,
    preferredSeasons: thermal.preferredSeasons,
    dressGuidance: thermal.dressGuidance,
    rainNote: buildRainNote({ ...wmo, precipProbPct, windKmh }),
    fetchedAt: fetchedAt instanceof Date ? fetchedAt.toISOString() : (fetchedAt || new Date().toISOString()),
  };
}

function makeCacheKey(env = process.env) {
  const loc = cityLatLon(env);
  const city = cityName(env);
  return `${loc.lat.toFixed(2)},${loc.lon.toFixed(2)},${city}`;
}

export async function getLiveWeather({
  fetchImpl = globalThis.fetch,
  force = false,
  now = new Date(),
  env = process.env,
  timeoutMs = 3500,
} = {}) {
  if (!isLiveWeatherEnabled(env)) return null;
  const loc = cityLatLon(env);
  const city = cityName(env);
  const key = makeCacheKey(env);
  const nowMs = now instanceof Date ? now.getTime() : Number(now);

  if (!force && cacheEntry && cacheEntry.cacheKey === key && nowMs >= cacheEntry.fetchedAtMs && (nowMs - cacheEntry.fetchedAtMs) < CACHE_TTL_MS) {
    return cacheEntry.snapshot;
  }

  const doFetch = async () => {
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(loc.lat)}&longitude=${encodeURIComponent(loc.lon)}&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=Asia%2FShanghai&forecast_days=1`;
      const resp = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'SuQing-AI/weather' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) throw new Error(`open-meteo HTTP ${resp.status}`);
      const json = await resp.json();
      const snapshot = buildWeatherSnapshot(json, { city, lat: loc.lat, lon: loc.lon, fetchedAt: new Date(nowMs) });
      if (!snapshot) throw new Error('open-meteo invalid payload');
      cacheEntry = { snapshot, fetchedAtMs: nowMs, cacheKey: key };
      return snapshot;
    } catch {
      if (cacheEntry && cacheEntry.cacheKey === key && nowMs >= cacheEntry.fetchedAtMs && (nowMs - cacheEntry.fetchedAtMs) < STALE_MAX_MS) {
        return cacheEntry.snapshot;
      }
      return null;
    }
  };

  if (fetchImpl === globalThis.fetch && !force) {
    if (inflightPromise && inflightKey === key) return inflightPromise;
    inflightKey = key;
    inflightPromise = doFetch().finally(() => {
      inflightPromise = null;
      inflightKey = '';
    });
    return inflightPromise;
  }
  return doFetch();
}

export function getCachedLiveWeather(now = new Date(), { maxAgeMs = STALE_MAX_MS, env = process.env } = {}) {
  if (!isLiveWeatherEnabled(env) || !cacheEntry) return null;
  const key = makeCacheKey(env);
  if (cacheEntry.cacheKey !== key) return null;
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(nowMs) || nowMs < cacheEntry.fetchedAtMs || (nowMs - cacheEntry.fetchedAtMs) > maxAgeMs) {
    return null;
  }
  return cacheEntry.snapshot;
}

export function refreshLiveWeatherQuietly(opts = {}) {
  return getLiveWeather(opts).catch(() => null);
}

export function setCachedWeatherForTest(snapshot, { now = new Date(), env = process.env } = {}) {
  if (!snapshot) {
    cacheEntry = null;
    return;
  }
  const normalized = normalizeSnapshot(snapshot, env);
  if (!normalized) {
    cacheEntry = null;
    return;
  }
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  cacheEntry = { snapshot: normalized, fetchedAtMs: nowMs, cacheKey: makeCacheKey(env) };
}

export function clearWeatherCacheForTest() {
  cacheEntry = null;
  inflightPromise = null;
  inflightKey = '';
}

export function formatWeatherSummaryShort(weather) {
  if (!weather) return '';
  const city = weather.city || '杭州';
  const cond = weather.conditionZh || '多云';
  const temp = Number.isFinite(weather.tempC) ? `${weather.tempC}℃` : '';
  const details = [];
  if (Number.isFinite(weather.apparentTempC)) details.push(`体感 ${weather.apparentTempC}℃`);
  if (Number.isFinite(weather.tempMinC) && Number.isFinite(weather.tempMaxC)) {
    details.push(`今日 ${weather.tempMinC}~${weather.tempMaxC}℃`);
  }
  return `${city} ${cond}${temp ? ` ${temp}` : ''}${details.length ? `（${details.join('，')}）` : ''}`;
}

export function formatWeatherChatFact(weather) {
  if (!weather) return '';
  const summary = formatWeatherSummaryShort(weather);
  const rainPart = weather.rainNote ? `；${weather.rainNote}` : '';
  return `【所在城市实时天气（真实可查证）】${summary}${rainPart}。可以自然结合冷暖、晴雨来聊或关心对方，不要像天气预报一样机械播报，也不要凭空编造未给出的天气变化。`;
}

export function formatWeatherStylistLine(weather) {
  if (!weather) return '';
  const summary = formatWeatherSummaryShort(weather);
  const rainPart = weather.rainNote ? `；${weather.rainNote}` : '';
  return `${summary}，体感${weather.thermalLabel || ''}。穿衣建议：${weather.dressGuidance || ''}${rainPart}。`;
}

export function formatWeatherPhotoGuidance(weather) {
  if (!weather) return null;
  const summary = formatWeatherSummaryShort(weather);
  const envWeather = weather.isRainy
    ? ', wet streets or indoor cozy shelter / umbrella if outdoors'
    : weather.isSnowy
      ? ', snowy cold air, winter coat'
      : '';
  const rainPart = weather.rainNote ? `；${weather.rainNote}` : '';
  const factLine = `\n- ★ 所在城市实时天气（真实可查证，画面与文案必须一致）：${summary}（英文天色参考：${weather.conditionEn || 'cloudy sky'}, around ${weather.tempC}°C${envWeather}）${rainPart}。`;

  let guardBody;
  if (weather.isRainy) {
    guardBody = `当前确实在${weather.conditionZh}，户外画面应体现阴雨/湿润地面/打伞或选舒适室内窗景，**禁止画成晴空艳阳大太阳**；晚霞/月亮已有专门锚定（见上面日落/月相事实）。`;
  } else if (weather.isSnowy) {
    guardBody = `当前确实在下雪（${weather.tempC}℃），户外画面应体现寒冷冬装与雪景或温暖室内，**禁止画成夏装或炎热晴天**；晚霞/月亮已有专门锚定（见上面日落/月相事实）。`;
  } else if (weather.isFoggy) {
    guardBody = '当前确实有雾，户外光线柔和朦胧，**禁止编造暴雨或大雪**；晚霞/月亮已有专门锚定（见上面日落/月相事实）。';
  } else if (weather.isOvercast) {
    guardBody = `当前为阴天（${weather.tempC}℃），自然柔光或室内均可，**禁止拍雨/雪/雷暴或烈日直射**；晚霞/月亮已有专门锚定（见上面日落/月相事实）。`;
  } else {
    guardBody = `当前为${weather.conditionZh || '晴'}（${weather.tempC}℃），**禁止拍雨/雪/雷暴/大雾等与当前真实天气冲突的场景**；穿搭厚薄应贴合当前体感（${weather.thermalLabel || '舒适'}），晚霞/月亮已有专门锚定（见上面日落/月相事实）。`;
  }

  return {
    factLine,
    guardLine: `★ **天气护栏（${weather.city || '杭州'}实时天气锚定）**：${guardBody}`,
  };
}

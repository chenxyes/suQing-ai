export const slots: Record<string, [string, string]> = {
  full_outfit: ['整套', 'Full outfit'],
  outerwear: ['外套', 'Outerwear'],
  top: ['上衣', 'Tops'],
  dress: ['连衣裙', 'Dresses'],
  bottom: ['下装', 'Bottoms'],
  shoes: ['鞋履', 'Shoes'],
  socks: ['袜子', 'Socks'],
  tights: ['丝袜', 'Tights'],
  headwear: ['帽子', 'Headwear'],
  hair_acc: ['发饰', 'Hair'],
  eyewear: ['眼镜', 'Glasses'],
  earrings: ['耳饰', 'Earrings'],
  neckwear: ['颈饰', 'Neckwear'],
  hand_acc: ['手饰', 'Hands'],
  bag: ['包包', 'Bags'],
  accessory: ['配饰', 'Accessories'],
  inner_top: ['内搭', 'Inner tops'],
  safety_shorts: ['安全裤', 'Shorts'],
  inner_bottom: ['底裤', 'Underwear'],
}
export const seasons: typeof slots = {
  spring: ['春季', 'Spring'],
  summer: ['夏季', 'Summer'],
  autumn: ['秋季', 'Fall'],
  winter: ['冬季', 'Winter'],
  all_season: ['四季', 'Year-round'],
}
export const occasions: typeof slots = {
  daily: ['日常', 'Daily'],
  home: ['居家', 'Home'],
  formal: ['礼服', 'Formal'],
}
export interface Piece {
  id: number
  name: string
  slot: string
  status: string
  season_group: string
  occasion: string
  updated_at: number
  source_image_path?: string
  source_public_url?: string
  tryon_image_path?: string
  tryon_public_url?: string
  model_3d_path?: string
  model_3d_public_url?: string
  turntable_video_path?: string
  turntable_public_url?: string
  is_inner_visible?: boolean
  is_full_outfit?: boolean
}
export interface Outfit {
  id: number
  name: string
  item_ids: number[]
  season_group: string
  occasion: string
  cover_public_url?: string
  cover_image_path?: string
  pose_id?: string
  expression_id?: string
  preferred_image_profile_id?: string
}
export interface Preset {
  id: string
  name: string
  slot: string
  seasonGroup: string
  occasion: string
  previewUrl?: string
  isCustom: boolean
}
export interface Choice {
  id: string
  name?: string
  label?: string
  configured?: boolean
}
export interface Catalog {
  soloPoses: Choice[]
  expressions: Choice[]
  outfitPresets: Preset[]
}
export interface Wardrobe {
  active_outfit_slots?: Record<string, Piece[]>
  items: Piece[]
  outfit_sets: Outfit[]
  image_profiles: Choice[]
  reference_public_url?: string
  hero_combo_render?: { matched: boolean; public_url?: string; image_url?: string; updated_at?: number }
  today_outfit_photo?: { url: string } | null
}
export function source(base: string, p: Piece) {
  return (
    p.source_public_url ||
    (p.source_image_path
      ? base + '/' + p.id + '/image?kind=source'
      : p.tryon_public_url ||
        (p.tryon_image_path ? base + '/' + p.id + '/image?kind=tryon&t=' + p.updated_at : ''))
  )
}

export function mediaUrl(base: string, p: Piece | undefined, mode: string) {
  if (!p || mode === '2D') return ''
  const model = mode === '3D'
  if (
    model
      ? !(p.model_3d_path || p.model_3d_public_url)
      : !(p.turntable_video_path || p.turntable_public_url)
  )
    return ''
  return base + '/' + p.id + '/asset?kind=' + (model ? 'model3d' : 'turntable') + '&t=' + p.updated_at
}

export function asDataURL(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

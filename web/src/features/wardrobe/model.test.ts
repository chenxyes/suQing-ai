import { describe, it, expect } from 'vitest'
import { mediaUrl, slots, source } from './model'
import type { Piece } from './model'

const base = '/api/companions/12/wardrobe'
const dress: Piece = {
  id: 6,
  name: 'Dress',
  updated_at: 3,
  slot: 'dress',
  status: 'wearing',
  season_group: 'spring',
  occasion: 'daily',
}

describe('Fitting room assets', () => {
  it('supports all 19 wardrobe layers', () => {
    expect(Object.keys(slots)).toHaveLength(19)
    expect(Object.keys(slots)).toEqual(
      expect.arrayContaining([
        'hair_acc',
        'hand_acc',
        'neckwear',
        'safety_shorts',
        'inner_top',
        'inner_bottom',
        'full_outfit',
      ]),
    )
  })
  it('does not borrow videos or models from the previous selection', () => {
    const video = { ...dress, turntable_video_path: 'local.mp4' }
    const model = { ...dress, id: 8, model_3d_public_url: 'https://example.org/dress.splat' }
    expect(mediaUrl(base, video, '360°')).toBe(base + '/6/asset?kind=turntable&t=3')
    expect(mediaUrl(base, model, '360°')).toBe('')
    expect(mediaUrl(base, video, '3D')).toBe('')
    expect(mediaUrl(base, model, '3D')).toBe(base + '/8/asset?kind=model3d&t=3')
    expect(mediaUrl(base, model, '2D')).toBe('')
    expect(mediaUrl(base, undefined, '3D')).toBe('')
  })
  it('routes local images via the authenticated endpoint without exposing paths', () => {
    expect(source(base, { ...dress, source_image_path: 'private.jpg' })).toBe(
      base + '/6/image?kind=source',
    )
    expect(source(base, { ...dress, tryon_image_path: 'private.jpg' })).toBe(
      base + '/6/image?kind=tryon&t=3',
    )
    expect(source(base, dress)).toBe('')
  })
})

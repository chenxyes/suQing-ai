import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { motion } from 'motion/react'
import { Camera, BookmarkPlus, Sparkles, Settings2, Plus, Check } from 'lucide-react'
import { api, tr } from '../../api'
import { Engines } from './Engines'
import { Media, Photo } from './Stage'
import { mediaUrl, source, slots, seasons, occasions, asDataURL } from './model'
import type { Catalog, Choice, Wardrobe, Piece } from './model'
import './wardrobe.css'

function options(map: typeof slots) {
  return Object.entries(map).map(([value, label]) => (
    <option value={value} key={value}>
      {tr(...label)}
    </option>
  ))
}

function Select({
  label,
  list,
  value,
  set,
}: {
  label: string
  list?: Choice[]
  value: string
  set: (v: string) => void
}) {
  return (
    <select aria-label={label} value={value} onChange={(e) => set(e.target.value)}>
      <option value="">{label}</option>
      {list?.map((p) => (
        <option disabled={p.configured === false} key={p.id} value={p.id}>
          {p.label || p.name}
        </option>
      ))}
    </select>
  )
}

type Action = {
  path: string
  body?: unknown
  method?: string
  file?: File
  binary?: File
  absolute?: boolean
}
type Result = { tryon_error?: string; items?: { name: string }[] }
export default function Room({ id }: { id: string }) {
  return <FittingRoom key={id} id={id} />
}

function FittingRoom({ id }: { id: string }) {
  const companion = '/api/companions/' + id
  const base = companion + '/wardrobe'
  const catalogPath = '/api/wardrobe/catalog'
  const client = useQueryClient()
  const room = useQuery({
    queryKey: ['fitting', id],
    queryFn: ({ signal }) => api<Wardrobe>(base + '?limit=200', { signal }),
  })
  const catalog = useQuery({
    queryKey: ['catalog', id],
    queryFn: ({ signal }) => api<Catalog>(catalogPath, { signal }),
  })
  const setup = useQuery({
    queryKey: ['wardrobe-setup'],
    queryFn: ({ signal }) => api<{ hosted_mode: boolean }>('/api/setup/status', { signal }),
  })
  const [focus, setFocus] = useState(() => Number(new URLSearchParams(location.search).get('item')))
  const [mode, setMode] = useState('2D')
  const [tab, setTab] = useState(0)
  const [slot, setSlot] = useState('')
  const [season, setSeason] = useState('')
  const [occasion, setOccasion] = useState('')
  const [filter, setFilter] = useState('')
  const [pose, setPose] = useState('')
  const [expression, setExpression] = useState('')
  const [engine, setEngine] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [tools, setTools] = useState(!!focus)
  const [selected, setSelected] = useState<string[]>([])
  const [batch, setBatch] = useState(false)
  const [notice, setNotice] = useState('')
  const [extract, setExtract] = useState<{ image: string; items: { name: string }[] } | null>(null)
  const [limit, setLimit] = useState(48)
  const action = useMutation({
    mutationFn: async ({ path, body, method = 'POST', file, binary, absolute }: Action) => {
      const data = file ? { ...(body as object), image: await asDataURL(file) } : body
      const response = await api<Result>((absolute ? '' : base) + path, {
        method,
        body: binary || JSON.stringify(data),
        headers: binary ? { 'Content-Type': 'application/octet-stream' } : undefined,
      })
      if (path.endsWith('/extract-preview') && file) {
        if (!response.items?.length) throw Error(tr('没有识别出单品', 'No items detected'))
        setExtract({ image: (data as { image: string }).image, items: response.items })
      }
      return response
    },
    onMutate: () => setNotice(''),
    onSuccess: async (result, request) => {
      if (request.path.endsWith('/extract-preview')) return
      if (request.path.startsWith(catalogPath)) {
        setExtract(null)
        await client.invalidateQueries({ queryKey: ['catalog', id] })
      }
      await client.invalidateQueries({ queryKey: ['fitting', id] })
      // An inactive Moment query could otherwise briefly reveal the previous outfit on return.
      client.removeQueries({ queryKey: ['moment', base], type: 'inactive' })
      void client.invalidateQueries({ queryKey: ['moment', base] })
      setNotice(result?.tryon_error || tr('已更新', 'Updated'))
      setSelected([])
      setMode('2D')
    },
  })
  const run = action.mutate
  const busy = action.isPending
  const data = room.data
  if (!data)
    return (
      <div role="status">
        {room.error ? (
          <button onClick={() => room.refetch()}>
            {room.error.message} · {tr('重试', 'Retry')}
          </button>
        ) : (
          tr('打开衣橱…', 'Opening wardrobe…')
        )}
      </div>
    )
  const worn = data.active_outfit_slots
    ? Object.values(data.active_outfit_slots).flat()
    : data.items.filter((p) => p.status === 'wearing')
  const current = data.items.find((p) => p.id === focus) || worn[0] || data.items[0]
  const render = data.hero_combo_render
  const shot =
    data.today_outfit_photo?.url || (render?.matched && (render.image_url || render.public_url))
  const media = mediaUrl(base, current, mode)
  const splat = /\.splat($|\?)/i.test(current?.model_3d_public_url || current?.model_3d_path || '')
  const settings = { pose_id: pose, expression_id: expression, image_profile_id: engine }
  const save = (ids: number[]) => {
    const name = prompt(tr('套装名称', 'Outfit name'))?.trim()
    if (name)
      run({
        path: '/sets',
        body: {
          name,
          item_ids: ids,
          ...settings,
          preferred_image_profile_id: engine,
          occasion,
          season_group: season,
        },
      })
  }
  const select = (key: string) =>
    setSelected((old) => (old.includes(key) ? old.filter((x) => x !== key) : [...old, key]))
  const wear = (p: Piece) => {
    setFocus(p.id)
    setMode('2D')
    run({
      path: '/' + p.id,
      method: 'PATCH',
      body: { action: p.status === 'wearing' ? 'unwear' : 'wear' },
    })
  }
  const rows =
    tab === 0
      ? data.items.map((item) => ({
          key: String(item.id),
          name: item.name,
          season: item.season_group,
          occasion: item.occasion,
          slot: item.slot,
          image: source(base, item),
          active: item.status === 'wearing',
          choose: () => wear(item),
        }))
      : tab === 1
        ? data.outfit_sets.map((set) => ({
            key: String(set.id),
            name: set.name,
            season: set.season_group,
            occasion: set.occasion,
            slot: '',
            image:
              set.cover_public_url ||
              (set.cover_image_path
                ? base + '/outfit-image/' + encodeURIComponent(set.cover_image_path.split('/').pop()!)
                : sourceFor(set.item_ids[0])),
            active: set.item_ids.length === worn.length && worn.every((p) => set.item_ids.includes(p.id)),
            choose: () => {
              setPose(set.pose_id || '')
              setExpression(set.expression_id || '')
              setEngine(set.preferred_image_profile_id || '')
              setFocus(0)
              run({ path: '/sets/' + set.id, method: 'PATCH', body: { action: 'wear' } })
            },
          }))
        : (catalog.data?.outfitPresets || []).map((p) => ({
            key: p.id,
            name: p.name,
            season: p.seasonGroup,
            occasion: p.occasion,
            slot: p.slot,
            image: p.previewUrl,
            active: false,
            choose: () => select(p.id),
          }))
  function sourceFor(key: number) {
    const piece = data?.items.find((it) => it.id === key)
    return piece ? source(base, piece) : ''
  }
  const filtered = rows.filter(
    (p) =>
      (!slot || slot === p.slot) &&
      (!season || season === p.season) &&
      (!occasion || occasion === p.occasion) &&
      p.name.toLowerCase().includes(filter.toLowerCase()),
  )
  const visible = filtered.slice(0, limit)
  const customSelected = (catalog.data?.outfitPresets || [])
    .filter((p) => p.isCustom && selected.includes(p.id))
    .map((p) => p.id)
  return (
    <section className={'wr' + (expanded ? ' wr-expanded' : '')}>
      <section className="wr-scene">
        <div className="wr-top">
          <h1>{tr('试衣间', 'Fitting room')}</h1>
          <div className="wr-modes">
            {['2D', '360°', '3D'].map((v) => (
              <button key={v} aria-pressed={mode === v} onClick={() => setMode(v)}>
                {v}
              </button>
            ))}
          </div>
        </div>
        <motion.div layoutId="outfit-photo" className="wr-stage">
          {mode === '2D' ? (
            <Photo
              stage
              alt={tr('试穿预览', 'Preview')}
              src={shot || data.reference_public_url || companion + '/visual-identity/reference-image'}
            />
          ) : media ? (
            <Media key={media} url={media} model={mode === '3D'} splat={splat} />
          ) : (
            <div>
              <p>
                {current?.name} · {tr('暂无对应素材', 'No matching asset')}
              </p>
              <button
                onClick={() => {
                  setTools(true)
                  setExpanded(true)
                }}
              >
                {tr('管理素材', 'Manage media')}
              </button>
            </div>
          )}
          <small>
            {mode === '2D'
              ? shot
                ? tr('试穿照', 'Try-on')
                : tr('定妆参考', 'Reference')
              : current?.name}
          </small>
        </motion.div>
        <div className="wr-strip">
          {worn.map((p) => (
            <button
              key={p.id}
              aria-pressed={current?.id === p.id}
              onClick={() => {
                setFocus(p.id)
                setTools(true)
              }}
            >
              {p.name}
            </button>
          ))}
          {!worn.length && tr('从衣橱挑选一件衣服', 'Choose a piece to begin')}
        </div>
        <div className="wr-row">
          <button
            className="wr-primary"
            disabled={busy || !worn.length}
            onClick={() =>
              run({ path: '/outfit-tryon', body: { item_ids: worn.map((p) => p.id), ...settings } })
            }
          >
            <Camera />
            {tr('拍试穿照', 'Try on')}
          </button>
          <button disabled={busy || !worn.length} onClick={() => save(worn.map((p) => p.id))}>
            <BookmarkPlus />
            {tr('存为套装', 'Save')}
          </button>
          <button
            disabled={busy}
            onClick={() => {
              if (
                confirm(
                  tr(
                    '让角色自主换装并生成穿搭照？可能产生费用。',
                    'Style and generate a photo? Charges may apply.',
                  ),
                )
              )
                run({ path: '/stylist-pick', body: { occasion } })
            }}
          >
            <Sparkles />
            {tr('自主搭配', 'Auto')}
          </button>
          <button
            aria-label={tr('拍摄设置', 'Photo settings')}
            aria-expanded={tools}
            onClick={() => setTools(!tools)}
          >
            <Settings2 />
          </button>
        </div>
      </section>
      <section className="wr-drawer">
        <motion.button
          className="wr-handle"
          aria-label={tr('展开或收起', 'Toggle drawer')}
          drag="y"
          dragConstraints={{ top: 0, bottom: 0 }}
          dragElastic={0.2}
          onDragEnd={(_, info) => {
            if (Math.abs(info.offset.y) > 10) setExpanded(info.offset.y < 0)
          }}
          onClick={() => setExpanded((v) => !v)}
        >
          <span />
        </motion.button>
        <div className="wr-tabs">
          {[tr('单品', 'Pieces'), tr('套装', 'Outfits'), tr('灵感库', 'Explore')].map((label, index) => (
            <button
              key={index}
              aria-pressed={tab === index}
              onClick={() => {
                setTab(index)
                setSelected([])
                setBatch(false)
                setSlot('')
                setLimit(48)
                setTools(false)
              }}
            >
              {label}
            </button>
          ))}
          <button aria-label={tr('添加与拍摄设置', 'Add and configure')} onClick={() => setTools(!tools)}>
            <Plus />
          </button>
        </div>
        <div role="status">
          {busy
            ? action.variables?.path === '/outfit-tryon'
              ? tr('正在生成试穿照…', 'Rendering photo…')
              : tr('正在更新…', 'Updating…')
            : action.error?.message || room.error?.message || notice || catalog.error?.message}
        </div>
        <div className="wr-scroll">
          {tools && (
            <fieldset disabled={busy} className="wr-tools">
              <div className="wr-row">
                <Select
                  label={tr('随机姿势', 'Pose')}
                  list={catalog.data?.soloPoses}
                  value={pose}
                  set={setPose}
                />
                <Select
                  label={tr('自然表情', 'Expression')}
                  list={catalog.data?.expressions}
                  value={expression}
                  set={setExpression}
                />
                {setup.data?.hosted_mode === false && (
                  <Select
                    label={tr('默认引擎', 'Engine')}
                    list={data.image_profiles}
                    value={engine}
                    set={setEngine}
                  />
                )}
              </div>
              <div className="wr-row">
                <label>
                  {tr('替换定妆照', 'Set portrait')}
                  <input
                    type="file"
                    accept="image/*"
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      if (file && confirm(tr('替换当前定妆参考？', 'Replace reference?')))
                        run({
                          path: companion + '/visual-identity/upload-reference',
                          absolute: true,
                          file,
                        })
                      e.target.value = ''
                    }}
                  />
                </label>
                <label>
                  {tr('截图扒同款', 'Extract look')}
                  <input
                    type="file"
                    accept="image/*"
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      if (file) run({ path: catalogPath + '/extract-preview', absolute: true, file })
                      e.target.value = ''
                    }}
                  />
                </label>
              </div>
              {extract && (
                <div>
                  {extract.items.map((item, i) => (
                    <button
                      key={i}
                      onClick={() =>
                        setExtract({ ...extract, items: extract.items.filter((_, j) => j !== i) })
                      }
                    >
                      {item.name} ×
                    </button>
                  ))}
                  {['raw', 'flatlay'].map((v, i) => (
                    <button
                      key={v}
                      disabled={!extract.items.length}
                      onClick={() =>
                        run({
                          path: catalogPath + '/extract-save',
                          absolute: true,
                          body: {
                            ...extract,
                            mode: v,
                            companion_id: id,
                            also_add_to_wardrobe: true,
                            wardrobe_status: 'owned',
                          },
                        })
                      }
                    >
                      {i
                        ? tr('生成平铺图入库', 'Generate flat lays')
                        : tr('原图入库', 'Import originals')}
                    </button>
                  ))}
                </div>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  const f = new FormData(e.currentTarget)
                  const file = f.get('image') as File
                  const body = { name: f.get('name'), slot: f.get('slot') }
                  run({ path: '', body, file: file.size ? file : undefined })
                }}
              >
                <input name="name" placeholder={tr('单品名称或选图识别', 'Name or choose a photo')} />
                <select name="slot" aria-label={tr('部位', 'Slot')}>
                  <option value="">{tr('自动分类', 'Auto')}</option>
                  {options(slots)}
                </select>
                <input name="image" type="file" accept="image/*" />
                <button>{tr('添加单品', 'Add piece')}</button>
              </form>
              {current && (
                <div>
                  {current.name}{' '}
                  <button onClick={() => wear(current)}>
                    {current.status === 'wearing' ? tr('脱下', 'Remove') : tr('穿上', 'Wear')}
                  </button>
                  {['inner_top', 'inner_bottom', 'safety_shorts'].includes(current.slot) && (
                    <button
                      onClick={() =>
                        run({
                          path: '/' + current.id,
                          method: 'PATCH',
                          body: { is_inner_visible: !current.is_inner_visible },
                        })
                      }
                    >
                      {current.is_inner_visible
                        ? tr('隐藏内搭', 'Hide layer')
                        : tr('显示内搭', 'Show layer')}
                    </button>
                  )}
                </div>
              )}

              {current && (
                <>
                  <select
                    aria-label={tr('选择单品', 'Select piece')}
                    value={current.id}
                    onChange={(e) => {
                      setFocus(Number(e.target.value))
                      setMode('2D')
                    }}
                  >
                    {data.items.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  {['360°', '3D'].map((asset) => {
                    const exists = mediaUrl(base, current, asset)
                    const video = asset === '360°'
                    return (
                      <div key={asset} className="wr-row">
                        <label>
                          {asset} {tr('上传', 'Upload')}
                          <input
                            type="file"
                            accept={video ? 'video/mp4,video/webm' : '.splat,.glb'}
                            onChange={(e) => {
                              const file = e.target.files?.[0]
                              if (
                                file &&
                                (!exists || confirm(tr('替换已有素材？', 'Replace existing media?')))
                              )
                                run({
                                  path: '/' + current.id + (video ? '/turntable-upload' : '/model-3d'),
                                  binary: file,
                                })
                              e.target.value = ''
                            }}
                          />
                        </label>
                        {video && (
                          <button
                            onClick={() => {
                              if (
                                confirm(
                                  tr(
                                    '生成环拍视频可能产生费用，继续？',
                                    'Generate a video? Charges may apply.',
                                  ),
                                )
                              )
                                run({ path: '/' + current.id + '/turntable-veo', body: {} })
                            }}
                          >
                            {tr('生成环拍', 'Generate video')}
                          </button>
                        )}
                        {exists && (
                          <button
                            onClick={() => {
                              if (confirm(tr('永久删除此素材？', 'Delete media permanently?')))
                                run({
                                  path:
                                    '/' +
                                    current.id +
                                    '/3d-asset?kind=' +
                                    (video ? 'turntable' : 'model3d'),
                                  method: 'DELETE',
                                })
                            }}
                          >
                            {tr('删除', 'Delete')}
                          </button>
                        )}
                      </div>
                    )
                  })}
                </>
              )}
              {setup.data?.hosted_mode === false && <Engines id={id} onChoose={setEngine} />}
            </fieldset>
          )}
          <div className="wr-row">
            <input
              type="search"
              aria-label={tr('搜索', 'Search')}
              placeholder={tr('搜索', 'Search')}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            {tab !== 1 && (
              <select
                aria-label={tr('分类', 'Category')}
                value={slot}
                onChange={(e) => setSlot(e.target.value)}
              >
                <option value="">{tr('分类', 'Category')}</option>
                {options(slots)}
              </select>
            )}
            <select
              aria-label={tr('季节', 'Season')}
              value={season}
              onChange={(e) => setSeason(e.target.value)}
            >
              <option value="">{tr('季节', 'Season')}</option>
              {options(seasons)}
            </select>
            <select
              aria-label={tr('场合', 'Occasion')}
              value={occasion}
              onChange={(e) => setOccasion(e.target.value)}
            >
              <option value="">{tr('场合', 'Occasion')}</option>
              {options(occasions)}
            </select>
          </div>
          <div className="wr-row">
            {tab === 0 && (
              <button
                onClick={() => {
                  setBatch(!batch)
                  setSelected([])
                }}
              >
                {batch ? tr('取消', 'Cancel') : tr('多选', 'Select')}
              </button>
            )}
            {(batch || tab === 2) && (
              <button
                onClick={() => setSelected(visible.slice(0, tab === 2 ? 30 : 200).map((p) => p.key))}
              >
                {tr('选中本页', 'Page')}
              </button>
            )}
            {selected.length > 0 &&
              (tab === 0 ? (
                <>
                  <button disabled={busy} onClick={() => save(selected.map(Number))}>
                    {tr('存套装', 'Save')} {selected.length}
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (confirm(tr('永久删除选中的单品？', 'Delete selected items permanently?')))
                        run({ path: '/batch-delete', body: { item_ids: selected } })
                    }}
                  >
                    {tr('删除', 'Delete')}
                  </button>
                </>
              ) : (
                <button
                  disabled={busy || selected.length > 30}
                  onClick={() =>
                    run({ path: '/presets/batch', body: { preset_ids: selected, status: 'owned' } })
                  }
                >
                  {tr('加入衣橱', 'Import')} {selected.length}/30
                </button>
              ))}
          </div>
          {tab === 2 && customSelected.length > 0 && (
            <button
              disabled={busy}
              onClick={() => {
                if (
                  confirm(
                    tr(
                      '永久删除选中的自定义灵感及其素材？',
                      'Permanently delete custom presets and assets?',
                    ),
                  )
                )
                  run({
                    absolute: true,
                    path: catalogPath + '/presets/batch-delete',
                    body: { preset_ids: customSelected },
                  })
              }}
            >
              {tr('删除自定义灵感', 'Delete custom presets')} {customSelected.length}
            </button>
          )}
          <div className="wr-grid">
            {visible.map((p) => (
              <div key={p.key}>
                <button
                  aria-pressed={batch || tab === 2 ? selected.includes(p.key) : p.active}
                  disabled={busy}
                  onClick={() => (batch ? select(p.key) : p.choose())}
                >
                  <Photo src={p.image} alt={p.name} />
                  <Check className="wr-check" />
                  <span>{p.name}</span>
                </button>
                {tab === 1 && (
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (confirm(tr('删除套装并保留单品？', 'Delete outfit and keep pieces?')))
                        run({ path: '/sets/' + p.key, method: 'DELETE' })
                    }}
                  >
                    {tr('删除套装', 'Delete outfit')}
                  </button>
                )}
              </div>
            ))}
          </div>
          {!visible.length && (
            <p>{tr('没有匹配的衣服，可点击 + 添加', 'Nothing here. Use + to add a piece.')}</p>
          )}
          {filtered.length > limit && (
            <button onClick={() => setLimit(limit + 48)}>{tr('显示更多', 'Show more')}</button>
          )}
        </div>
      </section>
    </section>
  )
}

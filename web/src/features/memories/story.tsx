import { LineChart, Line, Tooltip, XAxis, YAxis, Legend, ResponsiveContainer } from 'recharts'
import { tr } from '../../api'
import { useRead } from '../chat/common'

interface Timeline {
  companion: {
    name: string
    days_together: number
    relationship_stage: string
    affection_level: number
  }
  events: { title: string; at: string; detail: string }[]
}
interface Graph {
  entities: { id: number; name: string }[]
  relations: {
    source_entity_id: number
    target_entity_id: number
    relation_type: string
  }[]
}
interface Point {
  created_at: string
  affection: number
  trust: number
  security: number
  energy: number
}
interface Milestone {
  title: string
  description: string
  unlocked_at: string
}

export default function Story({ base }: { base: string }) {
  const story = useRead<Timeline>(base + '/timeline')
  const trend = useRead<{ points: Point[] }>(base + '/emotion-trend?days=7')
  const milestones = useRead<{ achievements: Milestone[] }>(base + '/achievements')
  const shaping = useRead<{
    shaping: Record<string, { id: number; content: string }[]>
  }>(base + '/shaping')
  const graph = useRead<Graph>(base + '/event-graph?limit=30')
  const names = new Map(graph.data?.entities.map((e) => [e.id, e.name]))
  const c = story.data?.companion
  const axes = [
    ['affection', tr('好感', 'Affection'), '#d67860'],
    ['trust', tr('信任', 'Trust'), '#588cd3'],
    ['security', tr('安全感', 'Security'), '#379681'],
    ['energy', tr('精力', 'Energy'), '#cf992a'],
  ]
  const empty = tr('还没有记录', 'No entries yet')
  function card() {
    if (!c) return
    const canvas = document.createElement('canvas')
    canvas.width = 960
    canvas.height = 640
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#faf4ec'
    ctx.fillRect(0, 0, 960, 640)
    ctx.fillStyle = '#a65424'
    ctx.font = 'bold 32px system-ui'
    ctx.fillText('SuQing', 66, 90)
    ctx.beginPath()
    ctx.arc(742, 271, 116, Math.PI, Math.PI * 2)
    ctx.fill()
    ctx.fillRect(626, 287, 232, 6)
    ctx.fillRect(655, 310, 174, 4)
    ctx.fillRect(696, 332, 92, 2)
    ctx.fillStyle = '#2a231c'
    ctx.font = '52px serif'
    ctx.fillText(tr('我与 ', 'With ') + c.name, 66, 234, 510)
    ctx.font = 'bold 114px serif'
    ctx.fillText(String(c.days_together), 66, 400)
    ctx.font = '32px system-ui'
    ctx.fillText(tr('天的共同故事', 'days of our story'), 66, 462)
    ctx.fillText(c.relationship_stage, 66, 556)
    const a = document.createElement('a')
    a.href = canvas.toDataURL()
    a.download = 'SuQing.png'
    a.click()
  }
  return (
    <>
      {[story, trend, milestones, shaping, graph].map(
        ({ error }, i) =>
          error && (
            <p role="alert" key={i}>
              {error.message}
            </p>
          ),
      )}
      {c && (
        <article>
          <h2>
            {c.name} · {c.days_together} {tr('天', 'days')}
          </h2>
          <p>
            {c.relationship_stage} · {tr('好感', 'Affection')} {c.affection_level}/100
          </p>
          <button onClick={card}>{tr('保存故事卡', 'Save story card')}</button>
        </article>
      )}
      <article>
        <h2>{tr('近七天的心情', 'Past week')}</h2>
        {trend.data?.points.length ? (
          <ResponsiveContainer width="100%" height={254}>
            <LineChart data={trend.data.points}>
              <XAxis dataKey="created_at" tickFormatter={(s) => String(s).slice(5, 10)} minTickGap={26} />
              <YAxis width={36} />
              <Legend />
              <Tooltip contentStyle={{ background: 'var(--paper)' }} />
              {axes.map(([key, name, color]) => (
                <Line
                  key={key}
                  dataKey={key}
                  name={name}
                  stroke={color}
                  strokeWidth={2}
                  dot={trend.data.points.length === 1}
                  isAnimationActive={false}
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
        ) : (
          <p>{empty}</p>
        )}
      </article>
      <details open>
        <summary>{tr('我们的故事', 'Our story')}</summary>
        {story.data?.events.map((e, i) => (
          <p key={i}>
            <time>{e.at?.slice(0, 10)}</time>　<strong>{e.title}</strong>
            <br />
            {e.detail}
          </p>
        ))}
      </details>
      <details>
        <summary>{tr('关系里程碑', 'Milestones')}</summary>
        {milestones.data?.achievements.length
          ? milestones.data.achievements.map((m, i) => (
              <p key={i}>
                {m.unlocked_at?.slice(0, 10)}　{m.title}
                <br />
                {m.description}
              </p>
            ))
          : empty}
      </details>
      <details>
        <summary>{tr('我们的默契', 'Things we share')}</summary>
        {Object.values(shaping.data?.shaping || {})
          .flat()
          .map((x) => (
            <p key={x.id}>{x.content}</p>
          ))}
      </details>
      <details>
        <summary>{tr('记忆关联', 'Connections')}</summary>
        {graph.data?.relations.map((r, i) => (
          <p key={i}>
            {names.get(r.source_entity_id)}　<small>{r.relation_type}</small>　
            {names.get(r.target_entity_id)}
          </p>
        ))}
      </details>
    </>
  )
}

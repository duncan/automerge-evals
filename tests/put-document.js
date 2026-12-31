import { chunk, documentBody } from "../runner/format.js"

// Synthetic documents let these scheduling controls run without executables.
export function document({ transactions: tx, observation: { heads } }) {
  const actors = [...new Set(tx.map(t => t.actor))].sort()
  const index = h => tx.findIndex(t => t.hash === h)
  const changes = tx.map(t => ({ actor: actors.indexOf(t.actor), seq: t.seq, maxOp: t.start, deps: t.deps.map(index) }))
  const ops = tx.filter(t => t.action === "put").map(t => ({
    key: t.key, id: [actors.indexOf(t.actor), t.start], meta: t.value.bool === undefined ? 0 : t.value.bool ? 2 : 1,
    links: tx.filter(next => next.pred.includes(`${t.start}@${t.actor}`)).map(next => [actors.indexOf(next.actor), next.start]),
  })).sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)) || a.id[1] - b.id[1] || a.id[0] - b.id[0])
  return chunk(0, documentBody(changes, ops, { actors, heads, index: heads.map(index) })).toString("hex")
}

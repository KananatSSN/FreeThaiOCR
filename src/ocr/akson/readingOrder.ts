// SPDX-License-Identifier: Apache-2.0
// Derived from aksonocr_lite/_vendor/paddlex_layout.py in Remtir/AksonOCR-Lite
// (https://github.com/Remtir/AksonOCR-Lite), which vendors PaddleX's reading-order decoder
// (Copyright (c) 2024 PaddlePaddle Authors); Apache License 2.0. Ported to TypeScript and modified by
// the FreeThaiOCR contributors. See NOTICE.
// PP-DocLayoutV4 scores every pair of boxes twice: "j directly follows i" (roor) and "i comes before
// j" (rel). The first gives chains of boxes, the second orders the chains and settles branches.

type Edge = [number, number]

/** _find_cycle: the first cycle depth-first search meets, or null. */
function findCycle(n: number, edges: Edge[]): number[] | null {
  const graph: number[][] = Array.from({ length: n }, () => [])
  for (const [i, j] of edges) graph[i].push(j)
  const visited = new Array<boolean>(n).fill(false)
  const onStack = new Array<boolean>(n).fill(false)
  const path: number[] = []
  const dfs = (v: number): number[] | null => {
    visited[v] = true
    onStack[v] = true
    path.push(v)
    for (const next of graph[v]) {
      if (!visited[next]) {
        const found = dfs(next)
        if (found) return found
      } else if (onStack[next]) return path.slice(path.indexOf(next))
    }
    path.pop()
    onStack[v] = false
    return null
  }
  for (let v = 0; v < n; v++) {
    if (visited[v]) continue
    const cycle = dfs(v)
    if (cycle) return cycle
  }
  return null
}

/** _remove_cycles: drop the least confident edge of each cycle until none is left. */
function removeCycles(n: number, edges: Edge[], conf: (e: Edge) => number): Edge[] {
  for (;;) {
    const cycle = findCycle(n, edges)
    if (!cycle) return edges
    let worst: Edge = [cycle[0], cycle[1 % cycle.length]]
    cycle.forEach((i, k) => {
      const e: Edge = [i, cycle[(k + 1) % cycle.length]]
      if (conf(e) < conf(worst)) worst = e
    })
    edges = edges.filter(([i, j]) => i !== worst[0] || j !== worst[1])
  }
}

/** _topological_sort: of the nodes free to come next, the one that most often precedes the others. */
function topologicalSort(nodes: number[], edges: Edge[], rel: (i: number, j: number) => number): number[] {
  const waiting = new Map(nodes.map((v) => [v, 0]))
  for (const [, j] of edges) waiting.set(j, waiting.get(j)! + 1)
  const free = nodes.filter((v) => !waiting.get(v))
  const out: number[] = []
  while (free.length) {
    let best = free[0]
    let bestScore = -1
    for (const c of free) {
      const score = free.reduce((a, o) => (o === c ? a : a + rel(c, o)), 0)
      if (score > bestScore || (score === bestScore && c < best)) {
        best = c
        bestScore = score
      }
    }
    free.splice(free.indexOf(best), 1)
    out.push(best)
    for (const [i, j] of edges) {
      if (i !== best) continue
      waiting.set(j, waiting.get(j)! - 1)
      if (!waiting.get(j)) free.push(j)
    }
  }
  return out
}

/** _find_connected_components, each in ascending order. */
function components(n: number, edges: Edge[]): number[][] {
  const parent = Array.from({ length: n }, (_, i) => i)
  const find = (x: number) => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]]
    return x
  }
  for (const [i, j] of edges) parent[find(i)] = find(j)
  const out = new Map<number, number[]>()
  for (let i = 0; i < n; i++) {
    const r = find(i)
    if (out.has(r)) out.get(r)!.push(i)
    else out.set(r, [i])
  }
  return [...out.values()]
}

/**
 * compute_reading_order: the 0-based rank of each kept box. `queries` holds each box's query index
 * (a query detected under several labels appears more than once and gets one rank); `rel` and `roor`
 * are size x size logits over all queries.
 */
export function computeReadingOrder(queries: number[], rel: Float32Array, roor: Float32Array, size: number): number[] {
  if (queries.length <= 1) return queries.map(() => 0)
  const ids = [...new Set(queries)].sort((a, b) => a - b)
  const n = ids.length
  const follows = (i: number, j: number) => roor[ids[i] * size + ids[j]]
  const before = (i: number, j: number) => {
    if (i === j) return 0
    const v = rel[ids[i] * size + ids[j]]
    const e = Math.exp(-Math.abs(v))
    return v >= 0 ? 1 / (1 + e) : e / (1 + e)
  }
  const candidates: Edge[] = []
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (i !== j && follows(i, j) > 0) candidates.push([i, j])
  const edges = removeCycles(n, candidates, ([i, j]) => follows(i, j))
  // How many boxes come before each one: chains are ordered by their mean.
  const votes = ids.map((_, j) => ids.reduce((a, _q, i) => a + before(i, j), 0))
  const chains = components(n, edges).map((nodes, k) => {
    const inside = new Set(nodes)
    return { k, mean: nodes.reduce((a, v) => a + votes[v], 0) / nodes.length, order: topologicalSort(nodes, edges.filter(([i]) => inside.has(i)), before) }
  })
  chains.sort((a, b) => a.mean - b.mean || a.k - b.k)
  const rank = new Map(chains.flatMap((c) => c.order).map((v, r) => [ids[v], r]))
  return queries.map((q) => rank.get(q)!)
}

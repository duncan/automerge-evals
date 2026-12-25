// Apply an implementation's patches to a document that this runner observed earlier. What results
// must be the document that it observes next. Implementations may choose different patches for that.
import { isDeepStrictEqual } from "node:util"
import { canonicalSpans, compare, Difference } from "./evaluate.js"

const kindOf = (value) => Object.keys(value)[0]
const pointer = (path) => path.map((k) => "/" + String(k).replaceAll("~", "~0").replaceAll("/", "~1")).join("")
const OBJECT = "\ufffc"

// A document that patches can change. Maps hold a Map, lists an array of nodes, and texts an array with
// one item for each position: { char, marks } or, for a block marker, { block }.
class Tree {
  constructor({ state, spans, marks }, unit) {
    this.unit = unit
    this.formatted = Boolean(spans || marks)
    this.root = this.node({ map: state }, "", { spans, marks })
  }
  // Text positions count the unit that the implementation's own API uses.
  split(text) {
    return this.unit === "utf16" ? text.split("") : Array.from(text)
  }
  node(value, path = "", formatting = {}) {
    const kind = kindOf(value)
    const child = (k, v) => this.node(v, path + pointer([k]), formatting)
    if (kind === "map") return { map: new Map(Object.entries(value.map).map(([k, v]) => [k, child(k, v)])) }
    if (kind === "list") return { list: value.list.map((v, i) => child(i, v)) }
    if (kind !== "text") return { ...value }
    return { text: this.text(value.text, formatting.spans?.[path], formatting.marks?.[path]) }
  }
  text(text, spans, marks = []) {
    if (spans)
      return spans.flatMap(({ block, text, marks = {} }) =>
        block ? [{ block: this.node({ map: block }) }] : this.split(text).map((char) => ({ char, marks: { ...marks } })),
      )
    // Marks count scalars, so format those before splitting the text into other units.
    const scalars = Array.from(text, (char) => ({ char, marks: {} }))
    for (const { name, start, end, value } of marks)
      for (const item of scalars.slice(start, end)) item.marks[name] = value
    return scalars.flatMap(({ char, marks }) => this.split(char).map((unit) => ({ char: unit, marks: { ...marks } })))
  }

  // The value at a path, where a path through a text leads into a block marker.
  at(path) {
    let node = this.root
    for (const key of path) {
      const next = node.map?.get(key) ?? node.list?.[key] ?? node.text?.[key]?.block
      if (!next) throw Error("nothing at " + pointer(path))
      node = next
    }
    return node
  }
  // Give a list or text position. Only an insertion can be at the end.
  position(items, index, last = items.length) {
    if (!Number.isInteger(index) || index > last) throw Error("no position " + index + " of " + items.length)
    return index
  }
  apply([action, path, ...rest]) {
    const parent = this.at(path.slice(0, -1))
    const key = path.at(-1)
    const items = parent.list ?? parent.text
    switch (action) {
      case "put":
        if (parent.map) parent.map.set(key, this.node(rest[0]))
        else parent.list[this.position(parent.list, key, parent.list.length - 1)] = this.node(rest[0])
        break
      case "insert": {
        const added = rest[0].map((v) => this.node(v))
        items.splice(this.position(items, key), 0, ...(parent.text ? added.map((block) => ({ block })) : added))
        break
      }
      case "del":
        if (parent.map) {
          if (!parent.map.delete(key)) throw Error("nothing to delete")
        } else {
          this.position(items, key + rest[0])
          items.splice(key, rest[0])
        }
        break
      case "inc": {
        const target = this.at(path)
        if (!target.counter) throw Error("not a counter")
        target.counter = String(BigInt(target.counter) + BigInt(rest[0]))
        break
      }
      case "splice": {
        const { text } = this.at(path)
        const [index, value, marks = {}] = rest
        text.splice(this.position(text, index), 0, ...this.split(value).map((char) => ({ char, marks: { ...marks } })))
        break
      }
      case "mark": {
        const { text } = this.at(path)
        for (const { name, start, end, value } of rest[0]) {
          this.position(text, end)
          for (const item of text.slice(start, end)) if (item.marks) item.marks[name] = value
        }
        break
      }
    }
  }

  // What the tree holds, in the form of an observation.
  contents() {
    const spans = {}
    const value = (node, path) => {
      if (node.map) return { map: Object.fromEntries([...node.map].map(([k, v]) => [k, value(v, path + pointer([k]))])) }
      if (node.list) return { list: node.list.map((v, i) => value(v, path + pointer([i]))) }
      if (!node.text) return node
      const parts = node.text.map(({ block, char, marks }) => (block ? { block: value(block, "").map } : { text: char, marks }))
      if (this.formatted && path && parts.length) spans[path] = canonicalSpans(parts)
      return { text: node.text.map((item) => item.char ?? OBJECT).join("") }
    }
    const { map: state } = value(this.root, "")
    return { state, ...(this.formatted && { spans }) }
  }
}

export function comparePatched({ unit, patches }, before, after, path) {
  const tree = new Tree(before, unit)
  for (const [i, patch] of patches.entries())
    try {
      tree.apply(patch)
    } catch (e) {
      throw new Difference(path + "/" + i, "a patch that applies", { patch, problem: e.message })
    }
  compare(new Tree(after, unit).contents(), tree.contents(), path)
  // A known patch count must never hide a replay error or a wrong result.
  if (patches.length && before.heads && after.heads && isDeepStrictEqual(before.heads, after.heads))
    throw new Difference(path + "/length", 0, patches.length)
}

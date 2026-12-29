// Apply an implementation's patches to a document that this runner observed earlier. What results
// must be the document that it observes next. Implementations may choose different patches for that.
import { isDeepStrictEqual } from "node:util"
import { canonicalSpans, compare, Difference } from "./evaluate.js"

const kindOf = (value) => Object.keys(value)[0]
const pointer = (path) => path.map((k) => "/" + String(k).replaceAll("~", "~0").replaceAll("/", "~1")).join("")
const OBJECT = "\ufffc"

// One item for each position that the text takes. In UTF-8, a character's first byte holds it and the others are empty.
function split(text, unit) {
  if (unit === "utf16") return text.split("")
  const scalars = Array.from(text)
  if (unit !== "utf8") return scalars
  return scalars.flatMap((char) => [char, ...Array(Buffer.byteLength(char) - 1).fill("")])
}

// A document that patches can change. Maps hold a Map, lists an array of nodes, and texts an array with
// one item for each position: { char, marks } or, for a block marker, { block }. In UTF-8, both are followed by
// an empty { char: "", marks } for each further byte.
class Tree {
  constructor({ state, spans, marks }, unit, counted) {
    this.unit = unit
    this.counted = counted
    this.formatted = Boolean(spans || marks)
    this.root = this.node({ map: state }, "", { spans, marks })
  }
  // Text positions count the unit that the implementation's own API uses.
  split(text) {
    return split(text, this.unit)
  }
  // A block marker takes as many positions as the character that stands for it.
  block(block) {
    return [{ block }, ...this.split(OBJECT).slice(1).map((char) => ({ char, marks: {} }))]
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
        block ? this.block(this.node({ map: block })) : this.split(text).map((char) => ({ char, marks: { ...marks } })),
      )
    // Observed marks count the document's unit. Its patches can count another, so convert whole characters.
    let position = 0
    return Array.from(text).flatMap((char) => {
      const covering = marks.filter((m) => m.start <= position && position < m.end)
      position += split(char, this.counted).length
      return this.split(char).map((unit) => ({ char: unit, marks: Object.fromEntries(covering.map((m) => [m.name, m.value])) }))
    })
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
        items.splice(this.position(items, key), 0, ...(parent.text ? added.flatMap((block) => this.block(block)) : added))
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

  // The characters and block markers of a text. A patch that splits the bytes of one leaves U+FFFD.
  whole(items) {
    if (this.unit !== "utf8") return items
    const found = []
    for (let i = 0; i < items.length; ) {
      const { char, block } = items[i]
      const width = block ? 3 : Buffer.byteLength(char)
      const rest = items.slice(i + 1, i + width)
      const intact = width && rest.length === width - 1 && rest.every((item) => item.char === "")
      found.push(intact ? items[i] : { char: "\ufffd", marks: {} })
      i += intact ? width : 1
    }
    return found
  }
  // What the tree holds, in the form of an observation.
  contents() {
    const spans = {}
    const value = (node, path) => {
      if (node.map) return { map: Object.fromEntries([...node.map].map(([k, v]) => [k, value(v, path + pointer([k]))])) }
      if (node.list) return { list: node.list.map((v, i) => value(v, path + pointer([i]))) }
      if (!node.text) return node
      const parts = this.whole(node.text).map(({ block, char, marks }) => (block ? { block: value(block, "").map } : { text: char, marks }))
      if (this.formatted && path && parts.length) spans[path] = canonicalSpans(parts)
      return { text: this.whole(node.text).map((item) => item.char ?? OBJECT).join("") }
    }
    const { map: state } = value(this.root, "")
    return { state, ...(this.formatted && { spans }) }
  }
}

export function comparePatched({ unit, patches }, before, after, path, counted = "scalar") {
  const tree = new Tree(before, unit, counted)
  for (const [i, patch] of patches.entries())
    try {
      tree.apply(patch)
    } catch (e) {
      throw new Difference(path + "/" + i, "a patch that applies", { patch, problem: e.message })
    }
  compare(new Tree(after, unit, counted).contents(), tree.contents(), path)
  // A known patch count must never hide a replay error or a wrong result.
  if (patches.length && before.heads && after.heads && isDeepStrictEqual(before.heads, after.heads))
    throw new Difference(path + "/length", 0, patches.length)
}

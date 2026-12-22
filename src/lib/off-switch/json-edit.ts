/**
 * Add to or take from a JSON file's text, leaving every other byte as it was. The text
 * must already be known to parse. Where a key appears twice, the last one counts, as it
 * does for JSON.parse.
 */

export interface Node {
  start: number
  end: number
  /** Members of an object or items of an array; `key` is null for items. */
  children?: Array<{ key: string | null; start: number; value: Node }>
}

export function parseSpans(text: string): Node {
  let at = 0
  const space = () => {
    while (at < text.length && ' \t\r\n'.includes(text[at])) at++
  }
  const string = () => {
    const start = at++
    while (text[at] !== '"') at += text[at] === '\\' ? 2 : 1
    at++
    return JSON.parse(text.slice(start, at)) as string
  }
  const value = (): Node => {
    space()
    const start = at
    const open = text[at]
    if (open === '{' || open === '[') {
      const children: NonNullable<Node['children']> = []
      at++
      space()
      while (text[at] !== '}' && text[at] !== ']') {
        const childStart = at
        let key: string | null = null
        if (open === '{') {
          key = string()
          space()
          at++ // the colon
        }
        children.push({ key, start: childStart, value: value() })
        space()
        if (text[at] === ',') at++
        space()
      }
      at++
      return { start, end: at, children }
    }
    if (open === '"') string()
    else while (at < text.length && !',]} \t\r\n'.includes(text[at])) at++
    return { start, end: at }
  }
  return value()
}

export const member = (node: Node, key: string) => node.children?.findLast(child => child.key === key)?.value

/** The file's indent: that of its first indented line, or two spaces. */
const indentOf = (text: string) => /\n([ \t]+)\S/.exec(text)?.[1] ?? '  '

/** Add one item to an array, or one `"key": value` member to an object, as its last. */
export function append(text: string, container: Node, value: unknown, key?: string): string {
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const lineStart = text.lastIndexOf('\n', container.start) + 1
  const outer = /^[ \t]*/.exec(text.slice(lineStart))![0]
  const last = container.children!.at(-1)
  // A file on one line stays on one line.
  const oneLine = !text.trim().includes('\n') && text.trim().length > 2

  const inner = outer + indentOf(text)
  const body = oneLine
    ? JSON.stringify(value)
    : JSON.stringify(value, null, indentOf(text)).split('\n').join(`${newline}${inner}`)
  const added = key === undefined ? body : `${JSON.stringify(key)}:${oneLine ? '' : ' '}${body}`

  if (last) {
    const before = oneLine ? ',' : `,${newline}${inner}`
    return text.slice(0, last.value.end) + before + added + text.slice(last.value.end)
  }
  const inside = oneLine ? added : `${newline}${inner}${added}${newline}${outer}`
  return text.slice(0, container.start + 1) + inside + text.slice(container.end - 1)
}

/** Take out the child at `index`, with its comma. */
export function remove(text: string, container: Node, index: number): string {
  const children = container.children!
  if (children.length === 1) return text.slice(0, container.start + 1) + text.slice(container.end - 1)
  // From the end of the one before, or up to the start of the one after.
  return index > 0
    ? text.slice(0, children[index - 1].value.end) + text.slice(children[index].value.end)
    : text.slice(0, children[0].start) + text.slice(children[1].start)
}

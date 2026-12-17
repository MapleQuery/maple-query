/**
 * Very large dollar figures in words, for reading: "$35,461,551,745.10"
 * is "$35.5 billion". Display and export only. The stored answer keeps
 * every digit, the exact figure stays one hover away on screen, and a
 * table keeps its figures as printed.
 */

const BIG_MONEY = /\$\s?(\d{1,3}(?:,\d{3}){2,}(?:\.\d+)?|\d{8,}(?:\.\d+)?)(?!\d|\s*(?:thousand|million|billion|trillion|[KMBT]\b))/g;

/** Ten million and up: below that every digit is still readable. */
const FLOOR = 1e7;

export function bigMoney(n: number): string {
  const [div, word] = n >= 1e12 ? [1e12, "trillion"] : n >= 1e9 ? [1e9, "billion"] : [1e6, "million"];
  const v = n / div;
  return `$${v >= 100 ? Math.round(v).toLocaleString("en-CA") : v.toFixed(1)} ${word}`;
}

export function readableMoney(text: string): string {
  return text.replace(BIG_MONEY, (whole, digits: string) => {
    const n = Number(digits.replace(/,/g, ""));
    return Number.isFinite(n) && n >= FLOOR ? bigMoney(n) : whole;
  });
}

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
}

/** One text node split around its large figures. Each figure becomes an
 * `<abbr>` that shows the words and carries the exact figure in
 * `title` and `data-exact` (read back by `lib/answer-edit.ts`, so editing
 * the sentence never writes the rounded figure into the answer). */
function split(node: MdNode): MdNode[] {
  const value = node.value ?? "";
  const out: MdNode[] = [];
  let at = 0;
  for (const m of value.matchAll(BIG_MONEY)) {
    const n = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(n) || n < FLOOR) continue;
    const i = m.index ?? 0;
    if (i > at) out.push({ type: "text", value: value.slice(at, i) });
    const display = bigMoney(n);
    out.push({
      type: "readableMoney",
      data: {
        hName: "abbr",
        hProperties: { title: m[0], "data-exact": m[0], "data-display": display, className: ["no-underline"] },
        hChildren: [{ type: "text", value: display }],
      },
    });
    at = i + m[0].length;
  }
  if (out.length === 0) return [node];
  if (at < value.length) out.push({ type: "text", value: value.slice(at) });
  return out;
}

function walk(node: MdNode): void {
  if (!node.children) return;
  // Tables keep their figures; code and links are left as written.
  if (node.type === "table" || node.type === "link" || node.type === "code" || node.type === "inlineCode") return;
  node.children = node.children.flatMap((c) => {
    if (c.type === "text") return split(c);
    walk(c);
    return [c];
  });
}

/** remark plugin: large dollar figures in running text read in words. */
export function remarkReadableMoney() {
  return (tree: MdNode) => walk(tree);
}

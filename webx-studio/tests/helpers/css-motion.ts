// What an animation does to the transform that places an element. A rule that centres a fixed dialog or bar with a transform
// (left:50% and translateX(-50%)) and also animates `transform` replaces that transform while it runs, and for good when the
// animation holds its end (fill both or forwards): the dialog then sits with its corner where its centre should be. Read by
// tests/builder-dialogs.test.ts for Studio's own stylesheet and tests/enterprise/edition.test.ts for the Enterprise edition's.

/** The shifts a transform's translate functions make, per axis, as written: translateX(-50%) is { x: "-50%" } and
 * translate(-50%, -50%) is { x: "-50%", y: "-50%" }. Whatever else the transform does (scale, rotate) is not read. */
export function shifts(transform: string): { x?: string; y?: string } {
  const out: { x?: string; y?: string } = {};
  for (const m of transform.matchAll(/translate(X|Y)?\(([^)]*)\)/g)) {
    const args = m[2].split(",").map((s) => s.trim());
    if (m[1] === "X") out.x = args[0];
    else if (m[1] === "Y") out.y = args[0];
    else {
      out.x = args[0];
      if (args[1] !== undefined) out.y = args[1];
    }
  }
  return out;
}

/** Every rule in `css` that places its element with a percentage shift in `transform` and runs an animation whose steps set
 * `transform` without that same shift, one line each; an empty list is a stylesheet whose animations keep their elements in place. */
export function transformFights(css: string): string[] {
  const text = css.replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
  const KEYFRAMES = /@(?:-webkit-)?keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g;
  const frames = new Map<string, string>();
  for (const m of text.matchAll(KEYFRAMES)) frames.set(m[1], m[2]);
  const rules = text.replace(KEYFRAMES, "");
  const out: string[] = [];
  for (const m of rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = m[1].trim();
    const own = /(?:^|;)\s*transform\s*:\s*([^;]+)/.exec(m[2])?.[1].trim();
    const animation = /(?:^|;)\s*animation\s*:\s*([^;]+)/.exec(m[2])?.[1];
    if (!own || own === "none" || !animation) continue;
    const keep = shifts(own);
    const names = animation.split(",").flatMap((a) => a.trim().split(/\s+/)).filter((word) => frames.has(word));
    for (const name of names) {
      for (const step of frames.get(name)!.matchAll(/(?:^|[;{\s])transform\s*:\s*([^;}]+)/g)) {
        const moved = shifts(step[1]);
        for (const axis of ["x", "y"] as const) {
          if (keep[axis]?.endsWith("%") && moved[axis] !== keep[axis]) {
            out.push(`${selector}: ${name} sets transform:${step[1].trim()}, which drops its own ${own}`);
          }
        }
      }
    }
  }
  return out;
}

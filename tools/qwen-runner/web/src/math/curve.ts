import { tr } from '../i18n'
// Only a small expression grammar is accepted. Model text is never JavaScript.
type Fn = (x: number) => number
export function curve(expression: string) {
  const source = expression
    .trim()
    .toLowerCase()
    .replace(/^(?:f\(x\)|y)\s*=\s*/, '')
    .replaceAll('π', 'pi')
    .replaceAll('−', '-')
    .replaceAll('²', '^2')
  const tokens = source.match(/[a-z]+|(?:\d+(?:\.\d*)?|\.\d+)|[^\s]/g) || []
  const functions: Record<string, Fn> = {
    sin: Math.sin,
    cos: Math.cos,
    tan: Math.tan,
    exp: Math.exp,
    sqrt: Math.sqrt,
    abs: Math.abs,
    ln: Math.log,
    log: Math.log,
  }
  const fail = (): never => {
    throw Error(tr('Проверьте скобки и знаки. Например, sin(x) + x^2/5'))
  }
  if (tokens.length > 100 || source.length > 200) fail()
  let i = 0
  function parse(min = 0): Fn {
    const token = tokens[i++]
    let left: Fn
    if (token === 'x') left = (x) => x
    else if (token === 'pi') left = () => Math.PI
    else if (token === 'e') left = () => Math.E
    else if (Number.isFinite(Number(token))) left = () => Number(token)
    else if (token === '-' || token === '+') {
      const arg = parse(3)
      left = (x) => (token === '-' ? -arg(x) : arg(x))
    } else if (token === '(' || Object.hasOwn(functions, token)) {
      if (token !== '(' && tokens[i++] !== '(') fail()
      const arg = parse()
      if (tokens[i++] !== ')') fail()
      left = token === '(' ? arg : (x) => functions[token](arg(x))
    } else return fail()
    while (i < tokens.length) {
      const op = tokens[i]
      const priority = ({ '+': 1, '-': 1, '*': 2, '/': 2, '^': 4 } as Record<string, number>)[op]
      if (!Number.isInteger(priority) || priority < min) break
      i++
      const a: Fn = left,
        b = parse(priority + (op === '^' ? 0 : 1))
      left = (x) =>
        op === '+'
          ? a(x) + b(x)
          : op === '-'
            ? a(x) - b(x)
            : op === '*'
              ? a(x) * b(x)
              : op === '/'
                ? a(x) / b(x)
                : a(x) ** b(x)
    }
    return left
  }
  const fn = parse()
  if (i !== tokens.length) fail()
  return fn
}

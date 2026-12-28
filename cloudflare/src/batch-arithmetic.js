// Exact arithmetic on a bounded, literal-only subset of transcribed calculation questions.
const numeral = String.raw`(?:[0-9]{1,18}(?:\.[0-9]{1,18})?(?![.0-9])|\\d?frac\{[+-]?[0-9]{1,18}\}\{[0-9]{1,18}\})`;
const literalAnswer = new RegExp("^[+-]?(?:" + numeral + "|[0-9]{1,18}/[0-9]{1,18})$");

function clean(text) {
  if (typeof text !== "string" || text.length > 384) throw new RangeError();
  let value = text.trim();
  if (value.startsWith("\\(") && value.endsWith("\\)")) value = value.slice(2, -2).trim();
  else if (value.startsWith("$") && value.endsWith("$")) value = value.slice(1, -1).trim();
  return value.replaceAll("\\times", "×").replaceAll("\\div", "÷").replaceAll("−", "-")
    .replaceAll("（", "(").replaceAll("）", ")").replaceAll("：", ":").replaceAll("＝", "=");
}

function rational(n, d) {
  if (d === 0n) throw new RangeError();
  if (d < 0n) { n = -n; d = -d; }
  let a = n < 0n ? -n : n, b = d;
  while (b) [a, b] = [b, a % b];
  return [n / a, d / a];
}

function number(token) {
  const frac = /^\\d?frac\{([+-]?[0-9]{1,18})\}\{([0-9]{1,18})\}$/.exec(token);
  if (frac) return rational(BigInt(frac[1]), BigInt(frac[2]));
  if (!/^[0-9]{1,18}(?:\.[0-9]{1,18})?$/.test(token)) throw new RangeError();
  const [whole, decimals = ""] = token.split(".");
  return rational(BigInt(whole + decimals), 10n ** BigInt(decimals.length));
}

function evaluate(value) {
  const tokens = value.match(new RegExp(numeral + "|[^\\s]", "gu")) || [];
  if (!tokens.length || tokens.length > 80) throw new RangeError();
  let i = 0;
  function atom() {
    const sign = tokens[i];
    if (sign === "-" || sign === "+") i++;
    let parts;
    if (tokens[i] === "(") {
      i++;
      parts = expression();
      if (tokens[i++] !== ")") throw new RangeError();
    } else parts = number(tokens[i++]);
    return sign === "-" ? [-parts[0], parts[1]] : parts;
  }
  function term() {
    let [a,b] = atom();
    while (["*", "×", "÷", "/"].includes(tokens[i])) {
      const op = tokens[i++];
      const [c,d] = atom();
      [a,b] = op === "*" || op === "×" ? rational(a*c, b*d) : rational(a*d, b*c);
    }
    return [a,b];
  }
  function expression() {
    let [a,b] = term();
    while (tokens[i] === "+" || tokens[i] === "-") {
      const op = tokens[i++];
      const [c,d] = term();
      [a,b] = rational(op === "+" ? a*d+b*c : a*d-b*c, b*d);
    }
    return [a,b];
  }
  const result = expression();
  if (i !== tokens.length) throw new RangeError();
  return result;
}

function affine(text, fractionPart = false) {
  text = text.trim();
  if (text.startsWith("(") && text.endsWith(")")) text = text.slice(1,-1).trim();
  else if (fractionPart && /[+-]/.test(text.replace(/^[+-]+/, ""))) throw new RangeError();
  const term = /([+-]?)\s*([0-9]{1,12}\s*(?:[×*]\s*)?x|x|[0-9]{1,12})\s*/gy;
  let a=0n, b=0n, pos=0;
  while (pos < text.length) {
    const m = term.exec(text);
    if (!m || (pos && !m[1])) throw new RangeError();
    const sign = m[1] === "-" ? -1n : 1n;
    if (m[2].endsWith("x")) a += sign * BigInt(/^\d+/.exec(m[2])?.[0] || "1");
    else b += sign * BigInt(m[2]);
    pos = term.lastIndex;
  }
  if (!pos) throw new RangeError();
  return [a,b];
}

function ratio(side) {
  const parts = side.split("/");
  if (parts.length>2) throw new RangeError();
  const divided = parts.length === 2;
  const denominator = divided ? affine(parts[1], true) : [0n,1n];
  if (denominator.every(n=>n===0n)) throw new RangeError();
  return [affine(parts[0], divided),denominator];
}

function singleSolution(equation) {
  const sides=equation.replace(/\\d?frac\{([^{}]+)\}\{([^{}]+)\}/g,"($1)/($2)").split("=");
  if (sides.length!==2) throw new RangeError();
  const [[a,b],[c,d]]=ratio(sides[0]), [[e,f],[g,h]]=ratio(sides[1]);
  if (a*g!==e*c) throw new RangeError();
  const linear=a*h+b*g-e*d-f*c, constant=b*h-f*d;
  if (!linear) {
    if (constant) return "无解";
    throw new RangeError(); // Identical expressions can still have excluded values.
  }
  const [n,q]=rational(-constant,linear);
  if (c*n+d*q===0n || g*n+h*q===0n) return "无解";
  return q===1n ? n.toString() : n+"/"+q;
}

function verifyEquation(row, question) {
  const equation=clean(question.replace(/^解方程\s*[:：]?\s*/,"").replace(/[。；;]+$/,""));
  const expected=singleSolution(equation);
  const lines=clean(row.studentAnswer).split(/[\n;；]/).map(x=>x.trim()).filter(Boolean);
  if (!lines.length || lines.length>12 ||
      (lines.at(-1)!=="无解" && !/^x\s*=\s*[+-]?[0-9]{1,12}(?:\/[0-9]{1,12})?$/.test(lines.at(-1)))) return row;
  // An intermediate candidate is legitimate if a later step checks the domain.
  const steps = lines.map(line => line === "无解" ? line : singleSolution(line));
  for (const [i,solution] of steps.entries()) {
    if (solution!==expected) {
      if (lines.length > 1 && (equation.includes("/") || equation.includes("frac"))) return row;
      if (row.status==="correct") return {...row,status:"uncertain",feedback:"作答转录与方程验算结果不一致，请核对原图。"};
      return {...row,status:"wrong",feedback:"第 "+(i+1)+" 行与原方程的解集不同，请核对这一步的变形和分母取值限制。"};
    }
  }
  if (row.status==="correct") return row;
  return {...row,status:"correct",feedback:expected==="无解" ? "原方程无解，判断正确。" : "代回原方程成立，所给解集正确。"};
}

export function verifyArithmetic(row) {
  if (!["calculate","correct"].includes(row.status) || row.transcriptionStatus === "image_only" ||
      typeof row.question !== "string" || row.question.length > 384) return row;
  const raw = row.question.trim();
  if (raw.startsWith("解方程")) {
    try { return verifyEquation(row,raw); }
    catch (err) { if (err instanceof RangeError) return row; throw err; }
  }
  const prefix = /^计算\s*[:：]?\s*/.exec(raw);
  if (!prefix && !/[=＝]\s*(?:[?？]|_+)?\s*$/.test(raw)) return row;
  const body = raw.slice(prefix?.[0].length || 0).replace(/(?:[=＝]\s*(?:[?？]|_+)?|[。；;])\s*$/, "").trim();
  try {
    const expr = clean(body);
    if ((expr.includes("/") && /[×*÷]/.test(expr)) || expr.split(/[+-]/).some(part=>part.split("/").length > 2) ||
        !/[+*×÷/\-]|\\d?frac/.test(expr)) return row;
    const answer = clean(row.studentAnswer);
    if (!literalAnswer.test(answer)) return row;
    const [n,d] = evaluate(expr), [a,b] = evaluate(answer);
    const equal = n === a && d === b;
    if (row.status === "correct") {
      if (equal) return row;
      return {...row, status:"uncertain", feedback:"作答转录与精确验算结果不一致，请核对原图上的数字与符号。"};
    }
    if (equal) return {...row, status:"correct", feedback:"计算结果正确。"};
    const expected = d === 1n ? n.toString() : n + "/" + d;
    return {...row, status:"wrong", feedback:"所写结果与原式不相等。按原式精确计算，结果为 " + expected + "。"};
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    return row;
  }
}

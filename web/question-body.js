// Shared by the browser and the Worker. Only metadata is normalized.
// Patterns synchronized with question_body.py by export_learning.py.
const rules = {
  "score": "^\\s*(?:(?:\\*\\*[ \\t]*(?:[（(【\\[]\\s*(?:(?:本(?:小)?题|满分|共|分值)\\s*[:：]?\\s*){0,2}[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分\\s*[）)】\\]]|(?:本(?:小)?题(?:共|满分)?|满分|分值)\\s*[:：]?\\s*[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分(?=\\s|[:：]))[ \\t]*\\*\\*|(?:[（(【\\[]\\s*(?:(?:本(?:小)?题|满分|共|分值)\\s*[:：]?\\s*){0,2}[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分\\s*[）)】\\]]|(?:本(?:小)?题(?:共|满分)?|满分|分值)\\s*[:：]?\\s*[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分(?=\\s|[:：])))|[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分(?=\\s+(?:计算|求|解|若|设|已知|将|把|请|阅读|根据|判断|填|选|如图|下列|化简|比较|证明|在|用|写出|画出)))[\\s:：]*(?=[^\\s:：])(?![+*/=<>^×÷−－＋＝＜＞]|钟|秒|之|表示|代表)",
  "scoreHeading": "^(\\s*(?:阅读理解|完形填空|听力理解|单项选择|书面表达|解答题|选择题|填空题|解答下列各题)[。.:：]?[ \\t]*)(?:\\*\\*[ \\t]*(?:[（(【\\[]\\s*(?:(?:本(?:小)?题|满分|共|分值)\\s*[:：]?\\s*){0,2}[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分\\s*[）)】\\]]|(?:本(?:小)?题(?:共|满分)?|满分|分值)\\s*[:：]?\\s*[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分(?=\\s|[:：]))[ \\t]*\\*\\*|(?:[（(【\\[]\\s*(?:(?:本(?:小)?题|满分|共|分值)\\s*[:：]?\\s*){0,2}[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分\\s*[）)】\\]]|(?:本(?:小)?题(?:共|满分)?|满分|分值)\\s*[:：]?\\s*[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分(?=\\s|[:：])))[ \\t]*",
  "scoreRating": "^\\s*(?:[【（(\\[]\\s*(?:[★☆⭐＊*]\\ufe0f?)+\\s*[】）)\\]]|(?:[★☆⭐]\\ufe0f?)+)\\s*(?=(?:\\*\\*[ \\t]*(?:[（(【\\[]\\s*(?:(?:本(?:小)?题|满分|共|分值)\\s*[:：]?\\s*){0,2}[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分\\s*[）)】\\]]|(?:本(?:小)?题(?:共|满分)?|满分|分值)\\s*[:：]?\\s*[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分(?=\\s|[:：]))[ \\t]*\\*\\*|(?:[（(【\\[]\\s*(?:(?:本(?:小)?题|满分|共|分值)\\s*[:：]?\\s*){0,2}[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分\\s*[）)】\\]]|(?:本(?:小)?题(?:共|满分)?|满分|分值)\\s*[:：]?\\s*[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分(?=\\s|[:：]))))",
  "scoreNumber": "^\\s*第\\s*((?:[0-9０-９]{1,4}|[一二三四五六七八九十百]{1,4}))\\s*题\\s*(?=(?:\\*\\*[ \\t]*(?:[（(【\\[]\\s*(?:(?:本(?:小)?题|满分|共|分值)\\s*[:：]?\\s*){0,2}[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分\\s*[）)】\\]]|(?:本(?:小)?题(?:共|满分)?|满分|分值)\\s*[:：]?\\s*[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分(?=\\s|[:：]))[ \\t]*\\*\\*|(?:[（(【\\[]\\s*(?:(?:本(?:小)?题|满分|共|分值)\\s*[:：]?\\s*){0,2}[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分\\s*[）)】\\]]|(?:本(?:小)?题(?:共|满分)?|满分|分值)\\s*[:：]?\\s*[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\\s*分(?=\\s|[:：]))))",
  "headings": "^(?:(?:【图[0-9０-９]+】[^\\n]{0,80}|[^\\n]{1,80}(?:试卷|测试卷|练习卷|作业单))[ \\t]*\\r?\\n){1,3}",
  "outer": "^\\s*(?:(?:(?:[【（(\\[]\\s*难度(?:等级|系数)?\\s*[:：]?\\s*(?:[★☆⭐＊*]\\ufe0f?)+\\s*[】）)\\]]|难度(?:等级|系数)?\\s*[:：]\\s*(?:[★☆⭐＊*]\\ufe0f?)+)|[【（(\\[]\\s*(?:[★☆⭐＊*]\\ufe0f?)+\\s*[】）)\\]]|(?:[★☆⭐]\\ufe0f?)+)\\s*)?(?:第((?:[0-9０-９]{1,4}|[一二三四五六七八九十百]{1,4}))题(?:\\s*[:：、.．]\\s*|\\s+)|((?:[0-9０-９]{1,4}|[一二三四五六七八九十百]{1,4}))(?:[.．](?![0-9０-９])|、(?![0-9０-９一二三四五六七八九十百]))\\s*)",
  "nextNumber": "\\n[ \\t]*(?:第((?:[0-9０-９]{1,4}|[一二三四五六七八九十百]{1,4}))题(?:\\s*[:：、.．]\\s*|\\s+)|((?:[0-9０-９]{1,4}|[一二三四五六七八九十百]{1,4}))(?:[.．](?![0-9０-９])|、(?![0-9０-９一二三四五六七八九十百]))\\s*)",
  "rating": "^\\s*(?:[【（(\\[]\\s*难度(?:等级|系数)?\\s*[:：]?\\s*(?:[★☆⭐＊*]\\ufe0f?)+\\s*[】）)\\]]|难度(?:等级|系数)?\\s*[:：]\\s*(?:[★☆⭐＊*]\\ufe0f?)+)\\s*",
  "bareRating": "^\\s*(?:[【（(\\[]\\s*(?:[★☆⭐＊*]\\ufe0f?)+\\s*[】）)\\]]|(?:[★☆⭐]\\ufe0f?)+)\\s*(?=(?:计算|求|解|若|设|已知|将|把|请|阅读|根据|判断|填|选|如图|下列|化简|比较|证明|在|用|写出|画出))",
  "asciiRating": "^[＊*]{1,5}\\s+(?=(?:计算|求|解|若|设|已知|将|把|请|阅读|根据|判断|填|选|如图|下列|化简|比较|证明|在|用|写出|画出))",
  "bold": "^\\*\\*[^*\\s][^*\\n]*\\*\\*",
  "endRating": "(?:[【（(\\[]\\s*难度(?:等级|系数)?\\s*[:：]?\\s*(?:[★☆⭐＊*]\\ufe0f?)+\\s*[】）)\\]]|难度(?:等级|系数)?\\s*[:：]\\s*(?:[★☆⭐＊*]\\ufe0f?)+)\\s*$",
  "section": "^\\s*(?:[IVX]{1,6}|[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+)[.．、]\\s*(?=(?:阅读理解|完形填空|单项选择|听力理解|书面表达|语法填空|Reading Comprehension|Listening Comprehension))",
  "sourceSub": "[（(]([0-9０-９]+)[）)]\\s*$",
  "sub": "^(\\s*(?:(?:计算|求|解|若|设|已知|将|把|请|阅读|根据|判断|填|选|如图|下列|化简|比较|证明|在|用|写出|画出)[^：:\\n]{0,6}[：:]\\s*)?)[（(]([0-9０-９]{1,4})[）)](\\s*)",
  "otherSub": "[（(][0-9０-９]{1,4}[）)]",
  "operand": "^\\s*(?:[+\\-*/=<>^,!.…×÷−－＋＝＜＞，、]|\\\\(?:times|div|cdot|le|ge))"
};
// End of synchronized rules.

const pattern = Object.fromEntries(Object.entries(rules).map(([key,source]) => [key,new RegExp(source,"u")]));

export function questionBody(text, number = null) {
  const prefix = pattern.headings.exec(text)?.[0] || "";
  let body = text.slice(prefix.length);
  body = body.replace(pattern.score, "");
  const outer = pattern.outer.exec(body) || pattern.scoreNumber.exec(body);
  if (outer) {
    const remainder = body.slice(outer[0].length);
    if (pattern.outer.test(remainder) || (pattern.operand.test(remainder) && !pattern.bold.test(remainder) && !pattern.asciiRating.test(remainder))) return text;
    const label = (outer[1] || outer[2]).normalize("NFKC");
    if (number === null && pattern.nextNumber.test(body)) return text;
    const labels = number?.normalize("NFKC").match(/[0-9]+|[一二三四五六七八九十百]+/gu) || [];
    if (number === null || labels.includes(label)) body = remainder.replace(pattern.asciiRating,"");
  } else body = body.replace(pattern.section,"");
  body = body.replace(pattern.scoreRating, "").replace(pattern.score, "").replace(pattern.scoreHeading, "$1");
  const rating = pattern.rating.exec(body);
  if (rating && !pattern.operand.test(body.slice(rating[0].length))) body = body.slice(rating[0].length);
  else body = body.replace(pattern.bareRating,"");
  body = body.replace(pattern.score, "");
  const trailing = body.includes("难度") && pattern.endRating.exec(body);
  if (trailing && trailing.index && /\s/u.test(body[trailing.index-1])) body = body.slice(0,trailing.index).trimEnd();
  const source = pattern.sourceSub.exec(number || "");
  const sub = source && pattern.sub.exec(body);
  if (sub && sub[2].normalize("NFKC") === source[1].normalize("NFKC")) {
    const rest = body.slice(sub[0].length);
    const adjacentOperand = !sub[3] && /^[a-zA-Z0-9０-９(（]/u.test(rest);
    if (rest && !adjacentOperand && !pattern.operand.test(rest) && !pattern.otherSub.test(rest)) body = sub[1] + rest;
  }
  return prefix + body;
}

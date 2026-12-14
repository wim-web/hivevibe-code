type Color = "keyword" | "declaration" | "function" | "literal" | "comment" | "added" | "removed";
type Token = { text: string; color?: Color };

const slashLanguages = new Set("swift c cpp c++ cc cxx h hpp objc objective-c m mm cs csharp go golang java js javascript mjs cjs jsx json jsonc json5 kotlin kt kts php rust rs ts typescript mts cts tsx dart scala groovy gradle zig proto protobuf css scss less glsl metal".split(" "));
const hashLanguages = new Set("bash fish py python rb ruby sh shell shellscript console toml yaml yml zsh perl pl r dockerfile docker makefile make ini conf properties env dotenv nix elixir ex exs powershell pwsh ps1 tcl graphql gql hcl terraform tf cmake jq gitignore".split(" "));
const sqlLanguages = new Set("sql postgres postgresql mysql sqlite plsql".split(" "));
const jsLanguages = new Set("js javascript mjs cjs jsx ts typescript mts cts tsx".split(" "));
const jsBuiltins = new Set("console Math JSON Object Array String Number Boolean Date Promise Map Set RegExp Error Intl Reflect Proxy Symbol BigInt".split(" "));
const dashLanguages = new Set([...sqlLanguages, ..."lua haskell hs elm ada".split(" ")]);
const diffLanguages = new Set(["diff", "patch", "udiff"]);
const declarations = new Set("class const def enum func function let struct typealias var".split(" "));
const keywords = new Set([...declarations,
  ..."async await break case catch continue default defer do else export extends extern false finally fn for from guard if impl import in interface nil null None package private protocol pub public return static switch throw throws trait true try undefined use while actor as assert elif except extension fileprivate final inout internal is lambda match mut mutating namespace new nullptr override pass raise self super then this typeof instanceof unsafe void with yield True False fi done esac local end elsif unless until not and or".split(" "),
]);
const sqlKeywords = new Set("select from where insert into values update set delete create alter drop table index view join left right inner outer full cross on group by order having limit offset union all distinct as and or not null is in like between exists case when then else end primary key foreign references default constraint unique begin commit rollback transaction with returning asc desc true false if add column database schema grant explain analyze".split(" "));

const common = /(?<string>"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|`[^`\r\n]*`)|\b(?<number>0x[\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?)\b|(?<operator>[=+\-!<>%*&|^~]+)|(?<assignment>\b[A-Za-z_][A-Za-z_0-9]*\b(?=[ \t]*=(?![=>])))|(?<word>\b[A-Za-z_][A-Za-z_0-9]*\b)/;

function tokenizer(comment: RegExp) {
  return new RegExp(`(?<comment>${comment.source})|${common.source}`, "g");
}

const slashTokenizer = tokenizer(/\/\/[^\r\n]*|\/\*[^]*?(?:\*\/|$)/);
const hashTokenizer = tokenizer(/#[^\r\n]*/);
const dashTokenizer = tokenizer(/--[^\r\n]*/);

function highlightDiff(code: string): Token[] {
  const lines = code.split("\n");
  return lines.map((line, index) => ({
    text: line + (index < lines.length - 1 ? "\n" : ""),
    color: /^(?:\+\+\+|---|diff |index )/.test(line) ? "comment"
      : line.startsWith("@@") ? "literal"
      : line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : undefined,
  }));
}

export function highlightCode(code: string, language?: string): Token[] {
  const name = language?.toLowerCase().split(/[\s{,:]/u, 1)[0];
  if (!name || code.length > 25_000 || new TextEncoder().encode(code).length > 24 * 1024) return [{ text: code }];
  if (diffLanguages.has(name)) return highlightDiff(code);
  const syntax = slashLanguages.has(name) ? slashTokenizer : hashLanguages.has(name) ? hashTokenizer
    : dashLanguages.has(name) ? dashTokenizer : undefined;
  if (!syntax) return [{ text: code }];
  const tokens: Token[] = [];
  const sql = sqlLanguages.has(name);
  let offset = 0;
  let followsDeclaration = false;
  for (const match of code.matchAll(syntax)) {
    const word = match.groups?.word;
    let color: Color;
    if (match.groups?.comment) {
      color = "comment";
    } else if (word) {
      if (sql ? sqlKeywords.has(word.toLowerCase()) : keywords.has(word)) {
        followsDeclaration = declarations.has(word);
        color = "keyword";
      } else if (followsDeclaration) {
        followsDeclaration = false;
        color = "declaration";
      } else if (jsLanguages.has(name) && jsBuiltins.has(word)) {
        color = "declaration";
      } else if (jsLanguages.has(name) && /\.\s*$/.test(code.slice(0, match.index))
        && /^\s*\(/.test(code.slice(match.index + match[0].length))) {
        color = "function";
      } else continue;
    } else {
      color = match.groups?.assignment ? "declaration" : "literal";
      followsDeclaration = false;
    }
    if (offset < match.index) tokens.push({ text: code.slice(offset, match.index) });
    tokens.push({ text: match[0], color });
    offset = match.index + match[0].length;
  }
  if (offset < code.length) tokens.push({ text: code.slice(offset) });
  return tokens;
}

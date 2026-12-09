/* ═══════════════════════════════════════════════════════════════
   MDR 6.0 — محرك اللغة الكامل (JavaScript / WebAssembly-free)
   ═══════════════════════════════════════════════════════════════
   Uncaught errors are converted to Arabic diagnostics.
   Exposes: MDR.compile(src) → {ok, prog, errors}
            MDR.runCompiled(prog, opts) → {ok, out, ...}
            MDR.run(src, opts)
            MDR.format(src) → pretty source
            MDR.analyze(src) → {tokens, ast, types, effects, contracts}
            MDR.check(src) → type errors only
            MDR.version
   ═══════════════════════════════════════════════════════════════ */
(function (global) {
'use strict';

const VERSION = '6.0.0';

/* ───────────────────────────────────────────────
   0. أخطاء
   ─────────────────────────────────────────────── */
class MdrError extends Error {
  constructor(msg, line, col, hint) {
    super(msg);
    this.name = 'MdrError';
    this.line = line || 0;
    this.col = col || 0;
    this.hint = hint || '';
  }
}

const HINTS = [
  [/(?:unexpected|UNEXPECTED)/i, 'تحقق من الأقواس: كل { تحتاج }، وكل ( تحتاج )'],
  [/(?:undefined variable|غير معرف|غير معروفة)/i, 'هل نسيت let لتعريف المتغير؟'],
  [/(?:division by zero|قسمة على صفر)/i, 'تحقق أن المقسوم عليه ليس صفراً'],
  [/(?:type)/i, 'MDR تسمح بأي نوع، لكن تأكد من ترتيب الوسائط'],
];

function withHint(msg) {
  for (const [re, h] of HINTS) if (re.test(msg)) return h;
  return '';
}

/* ───────────────────────────────────────────────
   1. المحلل اللفظي
   ─────────────────────────────────────────────── */
const KEYWORDS = new Set([
  'let','fn','if','else','while','return','pure','when',
  'par','true','false','requires','ensures','invariant',
  'include','match','for','in','break','continue',
  'type','struct','enum','throw','from','as',
  'and','or','not','nil','const','to','step','do',
]);

// أرقام عربية-هندية
const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
function normDigits(s) {
  let out = '';
  for (const ch of s) {
    const i = AR_DIGITS.indexOf(ch);
    out += i >= 0 ? String(i) : ch;
  }
  return out;
}

const ID_START = /[\p{L}_]/u;
const ID_PART  = /[\p{L}\p{N}_]/u;

class Token {
  constructor(t, v, ln, col) { this.t = t; this.v = v; this.ln = ln; this.col = col; }
}

function tokenize(src) {
  const out = [];
  let i = 0, ln = 1, col = 1;
  const n = src.length;

  const push = (t, v) => out.push(new Token(t, v, ln, col));

  while (i < n) {
    const c = src[i];

    // مسافات
    if (c === ' ' || c === '\t' || c === '\r') { i++; col++; continue; }
    if (c === '\n') { i++; ln++; col = 1; continue; }

    // تعليقات
    if (c === '/' && src[i+1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '#') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i+1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i+1] === '/')) { if (src[i] === '\n') { ln++; col = 1; } i++; }
      i += 2; continue;
    }

    // أرقام (عربية أو إنجليزية)
    if (/[0-9٠-٩]/.test(c)) {
      let s = '';
      while (i < n && /[0-9٠-٩_]/.test(src[i])) { s += src[i]; i++; }
      let isFloat = false;
      if (i < n && src[i] === '.' && /[0-9٠-٩]/.test(src[i+1])) {
        isFloat = true; s += '.'; i++;
        while (i < n && /[0-9٠-٩_]/.test(src[i])) { s += src[i]; i++; }
      }
      push(isFloat ? 'FLT' : 'INT', normDigits(s).replace(/_/g, ''));
      continue;
    }

    // نصوص
    if (c === '"' || c === "'") {
      const q = c; i++;
      let s = '';
      while (i < n && src[i] !== q) {
        if (src[i] === '\\') {
          const e = src[i+1];
          s += e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r'
             : e === '\\' ? '\\' : e === '"' ? '"' : e === "'" ? "'" : e;
          i += 2;
        } else {
          if (src[i] === '\n') ln++;
          s += src[i]; i++;
        }
      }
      if (i >= n) throw new MdrError('نص غير مغلق — تحتاج علامة إغلاق ' + q, ln, col);
      i++; push('STR', s); continue;
    }

    // معرّفات (عربية/إنجليزية/يونيكود)
    if (ID_START.test(c)) {
      let s = '';
      while (i < n && ID_PART.test(src[i])) { s += src[i]; i++; }
      push(KEYWORDS.has(s) ? 'KW' : 'ID', s);
      continue;
    }

    // رموز
    const three = src.substr(i, 3);
    const two = src.substr(i, 2);
    if (['===','!==','...','<<=','>>='].includes(three)) { push('SYM', three); i += 3; continue; }
    if (['==','!=','<=','>=','&&','||','->','=>','**','<<','>>','+=','-=','*=','/=','%=','++','--'].includes(two)) {
      push('SYM', two); i += 2; continue;
    }
    if ('+-*/%(){}[],;:=<>!.&|^~?'.includes(c)) { push('SYM', c); i++; continue; }
    throw new MdrError(`رمز غير معروف: ${c}`, ln, col);
  }
  push('EOF', '');
  return out;
}

/* ───────────────────────────────────────────────
   2. المحلل النحوي (Pratt)
   ─────────────────────────────────────────────── */
const BINDING = {
  '||': [1, 2], 'or': [1, 2],
  '&&': [2, 3], 'and': [2, 3],
  '==': [3, 4], '!=': [3, 4], '===': [3, 4], '!==': [3, 4],
  '<': [4, 5], '>': [4, 5], '<=': [4, 5], '>=': [4, 5],
  '+': [5, 6], '-': [5, 6],
  '*': [6, 7], '/': [6, 7], '%': [6, 7],
  '**': [8, 8],
};

class Parser {
  constructor(toks) { this.toks = toks; this.i = 0; }

  peek(o) { return this.toks[this.i + (o || 0)]; }
  next() { return this.toks[this.i++]; }
  at(t, v) { const tk = this.peek(); return tk.t === t && (v === undefined || tk.v === v); }
  atVal(v) { return this.peek().v === v; }
  eat(t, v) {
    if (this.peek().t === t && (v === undefined || this.peek().v === v)) return this.next();
    return null;
  }
  accept(t, v) { return this.eat(t, v); }
  expect(t, v, msg) {
    const tk = this.peek();
    if (tk.t !== t || (v !== undefined && tk.v !== v)) {
      const got = tk.t === 'EOF' ? 'نهاية الملف' : `"${tk.v}"`;
      throw new MdrError(msg || `متوقع ${v || t} لكن وجدت ${got}`, tk.ln, tk.col);
    }
    return this.next();
  }

  parseProgram() {
    const stmts = [];
    while (!this.at('EOF')) {
      if (this.eat('SYM', ';')) continue;
      stmts.push(this.parseStmt());
    }
    return { type: 'Program', stmts };
  }

  parseBlock() {
    this.expect('SYM', '{', 'متوقع { لبداية الكتلة');
    const body = [];
    while (!this.at('SYM', '}') && !this.at('EOF')) {
      if (this.eat('SYM', ';')) continue;
      body.push(this.parseStmt());
    }
    this.expect('SYM', '}', 'متوقع } لإغلاق الكتلة');
    return body;
  }

  parseStmt() {
    const tk = this.peek();
    const ln = tk.ln;

    // let / const
    if ((tk.t === 'KW' && (tk.v === 'let' || tk.v === 'const'))) {
      this.next();
      const name = this.expect('ID', undefined, 'متوقع اسم المتغير بعد let').v;
      let hint = '';
      if (this.accept('SYM', ':')) {
        hint = this.parseTypeAnnot();
      }
      let e = null;
      if (this.accept('SYM', '=')) e = this.parseExpr(0);
      this.eat('SYM', ';');
      return { type: 'Let', name, hint, e, ln };
    }

    // fn
    if (tk.t === 'KW' && tk.v === 'fn') return this.parseFn();

    // if
    if (tk.t === 'KW' && tk.v === 'if') {
      this.next();
      const cond = this.parseExpr(0);
      const then = this.parseBlock();
      let els = null;
      if (this.eat('KW', 'else')) {
        if (this.at('KW', 'if')) els = [this.parseStmt()];
        else els = this.parseBlock();
      }
      return { type: 'If', cond, then, els, ln };
    }

    // while
    if (tk.t === 'KW' && tk.v === 'while') {
      this.next();
      const cond = this.parseExpr(0);
      const body = this.parseBlock();
      return { type: 'While', cond, body, ln };
    }

    // for x in list / for x from a to b
    if (tk.t === 'KW' && tk.v === 'for') {
      this.next();
      const v = this.expect('ID', undefined, 'متوقع اسم متغير الحلقة').v;
      if (this.eat('KW', 'in')) {
        const iter = this.parseExpr(0);
        const body = this.parseBlock();
        return { type: 'ForIn', v, iter, body, ln };
      }
      if (this.eat('KW', 'from')) {
        const from = this.parseExpr(0);
        this.expect('KW', 'to', 'متوقع to في حلقة for');
        const to = this.parseExpr(0);
        let step = null;
        if (this.eat('KW', 'step')) step = this.parseExpr(0);
        const body = this.parseBlock();
        return { type: 'ForRange', v, from, to, step, body, ln };
      }
      throw new MdrError('for تحتاج in أو from', ln);
    }

    // break / continue
    if (tk.t === 'KW' && tk.v === 'break') { this.next(); this.eat('SYM',';'); return { type: 'Break', ln }; }
    if (tk.t === 'KW' && tk.v === 'continue') { this.next(); this.eat('SYM',';'); return { type: 'Continue', ln }; }

    // return
    if (tk.t === 'KW' && tk.v === 'return') {
      this.next();
      const e = this.at('SYM', '}') || this.at('EOF') || this.at('SYM', ';') ? null : this.parseExpr(0);
      this.eat('SYM', ';');
      return { type: 'Return', e, ln };
    }

    // match
    if (tk.t === 'KW' && tk.v === 'match') {
      this.next();
      const subject = this.parseExpr(0);
      this.expect('SYM', '{', 'متوقع { بعد match');
      const cases = [];
      while (!this.at('SYM', '}') && !this.at('EOF')) {
        let pat;
        if (this.eat('KW', 'else')) pat = { type: 'Wildcard' };
        else pat = this.parseExpr(0);
        this.expect('SYM', '=>', 'متوقع => بعد نمط match');
        let body;
        if (this.at('SYM', '{')) body = this.parseBlock();
        else body = [{ type: 'ExprStmt', e: this.parseExpr(0), ln }];
        cases.push({ pat, body });
        this.eat('SYM', ';');
      }
      this.expect('SYM', '}', 'متوقع } لإغلاق match');
      return { type: 'Match', subject, cases, ln };
    }

    // throw
    if (tk.t === 'KW' && tk.v === 'throw') {
      this.next();
      const e = this.parseExpr(0);
      this.eat('SYM', ';');
      return { type: 'Throw', e, ln };
    }

    // par { } — حجب متوازية
    if (tk.t === 'KW' && tk.v === 'par') {
      this.next();
      const body = this.parseBlock();
      return { type: 'Par', body, ln };
    }

    // do { } while cond  |  do { } — نسمح do ككتلة بسيطة
    if (tk.t === 'KW' && tk.v === 'do') {
      this.next();
      const body = this.parseBlock();
      if (this.eat('KW', 'while')) {
        const cond = this.parseExpr(0);
        return { type: 'DoWhile', body, cond, ln };
      }
      return { type: 'Block', body, ln };
    }

    // type Name = ... | struct | enum
    if (tk.t === 'KW' && (tk.v === 'type' || tk.v === 'struct' || tk.v === 'enum')) {
      return this.parseTypeDef();
    }

    // تعبير أو تعيين
    const e = this.parseExpr(0);
    // تعيين: = أو += أو -=
    for (const op of ['=', '+=', '-=', '*=', '/=', '%=']) {
      if (this.eat('SYM', op)) {
        const rhs = this.parseExpr(0);
        this.eat('SYM', ';');
        if (op === '=') return { type: 'Assign', tgt: e, e: rhs, ln };
        return { type: 'Assign', tgt: e, e: { type: 'Bin', op: op[0], l: e, r: rhs, ln }, ln };
      }
    }
    this.eat('SYM', ';');
    return { type: 'ExprStmt', e, ln };
  }

  parseTypeAnnot() {
    // Int, Str, List<Int>, [Int], (Int, Str)
    const parts = [];
    if (this.eat('SYM', '(')) {
      parts.push('(');
      while (!this.at('SYM', ')') && !this.at('EOF')) { parts.push(this.next().v); }
      this.expect('SYM', ')');
      parts.push(')');
    } else if (this.eat('SYM', '[')) {
      parts.push('[');
      if (!this.at('SYM', ']')) parts.push(this.parseTypeAnnot());
      this.expect('SYM', ']');
      parts.push(']');
    } else {
      parts.push(this.expect('ID', undefined, 'متوقع نوع').v);
      if (this.eat('SYM', '<')) {
        parts.push('<');
        parts.push(this.parseTypeAnnot());
        while (this.eat('SYM', ',')) { parts.push(','); parts.push(this.parseTypeAnnot()); }
        this.expect('SYM', '>');
        parts.push('>');
      }
    }
    return parts.join('');
  }

  parseTypeDef() {
    const kind = this.next().v; // type | struct | enum
    const name = this.expect('ID', undefined, 'متوقع اسم النوع').v;
    let fields = [];
    if (this.eat('SYM', '=')) {
      // type Name = (Int, Str)  |  enum بديل
      fields.push(this.parseTypeAnnot());
      while (this.eat('SYM', '|')) fields.push(this.parseTypeAnnot());
    } else if (this.at('SYM', '{')) {
      this.parseBlock(); // نتخطى الحقول (غير منفّذة بعد)
      fields = [];
    }
    this.eat('SYM', ';');
    return { type: 'TypeDef', kind, name, fields, ln: 0 };
  }

  parseFn() {
    this.expect('KW', 'fn');
    const name = this.expect('ID', undefined, 'متوقع اسم الدالة').v;
    this.expect('SYM', '(', 'متوقع ( بعد اسم الدالة');
    const params = [];
    while (!this.at('SYM', ')') && !this.at('EOF')) {
      const pname = this.expect('ID', undefined, 'متوقع اسم بارامتر').v;
      let ptype = 'auto';
      if (this.eat('SYM', ':')) ptype = this.parseTypeAnnot();
      let def = null;
      if (this.eat('SYM', '=')) def = this.parseExpr(0);
      params.push({ name: pname, type: ptype, def });
      if (!this.eat('SYM', ',')) break;
    }
    this.expect('SYM', ')', 'متوقع ) لإغلاق البارامترات');
    let ret = 'auto';
    if (this.eat('SYM', '->')) ret = this.parseTypeAnnot();
    let effects = [];
    if (this.eat('SYM', '|')) {
      while (!this.at('SYM', '|') && !this.at('EOF')) {
        const t = this.peek();
        if (t.t === 'ID' || t.t === 'KW') { effects.push(t.v); this.next(); }
        else if (t.t === 'SYM' && t.v === ',') this.next();
        else break;
      }
      this.expect('SYM', '|', 'متوقع | لإغلاق قائمة الآثار');
    }
    const body = this.parseBlock();
    return { type: 'FnDef', name, params, ret, effects, body, ln: 0 };
  }

  parseExpr(minBp) {
    let left = this.parsePrefix();
    for (;;) {
      const tk = this.peek();
      // استدعاء
      if (tk.t === 'SYM' && tk.v === '(') {
        left = this.parseCall(left);
        continue;
      }
      // فهرسة
      if (tk.t === 'SYM' && tk.v === '[') {
        this.next();
        const idx = this.parseExpr(0);
        this.expect('SYM', ']', 'متوقع ]');
        left = { type: 'Index', tgt: left, idx, ln: 0 };
        continue;
      }
      // وصول عضو
      if (tk.t === 'SYM' && tk.v === '.') {
        this.next();
        const f = this.expect('ID', undefined, 'متوقع اسم الحقل');
        left = { type: 'Member', obj: left, prop: f.v, ln: 0 };
        continue;
      }
      // زيادة/نقصان
      if (tk.t === 'SYM' && (tk.v === '++' || tk.v === '--')) {
        this.next();
        left = { type: 'Update', tgt: left, op: tk.v, ln: 0 };
        continue;
      }
      // عامل ثنائي
      const op = tk.t === 'KW' && (tk.v === 'and' || tk.v === 'or') ? tk.v : (tk.t === 'SYM' ? tk.v : null);
      if (!op || !BINDING[op]) break;
      const [lbp, rbp] = BINDING[op];
      if (lbp < minBp) break;
      this.next();
      const right = this.parseExpr(rbp);
      left = { type: 'Bin', op, l: left, r: right, ln: 0 };
    }
    return left;
  }

  parseCall(callee) {
    this.expect('SYM', '(');
    const args = [];
    while (!this.at('SYM', ')') && !this.at('EOF')) {
      args.push(this.parseExpr(0));
      if (!this.eat('SYM', ',')) break;
    }
    this.expect('SYM', ')', 'متوقع ) لإغلاق الاستدعاء');
    return { type: 'Call', callee, args, ln: 0 };
  }

  parsePrefix() {
    const tk = this.peek();

    if (tk.t === 'INT') { this.next(); return { type: 'Lit', v: parseInt(tk.v, 10), kind: 'int', ln: tk.ln }; }
    if (tk.t === 'FLT') { this.next(); return { type: 'Lit', v: parseFloat(tk.v), kind: 'float', ln: tk.ln }; }
    if (tk.t === 'STR') { this.next(); return { type: 'Lit', v: tk.v, kind: 'str', ln: tk.ln }; }
    if (tk.t === 'KW') {
      if (tk.v === 'true') { this.next(); return { type: 'Lit', v: true, kind: 'bool', ln: tk.ln }; }
      if (tk.v === 'false') { this.next(); return { type: 'Lit', v: false, kind: 'bool', ln: tk.ln }; }
      if (tk.v === 'nil') { this.next(); return { type: 'Lit', v: null, kind: 'nil', ln: tk.ln }; }
      if (tk.v === 'not') { this.next(); return { type: 'Un', op: '!', e: this.parseExpr(9), ln: tk.ln }; }
      if (tk.v === 'if') {
        // تعبير if كـternary
        this.next();
        const cond = this.parseExpr(0);
        const thenB = this.parseBlock();
        let elsB = null;
        if (this.eat('KW', 'else')) elsB = this.at('KW','if') ? [this.parseStmt()] : this.parseBlock();
        return { type: 'If', cond, then: thenB, els: elsB, ln: tk.ln, isExpr: true };
      }
      if (tk.v === 'fn') return this.parseFn();
      if (tk.v === 'match') {
        // match كتعبير — ننادي parseStmt لأنها تبدأ بـexpect('match')
        return this.parseStmt();
      }
    }

    if (tk.t === 'SYM') {
      if (tk.v === '-') { this.next(); return { type: 'Un', op: '-', e: this.parseExpr(9), ln: tk.ln }; }
      if (tk.v === '+') { this.next(); return this.parseExpr(9); }
      if (tk.v === '!') { this.next(); return { type: 'Un', op: '!', e: this.parseExpr(9), ln: tk.ln }; }
      if (tk.v === '(') {
        this.next();
        if (this.at('SYM', ')')) { this.next(); return { type: 'ListLit', items: [], ln: tk.ln }; }
        const first = this.parseExpr(0);
        if (this.at('SYM', ',')) {
          // tuple أو قائمة
          const items = [first];
          while (this.eat('SYM', ',')) {
            if (this.at('SYM', ')')) break;
            items.push(this.parseExpr(0));
          }
          this.expect('SYM', ')', 'متوقع )');
          return { type: 'TupleLit', items, ln: tk.ln };
        }
        this.expect('SYM', ')', 'متوقع )');
        return first;
      }
      if (tk.v === '[') {
        this.next();
        const items = [];
        while (!this.at('SYM', ']') && !this.at('EOF')) {
          items.push(this.parseExpr(0));
          if (!this.eat('SYM', ',')) break;
        }
        this.expect('SYM', ']', 'متوقع ] لإغلاق القائمة');
        return { type: 'ListLit', items, ln: tk.ln };
      }
      if (tk.v === '{') {
        // خريطة {}
        this.next();
        const entries = [];
        while (!this.at('SYM', '}') && !this.at('EOF')) {
          const k = this.parseExpr(0);
          this.expect('SYM', ':', 'متوقع : بعد مفتاح الخريطة');
          const v = this.parseExpr(0);
          entries.push([k, v]);
          if (!this.eat('SYM', ',')) break;
        }
        this.expect('SYM', '}', 'متوقع }');
        return { type: 'MapLit', entries, ln: tk.ln };
      }
      if (tk.v === '...') {
        this.next();
        return { type: 'Spread', e: this.parseExpr(9), ln: tk.ln };
      }
    }

    if (tk.t === 'ID') {
      this.next();
      return { type: 'Ident', name: tk.v, ln: tk.ln };
    }

    const got = tk.t === 'EOF' ? 'نهاية الملف' : `"${tk.v}"`;
    throw new MdrError(`تعبير غير متوقع: ${got}`, tk.ln, tk.col);
  }
}

/* ───────────────────────────────────────────────
   3. فاحص الأنواع الاستدلالي
   ─────────────────────────────────────────────── */
const TY = {
  Int: 'Int', Float: 'Float', Str: 'Str', Bool: 'Bool',
  List: 'List', Map: 'Map', Fn: 'Fn', Any: 'Any', Nil: 'Nil',
};

class TypeChecker {
  constructor() {
    this.errors = [];
    this.env = {};       // اسم → نوع
    this.fns = {};       // اسم → {params, ret}
    this.types = {};     // نوع معرف من المستخدم
  }

  err(msg, ln) { this.errors.push({ msg, line: ln || 0 }); }

  infer(node, env) {
    env = env || this.env;
    if (!node) return TY.Nil;

    switch (node.type) {
      case 'Program':
        for (const s of node.stmts) this.infer(s, env);
        return TY.Nil;

      case 'Let': {
        const t = node.e ? this.infer(node.e, env) : (node.hint ? this.fromAnnot(node.hint) : TY.Any);
        env[node.name] = t;
        return TY.Nil;
      }

      case 'FnDef': {
        this.fns[node.name] = {
          params: node.params.map(p => this.fromAnnot(p.type)),
          ret: this.fromAnnot(node.ret),
        };
        const fenv = Object.assign({}, env);
        for (const p of node.params) fenv[p.name] = this.fromAnnot(p.type);
        for (const s of node.body) this.infer(s, fenv);
        return TY.Fn;
      }

      case 'If':
        this.infer(node.cond, env);
        for (const s of node.then) this.infer(s, Object.assign({}, env));
        if (node.els) for (const s of node.els) this.infer(s, Object.assign({}, env));
        return TY.Nil;

      case 'While':
      case 'DoWhile':
        this.infer(node.cond, env);
        for (const s of node.body) this.infer(s, Object.assign({}, env));
        return TY.Nil;

      case 'ForIn': {
        const it = this.infer(node.iter, env);
        env[node.v] = it === TY.List ? TY.Any : TY.Any;
        for (const s of node.body) this.infer(s, Object.assign({}, env));
        return TY.Nil;
      }

      case 'ForRange': {
        this.infer(node.from, env);
        this.infer(node.to, env);
        if (node.step) this.infer(node.step, env);
        const e2 = Object.assign({}, env);
        e2[node.v] = TY.Int;
        for (const s of node.body) this.infer(s, e2);
        return TY.Nil;
      }

      case 'Return':
        if (node.e) this.infer(node.e, env);
        return TY.Nil;

      case 'ExprStmt':
        return this.infer(node.e, env);

      case 'Block':
        for (const s of node.body) this.infer(s, Object.assign({}, env));
        return TY.Nil;

      case 'Par':
        for (const s of node.body) this.infer(s, env);
        return TY.Nil;

      case 'Match': {
        const st = this.infer(node.subject, env);
        for (const c of node.cases) {
          if (c.pat.type !== 'Wildcard') {
            const pt = this.infer(c.pat, env);
            if (pt !== TY.Any && st !== TY.Any && pt !== st)
              this.err(`نمط match غير متوافق: ${pt} مقابل ${st}`, node.ln);
          }
          for (const s of c.body) this.infer(s, Object.assign({}, env));
        }
        return TY.Nil;
      }

      case 'TypeDef':
        this.types[node.name] = node.fields;
        return TY.Nil;

      case 'Break': case 'Continue': case 'Throw':
        if (node.e) this.infer(node.e, env);
        return TY.Nil;

      case 'Lit':
        return node.kind === 'int' ? TY.Int
             : node.kind === 'float' ? TY.Float
             : node.kind === 'str' ? TY.Str
             : node.kind === 'bool' ? TY.Bool : TY.Nil;

      case 'Ident':
        if (!(node.name in env)) {
          if (node.name in this.fns) return TY.Fn;
          // دوال مدمجة
          if (BUILTINS[node.name]) return TY.Fn;
          // لا نعتبرها خطأ — قد تكون خارج النطاق
          return TY.Any;
        }
        return env[node.name];

      case 'Bin': {
        const l = this.infer(node.l, env);
        const r = this.infer(node.r, env);
        if (['+','-','*','/','%','**'].includes(node.op)) {
          if (node.op === '+' && (l === TY.Str || r === TY.Str)) return TY.Str;
          if (l === TY.Any || r === TY.Any) return TY.Any;
          if (l === TY.Float || r === TY.Float) return TY.Float;
          if (l === TY.Int && r === TY.Int) return TY.Int;
          return TY.Any;
        }
        if (['==','!=','<','>','<=','>=','===','!==','&&','||','and','or'].includes(node.op)) return TY.Bool;
        return TY.Any;
      }

      case 'Un':
      case 'Update':
        if (node.e) this.infer(node.e, env);
        if (node.tgt) this.infer(node.tgt, env);
        return node.op === '!' ? TY.Bool : TY.Any;

      case 'Call': {
        // نفحص عدد الوسائط للدوال المعروفة
        if (node.callee.type === 'Ident' && this.fns[node.callee.name]) {
          const fn = this.fns[node.callee.name];
          if (node.args.length !== fn.params.length)
            this.err(`'${node.callee.name}' تتوقع ${fn.params.length} وسيطاً، أُعطي ${node.args.length}`, node.ln);
        }
        for (const a of node.args) this.infer(a, env);
        if (node.callee.type === 'Ident' && this.fns[node.callee.name]) return this.fns[node.callee.name].ret;
        return TY.Any;
      }

      case 'Index':
      case 'Member':
        return TY.Any;

      case 'ListLit':
        for (const it of node.items) this.infer(it, env);
        return TY.List;

      case 'TupleLit':
        for (const it of node.items) this.infer(it, env);
        return TY.List;

      case 'MapLit':
        for (const [k, v] of node.entries) { this.infer(k, env); this.infer(v, env); }
        return TY.Map;

      case 'Spread':
        return this.infer(node.e, env);
    }
    return TY.Any;
  }

  fromAnnot(t) {
    if (!t || t === 'auto') return TY.Any;
    const m = { 'Int':'Int','int':'Int','Float':'Float','float':'Float','Str':'Str','str':'Str',
                'Bool':'Bool','bool':'Bool','Any':'Any','List':'List','Map':'Map' };
    const clean = String(t).replace(/[<>\[\]()]/g, '').split(',')[0].trim();
    return m[clean] || TY.Any;
  }

  check(prog) {
    try { this.infer(prog); } catch (e) { /* لا نكسر التحليل */ }
    return this.errors;
  }
}

/* ───────────────────────────────────────────────
   4. فاحص الآثار
   ─────────────────────────────────────────────── */
const PURE_SAFE = new Set(['len','str','int','abs','min','max','range','upper','lower','trim','split','join','sort','reverse','sum','keys','values','has','type','fmt']);

class EffectChecker {
  constructor() { this.errors = []; }
  check(prog) {
    this.errors = [];
    const fns = {};
    for (const s of prog.stmts) if (s.type === 'FnDef') fns[s.name] = s;

    for (const name in fns) {
      const fn = fns[name];
      if (!fn.effects || !fn.effects.length) continue;
      const declared = new Set(fn.effects.map(e => e.toLowerCase()));
      const used = new Set();
      this.collect(fn.body, used);
      for (const u of used) {
        if (!declared.has(u)) {
          this.errors.push({
            msg: `الدالة '${name}' تستخدم أثر '${u}' غير مصرّح به — أضف |${u}| للتوقيع`,
            line: fn.ln
          });
        }
      }
    }
    return this.errors;
  }
  collect(stmts, used) {
    for (const s of stmts) {
      if (!s) continue;
      if (s.type === 'ExprStmt' || s.type === 'Let') {
        this.walk(s.e, used);
      } else if (s.type === 'If') {
        this.walk(s.cond, used);
        this.collect(s.then, used);
        if (s.els) this.collect(s.els, used);
      } else if (s.type === 'While' || s.type === 'DoWhile') {
        this.walk(s.cond, used);
        this.collect(s.body, used);
      } else if (s.type === 'ForIn') {
        this.walk(s.iter, used);
        this.collect(s.body, used);
      } else if (s.type === 'ForRange') {
        this.walk(s.from, used); this.walk(s.to, used);
        this.collect(s.body, used);
      }
    }
  }
  walk(e, used) {
    if (!e || typeof e !== 'object') return;
    if (e.type === 'Call' && e.callee.type === 'Ident') {
      const n = e.callee.name;
      if (n === 'print') used.add('io');
      else if (n === 'random') used.add('rand');
      else if (n.startsWith('db_')) used.add('db');
      else if (n === 'input') used.add('io');
      else if (n === 'time' || n === 'now') used.add('time');
    }
    for (const k in e) {
      const v = e[k];
      if (Array.isArray(v)) v.forEach(x => this.walk(x, used));
      else if (v && typeof v === 'object') this.walk(v, used);
    }
  }
}

/* ───────────────────────────────────────────────
   5. قاعدة بيانات مصغّرة (SQLite-like, in-memory)
   ─────────────────────────────────────────────── */
const ID = '[\\p{L}\\p{N}_]+';

class MiniDB {
  constructor() { this.tables = {}; this.nextId = 1; }

  exec(sql, params) {
    params = params || [];
    const s = String(sql).trim();
    if (/^CREATE\s+TABLE/i.test(s)) return this._create(s);
    if (/^INSERT\s+INTO/i.test(s)) return this._insert(s, params);
    if (/^UPDATE/i.test(s)) return this._update(s, params);
    if (/^DELETE/i.test(s)) return this._delete(s, params);
    if (/^DROP\s+TABLE/i.test(s)) {
      const m = s.match(new RegExp(`DROP\\s+TABLE(?:\\s+IF\\s+EXISTS)?\\s+(${ID})`, 'iu'));
      if (m) delete this.tables[m[1]];
      return 0;
    }
    throw new MdrError('أمر SQL غير مدعوم: ' + s.slice(0, 40));
  }

  query(sql, params) {
    params = params || [];
    const s = String(sql).trim();
    if (!/^SELECT/i.test(s)) throw new MdrError('db_query تتوقع SELECT');
    return this._select(s, params);
  }

  _create(sql) {
    const m = sql.match(new RegExp(`CREATE\\s+TABLE(?:\\s+IF\\s+NOT\\s+EXISTS)?\\s+(${ID})\\s*\\(([^)]+)\\)`, 'iu'));
    if (!m) throw new MdrError('صيغة CREATE TABLE غير مدعومة');
    const [, name, colsSrc] = m;
    if (this.tables[name]) return 0;
    const cols = [];
    for (const part of colsSrc.split(/,(?![^(]*\))/)) {
      const p = part.trim();
      const cm = p.match(new RegExp(`^(${ID})\\s+([\\p{L}\\p{N}_]+(?:\\s*\\([^)]*\\))?)`, 'u'));
      if (!cm) continue;
      cols.push({
        name: cm[1],
        type: cm[2].toUpperCase(),
        pk: /PRIMARY\s+KEY/i.test(p),
        autoinc: /AUTOINCREMENT/i.test(p),
        notnull: /NOT\s+NULL/i.test(p),
      });
    }
    this.tables[name] = { cols, rows: [], autoId: 1 };
    return 0;
  }

  _insert(sql, params) {
    const m = sql.match(new RegExp(`INSERT\\s+INTO\\s+(${ID})\\s*\\(([^)]+)\\)\\s*VALUES\\s*\\(([^)]+)\\)`, 'iu'));
    if (!m) throw new MdrError('صيغة INSERT غير مدعومة');
    const [, name, colSrc, valSrc] = m;
    const t = this.tables[name];
    if (!t) throw new MdrError('جدول غير موجود: ' + name);
    const colNames = colSrc.split(',').map(x => x.trim());
    const valToks = valSrc.split(',').map(x => x.trim());
    if (valToks.length !== colNames.length)
      throw new MdrError(`INSERT: ${colNames.length} عمود لكن ${valToks.length} قيمة`);
    let pi = 0;
    const row = {};
    for (let i = 0; i < colNames.length; i++) {
      row[colNames[i]] = this._val(valToks[i], params, () => pi++);
    }
    // id تلقائي
    for (const c of t.cols) {
      if (c.pk && !(c.name in row)) row[c.name] = t.autoId++;
      else if (c.pk && row[c.name] == null) row[c.name] = t.autoId++;
    }
    t.rows.push(row);
    return 1;
  }

  _val(tok, params, nextPi) {
    if (tok === '?') {
      const i = nextPi();
      if (i >= params.length) throw new MdrError('عدد وسائط SQL أقل من علامات ?');
      return params[i];
    }
    if (/^'.*'$/s.test(tok)) return tok.slice(1, -1).replace(/''/g, "'");
    if (/^-?\d+$/.test(tok)) return parseInt(tok, 10);
    if (/^-?\d+\.\d+$/.test(tok)) return parseFloat(tok);
    if (/^NULL$/i.test(tok)) return null;
    if (/^TRUE$/i.test(tok)) return 1;
    if (/^FALSE$/i.test(tok)) return 0;
    return tok;
  }

  _filter(rows, where, params) {
    if (!where) return rows.slice();
    // نستهلك المعاملات مرة واحدة فقط (قبل التصفية) — لا لكل صف
    let pi = 0;
    const clauses = where.split(/\s+AND\s+/i).map(cl => {
      const m = cl.trim().match(new RegExp(`^(${ID})\\s*(=|!=|<>|>=|<=|>|<|LIKE)\\s*(\\?|'[^']*'|-?\\d+\\.?\\d*)$`, 'iu'));
      if (!m) return null;
      const [, col, op, raw] = m;
      const v = this._val(raw, params, () => pi++);   // ← مرة واحدة لكل بند
      return { col, op, v };
    });
    return rows.filter(r => clauses.every(c => {
      if (!c) return true;
      const { col, op, v } = c;
      const rv = r[col];
      switch (op) {
        case '=': return rv == v;
        case '!=': case '<>': return rv != v;
        case '>': return rv > v;
        case '<': return rv < v;
        case '>=': return rv >= v;
        case '<=': return rv <= v;
        case 'LIKE': return String(rv).includes(String(v).replace(/%/g, ''));
      }
    }));
  }

  _select(sql, params) {
    const fm = sql.match(new RegExp(`FROM\\s+(${ID})`, 'iu'));
    if (!fm) throw new MdrError('SELECT بدون FROM');
    const table = fm[1];
    const t = this.tables[table];
    if (!t) throw new MdrError('جدول غير موجود: ' + table);

    // الأعمدة
    let colsPart = sql.slice(6, fm.index).trim();
    if (!colsPart) colsPart = '*';
    const isCount = /COUNT\s*\(\s*\*\s*\)\s*(?:AS\s+)?([\p{L}\p{N}_]+)?/iu.exec(colsPart);

    // WHERE
    const wm = sql.match(/WHERE\s+(.+?)(?:\s+ORDER\s+BY\s+|\s+LIMIT\s+|$)/i);
    const where = wm ? wm[1] : null;
    let rows = this._filter(t.rows, where, params);

    // ORDER BY
    const om = sql.match(/ORDER\s+BY\s+([\p{L}\p{N}_]+)(?:\s+(ASC|DESC))?/iu);
    if (om) {
      const col = om[1], dir = (om[2] || 'ASC').toUpperCase() === 'DESC' ? -1 : 1;
      rows = rows.slice().sort((a, b) => {
        const av = a[col], bv = b[col];
        if (av == bv) return 0;
        return (av > bv ? 1 : -1) * dir;
      });
    }

    // LIMIT
    const lm = sql.match(/LIMIT\s+(\d+)/i);
    if (lm) rows = rows.slice(0, parseInt(lm[1], 10));

    if (isCount) {
      const alias = isCount[1] || 'COUNT';
      return [{ [alias]: rows.length }];
    }

    // أعمدة محددة
    if (colsPart === '*') return rows.map(r => Object.assign({}, r));
    const reqCols = colsPart.split(',').map(x => x.trim().split(/\s+AS\s+/i)[0].trim());
    return rows.map(r => {
      const o = {};
      for (const c of reqCols) o[c] = r[c];
      return o;
    });
  }

  _update(sql, params) {
    const m = sql.match(new RegExp(`UPDATE\\s+(${ID})\\s+SET\\s+(${ID})\\s*=\\s*(\\?|'[^']*'|-?\\d+\\.?\\d*)(?:\\s+WHERE\\s+(.+))?$`, 'iu'));
    if (!m) throw new MdrError('UPDATE غير مدعوم');
    const [, table, col, raw, where] = m;
    const t = this.tables[table];
    if (!t) throw new MdrError('جدول غير موجود: ' + table);
    const used = raw === '?' ? 1 : 0;
    let pi = 0;
    const val = this._val(raw, params, () => pi++);
    const rows = where ? this._filter(t.rows, where, params.slice(used)) : t.rows;
    for (const r of rows) r[col] = val;
    return rows.length;
  }

  _delete(sql, params) {
    const m = sql.match(new RegExp(`DELETE\\s+FROM\\s+(${ID})(?:\\s+WHERE\\s+(.+))?$`, 'iu'));
    if (!m) throw new MdrError('DELETE غير مدعوم');
    const [, table, where] = m;
    const t = this.tables[table];
    if (!t) throw new MdrError('جدول غير موجود: ' + table);
    if (!where) { const n = t.rows.length; t.rows = []; return n; }
    const keep = [];
    let removed = 0;
    const rows = this._filter(t.rows, where, params);
    const set = new Set(rows);
    for (const r of t.rows) { if (set.has(r)) removed++; else keep.push(r); }
    t.rows = keep;
    return removed;
  }
}

/* ───────────────────────────────────────────────
   6. معاملات مدمجة
   ─────────────────────────────────────────────── */
const BUILTINS = {
  print: 0, len: 1, str: 1, int: 1, float: 1, abs: 1, min: 1, max: 1,
  range: 1, random: 0, push: 2, pop: 1, input: 0,
  upper: 1, lower: 1, trim: 1, split: 2, join: 2, sort: 1, reverse: 1,
  sum: 1, keys: 1, values: 1, has: 2, type: 1, round: 1, floor: 1, ceil: 1,
  sqrt: 1, pow: 2, format: 1, repeat: 2, slice: 2, contains: 2,
  db_open: 0, db_exec: 2, db_query: 2, db_close: 1,
  time: 0, now: 0, sleep: 1, exit: 0,
};

const FMT = {
  num: v => {
    if (typeof v === 'number') {
      if (Number.isInteger(v)) return String(v);
      return String(Math.round(v * 1e10) / 1e10);
    }
    return String(v);
  }
};

/* ───────────────────────────────────────────────
   7. المفسّر
   ─────────────────────────────────────────────── */
class ReturnSig { constructor(v) { this.v = v; } }
class BreakSig {}
class ContinueSig {}
class ThrowSig { constructor(v) { this.v = v; } }
class NeedInput { constructor(prompt, idx) { this.prompt = prompt; this.idx = idx; this.isNeedInput = true; } }

class Interp {
  constructor(opts) {
    opts = opts || {};
    this.out = [];
    this.fns = {};
    this.types = {};
    this.global = Object.create(null);
    this.steps = 0;
    this.maxSteps = opts.maxSteps || 12_000_000;
    this.dbs = {};
    this.nextDb = 0;
    this.inputs = opts.inputs || [];
    this.inputIdx = 0;
    this.floatSet = new WeakSet();
    this.loopDepth = 0;
    this.parRegistry = [];  // نتائج par
    // PRNG mulberry32
    let a = ((opts.seed >>> 0) || 0x9e3779b9) >>> 0;
    this.rng = () => {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  emit(s) { this.out.push(s); }

  run(prog) {
    // جمع الدوال والأنواع أولاً
    for (const s of prog.stmts) {
      if (s.type === 'FnDef') this.fns[s.name] = s;
      else if (s.type === 'TypeDef') this.types[s.name] = s;
    }
    try {
      for (const s of prog.stmts) {
        if (s.type === 'FnDef' || s.type === 'TypeDef') continue;
        this.exec(s, this.global);
      }
    } catch (e) {
      if (e instanceof ReturnSig) return this.out.join('\n');
      if (e instanceof ThrowSig) throw new MdrError('throw: ' + this.fmt(e.v));
      throw e;
    }
    return this.out.join('\n');
  }

  tick(ln) {
    if (++this.steps > this.maxSteps)
      throw new MdrError('تجاوز حد التنفيذ — حلقة لانهائية محتملة', ln, 0, 'تحقق من شرط while أو أضف عداداً');
  }

  exec(node, env) {
    if (!node) return;
    this.tick(node.ln);
    switch (node.type) {

      case 'Let': {
        let v = node.e ? this.eval(node.e, env) : null;
        env[node.name] = v;
        return;
      }

      case 'Assign': {
        const v = this.eval(node.e, env);
        this.assignTo(node.tgt, v, env);
        return;
      }

      case 'ExprStmt':
        this.eval(node.e, env);
        return;

      case 'If': {
        if (this.truthy(this.eval(node.cond, env))) {
          const e2 = Object.create(env);
          for (const s of node.then) this.exec(s, e2);
        } else if (node.els) {
          const e2 = Object.create(env);
          for (const s of node.els) this.exec(s, e2);
        }
        return;
      }

      case 'While': {
        this.loopDepth++;
        let g = 0;
        while (this.truthy(this.eval(node.cond, env))) {
          this.tick(node.ln);
          const e2 = Object.create(env);
          try {
            for (const s of node.body) this.exec(s, e2);
          } catch (e) {
            if (e instanceof BreakSig) break;
            if (e instanceof ContinueSig) continue;
            throw e;
          }
          for (const k of Object.keys(e2)) env[k] = e2[k];
          if (++g > 2_000_000) throw new MdrError('حلقة while تجاوزت الحد', node.ln);
        }
        this.loopDepth--;
        return;
      }

      case 'DoWhile': {
        let g = 0;
        do {
          const e2 = Object.create(env);
          try {
            for (const s of node.body) this.exec(s, e2);
          } catch (e) {
            if (e instanceof BreakSig) break;
            if (e instanceof ContinueSig) { continue; }
            throw e;
          }
          for (const k of Object.keys(e2)) env[k] = e2[k];
          if (++g > 2_000_000) throw new MdrError('حلقة do تجاوزت الحد', node.ln);
        } while (this.truthy(this.eval(node.cond, env)));
        return;
      }

      case 'ForIn': {
        const it = this.eval(node.iter, env);
        const items = Array.isArray(it) ? it : (typeof it === 'string' ? [...it] : []);
        for (const item of items) {
          const e2 = Object.create(env);
          e2[node.v] = item;
          try {
            for (const s of node.body) this.exec(s, e2);
          } catch (e) {
            if (e instanceof BreakSig) break;
            if (e instanceof ContinueSig) continue;
            throw e;
          }
          for (const k of Object.keys(e2)) env[k] = e2[k];
        }
        return;
      }

      case 'ForRange': {
        const from = this.eval(node.from, env);
        const to = this.eval(node.to, env);
        const step = node.step ? this.eval(node.step, env) : (from <= to ? 1 : -1);
        if (step === 0) throw new MdrError('for: الخطوة صفر', node.ln);
        let g = 0;
        if (step > 0) {
          for (let i = from; i <= to; i += step) {
            const e2 = Object.create(env); e2[node.v] = i;
            try { for (const s of node.body) this.exec(s, e2); }
            catch (e) { if (e instanceof BreakSig) break; if (e instanceof ContinueSig) continue; throw e; }
            for (const k of Object.keys(e2)) env[k] = e2[k];
            if (++g > 2_000_000) throw new MdrError('for تجاوز الحد', node.ln);
          }
        } else {
          for (let i = from; i >= to; i += step) {
            const e2 = Object.create(env); e2[node.v] = i;
            try { for (const s of node.body) this.exec(s, e2); }
            catch (e) { if (e instanceof BreakSig) break; if (e instanceof ContinueSig) continue; throw e; }
            for (const k of Object.keys(e2)) env[k] = e2[k];
            if (++g > 2_000_000) throw new MdrError('for تجاوز الحد', node.ln);
          }
        }
        return;
      }

      case 'Break': throw new BreakSig();
      case 'Continue': throw new ContinueSig();

      case 'Return':
        throw new ReturnSig(node.e ? this.eval(node.e, env) : null);

      case 'Throw':
        throw new ThrowSig(this.eval(node.e, env));

      case 'Match': {
        const v = this.eval(node.subject, env);
        for (const c of node.cases) {
          if (c.pat.type === 'Wildcard') {
            const e2 = Object.create(env);
            for (const s of c.body) this.exec(s, e2);
            return;
          }
          const pv = this.eval(c.pat, env);
          if (v === pv || v == pv) {
            const e2 = Object.create(env);
            for (const s of c.body) this.exec(s, e2);
            return;
          }
        }
        return;
      }

      case 'Block': {
        const e2 = Object.create(env);
        for (const s of node.body) this.exec(s, e2);
        for (const k of Object.keys(e2)) env[k] = e2[k];
        return;
      }

      case 'Par': {
        // تنفيذ متتالٍ حتمي (نفس النتائج كل مرة)
        for (const s of node.body) this.exec(s, env);
        return;
      }

      case 'TypeDef':
        return;
    }
    throw new MdrError('جملة غير مدعومة: ' + node.type, node.ln);
  }

  assignTo(tgt, v, env) {
    if (tgt.type === 'Ident') {
      // ابحث عن النطاق الذي يملك المتغير فعلاً (hasOwnProperty، لا prototype chain)
      let sc = env;
      while (sc && !Object.prototype.hasOwnProperty.call(sc, tgt.name) && Object.getPrototypeOf(sc)) {
        sc = Object.getPrototypeOf(sc);
      }
      sc[tgt.name] = v;
      return;
    }
    if (tgt.type === 'Index') {
      const arr = this.eval(tgt.tgt, env);
      const idx = this.eval(tgt.idx, env);
      if (Array.isArray(arr) || typeof arr === 'string') arr[idx] = v;
      else if (arr && typeof arr === 'object') arr[idx] = v;
      return;
    }
    if (tgt.type === 'Member') {
      const obj = this.eval(tgt.obj, env);
      if (obj && typeof obj === 'object') obj[tgt.prop] = v;
      return;
    }
    throw new MdrError('هدف تعيين غير صالح', 0);
  }

  eval(node, env) {
    if (!node) return null;
    this.tick(node.ln);
    switch (node.type) {
      case 'Lit':
        if (node.kind === 'float') {
          // نتبع الثنائيات: float يبقى float
          return node.v;
        }
        return node.v;

      case 'Ident':
        if (node.name in env) return env[node.name];
        // دوال مدمجة كقيم
        if (BUILTINS[node.name] !== undefined) return node.name;
        if (node.name in this.fns) return node.name;
        throw new MdrError(`متغير غير معرف: ${node.name}`, node.ln, 0, 'هل نسيت let؟');

      case 'Bin': {
        const op = node.op;
        if (op === '&&' || op === 'and') {
          const l = this.eval(node.l, env);
          return this.truthy(l) ? this.eval(node.r, env) : l;
        }
        if (op === '||' || op === 'or') {
          const l = this.eval(node.l, env);
          return this.truthy(l) ? l : this.eval(node.r, env);
        }
        const l = this.eval(node.l, env);
        const r = this.eval(node.r, env);
        switch (op) {
          case '+':
            if (typeof l === 'string' || typeof r === 'string') return this.fmt(l) + this.fmt(r);
            return this.numOp(l, r, (a, b) => a + b);
          case '-': return this.numOp(l, r, (a, b) => a - b);
          case '*': return this.numOp(l, r, (a, b) => a * b);
          case '/': {
            if (r === 0) throw new MdrError('قسمة على صفر', node.ln, 0, 'تحقق من المقسوم عليه');
            const q = l / r;
            // قسمة صحيحة إذا كان الطرفان صحيحين والناتج صحيح
            if (Number.isInteger(l) && Number.isInteger(r) && Number.isInteger(q)) return q;
            return q;
          }
          case '%': return l % r;
          case '**': return Math.pow(l, r);
          case '==': case '===': return l == r;
          case '!=': case '!==': return l != r;
          case '<': return l < r;
          case '>': return l > r;
          case '<=': return l <= r;
          case '>=': return l >= r;
        }
        throw new MdrError('عامل غير معروف: ' + op, node.ln);
      }

      case 'Un': {
        if (node.op === '!') return !this.truthy(this.eval(node.e, env));
        if (node.op === '-') return -this.eval(node.e, env);
        return this.eval(node.e, env);
      }

      case 'Update': {
        const cur = this.eval(node.tgt, env);
        const v = node.op === '++' ? cur + 1 : cur - 1;
        this.assignTo(node.tgt, v, env);
        return v;
      }

      case 'ListLit':
        return node.items.map(x => this.eval(x, env));

      case 'TupleLit':
        return node.items.map(x => this.eval(x, env));

      case 'MapLit': {
        const m = Object.create(null);
        for (const [k, v] of node.entries) m[this.eval(k, env)] = this.eval(v, env);
        return m;
      }

      case 'Index': {
        const tgt = this.eval(node.tgt, env);
        const idx = this.eval(node.idx, env);
        if (tgt == null) throw new MdrError('فهرسة على قيمة فارغة', node.ln);
        if (Array.isArray(tgt)) {
          if (idx < 0) return tgt[tgt.length + idx];
          return tgt[idx];
        }
        if (typeof tgt === 'string') {
          if (idx < 0) return tgt[tgt.length + idx];
          return tgt[idx];
        }
        if (typeof tgt === 'object') return tgt[idx];
        throw new MdrError('لا يمكن الفهرسة على ' + typeof tgt, node.ln);
      }

      case 'Member': {
        const obj = this.eval(node.obj, env);
        if (obj == null) throw new MdrError('وصول عضو على قيمة فارغة', node.ln);
        if (node.prop === 'length' || node.prop === 'طول') return obj.length;
        return obj[node.prop];
      }

      // if كتعبير — يعيد قيمة آخر تعبير في الكتلة المختارة
      case 'If': {
        const branch = this.truthy(this.eval(node.cond, env)) ? node.then
                     : (node.els || []);
        if (!branch.length) return null;
        const e2 = Object.create(env);
        let last = null;
        for (let i = 0; i < branch.length; i++) {
          const st = branch[i];
          if (st.type === 'ExprStmt') {
            last = this.eval(st.e, e2);
          } else {
            this.exec(st, e2);
          }
        }
        return last;
      }

      // match كتعبير
      case 'Match': {
        const v = this.eval(node.subject, env);
        for (const c of node.cases) {
          if (c.pat.type === 'Wildcard') {
            return this.evalBlockValue(c.body, Object.create(env));
          }
          const pv = this.eval(c.pat, env);
          if (v === pv || v == pv) {
            return this.evalBlockValue(c.body, Object.create(env));
          }
        }
        return null;
      }

      case 'Spread': {
        const v = this.eval(node.e, env);
        return v;
      }

      case 'Call':
        return this.callExpr(node, env);

      default:
        throw new MdrError('تعبير غير مدعوم: ' + node.type, node.ln);
    }
  }

  // ينفّذ كتلة ويعيد قيمة آخر تعبير
  evalBlockValue(body, env) {
    let last = null;
    for (const st of body) {
      if (st.type === 'ExprStmt') last = this.eval(st.e, env);
      else this.exec(st, env);
    }
    return last;
  }

  numOp(l, r, f) {
    const a = Number(l), b = Number(r);
    if (Number.isNaN(a) || Number.isNaN(b))
      throw new MdrError('عملية حسابية على قيمة غير رقمية', 0);
    return f(a, b);
  }

  truthy(v) {
    if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
    if (Array.isArray(v)) return v.length > 0;
    return true;
  }

  fmt(v) {
    if (v === null || v === undefined) return 'nil';
    if (Array.isArray(v)) return '[' + v.map(x => this.fmt(x)).join(', ') + ']';
    if (typeof v === 'object') {
      return '{' + Object.keys(v).map(k => k + ': ' + this.fmt(v[k])).join(', ') + '}';
    }
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return FMT.num(v);
    return String(v);
  }

  coerceInput(raw) {
    if (raw === null || raw === undefined) return '';
    const s = String(raw).trim();
    let norm = '';
    for (const ch of s) {
      const i = AR_DIGITS.indexOf(ch);
      norm += i >= 0 ? String(i) : ch;
    }
    if (/^-?\d+$/.test(norm)) return parseInt(norm, 10);
    if (/^-?\d+\.\d+$/.test(norm)) return parseFloat(norm);
    return s;
  }

  callExpr(node, env) {
    const args = node.args.map(a => this.eval(a, env));
    const name = node.callee.type === 'Ident' ? node.callee.name : null;
    const ln = node.ln;

    switch (name) {
      case 'print':
        this.emit(args.map(a => this.fmt(a)).join(' '));
        return null;
      case 'len': {
        const v = args[0];
        if (Array.isArray(v) || typeof v === 'string') return v.length;
        if (v && typeof v === 'object') return Object.keys(v).length;
        throw new MdrError('len() تحتاج قائمة أو نصاً أو خريطة', ln);
      }
      case 'str': return this.fmt(args[0]);
      case 'int': {
        if (typeof args[0] === 'string') {
          const n = parseInt(args[0], 10);
          return isNaN(n) ? 0 : n;
        }
        return Math.trunc(Number(args[0])) || 0;
      }
      case 'float': return Number(args[0]) || 0;
      case 'abs': return Math.abs(args[0]);
      case 'min': return Array.isArray(args[0]) ? Math.min(...args[0]) : Math.min(...args);
      case 'max': return Array.isArray(args[0]) ? Math.max(...args[0]) : Math.max(...args);
      case 'round': return Math.round(args[0]);
      case 'floor': return Math.floor(args[0]);
      case 'ceil': return Math.ceil(args[0]);
      case 'sqrt': return Math.sqrt(args[0]);
      case 'pow': return Math.pow(args[0], args[1]);
      case 'range': {
        let lo = 0, hi = args[0], step = 1;
        if (args.length >= 2) { lo = args[0]; hi = args[1]; }
        if (args.length >= 3) step = args[2];
        if (step === 0) throw new MdrError('range: الخطوة صفر', ln);
        const out = [];
        if (step > 0) for (let i = lo; i < hi; i += step) { out.push(i); if (out.length > 1_000_000) throw new MdrError('range كبيرة جداً', ln); }
        else for (let i = lo; i > hi; i += step) { out.push(i); if (out.length > 1_000_000) throw new MdrError('range كبيرة جداً', ln); }
        return out;
      }
      case 'random': {
        let lo = 0, hi = 100;
        if (args.length >= 2) { lo = args[0]; hi = args[1]; }
        else if (args.length === 1) { hi = args[0]; }
        return Math.floor(this.rng() * (hi - lo + 1)) + lo;
      }
      case 'push': args[0].push(args[1]); return null;
      case 'pop': return args[0].pop();
      case 'upper': return String(args[0]).toUpperCase();
      case 'lower': return String(args[0]).toLowerCase();
      case 'trim': return String(args[0]).trim();
      case 'split': return String(args[0]).split(args[1]);
      case 'join': return Array.isArray(args[0]) ? args[0].join(args[1] == null ? ',' : args[1]) : String(args[0]);
      case 'sort': {
        const arr = args[0].slice();
        arr.sort((a, b) => (a > b ? 1 : a < b ? -1 : 0));
        return arr;
      }
      case 'reverse': return Array.isArray(args[0]) ? args[0].slice().reverse() : String(args[0]).split('').reverse().join('');
      case 'sum': return Array.isArray(args[0]) ? args[0].reduce((a, b) => a + b, 0) : 0;
      case 'keys': return Object.keys(args[0] || {});
      case 'values': return Object.values(args[0] || {});
      case 'has': return Array.isArray(args[0]) ? args[0].includes(args[1]) : (args[0] && args[1] in args[0]);
      case 'contains': return String(args[0]).includes(String(args[1]));
      case 'slice': return args.slice(0, 1).concat(args.slice(1));
      case 'repeat': return String(args[0]).repeat(args[1]);
      case 'format': return this.fmt(args[0]);
      case 'type': {
        const v = args[0];
        if (v === null || v === undefined) return 'nil';
        if (Array.isArray(v)) return 'list';
        if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float';
        if (typeof v === 'object') return 'map';
        return typeof v;
      }
      case 'time': return Date.now();
      case 'now': return Date.now();
      case 'sleep': return null;
      case 'exit': throw new ReturnSig(null);
      case 'input': {
        const prompt = args[0] !== undefined ? this.fmt(args[0]) : '';
        if (this.inputIdx < this.inputs.length) return this.coerceInput(this.inputs[this.inputIdx++]);
        throw new NeedInput(prompt, this.inputIdx);
      }
      case 'db_open': {
        const k = this.nextDb++;
        this.dbs[k] = new MiniDB();
        return k;
      }
      case 'db_exec': {
        const db = this.dbs[args[0]];
        if (!db) throw new MdrError('مقبض قاعدة بيانات غير صالح: ' + args[0], ln);
        return db.exec(args[1], args[2] || []);
      }
      case 'db_query': {
        const db = this.dbs[args[0]];
        if (!db) throw new MdrError('مقبض قاعدة بيانات غير صالح: ' + args[0], ln);
        return db.query(args[1], args[2] || []);
      }
      case 'db_close': { delete this.dbs[args[0]]; return null; }
    }

    // دالة مستخدم
    if (name && this.fns[name]) return this.callUserFn(this.fns[name], args, ln);

    // استدعاء عبر متغير يحمل اسم دالة
    if (node.callee.type === 'Ident' && typeof env[node.callee.name] === 'string') {
      const target = env[node.callee.name];
      if (this.fns[target]) return this.callUserFn(this.fns[target], args, ln);
    }

    throw new MdrError(`دالة غير معروفة: ${name || '[تعبير]'}`, ln, 0, 'هل عرّفتها بـ fn؟');
  }

  callUserFn(fn, args, ln) {
    const required = fn.params.filter(p => p.def === null || p.def === undefined).length;
    if (args.length < required || args.length > fn.params.length)
      throw new MdrError(`'${fn.name}' تتوقع ${required}–${fn.params.length} وسيطاً، أُعطي ${args.length}`, ln);
    const fenv = Object.create(this.global);
    fn.params.forEach((p, i) => {
      fenv[p.name] = i < args.length ? args[i] : (p.def ? this.eval(p.def, fenv) : null);
    });
    try {
      for (const s of fn.body) this.exec(s, fenv);
    } catch (e) {
      if (e instanceof ReturnSig) return e.v;
      throw e;
    }
    return null;
  }
}

/* ───────────────────────────────────────────────
   8. واجهة الإضافات
   ─────────────────────────────────────────────── */
function compile(src) {
  const t0 = performance.now();
  try {
    const toks = tokenize(src);
    const prog = new Parser(toks).parseProgram();
    const tc = new TypeChecker();
    const typeErrors = tc.check(prog);
    const ec = new EffectChecker();
    const effectErrors = ec.check(prog);
    return {
      ok: true, prog, typeErrors, effectErrors, tokens: toks,
      ms: performance.now() - t0,
      stats: summarize(prog),
    };
  } catch (e) {
    if (e instanceof MdrError) {
      return { ok: false, err: e.message, line: e.line, col: e.col, hint: e.hint || withHint(e.message), ms: performance.now() - t0 };
    }
    return { ok: false, err: 'خطأ داخلي: ' + e.message, line: 0, ms: performance.now() - t0 };
  }
}

function summarize(prog) {
  const s = { stmts: 0, fns: 0, lets: 0, loops: 0, ifs: 0, calls: 0 };
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.type) {
      s.stmts++;
      if (n.type === 'FnDef') s.fns++;
      else if (n.type === 'Let') s.lets++;
      else if (n.type === 'While' || n.type === 'ForIn' || n.type === 'ForRange' || n.type === 'DoWhile') s.loops++;
      else if (n.type === 'If') s.ifs++;
      else if (n.type === 'Call') s.calls++;
    }
    for (const k in n) { if (k === 'prog') continue; walk(n[k]); }
  })(prog.stmts);
  return s;
}

function runCompiled(prog, opts) {
  opts = opts || {};
  const t0 = performance.now();
  try {
    const it = new Interp(opts);
    const out = it.run(prog);
    return { ok: true, out, ms: performance.now() - t0, steps: it.steps };
  } catch (e) {
    if (e && e.isNeedInput) return { ok: false, needsInput: { prompt: e.prompt, idx: e.idx }, ms: performance.now() - t0 };
    if (e instanceof MdrError) return { ok: false, err: e.message, line: e.line, hint: e.hint || withHint(e.message), ms: performance.now() - t0 };
    return { ok: false, err: 'خطأ داخلي: ' + e.message, line: 0, ms: performance.now() - t0 };
  }
}

function run(src, opts) {
  const c = compile(src);
  if (!c.ok) return c;
  return runCompiled(c.prog, opts);
}

function check(src) {
  const c = compile(src);
  if (!c.ok) return { ok: false, err: c.err, line: c.line };
  return { ok: true, typeErrors: c.typeErrors, effectErrors: c.effectErrors };
}

function analyze(src) {
  const c = compile(src);
  if (!c.ok) return { ok: false, err: c.err, line: c.line };
  return {
    ok: true, tokens: c.tokens.length, stats: c.stats,
    typeErrors: c.typeErrors, effectErrors: c.effectErrors,
    ast: c.prog,
  };
}

/* ───────────────────────────────────────────────
   9. منسّق كود MDR
   ─────────────────────────────────────────────── */
function format(src) {
  const c = compile(src);
  if (!c.ok) return src;
  const lines = [];
  function indent(lvl) { return '  '.repeat(lvl); }
  function expr(e) {
    if (!e) return '';
    switch (e.type) {
      case 'Lit': return e.kind === 'str' ? JSON.stringify(e.v) : String(e.v);
      case 'Ident': return e.name;
      case 'Bin': return `${expr(e.l)} ${e.op} ${expr(e.r)}`;
      case 'Un': return e.op === '-' ? '-' + expr(e.e) : e.op + expr(e.e);
      case 'Call': return `${expr(e.callee)}(${e.args.map(expr).join(', ')})`;
      case 'Index': return `${expr(e.tgt)}[${expr(e.idx)}]`;
      case 'Member': return `${expr(e.obj)}.${e.prop}`;
      case 'ListLit': return `[${e.items.map(expr).join(', ')}]`;
      case 'MapLit': return `{${e.entries.map(([k, v]) => expr(k) + ': ' + expr(v)).join(', ')}}`;
      case 'TupleLit': return `(${e.items.map(expr).join(', ')})`;
      case 'Update': return `${expr(e.tgt)}${e.op}`;
      default: return '…';
    }
  }
  function stmt(s, lvl) {
    const p = indent(lvl);
    switch (s.type) {
      case 'Let':
        return p + 'let ' + s.name + (s.hint ? ': ' + s.hint : '') + ' = ' + expr(s.e);
      case 'FnDef':
        return p + 'fn ' + s.name + '(' + s.params.map(pp => pp.name + (pp.type !== 'auto' ? ': ' + pp.type : '')).join(', ') +
               ')' + (s.ret !== 'auto' ? ' -> ' + s.ret : '') +
               (s.effects && s.effects.length ? ' |' + s.effects.join(', ') + '|' : '') +
               ' {\n' + s.body.map(x => stmt(x, lvl + 1)).join('\n') + '\n' + p + '}';
      case 'If':
        return p + 'if ' + expr(s.cond) + ' {\n' + s.then.map(x => stmt(x, lvl + 1)).join('\n') + '\n' + p + '}' +
               (s.els ? ' else {\n' + s.els.map(x => stmt(x, lvl + 1)).join('\n') + '\n' + p + '}' : '');
      case 'While':
        return p + 'while ' + expr(s.cond) + ' {\n' + s.body.map(x => stmt(x, lvl + 1)).join('\n') + '\n' + p + '}';
      case 'ForIn':
        return p + 'for ' + s.v + ' in ' + expr(s.iter) + ' {\n' + s.body.map(x => stmt(x, lvl + 1)).join('\n') + '\n' + p + '}';
      case 'ForRange':
        return p + 'for ' + s.v + ' from ' + expr(s.from) + ' to ' + expr(s.to) + (s.step ? ' step ' + expr(s.step) : '') +
               ' {\n' + s.body.map(x => stmt(x, lvl + 1)).join('\n') + '\n' + p + '}';
      case 'Return':
        return p + 'return' + (s.e ? ' ' + expr(s.e) : '');
      case 'ExprStmt':
        return p + expr(s.e);
      case 'Break': return p + 'break';
      case 'Continue': return p + 'continue';
      case 'Throw': return p + 'throw ' + expr(s.e);
      default: return p + '// ' + s.type;
    }
  }
  for (const s of c.prog.stmts) lines.push(stmt(s, 0));
  return lines.join('\n\n');
}

/* ───────────────────────────────────────────────
   10. التصدير
   ─────────────────────────────────────────────── */
const MDR = {
  VERSION,
  MdrError,
  tokenize,
  Parser,
  Interp,
  compile,
  run,
  runCompiled,
  check,
  analyze,
  format,
  MiniDB,
  KEYWORDS,
  BUILTINS,
};

if (typeof module !== 'undefined' && module.exports) module.exports = MDR;
else global.MDR = MDR;

})(typeof window !== 'undefined' ? window : this);
